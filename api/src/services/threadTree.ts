/**
 * Which posts make up a conversation.
 *
 * A reply names the post it answers. An ActivityPub reply names nothing else, so the first post of its thread
 * (`reply_root_uri`) is worked out here, as soon as the posts between them are known, whatever order they came in.
 *
 * A post can be on both networks, with one conversation under it on each: a post of our own accounts (`post_pairs`), and one
 * that Bridgy Fed copied. Opened at either address, both are read. An answer that is itself on both is listed once.
 */
import { sql, type SQL } from 'drizzle-orm'
import { db } from '../db/client'
import { COPIED_POST, handleFromServer, originalsOfCopies, textArray } from './bridgedCopies'

/** More answers than this are not walked through: the thread is then read by its first post's address alone. */
const MOST_ANSWERS = 3000
const DEEPEST = 100

const rowsOf = async (query: SQL) => (await db.execute(query)).rows as Record<string, unknown>[]

/** Public posts of the fediverse and of our own Pods, with what they answer. */
const SERVED = sql.raw(`(
  SELECT object_uri::text AS uri, reply_parent_uri::text AS parent, reply_root_uri::text AS root FROM ap_remote_posts WHERE is_public
  UNION ALL
  SELECT object_uri::text, reply_parent_uri::text, reply_root_uri::text FROM posts WHERE is_public
)`)

/**
 * Finds the first post of the thread that the fediverse post at `uri` is in, and notes it with the post and with every
 * answer under it that was waiting for it. Null while a post on the way up is missing.
 */
export async function joinThread(uri: string): Promise<string | null> {
  const [found] = await rowsOf(sql`
    WITH RECURSIVE up (uri, parent, root, depth) AS (
      SELECT s.uri, s.parent, s.root, 0 FROM ${SERVED} s WHERE s.uri = ${uri}
      UNION
      SELECT s.uri, s.parent, s.root, up.depth + 1 FROM up JOIN ${SERVED} s ON s.uri = up.parent
      WHERE up.root IS NULL AND up.depth < ${DEEPEST}
    )
    SELECT COALESCE(root, uri) AS root FROM up WHERE root IS NOT NULL OR parent IS NULL ORDER BY depth LIMIT 1`)
  const root = found?.root as string | undefined
  if (!root) return null
  await db.execute(sql`
    WITH RECURSIVE down (uri, depth) AS (
      SELECT ${uri}::text, 0
      UNION
      SELECT a.object_uri::text, down.depth + 1 FROM down JOIN ap_remote_posts a ON a.reply_parent_uri = down.uri
      WHERE a.reply_root_uri IS NULL AND down.depth < ${DEEPEST}
    )
    UPDATE ap_remote_posts a SET reply_root_uri = ${root} FROM down
    WHERE a.object_uri = down.uri AND a.reply_root_uri IS NULL AND a.reply_parent_uri IS NOT NULL AND a.is_public`)
  return root
}

/**
 * The same for all posts at once, a step down the threads at a time. Only those whose parent is known are touched, so
 * replies to posts that never come can't hold up the others. Returns how many were joined to a thread.
 */
export async function joinWaitingThreads(): Promise<number> {
  let joined = 0
  for (let step = 0; step < DEEPEST; step++) {
    const { rowCount } = await db.execute(sql`
      UPDATE ap_remote_posts a SET reply_root_uri = COALESCE(s.root, s.uri) FROM ${SERVED} s
      WHERE a.reply_root_uri IS NULL AND a.reply_parent_uri IS NOT NULL AND a.is_public
        AND s.uri = a.reply_parent_uri AND s.uri <> a.object_uri AND (s.root IS NOT NULL OR s.parent IS NULL)`)
    if (!rowCount) break
    joined += rowCount
  }
  // A reply written here to a fediverse reply used to be kept as if that reply were the first post.
  const { rowCount } = await db.execute(sql`
    UPDATE posts p SET reply_root_uri = a.reply_root_uri FROM ap_remote_posts a
    WHERE p.reply_root_uri = p.reply_parent_uri AND a.object_uri = p.reply_parent_uri
      AND a.is_public AND a.reply_root_uri IS NOT NULL AND a.reply_root_uri <> p.reply_root_uri`)
  return joined + (rowCount ?? 0)
}

/** The addresses of the same post on both networks, `uri` first. */
export async function addressesOf(uri: string): Promise<string[]> {
  const rows = await rowsOf(sql`
    SELECT second_uri AS uri FROM post_pairs WHERE first_uri = ${uri}
    UNION SELECT first_uri FROM post_pairs WHERE second_uri = ${uri}
    UNION
    SELECT r.at_uri FROM (
      SELECT object_uri, canonical_url, author_domain FROM ap_remote_posts WHERE object_uri = ${uri} AND is_public
      UNION ALL
      SELECT p.object_uri, NULL, split_part(u.web_id, '/', 3) FROM posts p JOIN users u ON u.id = p.author_id WHERE p.object_uri = ${uri} AND p.is_public
    ) o
    JOIN at_records r ON r.is_active AND r.record->>'bridgyOriginalUrl' IS NOT NULL
      AND r.record->>'bridgyOriginalUrl' = ANY(ARRAY[o.object_uri, o.canonical_url]::text[])
    JOIN at_identities ai ON ai.did = r.author_did AND ${handleFromServer(sql`ai.handle`, sql`o.author_domain`)}`)
  const original = (await originalsOfCopies([uri])).get(uri)
  return [...new Set([uri, ...rows.map(row => String(row.uri)), ...(original ? [original] : []),
    ...(uri.startsWith('at://') ? [`${COPIED_POST}${uri}`] : [])])]
}

export interface ThreadTree {
  /** The addresses of the first post. */
  roots: string[]
  /** The public answers, at any depth, each at the one address it is shown under; null when there are too many to walk. */
  answers: string[] | null
  /** Where a post is shown, by its other address. */
  shownAs: Map<string, string>
}

/** The conversation under the post at `uri`, whether it is a thread's first post or an answer. */
export async function readThreadTree(uri: string): Promise<ThreadTree> {
  const roots = await addressesOf(uri)
  // Each step looks for answers to a post at its own address, its copy's by the bridge, and its pair's. Every address is
  // walked from once, so posts that answer each other in a circle end it too.
  const rows = await rowsOf(sql`
    WITH RECURSIVE tree (uri, opened) AS (
      SELECT x.uri, true FROM unnest(${textArray(roots)}) AS x(uri)
      UNION
      SELECT answer.uri, false FROM tree
      CROSS JOIN LATERAL (
        SELECT tree.uri AS uri
        UNION ALL SELECT ${COPIED_POST}::text || tree.uri WHERE starts_with(tree.uri, 'at://')
        UNION ALL SELECT second_uri::text FROM post_pairs WHERE first_uri = tree.uri
        UNION ALL SELECT first_uri::text FROM post_pairs WHERE second_uri = tree.uri
      ) address
      CROSS JOIN LATERAL (
        SELECT at_uri::text AS uri FROM at_posts WHERE reply_parent_uri = address.uri AND is_public
        UNION ALL SELECT object_uri::text FROM posts WHERE reply_parent_uri = address.uri AND is_public
        UNION ALL SELECT object_uri::text FROM ap_remote_posts WHERE reply_parent_uri = address.uri AND is_public
        -- Those whose parent is missing are still known to be in the thread.
        UNION ALL SELECT at_uri::text FROM at_posts WHERE tree.opened AND reply_root_uri = address.uri AND is_public
        UNION ALL SELECT object_uri::text FROM posts WHERE tree.opened AND reply_root_uri = address.uri AND is_public
        UNION ALL SELECT object_uri::text FROM ap_remote_posts WHERE tree.opened AND reply_root_uri = address.uri AND is_public
      ) answer
    )
    SELECT uri FROM tree WHERE NOT opened LIMIT ${MOST_ANSWERS + 1}`)
  const found = [...new Set(rows.map(row => String(row.uri)))].filter(address => !roots.includes(address))
  const shownAs = new Map<string, string>(roots.slice(1).map(address => [address, uri]))
  if (rows.length > MOST_ANSWERS) return { roots, answers: null, shownAs }
  if (found.length) for (const [copy, original] of await originalsOfCopies(found)) if (!shownAs.has(original)) shownAs.set(copy, original)
  // The original of a copy may itself have been found under the copy's address only.
  const answers = [...new Set(found.map(address => shownAs.get(address) ?? address))].filter(address => address !== uri)
  return { roots, answers, shownAs }
}

/** The rows as the thread shows them: copies left out, and what they answer named by the address it is shown under. */
export function asShown<T extends { atUri: string | null, objectUri: string | null, replyParentUri: string | null, replyRootUri: string | null }>(
  rows: readonly T[], { shownAs }: Pick<ThreadTree, 'shownAs'>,
): T[] {
  if (!shownAs.size) return [...rows]
  const shown = (uri: string | null) => (uri && shownAs.get(uri)) ?? uri
  return rows
    .filter(row => ![row.atUri, row.objectUri].some(uri => uri && shownAs.has(uri)))
    .map(row => ({ ...row, replyParentUri: shown(row.replyParentUri), replyRootUri: shown(row.replyRootUri) }))
}
