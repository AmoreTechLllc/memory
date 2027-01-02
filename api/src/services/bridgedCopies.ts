/**
 * Bridgy Fed copies a Bluesky account's posts to the fediverse, and a fediverse account's posts to Bluesky. Someone
 * who follows both the account and its copy, or an app that shows everything, would see each post twice. When
 * Memory has the original too, the original is shown and the copy is left out.
 *
 * A copy is only left out on the bridge's own word, so that nobody can pass off their post as someone else's:
 *  - on the fediverse, a copy's address is on bsky.brid.gy and holds the original's at:// address, and its author is
 *    the bridge's actor for that same account;
 *  - on Bluesky, a copy's record names its original (`bridgyOriginalUrl`). Anyone can write that, so the author's
 *    handle must also be the one the bridge gives that original's server (`<user>.<host>.ap.brid.gy`).
 *
 * An account of our own servers is one identity on both networks, and its posts are native to both: neither is a
 * copy. Its server says which two posts are one (`post_pairs`), and the one written first is shown for both.
 */
import { and, eq, or, sql, type SQL } from 'drizzle-orm'
import { db } from '../db/client'
import type { PostTable } from './hashtagMatch'
import { removeDeletedPairs } from './ownPostCopies'
import { postPairs, type unifiedFeedCandidatesView, type unifiedFeedView } from '../db/atBridgeSchema'

export const COPIED_POST = 'https://bsky.brid.gy/convert/ap/'
export const COPIED_ACCOUNT = 'https://bsky.brid.gy/ap/'
const BRIDGED_HANDLE = '.ap.brid.gy'
const DID = /^did:(plc|web):[a-zA-Z0-9._:%-]{1,2000}$/

/** The Bluesky account that a fediverse address stands for, when the address is the bridge's copy of it; else the id as given. */
export function originalAccountId(id: string): string {
  if (!id.startsWith(COPIED_ACCOUNT)) return id
  try {
    const did = decodeURIComponent(id.slice(COPIED_ACCOUNT.length))
    return DID.test(did) ? did : id
  } catch {
    return id
  }
}

const BLUESKY_PROFILE = 'https://bsky.app/profile/'

/**
 * The DID or handle in the address of a Bluesky profile page; else null. The Pod names an account that is only on
 * Bluesky by that page where it needs a web address (whoever followed or liked). The page is no fediverse actor.
 */
export function blueskyPageAccount(id: string): string | null {
  if (!id.startsWith(BLUESKY_PROFILE)) return null
  try {
    const account = decodeURIComponent(id.slice(BLUESKY_PROFILE.length))
    return DID.test(account) || /^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+$/.test(account) ? account : null
  } catch {
    return null
  }
}

/** Followed accounts, and the originals of those followed through their copy, whose posts then show in the copies' place. */
export const withOriginalAccounts = (ids: Iterable<string>): Set<string> =>
  new Set([...ids].flatMap(id => [id, originalAccountId(id)]))

/** Hidden accounts (lower case), each Bluesky account with its fediverse copy and the other way round: hiding one hides both. */
export const withCopiesOf = (keys: Iterable<string>): Set<string> =>
  new Set([...keys].flatMap(key => DID.test(key) ? [key, `${COPIED_ACCOUNT}${key}`] : [key, originalAccountId(key)]))

export const textArray = (values: readonly string[]) => sql`ARRAY[${sql.join(values.map(value => sql`${value}`), sql`, `)}]::text[]`

/** The original's at:// address, from the address of its fediverse copy. */
const copiedAtUri = (objectUri: SQL) => sql`substr(${objectUri}, ${sql.raw(String(COPIED_POST.length + 1))})`

/** The author's handle is the one the bridge gives accounts of this server. */
export const handleFromServer = (handle: SQL, domain: SQL) =>
  sql`right(lower(${handle}), length(${domain}) + ${sql.raw(String(BRIDGED_HANDLE.length + 1))}) = '.' || lower(${domain}) || ${sql.raw(`'${BRIDGED_HANDLE}'`)}`

/**
 * The Bluesky records that say they were copied from one of these addresses, with their author's `handle`; whoever wrote
 * them may say so, see handleFromServer.
 * OFFSET 0 has Postgres find them by their address first, and the handle is asked for one record at a time. Left to itself
 * Postgres may read every record in the order that the query around this asks for, or join every account anew for each
 * post: minutes instead of a millisecond, changing from one day to the next.
 */
export const recordsCopiedFrom = (addresses: SQL) => sql`(
      SELECT r.at_uri, (SELECT ai.handle FROM at_identities ai WHERE ai.did = r.author_did) AS handle FROM at_records r
      WHERE r.is_active AND r.record->>'bridgyOriginalUrl' IS NOT NULL AND r.record->>'bridgyOriginalUrl' = ANY(ARRAY[${addresses}]::text[])
      OFFSET 0
    )`

const isBridgedHandle = (handle: SQL) => sql`lower(${handle}) LIKE ${sql.raw(`'%${BRIDGED_HANDLE}'`)}`

interface FeedReach {
  /** The feed holds these accounts' posts only: a copy stays when its original's account isn't one of them. */
  authorIds?: readonly string[]
  /** Or, with or without those, the posts these communities passed on to their members. */
  communities?: readonly string[]
  /** The feed holds a hashtag's posts only: a copy stays when its original, a row of this table, isn't one of them. */
  holds?: (table: PostTable, alias: SQL) => SQL
  /** The feed holds what fits either of the two, not only what fits both. */
  either?: boolean
}

/** A post, no comment, that one of these communities passed on to its members. */
export const passedOnBy = (communities: readonly string[], post: SQL, table: PostTable): SQL => sql`(${post}.reply_parent_uri IS NULL AND ${post}.${sql.raw(table === 'at_posts' ? 'at_uri' : 'object_uri')} IN (
  SELECT s.record #>> '{object,canonicalObjectId}' FROM at_records s
  WHERE s.author_did = ANY(${textArray(communities)}) AND s.collection = 'canonical.share' AND s.is_active = true))`

const inReach = ({ authorIds, communities, holds, either }: FeedReach, author: SQL, table: PostTable): SQL => {
  const people = [
    ...(authorIds?.length ? [sql`${author} = ANY(${textArray(authorIds)})`] : []),
    ...(communities?.length ? [passedOnBy(communities, sql`o`, table)] : []),
  ]
  const parts = [
    ...(people.length ? [sql`(${sql.join(people, sql` OR `)})`] : []),
    ...(holds ? [holds(table, sql`o`)] : []),
  ]
  return parts.length ? sql`(${sql.join(parts, either ? sql` OR ` : sql` AND `)})` : sql`true`
}

/**
 * For feed rows `c` from `ap_remote_posts`: not the copy of a Bluesky post that the same feed holds. Meant for rows
 * already picked and limited, since it looks up each one; the original is as recent, so the feed holds it instead.
 */
export const notCopyOfAtPost = (reach: FeedReach): SQL => sql`(NOT (
  c.object_uri LIKE ${sql.raw(`'${COPIED_POST}at://%'`)}
  AND EXISTS (
    SELECT 1 FROM at_posts o
    WHERE o.at_uri = ${copiedAtUri(sql`c.object_uri`)}
      AND o.is_public = true
      AND c.author_web_id = ${sql.raw(`'${COPIED_ACCOUNT}'`)} || o.author_did
      AND ${inReach(reach, sql`o.author_did`, 'at_posts')}
  )
) AND NOT EXISTS (
  SELECT 1 FROM post_pairs pp JOIN at_posts o ON o.at_uri = pp.first_uri
  WHERE pp.second_uri = c.object_uri
    AND o.is_public = true
    AND ${inReach(reach, sql`o.author_did`, 'at_posts')}
))`

/** The same for feed rows `c` from `at_posts`, whose `author_name` is the author's handle: not the copy of a fediverse post. */
export const notCopyOfApPost = (reach: FeedReach): SQL => sql`(NOT (
  ${isBridgedHandle(sql`c.author_name`)}
  AND EXISTS (
    SELECT 1 FROM at_records r
    WHERE r.at_uri = c.at_uri AND (
      EXISTS (
        SELECT 1 FROM ap_remote_posts o
        WHERE (o.object_uri = r.record->>'bridgyOriginalUrl' OR o.canonical_url = r.record->>'bridgyOriginalUrl')
          AND o.is_public = true
          AND ${handleFromServer(sql`c.author_name`, sql`o.author_domain`)}
          AND ${inReach(reach, sql`o.author_web_id`, 'ap_remote_posts')}
      )
      OR EXISTS (
        SELECT 1 FROM posts o JOIN users ou ON ou.id = o.author_id
        WHERE o.object_uri = r.record->>'bridgyOriginalUrl'
          AND o.is_public = true
          AND ${handleFromServer(sql`c.author_name`, sql`split_part(ou.web_id, '/', 3)`)}
          AND ${inReach(reach, sql`ou.web_id`, 'posts')}
      )
    )
  )
) AND NOT EXISTS (
  SELECT 1 FROM post_pairs pp
  WHERE pp.second_uri = c.at_uri AND (
    EXISTS (
      SELECT 1 FROM ap_remote_posts o
      WHERE o.object_uri = pp.first_uri AND o.is_public = true
        AND ${inReach(reach, sql`o.author_web_id`, 'ap_remote_posts')}
    )
    OR EXISTS (
      SELECT 1 FROM posts o JOIN users ou ON ou.id = o.author_id
      WHERE o.object_uri = pp.first_uri AND o.is_public = true
        AND ${inReach(reach, sql`ou.web_id`, 'posts')}
    )
  )
))`

/**
 * For rows read straight from a feed view: not a post of Memory's own that also came back over ActivityPub. The two
 * have the same address, and Memory's own row is the one its author can edit and delete.
 */
export const notEchoOfOwnPost = (view: typeof unifiedFeedView | typeof unifiedFeedCandidatesView): SQL => sql`(
  ${view.authorId} IS NOT NULL OR ${view.objectUri} IS NULL
  OR NOT EXISTS (SELECT 1 FROM posts own WHERE own.object_uri = ${view.objectUri} AND own.is_public = true)
)`

/** The originals Memory has of the copies among these posts, by the copy's address; of a pair, the one written first. */
export async function originalsOfCopies(uris: readonly string[]): Promise<Map<string, string>> {
  const originals = new Map<string, string>()
  const onFediverse = uris.filter(uri => uri.startsWith(`${COPIED_POST}at://`))
  const onBluesky = uris.filter(uri => uri.startsWith('at://'))
  const reads: SQL[] = []
  if (uris.length) {
    reads.push(sql`
      SELECT pp.second_uri AS copy, pp.first_uri AS original
      FROM post_pairs pp
      WHERE pp.second_uri = ANY(${textArray(uris)}) AND (
        EXISTS (SELECT 1 FROM at_posts o WHERE o.at_uri = pp.first_uri AND o.is_public = true)
        OR EXISTS (SELECT 1 FROM ap_remote_posts o WHERE o.object_uri = pp.first_uri AND o.is_public = true)
        OR EXISTS (SELECT 1 FROM posts o WHERE o.object_uri = pp.first_uri AND o.is_public = true)
      )`)
  }
  if (onFediverse.length) {
    reads.push(sql`
      SELECT c.uri AS copy, o.at_uri AS original
      FROM unnest(${textArray(onFediverse)}) AS c(uri)
      JOIN at_posts o ON o.at_uri = ${copiedAtUri(sql`c.uri`)} AND o.is_public = true`)
  }
  if (onBluesky.length) {
    const copies = sql`
      SELECT r.at_uri AS copy, r.record->>'bridgyOriginalUrl' AS url, ai.handle
      FROM at_records r JOIN at_identities ai ON ai.did = r.author_did
      WHERE r.at_uri = ANY(${textArray(onBluesky)}) AND ${isBridgedHandle(sql`ai.handle`)}`
    reads.push(sql`
      SELECT c.copy, o.object_uri AS original
      FROM (${copies}) c JOIN ap_remote_posts o ON o.object_uri = c.url OR o.canonical_url = c.url
      WHERE o.is_public = true AND ${handleFromServer(sql`c.handle`, sql`o.author_domain`)}`)
    reads.push(sql`
      SELECT c.copy, o.object_uri AS original
      FROM (${copies}) c JOIN posts o ON o.object_uri = c.url JOIN users ou ON ou.id = o.author_id
      WHERE o.is_public = true AND ${handleFromServer(sql`c.handle`, sql`split_part(ou.web_id, '/', 3)`)}`)
  }
  for (const { rows } of await Promise.all(reads.map(read => db.execute(read)))) {
    for (const row of rows as Array<{ copy: string, original: string }>) originals.set(row.copy, row.original)
  }
  return originals
}

/** Where fediverse posts, among these, are on ATProto too: the other of a pair, the original of a copy or the copy of an original. Only posts that are there now, for everyone. */
export async function atprotoAddresses(uris: readonly string[]): Promise<Map<string, string>> {
  if (!uris.length) return new Map()
  const asked = textArray(uris)
  const { rows } = await db.execute(sql`
    SELECT DISTINCT ON (f.uri) f.uri, f.at_uri FROM (
      SELECT first_uri::text AS uri, second_uri::text AS at_uri, 1 AS rank FROM post_pairs WHERE first_uri = ANY(${asked})
      UNION ALL SELECT second_uri::text, first_uri::text, 1 FROM post_pairs WHERE second_uri = ANY(${asked})
      UNION ALL SELECT c.uri, ${copiedAtUri(sql`c.uri`)}, 2 FROM unnest(${asked}) AS c(uri) WHERE starts_with(c.uri, ${`${COPIED_POST}at://`})
      UNION ALL
      SELECT o.uri, r.at_uri::text, 3 FROM (
        SELECT object_uri::text AS uri, canonical_url::text AS url, author_domain::text AS domain FROM ap_remote_posts WHERE object_uri = ANY(${asked})
        UNION ALL SELECT p.object_uri::text, NULL, split_part(u.web_id, '/', 3) FROM posts p JOIN users u ON u.id = p.author_id WHERE p.object_uri = ANY(${asked})
      ) o
      CROSS JOIN LATERAL ${recordsCopiedFrom(sql`o.uri, o.url`)} r
      WHERE ${handleFromServer(sql`r.handle`, sql`o.domain`)}
    ) f
    JOIN at_posts a ON a.at_uri = f.at_uri AND a.is_public = true
    ORDER BY f.uri, f.rank, f.at_uri`)
  return new Map((rows as { uri: string, at_uri: string }[]).map(({ uri, at_uri }) => [uri, at_uri]))
}

export interface PostPair {
  /** The address of the post where it was written. */
  first: string
  /** The address of the same post on the other network. */
  second: string
}

/** Whether the two are one ATProto post and one ActivityPub id, which a pair always is. */
export function isPostPair({ first, second }: PostPair): boolean {
  const onAtproto = (uri: string) => /^at:\/\/did:[^/\s]+\/app\.bsky\.feed\.post\/[^/\s]+$/.test(uri)
  const onFediverse = (uri: string) => /^https?:\/\/[^/\s]+\/\S+$/.test(uri)
  // Addresses are ASCII, and longer ones don't fit the index.
  if (![first, second].every(uri => uri.length <= 2048 && /^[\x21-\x7e]+$/.test(uri))) return false
  return (onAtproto(first) && onFediverse(second)) || (onFediverse(first) && onAtproto(second))
}

/** Keeps which posts are one and the same, as the accounts' own server says. Saying it again does no harm. */
export async function savePostPairs(pairs: readonly PostPair[]): Promise<void> {
  const bySecond = new Map(pairs.map(({ first, second }) => [second, first]))
  if (!bySecond.size) return
  await db.transaction(async tx => {
    // The other way round would hide both.
    await tx.delete(postPairs).where(or(...[...bySecond].map(([second, first]) =>
      and(eq(postPairs.secondUri, first), eq(postPairs.firstUri, second)))))
    await tx.insert(postPairs)
      .values([...bySecond].map(([secondUri, firstUri]) => ({ secondUri, firstUri })))
      .onConflictDoUpdate({ target: postPairs.secondUri, set: { firstUri: sql`excluded.first_uri` } })
  })
  // One of the two may have been deleted before Memory knew of the other.
  await removeDeletedPairs([...bySecond.keys()])
}
