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
export function inOrder<T extends RankedPost>(posts: readonly T[], order: ByReactions, now = Date.now()): T[] {
  const at = (post: T) => Math.min(post.createdAt?.getTime() ?? 0, now)
  const score = (post: T) => order === 'popular' ? reactionsTo(post) : (reactionsTo(post) + 1) / ((now - at(post)) / HOUR_MS + 2) ** 1.5
  return posts.map(post => ({ post, score: score(post), at: at(post) }))
    .sort((a, b) => b.score - a.score || b.at - a.at).map(({ post }) => post)
}

type ByReactions = Exclude<FeedOrder, 'newest'>
const KEPT_MS = 30 * 60_000
const MAX_KEPT = 1000
/** Of those, for readers without an account (0), so that however many there are, they take no one else's place. */
const MAX_UNNAMED = 200
/** Lists that are being read, by an id only their reader is told. */
const kept = new Map<string, { userId: number, order: ByReactions, until: number, uris: string[] }>()

/** Keeps a list for its later pages, in place of the one called `id` if that is given; the answer names it in a cursor. */
export function keepOrder(userId: number, order: ByReactions, uris: string[], id: string = crypto.randomUUID(), now = Date.now()): string {
  kept.delete(id)
  for (const [other, { until }] of kept) if (until <= now || kept.size >= MAX_KEPT) kept.delete(other)
  if (userId === 0) {
    const unnamed = [...kept].filter(([, list]) => list.userId === 0)
    for (const [other] of unnamed.slice(0, unnamed.length - MAX_UNNAMED + 1)) kept.delete(other)
  }
  kept.set(id, { userId, order, until: now + KEPT_MS, uris })
  return id
}

export const orderCursor = (id: string, from: number) => `o.${id}.${from}`

/** Where a cursor points; null when it is none of this order, or its list is no longer kept: a new one would skip or repeat posts. */
export function readOrderCursor(cursor: string, userId: number, order: ByReactions, now = Date.now()): { id: string, from: number, uris: string[] } | null {
  const [, id, from] = /^o\.([0-9a-f-]{36})\.(\d{1,4})$/.exec(cursor) ?? []
  const list = id ? kept.get(id) : undefined
  return id && list && list.userId === userId && list.order === order && list.until > now ? { id, from: Number(from), uris: list.uris } : null
}
