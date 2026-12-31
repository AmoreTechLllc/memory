/**
 * The order of a feed someone makes, other than newest first.
 *
 *  - popular: what people reacted to most, on both networks together.
 *  - mixed: reactions and age both count, so that a new post has its turn and a popular one stays for a while.
 *
 * Unlike a feed by time, such an order can't be picked up again from a post: reactions keep coming in while someone
 * reads. So the whole list is put in order once, when the feed is opened, and its later pages are read from that.
 */
export const FEED_ORDERS = ['newest', 'popular', 'mixed'] as const
export type FeedOrder = typeof FEED_ORDERS[number]

export interface RankedPost {
  createdAt: Date | null
  replyParentUri: string | null
  likeCount?: number | null
  repostCount?: number | null
  replyCount?: number | null
  threadReplyCount?: number | null
}

const HOUR_MS = 3_600_000

/** Likes, reposts and answers. The thread's count is only the post's own when it starts the thread. */
export const reactionsTo = (post: RankedPost) =>
  (post.likeCount ?? 0) + (post.repostCount ?? 0) + (post.replyCount ?? (post.replyParentUri ? 0 : post.threadReplyCount) ?? 0)

/** The posts in the order asked for; those that are equal, newest first. */
export function inOrder<T extends RankedPost>(posts: readonly T[], order: Exclude<FeedOrder, 'newest'>, now = Date.now()): T[] {
  const at = (post: T) => Math.min(post.createdAt?.getTime() ?? 0, now)
  const score = (post: T) => order === 'popular' ? reactionsTo(post) : (reactionsTo(post) + 1) / ((now - at(post)) / HOUR_MS + 2) ** 1.5
  return posts.map(post => ({ post, score: score(post), at: at(post) }))
    .sort((a, b) => b.score - a.score || b.at - a.at).map(({ post }) => post)
}

const KEPT_MS = 30 * 60_000
const MAX_KEPT = 1000
/** Lists that are being read, by an id only their reader is told. */
const kept = new Map<string, { userId: number, until: number, uris: string[] }>()

/** Keeps a list for its later pages; the answer names it in a cursor. */
export function keepOrder(userId: number, uris: string[], now = Date.now()): string {
  for (const [id, { until }] of kept) if (until <= now || kept.size >= MAX_KEPT) kept.delete(id)
  const id = crypto.randomUUID()
  kept.set(id, { userId, until: now + KEPT_MS, uris })
  return id
}

export const orderCursor = (id: string, from: number) => `o.${id}.${from}`

/** Where a cursor points: null when it is none of these, and `uris` null when the list is no longer kept. */
export function readOrderCursor(cursor: string, userId: number, now = Date.now()): { id: string, from: number, uris: string[] | null } | null {
  const [, id, from] = /^o\.([0-9a-f-]{36})\.(\d{1,4})$/.exec(cursor) ?? []
  if (!id) return null
  const list = kept.get(id)
  return { id, from: Number(from), uris: list && list.userId === userId && list.until > now ? list.uris : null }
}
