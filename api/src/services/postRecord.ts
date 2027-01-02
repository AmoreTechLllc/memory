/**
 * A Bluesky post's words, links and media are kept in at_posts. Its record in at_records holds only what at_posts has
 * no place for (the language, labels, what it replies to, the page a bridge made it from), so the post is stored once.
 */
import type { atPosts } from '../db/atBridgeSchema'

const POST = 'app.bsky.feed.post'
type JsonRecord = Record<string, unknown>
type Kept = Pick<typeof atPosts.$inferSelect, 'content' | 'facets' | 'embeds'>

const isObject = (value: unknown): value is JsonRecord => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The record without what at_posts holds. Left whole when putting it back together would not give the same record. */
export function withoutPostContent<T>(record: T, content: string): T | JsonRecord {
  if (!isObject(record) || record.$type !== POST || record.text !== content || record.facets === null || record.embed === null) return record
  const { text, facets, embed, ...rest } = record
  return rest
}

/** The whole record again. Older rows, and records of another shape, are whole already. */
export function withPostContent(record: unknown, post: Kept | null | undefined): unknown {
  if (!post || !isObject(record) || record.$type !== POST || 'text' in record || '_ingestContract' in record) return record
  return {
    ...record,
    text: post.content,
    ...(post.facets == null ? {} : { facets: post.facets }),
    ...(post.embeds == null ? {} : { embed: post.embeds }),
  }
}

/** What stays of a post its author deleted: that it was there, never what it said. */
export const DELETED_POST = {
  isPublic: false, content: '', title: null, summary: null, facets: null, embeds: null, hashtags: [] as string[], contentWarning: null,
}
