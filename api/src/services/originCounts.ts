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
 * A Bluesky post's counts come from the network's AppView (countsRefresh.ts), and are used the same way.
 */

import { and, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { apRemotePosts, atPosts, postPairs } from '../db/atBridgeSchema'
import { posts, users } from '../db/schema'
import { refreshCounts } from './countsRefresh'

export interface OriginCounts {
  likeCount?: number
  repostCount?: number
  replyCount?: number
  /** For a post on a Pod here: how many of those are by accounts of other servers. */
  outsideLikeCount?: number
  outsideRepostCount?: number
  outsideReplyCount?: number
  readAt: Date
}

const MAX_SANE_COUNT = 1_000_000_000
const MAX_HEADER_LENGTH = 512

function countOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < MAX_SANE_COUNT ? value : undefined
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
    ...Object.fromEntries((['outsideLikeCount', 'outsideRepostCount', 'outsideReplyCount'] as const)
      .flatMap(name => (countOf(record[name]) === undefined ? [] : [[name, countOf(record[name])]]))),
    readAt,
  }
}

/** Keeps a post's newest origin reading; an older reading never replaces a newer one. */
export async function recordOriginCounts(objectUri: string, authorWebId: string, counts: OriginCounts): Promise<void> {
  const reading = {
    ...(counts.likeCount !== undefined ? { originLikeCount: counts.likeCount } : {}),
    ...(counts.repostCount !== undefined ? { originRepostCount: counts.repostCount } : {}),
    ...(counts.replyCount !== undefined ? { originReplyCount: counts.replyCount } : {}),
    originCountsAt: counts.readAt,
  }
  await db.update(posts)
    .set({
      ...reading,
      ...(counts.outsideLikeCount !== undefined ? { originOutsideLikeCount: counts.outsideLikeCount } : {}),
      ...(counts.outsideRepostCount !== undefined ? { originOutsideRepostCount: counts.outsideRepostCount } : {}),
      ...(counts.outsideReplyCount !== undefined ? { originOutsideReplyCount: counts.outsideReplyCount } : {}),
    })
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

/** A post's counts as another server states them; one it does not state is missing or null. */
export interface StatedCounts { like?: number | null, repost?: number | null, reply?: number | null, quote?: number | null }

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

/** A post on both networks: the Bluesky counts, with those from other fediverse servers, whose people aren't on Bluesky. */
export function onBothNetworks(pod: StatedCounts, outside: StatedCounts, bluesky: StatedCounts): StatedCounts {
  const total = (kind: 'like' | 'repost' | 'reply') => (bluesky[kind] == null ? pod[kind] : Math.max(pod[kind] ?? 0, bluesky[kind] + (outside[kind] ?? 0)))
  return { like: total('like'), repost: total('repost'), reply: total('reply'), quote: bluesky.quote }
}

interface Reading extends StatedCounts { uri: string | null, readAt: Date | null }

const READING = (table: typeof posts | typeof apRemotePosts | typeof atPosts) => ({
  like: table.originLikeCount, repost: table.originRepostCount, reply: table.originReplyCount, readAt: table.originCountsAt,
})

/** The readings Memory has of these posts, with those of their own Bluesky copies. */
async function storedReadings(own: string[], remote: string[], bluesky: string[]) {
  const [ownRows, remoteRows, blueskyRows] = await Promise.all([
    own.length ? db.select({
      uri: posts.objectUri, ...READING(posts),
      outsideLike: posts.originOutsideLikeCount, outsideRepost: posts.originOutsideRepostCount, outsideReply: posts.originOutsideReplyCount,
      copy: { uri: atPosts.atUri, ...READING(atPosts), quote: atPosts.originQuoteCount },
    }).from(posts)
      .innerJoin(users, eq(users.id, posts.authorId))
      // Only the author's own Bluesky account can hold the same post: a pair alone proves nothing.
      .leftJoin(postPairs, and(eq(postPairs.firstUri, posts.objectUri), sql`starts_with(${postPairs.secondUri}, 'at://' || ${users.atprotoDid} || '/')`))
      .leftJoin(atPosts, and(eq(atPosts.atUri, postPairs.secondUri), eq(atPosts.isPublic, true)))
      .where(inArray(posts.objectUri, own)) : [],
    remote.length ? db.select({ uri: apRemotePosts.objectUri, ...READING(apRemotePosts) }).from(apRemotePosts)
      .where(and(inArray(apRemotePosts.objectUri, remote), isNull(apRemotePosts.deletedAt))) : [],
    bluesky.length ? db.select({ uri: atPosts.atUri, ...READING(atPosts), quote: atPosts.originQuoteCount }).from(atPosts)
      .where(inArray(atPosts.atUri, bluesky)) : [],
  ])
  return { own: ownRows, other: [...remoteRows, ...blueskyRows] as Reading[] }
}

/**
 * Shows posts with the larger of Memory's count and what the post's own network states: the author's Pod for Memory's own
 * posts (they carry an author id), the original server for other fediverse posts, the AppView for Bluesky ones. Readings
 * that are old are read again meanwhile (countsRefresh). Never throws: without the readings, items stay as they are.
 */
export async function attachOriginCounts<T extends CountedItem>(items: T[], refresh: typeof refreshCounts = refreshCounts): Promise<T[]> {
  const kindOf = (item: T) => (item.source === 'atproto' ? 'bluesky' : item.source !== 'activitypods' ? null : item.authorId != null ? 'own' : 'remote')
  const uriOf = (item: T) => (item.source === 'atproto' ? item.atUri : item.objectUri) || null
  const addresses = (kind: ReturnType<typeof kindOf>) => [...new Set(items.filter(item => kindOf(item) === kind).flatMap(item => uriOf(item) ?? []))]
  const stated = new Map<string, StatedCounts>()
  try {
    const { own, other } = await storedReadings(addresses('own'), addresses('remote'), addresses('bluesky'))
    const known = new Map([...own, ...other].map(row => [row.uri, row]))
    const copies = new Map(own.flatMap(row => (row.uri && row.copy?.uri ? [[row.uri, row.copy as Reading] as const] : [])))
    // Only public posts: another server is never told of one that isn't.
    const shown = items.filter(item => item.isPublic).flatMap((item) => {
      const uri = uriOf(item)
      const createdAt = item.createdAt ?? null
      const copy = uri ? copies.get(uri) : undefined
      return uri && known.has(uri) ? [
        { uri, createdAt, readAt: known.get(uri)!.readAt },
        ...(copy ? [{ uri: copy.uri!, createdAt, readAt: copy.readAt }] : []),
      ] : []
    })
    const read = shown.length ? await refresh(shown) : new Map<string, StatedCounts>()
    for (const row of other) if (row.uri) stated.set(row.uri, read.get(row.uri) ?? row)
    for (const row of own) {
      const copy = row.uri ? copies.get(row.uri) : undefined
      if (row.uri) stated.set(row.uri, copy
        ? onBothNetworks(row, { like: row.outsideLike, repost: row.outsideRepost, reply: row.outsideReply }, read.get(copy.uri!) ?? copy)
        : row)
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
