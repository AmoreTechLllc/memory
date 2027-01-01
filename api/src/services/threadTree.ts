/**
 * Which posts make up a conversation.
 *
 * A reply names the post it answers. An ActivityPub reply names nothing else, so the first post of its thread
 * (`reply_root_uri`) is worked out here, as soon as the posts between them are known, whatever order they came in.
 *
 * A post can be on both networks, with one conversation under it on each: a post of our own accounts (`post_pairs`), and one
 * that Bridgy Fed copied. Opened at either address, both are read. An answer that is itself on both is listed once.
 *
 * So is a post that its author brought along when they moved here (`moved_posts`): what others answered is still with the
 * one on the old server, and is shown with the one here. Where both are known, the one here stands for both.
 */
import { sql, type SQL } from 'drizzle-orm'
import { db } from '../db/client'
import { COPIED_POST, handleFromServer, originalsOfCopies, textArray } from './bridgedCopies'

/** More answers than this are not walked through: the thread is then read by its first post's address alone. */
const MOST_ANSWERS = 3000
const DEEPEST = 100

const rowsOf = async (query: SQL) => (await db.execute(query)).rows as Record<string, unknown>[]

/** Public posts of the fediverse and of our own Pods, with what they answer. */
function servedPosts(uri?: SQL): SQL {
  const lookup = uri === undefined ? sql`` : sql` AND object_uri = ${uri}`
  // Keep a correlated parent lookup inside each union branch. Without the
  // optimization fence PostgreSQL can pull up the union and hash-join a scan
  // of the whole remote-post relation on every recursive step.
  const fence = uri === undefined ? sql`` : sql`OFFSET 0`
  return sql`(
    SELECT object_uri::text AS uri, reply_parent_uri::text AS parent, reply_root_uri::text AS root FROM ap_remote_posts WHERE is_public${lookup}
    UNION ALL
    SELECT object_uri::text, reply_parent_uri::text, reply_root_uri::text FROM posts WHERE is_public${lookup}
    ${fence}
  )`
}
const SERVED = servedPosts()

/** Resolve the first public root with the original depth and visibility constraints. */
export function conversationRootQuery(uri: string): SQL {
  return sql`
    WITH RECURSIVE up (uri, parent, root, depth) AS (
      SELECT s.uri, s.parent, s.root, 0 FROM ${SERVED} s WHERE s.uri = ${uri}
      UNION
      SELECT s.uri, s.parent, s.root, up.depth + 1 FROM up
      CROSS JOIN LATERAL ${servedPosts(sql`up.parent`)} s
      WHERE up.root IS NULL AND up.depth < ${DEEPEST}
    )
    SELECT COALESCE(root, uri) AS root FROM up WHERE root IS NOT NULL OR parent IS NULL ORDER BY depth LIMIT 1`
}

/**
 * Finds the first post of the thread that the fediverse post at `uri` is in, and notes it with the post and with every
 * answer under it that was waiting for it. Null while a post on the way up is missing.
 */
export async function joinThread(uri: string): Promise<string | null> {
  const [found] = await rowsOf(conversationRootQuery(uri))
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
 * Resolve only distinct parent URIs of public replies still waiting for a
 * root. Keep the existing per-parent indexed public lookup; avoid building
 * a union/hash table of every served post on every sweep step.
 */
export function waitingThreadsStepQuery(): SQL {
  return sql`
    WITH waiting AS MATERIALIZED (
      SELECT id, reply_parent_uri::text AS parent FROM ap_remote_posts
      WHERE reply_root_uri IS NULL AND reply_parent_uri IS NOT NULL AND is_public
        AND reply_parent_uri <> object_uri
    ),
    waiting_parents AS MATERIALIZED (SELECT DISTINCT parent FROM waiting),
    resolved AS MATERIALIZED (
      SELECT p.parent, candidate.root FROM waiting_parents p
      CROSS JOIN LATERAL (
        SELECT min(COALESCE(s.root, s.uri)) AS root
        FROM ${servedPosts(sql`p.parent`)} s
        WHERE s.root IS NOT NULL OR s.parent IS NULL
        -- A URI can occur in both public stores. Agreeing roots are safe;
        -- conflicting roots cannot select an arbitrary winner.
        HAVING count(DISTINCT COALESCE(s.root, s.uri)) = 1
      ) candidate
    )
    UPDATE ap_remote_posts a SET reply_root_uri = r.root
    FROM waiting w JOIN resolved r ON r.parent = w.parent
    WHERE a.id = w.id AND a.reply_parent_uri = w.parent
      AND a.reply_root_uri IS NULL AND a.is_public`
}

/**
 * The same for all posts at once, a step down the threads at a time. Only those whose parent is known are touched, so
 * replies to posts that never come can't hold up the others. Returns how many were joined to a thread.
 */
export async function joinWaitingThreads(): Promise<number> {
  let joined = await moveFromAnswers()
  for (let step = 0; step < DEEPEST; step++) {
    const { rowCount } = await db.execute(waitingThreadsStepQuery())
    if (!rowCount) break
    joined += rowCount
  }
  return joined + await moveFromAnswers()
}

/**
 * A reply written here to a fediverse reply is kept as if that reply were the first post while the posts above it are
 * missing. Once they are known, it moves to the thread's real first post, and so does everything that joined it there.
 */
async function moveFromAnswers(): Promise<number> {
  const moves = await rowsOf(sql`
    SELECT DISTINCT a.object_uri AS answer, a.reply_root_uri AS root FROM posts p JOIN ap_remote_posts a ON a.object_uri = p.reply_root_uri
    WHERE a.is_public AND a.reply_root_uri IS NOT NULL AND a.reply_root_uri <> a.object_uri`)
  let moved = 0
  for (const { answer, root } of moves) {
    for (const table of ['ap_remote_posts', 'posts']) {
      const { rowCount } = await db.execute(sql`UPDATE ${sql.identifier(table)} SET reply_root_uri = ${root} WHERE reply_root_uri = ${answer}`)
      moved += rowCount ?? 0
    }
  }
  return moved
}

/** The addresses of a post, `uri` first: on both networks, and before its author moved here. */
export async function addressesOf(uri: string): Promise<string[]> {
  const here = await onBothNetworks(uri)
  // By any of them: a post brought along can have been opened at its address on the other network.
  const moved = await rowsOf(sql`
    SELECT original_uri AS uri FROM moved_posts WHERE copy_uri = ANY(${textArray(here)})
    UNION SELECT copy_uri FROM moved_posts WHERE original_uri = ANY(${textArray(here)})`)
  const before = await Promise.all(moved.map(row => onBothNetworks(String(row.uri))))
  return [...new Set([...here, ...before.flat()])]
}

/** The addresses of the same post on both networks, `uri` first. */
async function onBothNetworks(uri: string): Promise<string[]> {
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
  /**
   * How many answers Bluesky shows under the first post, by its address there, where its limits leave some out
   * (replyLimits). Bluesky's own count of such a post still holds those.
   */
  allowedOnBluesky?: ReadonlyMap<string, number>
}

/** The conversation under the post at `uri`, whether it is a thread's first post or an answer. */
export async function readThreadTree(uri: string): Promise<ThreadTree> {
  const roots = await addressesOf(uri)
  // Each step looks for answers to a post at its own address, its copy's by the bridge, its pair's, and the one it had
  // before its author moved here. Every address is walked from once, so posts that answer each other in a circle end it too.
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
        UNION ALL SELECT original_uri::text FROM moved_posts WHERE copy_uri = tree.uri
        UNION ALL SELECT copy_uri::text FROM moved_posts WHERE original_uri = tree.uri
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
  const originals = new Map<string, string>()
  // What a copy was made from can be a copy itself, found under another address or not at all.
  for (let step = 0, asked = found; asked.length && step < 3; step++) {
    const next = await originalsOfCopies(asked)
    for (const [copy, original] of next) originals.set(copy, original)
    asked = [...new Set(next.values())].filter(address => !originals.has(address) && !found.includes(address))
  }
  // The author's own posts of before, where the ones they brought along are in the thread too.
  const before = [...new Set([...found, ...originals.values()])]
  if (before.length) {
    const here = new Set([...roots, ...before])
    const moved = await rowsOf(sql`
      SELECT copy_uri::text AS copy, original_uri::text AS original FROM moved_posts
      WHERE original_uri = ANY(${textArray(before)}) ORDER BY copy_uri`)
    for (const { copy, original } of moved as { copy: string, original: string }[]) {
      if (here.has(copy) && !originals.has(original)) originals.set(original, copy)
    }
  }
  for (const copy of originals.keys()) {
    // A copy can have been copied again. Should they name each other, the same one of them stands for all.
    const way = [copy]
    for (let next = originals.get(copy); next && !roots.includes(way.at(-1)!); next = originals.get(next)) {
      if (way.includes(next)) {
        way.push(way.slice(way.indexOf(next)).sort()[0]!)
        break
      }
      way.push(next)
    }
    const original = roots.includes(way.at(-1)!) ? uri : way.at(-1)!
    if (original !== copy && !shownAs.has(copy)) shownAs.set(copy, original)
  }
  // The original of a copy may itself have been found under the copy's address only.
  const answers = [...new Set(found.map(address => shownAs.get(address) ?? address))].filter(address => address !== uri)
  // An answer's other addresses, which others may have answered it at, whether or not Memory has a post there.
  const listed = new Set(answers)
  const other = (address: string, answer: string) => { if (address !== uri && !listed.has(address) && !shownAs.has(address)) shownAs.set(address, answer) }
  if (answers.length) {
    const pairs = await rowsOf(sql`
      SELECT first_uri::text AS a, second_uri::text AS b FROM post_pairs
      WHERE first_uri = ANY(${textArray(answers)}) OR second_uri = ANY(${textArray(answers)})
      UNION ALL SELECT copy_uri::text, original_uri::text FROM moved_posts
      WHERE copy_uri = ANY(${textArray(answers)}) OR original_uri = ANY(${textArray(answers)})`)
    for (const { a, b } of pairs as { a: string, b: string }[]) {
      if (listed.has(a)) other(b, a)
      else other(a, b)
    }
  }
  for (const address of [...answers, ...shownAs.keys()]) if (address.startsWith('at://')) other(`${COPIED_POST}${address}`, shownAs.get(address) ?? address)
  return { roots, answers, shownAs }
}

/** More parts than this of one author's own thread are not named. */
const MOST_PARTS = 100

/**
 * How the author of the opened post goes on: their first answer to it, their first answer to that, and so on, each by the
 * address it is shown under. Null when the thread has too many answers to know.
 */
export async function readContinuation({ roots, answers, shownAs }: ThreadTree): Promise<string[] | null> {
  if (!answers) return null
  if (!answers.length) return []
  const rows = await rowsOf(sql`
    SELECT at_uri::text AS uri, reply_parent_uri::text AS parent, ARRAY[author_did]::text[] AS authors, created_at FROM at_posts
      WHERE at_uri = ANY(${textArray([...roots, ...answers])})
    UNION ALL SELECT object_uri::text, reply_parent_uri::text, ARRAY[author_web_id]::text[], created_at FROM ap_remote_posts
      WHERE object_uri = ANY(${textArray([...roots, ...answers])})
    UNION ALL SELECT p.object_uri::text, p.reply_parent_uri::text, ARRAY[u.web_id, u.atproto_did]::text[], p.created_at FROM posts p JOIN users u ON u.id = p.author_id
      WHERE p.object_uri = ANY(${textArray([...roots, ...answers])})
    ORDER BY created_at`) as { uri: string, parent: string | null, authors: (string | null)[] }[]
  const author = new Set(rows.filter(row => roots.includes(row.uri)).flatMap(row => row.authors))
  const next = new Map<string, string>()
  for (const row of rows) {
    if (!row.parent || roots.includes(row.uri) || !row.authors.some(id => id !== null && author.has(id))) continue
    const parent = shownAs.get(row.parent) ?? row.parent
    if (!next.has(parent)) next.set(parent, row.uri)
  }
  const parts: string[] = []
  for (let part = next.get(roots[0]!); part && !parts.includes(part) && parts.length < MOST_PARTS; part = next.get(part)) parts.push(part)
  return parts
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
