/**
 * Counts a remote post's own server states for it (likes, boosts, replies).
 *
 * The origin server is the source of truth for a remote post's counts: it sees every like and boost,
 * where Memory sees only the ones that reach it. The fedify sidecar reads them when it reads the post
 * from its origin (relay hydration, conversation backfill) and sends them with the post in the
 * x-origin-counts header. Memory keeps the newest reading and shows the larger of it and its own count.
 */

import { and, eq, inArray, isNotNull, isNull, lt, or } from 'drizzle-orm'
import { db } from '../db/client'
import { apRemotePosts } from '../db/atBridgeSchema'

export interface OriginCounts {
  likeCount?: number
  repostCount?: number
  replyCount?: number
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
    readAt,
  }
}

/** Keeps a post's newest origin reading; an older reading never replaces a newer one. */
export async function recordOriginCounts(objectUri: string, authorWebId: string, counts: OriginCounts): Promise<void> {
  await db.update(apRemotePosts)
    .set({
      ...(counts.likeCount !== undefined ? { originLikeCount: counts.likeCount } : {}),
      ...(counts.repostCount !== undefined ? { originRepostCount: counts.repostCount } : {}),
      ...(counts.replyCount !== undefined ? { originReplyCount: counts.replyCount } : {}),
      originCountsAt: counts.readAt,
    })
    .where(and(
      eq(apRemotePosts.objectUri, objectUri),
      eq(apRemotePosts.authorWebId, authorWebId),
      isNull(apRemotePosts.deletedAt),
      or(isNull(apRemotePosts.originCountsAt), lt(apRemotePosts.originCountsAt, counts.readAt)),
    ))
}

interface CountedItem {
  source: string
  authorId: number | null
  objectUri: string | null
  likeCount?: number | null
  repostCount?: number | null
  threadReplyCount?: number | null
  replyCount?: number | null
  repostGroup?: { count: number } | null
}

/**
 * Shows remote ActivityPub posts with the larger of Memory's count and their origin's. Memory's own posts
 * (they carry an author id) keep Memory's counts. Never throws: without the readings, items stay as they are.
 */
export async function attachOriginCounts<T extends CountedItem>(items: T[]): Promise<T[]> {
  const uris = [...new Set(items
    .filter(item => item.source === 'activitypods' && item.authorId == null && typeof item.objectUri === 'string')
    .map(item => item.objectUri as string))]
  if (uris.length === 0) return items
  let rows: Array<{ objectUri: string; like: number | null; repost: number | null; reply: number | null }>
  try {
    rows = await db.select({
      objectUri: apRemotePosts.objectUri,
      like: apRemotePosts.originLikeCount,
      repost: apRemotePosts.originRepostCount,
      reply: apRemotePosts.originReplyCount,
    })
      .from(apRemotePosts)
      .where(and(inArray(apRemotePosts.objectUri, uris), isNotNull(apRemotePosts.originCountsAt), isNull(apRemotePosts.deletedAt)))
  } catch (error) {
    console.warn('[OriginCounts] Origin counts unavailable:', error)
    return items
  }
  if (rows.length === 0) return items
  const byUri = new Map(rows.map(row => [row.objectUri, row]))
  const larger = (own: number | null | undefined, origin: number | null) =>
    origin == null ? own : Math.max(typeof own === 'number' ? own : 0, origin)
  return items.map(item => {
    const reading = item.authorId == null && item.objectUri ? byUri.get(item.objectUri) : undefined
    if (!reading) return item
    const repostCount = larger(item.repostCount, reading.repost) ?? item.repostCount
    return {
      ...item,
      likeCount: larger(item.likeCount, reading.like) ?? item.likeCount,
      repostCount,
      // The group's count is the total an app shows and changes by one when the viewer boosts or un-boosts:
      // it carries the origin's total too, while its actors stay the boosts Memory knows.
      ...(item.repostGroup && typeof repostCount === 'number' && repostCount > item.repostGroup.count
        ? { repostGroup: { ...item.repostGroup, count: repostCount } }
        : {}),
      threadReplyCount: larger(item.threadReplyCount, reading.reply) ?? item.threadReplyCount,
      replyCount: larger(item.replyCount, reading.reply) ?? item.replyCount,
    }
  })
}
