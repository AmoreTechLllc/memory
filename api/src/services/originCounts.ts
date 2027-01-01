/**
 * Counts a remote post's own server states for it (likes, boosts, replies).
 *
 * The origin server is the source of truth for a remote post's counts: it sees every like and boost,
 * where Memory sees only the ones that reach it. The fedify sidecar reads them when it reads the post
 * from its origin (relay hydration, conversation backfill) and sends them with the post in the
 * x-origin-counts header. Memory keeps the newest reading and shows the larger of it and its own count.
 *
 * For a post written in Memory that server is the author's Pod, which also has the likes from other apps on a Pod and
 * from other servers. The sidecar sends those readings when a reaction to the post passes through it, and they are kept
 * with the post itself.
 *
 * A Bluesky post's counts come from the network's AppView (countsRefresh.ts), and are used the same way. A post that is on
 * both networks gets what both counted (bothNetworks.ts).
 */

import { and, eq, inArray, isNull, lt, or } from 'drizzle-orm'
import { db } from '../db/client'
import { apRemotePosts } from '../db/atBridgeSchema'
import { posts, users } from '../db/schema'
import { combinedCounts, readPostReadings, type Reading, type StatedCounts } from './bothNetworks'
import type { withBridgedAccount } from './bridgedPeople'
import { refreshCounts } from './countsRefresh'

export type { StatedCounts }

export interface OriginCounts {
  likeCount?: number
  repostCount?: number
  replyCount?: number
  /** How many of those Bluesky's count can't hold: for a post on a Pod here, those by accounts of other servers; for one that Bridgy Fed copied, those it did not carry over. */
  outsideLikeCount?: number
  outsideRepostCount?: number
  outsideReplyCount?: number
  readAt: Date
}

const MAX_SANE_COUNT = 1_000_000_000
const MAX_HEADER_LENGTH = 512

/** A sound count, or nothing. */
export function countOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < MAX_SANE_COUNT ? value : undefined
}

/** Outside reactions are a subset of the corresponding total in the same observation. */
function outsideOf(total: number | undefined, value: unknown): number | undefined {
  const outside = countOf(value)
  return total !== undefined && outside !== undefined && outside <= total ? outside : undefined
}

/** Reads the sidecar's x-origin-counts header; anything malformed is ignored rather than guessed. */
export function parseOriginCountsHeader(value: unknown, now: Date = new Date()): OriginCounts | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_HEADER_LENGTH) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  const likeCount = countOf(record['likeCount'])
  const repostCount = countOf(record['repostCount'])
  const replyCount = countOf(record['replyCount'])
  if (likeCount === undefined && repostCount === undefined && replyCount === undefined) return null
  const readAtRaw = typeof record['readAt'] === 'string' ? new Date(record['readAt']) : null
  // A reading from the future is clamped to now, so it can't block later readings.
  const readAt = readAtRaw && !Number.isNaN(readAtRaw.getTime()) && readAtRaw <= now ? readAtRaw : now
  return {
    ...(likeCount !== undefined ? { likeCount } : {}),
    ...(repostCount !== undefined ? { repostCount } : {}),
    ...(replyCount !== undefined ? { replyCount } : {}),
    ...Object.fromEntries(([
      ['outsideLikeCount', likeCount], ['outsideRepostCount', repostCount], ['outsideReplyCount', replyCount],
    ] as const).flatMap(([name, total]) => {
      const outside = outsideOf(total, record[name])
      return outside === undefined ? [] : [[name, outside]]
    })),
    readAt,
  }
}

/** Keeps a post's newest origin reading; an older reading never replaces a newer one. */
export async function recordOriginCounts(objectUri: string, authorWebId: string, counts: OriginCounts): Promise<void> {
  const like = countOf(counts.likeCount)
  const repost = countOf(counts.repostCount)
  const reply = countOf(counts.replyCount)
  if (like === undefined && repost === undefined && reply === undefined) return
  // Totals and their outside-network subsets are one observation. A new total
  // without a qualified subset must not inherit an old subset (even if the
  // total is unchanged). Fields not observed at all retain their previous pair.
  const reading = {
    ...(like !== undefined ? { originLikeCount: like, originOutsideLikeCount: outsideOf(like, counts.outsideLikeCount) ?? null } : {}),
    ...(repost !== undefined ? { originRepostCount: repost, originOutsideRepostCount: outsideOf(repost, counts.outsideRepostCount) ?? null } : {}),
    ...(reply !== undefined ? { originReplyCount: reply, originOutsideReplyCount: outsideOf(reply, counts.outsideReplyCount) ?? null } : {}),
    originCountsAt: counts.readAt,
  }
  await db.update(posts)
    .set(reading)
    .where(and(
      eq(posts.objectUri, objectUri),
      inArray(posts.authorId, db.select({ id: users.id }).from(users).where(eq(users.webId, authorWebId))),
      or(isNull(posts.originCountsAt), lt(posts.originCountsAt, counts.readAt)),
    ))
  await db.update(apRemotePosts)
    .set(reading)
    .where(and(
      eq(apRemotePosts.objectUri, objectUri),
      eq(apRemotePosts.authorWebId, authorWebId),
      isNull(apRemotePosts.deletedAt),
      or(isNull(apRemotePosts.originCountsAt), lt(apRemotePosts.originCountsAt, counts.readAt)),
    ))
}

/** Whether a post at this address was written in Memory. */
export async function isOwnPost(objectUri: string): Promise<boolean> {
  return (await db.select({ id: posts.id }).from(posts).where(eq(posts.objectUri, objectUri)).limit(1)).length > 0
}

interface CountedItem {
  source: string
  authorId: number | null
  objectUri: string | null
  atUri?: string | null
  isPublic?: boolean
  createdAt?: Date | string | null
  likeCount?: number | null
  repostCount?: number | null
  threadReplyCount?: number | null
  replyCount?: number | null
  quoteCount?: number | null
  repostGroup?: { count: number } | null
}

const larger = (own: number | null | undefined, stated: number | null | undefined) =>
  stated == null ? own : Math.max(typeof own === 'number' ? own : 0, stated)

/** The item with the larger of its own counts and the stated ones. */
export function raiseCounts<T extends Omit<CountedItem, 'source' | 'authorId' | 'objectUri'>>(item: T, stated: StatedCounts): T {
  const repostCount = larger(item.repostCount, stated.repost) ?? item.repostCount
  return {
    ...item,
    likeCount: larger(item.likeCount, stated.like) ?? item.likeCount,
    repostCount,
    // The group's count is the total an app shows and changes by one when the viewer boosts or un-boosts:
    // it carries the stated total too, while its actors stay the boosts Memory knows.
    ...(item.repostGroup && typeof repostCount === 'number' && repostCount > item.repostGroup.count
      ? { repostGroup: { ...item.repostGroup, count: repostCount } }
      : {}),
    threadReplyCount: larger(item.threadReplyCount, stated.reply) ?? item.threadReplyCount,
    replyCount: larger(item.replyCount, stated.reply) ?? item.replyCount,
    ...(stated.quote == null ? {} : { quoteCount: larger(item.quoteCount, stated.quote) }),
  }
}

export interface CountsOptions {
  refresh?: typeof refreshCounts
  /** Who has an account of the bridge on Bluesky. */
  bridgedAmong?: typeof withBridgedAccount
  /** What the AppView has just said of Bluesky posts, by at:// address: used in place of what is stored, and not read again. */
  bluesky?: ReadonlyMap<string, StatedCounts>
  /** How many replies Bluesky shows under a post that limits them, by at:// address: its own count holds the refused ones too. */
  allowedOnBluesky?: ReadonlyMap<string, number>
}

/** The reading with the newer numbers; one that they leave out stays as it was. */
const newer = (reading: Reading, counts: StatedCounts | undefined): Reading => (counts ? {
  ...reading, like: counts.like ?? reading.like, repost: counts.repost ?? reading.repost, reply: counts.reply ?? reading.reply, quote: counts.quote ?? reading.quote,
} : reading)

/**
 * Shows posts with the larger of Memory's count and what the networks they are on state together (bothNetworks): the
 * author's Pod for Memory's own posts (they carry an author id), the original server for other fediverse posts, the AppView
 * for Bluesky ones. Memory's count holds people that those count too, so it is never added. Readings that are old are read
 * again meanwhile (countsRefresh). Never throws: without the readings, items stay as they are.
 */
export async function attachOriginCounts<T extends CountedItem>(items: T[], { refresh = refreshCounts, bridgedAmong, bluesky: given, allowedOnBluesky }: CountsOptions = {}): Promise<T[]> {
  const kindOf = (item: T) => (item.source === 'atproto' ? 'bluesky' : item.source !== 'activitypods' ? null : item.authorId != null ? 'own' : 'remote')
  const uriOf = (item: T) => (item.source === 'atproto' ? item.atUri : item.objectUri) || null
  const addresses = (kind: ReturnType<typeof kindOf>) => [...new Set(items.filter(item => kindOf(item) === kind).flatMap(item => uriOf(item) ?? []))]
  const stated = new Map<string, StatedCounts>()
  try {
    const readings = await readPostReadings({ own: addresses('own'), remote: addresses('remote'), bluesky: addresses('bluesky') }, bridgedAmong)
    // Only public posts: another server is never told of one that isn't.
    const shown = items.filter(item => item.isPublic).flatMap((item) => {
      const known = readings.get(uriOf(item) ?? '')
      return [known?.fediverse, known?.bluesky].flatMap(reading => (reading && !given?.has(reading.uri)
        ? [{ uri: reading.uri, createdAt: item.createdAt ?? null, readAt: reading.readAt }] : []))
    })
    const read = shown.length ? await refresh(shown) : new Map<string, StatedCounts>()
    for (const [uri, known] of readings) {
      const there = known.bluesky
      if (!there) { stated.set(uri, combinedCounts(known)); continue }
      const said = newer(there, given?.get(there.uri) ?? read.get(there.uri))
      stated.set(uri, combinedCounts({ ...known, bluesky: { ...said, reply: allowedOnBluesky?.get(there.uri) ?? said.reply } }))
    }
  } catch (error) {
    console.warn('[OriginCounts] Origin counts unavailable:', error)
    return items
  }
  return items.map((item) => {
    const counts = kindOf(item) && stated.get(uriOf(item) ?? '')
    return counts ? raiseCounts(item, counts) : item
  })
}
