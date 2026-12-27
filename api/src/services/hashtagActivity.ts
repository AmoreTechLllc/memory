import { sql, type SQL } from 'drizzle-orm'
import { db } from '../db/client'
import { notCopyOfApPost, notCopyOfAtPost } from './bridgedCopies'
import { matchesHashtag, type PostTable } from './hashtagMatch'
import { hashtagSpellings } from './hashtagSpellings'

/** Posts counted per table at most, so that a word everyone uses doesn't hold up the page. */
const MOST = 5000

export interface HashtagActivity {
  posts: number
  people: number
  /** Posts of the last 24 hours. */
  today: number
  /** There are more than were counted. */
  more: boolean
}

/** What a hashtag's own timeline (its posts, and those with `words`) holds from the last 7 days, for everyone; `tag` as normalizeHashtag writes it. */
export async function hashtagActivity(tag: string, words?: string): Promise<HashtagActivity> {
  const spellings = words ? await hashtagSpellings(tag, words) : []
  const holds = (table: PostTable, alias: SQL) => matchesHashtag(table, alias, { tags: [tag], words: spellings })
  const recent = (alias: SQL) => sql`${alias}.is_public = true AND ${alias}.created_at > now() - interval '7 days'`
  const { rows } = await db.execute(sql`
    WITH bluesky AS MATERIALIZED (
      SELECT p.at_uri, p.author_did, COALESCE(i.handle, p.author_did) AS author_name, p.created_at
      FROM at_posts p LEFT JOIN at_identities i ON i.did = p.author_did
      WHERE ${recent(sql`p`)} AND ${holds('at_posts', sql`p`)} ORDER BY p.created_at DESC LIMIT ${MOST}
    ), fediverse AS MATERIALIZED (
      SELECT p.object_uri, p.author_web_id, p.created_at FROM ap_remote_posts p
      WHERE ${recent(sql`p`)} AND ${holds('ap_remote_posts', sql`p`)} ORDER BY p.created_at DESC LIMIT ${MOST}
    ), here AS MATERIALIZED (
      SELECT p.object_uri, u.web_id AS author_web_id, p.created_at FROM posts p JOIN users u ON u.id = p.author_id
      WHERE ${recent(sql`p`)} AND ${holds('posts', sql`p`)} ORDER BY p.created_at DESC LIMIT ${MOST}
    ), found AS (
      SELECT at_uri AS uri, author_did AS author, created_at FROM bluesky c WHERE ${notCopyOfApPost({ holds })}
      UNION ALL SELECT object_uri, author_web_id, created_at FROM fediverse c WHERE ${notCopyOfAtPost({ holds })}
      UNION ALL SELECT object_uri, author_web_id, created_at FROM here c WHERE ${notCopyOfAtPost({ holds })}
    )
    SELECT count(DISTINCT uri)::int AS posts, count(DISTINCT author)::int AS people,
      count(DISTINCT uri) FILTER (WHERE created_at > now() - interval '24 hours')::int AS today,
      greatest((SELECT count(*) FROM bluesky), (SELECT count(*) FROM fediverse), (SELECT count(*) FROM here)) >= ${MOST} AS more
    FROM found`)
  const row = rows[0] as Record<string, unknown> | undefined
  return { posts: Number(row?.posts ?? 0), people: Number(row?.people ?? 0), today: Number(row?.today ?? 0), more: row?.more === true }
}
