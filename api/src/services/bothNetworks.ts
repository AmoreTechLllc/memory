/**
 * One count for a post, from every network it is on.
 *
 * What Bluesky's AppView counts and what the fediverse counts are added up, and a person who reacted on both counts
 * once. Those are the accounts of our own servers, one identity on both networks whose like goes out on each, and whoever
 * has Bridgy Fed carry their reactions over, with the account the bridge keeps for them on the other network.
 *
 *  - Written on a Pod here, or by such an account in a Bluesky app: Bluesky's count, and the reactions by accounts of
 *    other servers, which the Pod tells apart.
 *  - A fediverse post that Bridgy Fed copied to Bluesky: Bluesky's count, and those that the sidecar found the bridge did
 *    not carry over (BridgedReactions there), less our own accounts. Until it has looked: both counts, less the reactions
 *    Memory knows to be by accounts that are on both.
 *  - Any other Bluesky post: Bluesky's count, and those who reacted off Bluesky as far as Memory knows them, to the post
 *    or to its fediverse copy, less those the bridge has an account for (bridgedPeople). No server states a number for
 *    that copy.
 *
 * The sum is never less than what one network counts.
 */
import { sql, type SQL } from 'drizzle-orm'
import { db } from '../db/client'
import { withBridgedAccount } from './bridgedPeople'
import { COPIED_ACCOUNT, COPIED_POST, handleFromServer, originalsOfCopies, textArray } from './bridgedCopies'

/** A post's counts as another server states them; one it does not state is missing or null. */
export interface StatedCounts { like?: number | null, repost?: number | null, reply?: number | null, quote?: number | null }

export interface Reading extends StatedCounts { uri: string, readAt: Date | null }

/** What is known of a post on each network. */
export interface PostReadings {
  /** As its Pod or fediverse server says. */
  fediverse?: Reading
  /** As the AppView says, of the post or its copy there. */
  bluesky?: Reading
  /** Reactions that Bluesky's count can't hold. */
  outside?: StatedCounts
  /** Reactions that both counts hold. */
  both?: StatedCounts
}

const KINDS = ['like', 'repost', 'reply'] as const

/** The counts to show; see above. Exported for tests. */
export function combinedCounts({ fediverse, bluesky, outside, both }: PostReadings): StatedCounts {
  const total = (kind: typeof KINDS[number]): number | null | undefined => {
    const [there, here] = [bluesky?.[kind], fediverse?.[kind]]
    if (there == null) return here
    // Old stored readings may have retained an outside subset from a newer or
    // older observation. An impossible subset is not evidence of extra reactions.
    const extra = outside?.[kind]
    if (here != null && extra != null && extra > here) return Math.max(here, there)
    // Of a copy by the bridge, `outside` says nothing of a kind that could not be read.
    if (here == null || (outside && (outside[kind] != null || !both))) return Math.max(here ?? 0, there + (outside?.[kind] ?? 0))
    return Math.max(here, there, here + there - (both?.[kind] ?? 0))
  }
  return { like: total('like'), repost: total('repost'), reply: total('reply'), ...(bluesky ? { quote: bluesky.quote } : {}) }
}

type Row = Record<string, unknown>
const rowsOf = async (query: SQL) => (await db.execute(query)).rows as Row[]
const number = (value: unknown) => (value == null ? null : Number(value))

const READING = (table: string) => sql.raw(`${table}.origin_like_count, ${table}.origin_repost_count, ${table}.origin_reply_count, ${table}.origin_counts_at`)
const OUTSIDE = (table: string) => sql.raw(`${table}.origin_outside_like_count AS outside_like, ${table}.origin_outside_repost_count AS outside_repost, ${table}.origin_outside_reply_count AS outside_reply`)
const COPY = sql`c.at_uri AS copy_uri, c.origin_like_count AS copy_like, c.origin_repost_count AS copy_repost, c.origin_reply_count AS copy_reply,
  c.origin_quote_count AS copy_quote, c.origin_counts_at AS copy_at`

function readingOf(row: Row, uri: string): Reading {
  return {
    uri, like: number(row.origin_like_count), repost: number(row.origin_repost_count), reply: number(row.origin_reply_count),
    ...('origin_quote_count' in row ? { quote: number(row.origin_quote_count) } : {}),
    readAt: row.origin_counts_at ? new Date(row.origin_counts_at as string) : null,
  }
}
const outsideOf = (row: Row): StatedCounts => ({ like: number(row.outside_like), repost: number(row.outside_repost), reply: number(row.outside_reply) })
const copyOf = (row: Row): Reading | undefined => (row.copy_uri ? {
  uri: String(row.copy_uri), like: number(row.copy_like), repost: number(row.copy_repost), reply: number(row.copy_reply), quote: number(row.copy_quote),
  readAt: row.copy_at ? new Date(row.copy_at as string) : null,
} : undefined)

/** Posts written in Memory. Only the author's own Bluesky account can hold the same post: a pair alone proves nothing. */
const readOwn = (uris: string[]) => rowsOf(sql`
  SELECT p.object_uri AS uri, ${READING('p')}, ${OUTSIDE('p')}, ${COPY}
  FROM posts p JOIN users u ON u.id = p.author_id
  LEFT JOIN post_pairs pp ON pp.first_uri = p.object_uri AND starts_with(pp.second_uri, 'at://' || u.atproto_did || '/')
  LEFT JOIN at_posts c ON c.at_uri = pp.second_uri AND c.is_public
  WHERE p.object_uri = ANY(${textArray(uris)})`)

/** Other fediverse posts, with the Bluesky copy their own server names (`paired`) or Bridgy Fed made. */
const readRemote = (uris: string[]) => rowsOf(sql`
  SELECT p.object_uri AS uri, ${READING('p')}, ${OUTSIDE('p')}, pp.second_uri IS NOT NULL AS paired, ${COPY}
  FROM ap_remote_posts p
  LEFT JOIN post_pairs pp ON pp.first_uri = p.object_uri
  LEFT JOIN LATERAL (
    SELECT r.at_uri FROM at_records r JOIN at_identities ai ON ai.did = r.author_did
    WHERE pp.second_uri IS NULL AND r.is_active AND r.record->>'bridgyOriginalUrl' IS NOT NULL
      AND r.record->>'bridgyOriginalUrl' = ANY(ARRAY[p.object_uri, p.canonical_url]::text[])
      AND ${handleFromServer(sql`ai.handle`, sql`p.author_domain`)}
    ORDER BY r.at_uri LIMIT 1
  ) bridged ON true
  LEFT JOIN at_posts c ON c.at_uri = COALESCE(pp.second_uri, bridged.at_uri) AND c.is_public
  WHERE p.object_uri = ANY(${textArray(uris)}) AND p.deleted_at IS NULL`)

/** Bluesky posts, with the same post on a Pod when an account of ours wrote it in a Bluesky app. */
const readBluesky = (uris: string[]) => rowsOf(sql`
  SELECT p.at_uri AS uri, ${READING('p')}, p.origin_quote_count, pp.second_uri AS pod_uri,
    COALESCE(own.origin_like_count, apr.origin_like_count) AS pod_like, COALESCE(own.origin_repost_count, apr.origin_repost_count) AS pod_repost,
    COALESCE(own.origin_reply_count, apr.origin_reply_count) AS pod_reply, COALESCE(own.origin_counts_at, apr.origin_counts_at) AS pod_at,
    COALESCE(own.origin_outside_like_count, apr.origin_outside_like_count) AS outside_like,
    COALESCE(own.origin_outside_repost_count, apr.origin_outside_repost_count) AS outside_repost,
    COALESCE(own.origin_outside_reply_count, apr.origin_outside_reply_count) AS outside_reply
  FROM at_posts p
  LEFT JOIN post_pairs pp ON pp.first_uri = p.at_uri
  LEFT JOIN posts own ON own.object_uri = pp.second_uri AND own.is_public
  LEFT JOIN ap_remote_posts apr ON apr.object_uri = pp.second_uri AND apr.is_public AND apr.deleted_at IS NULL
  WHERE p.at_uri = ANY(${textArray(uris)})`)

type Counts = Record<string, number>
/** Reactions by accounts of our own, by Bluesky accounts through the bridge, and by people whose reaction isn't on Bluesky. */
interface Known { ours: Counts, bridged: Counts, off: Counts }

/**
 * What Memory knows of the reactions to each address. A reply is counted by itself, a like or repost by its person. For the
 * `native` ones, `off` leaves out those the bridge has an account for.
 */
async function reactionsKnown(uris: string[], native: ReadonlySet<string>, bridgedAmong: typeof withBridgedAccount): Promise<Map<string, Known>> {
  const known = new Map<string, Known>()
  if (!uris.length) return known
  const list = textArray(uris)
  // A bridged Bluesky account's reaction on the fediverse is the echo of the one it made there: Bluesky has it.
  const rows = await rowsOf(sql`
    WITH reactions AS (
      SELECT r.record #>> '{subject,uri}' AS uri, 'like' AS kind, r.author_did AS person, NULL AS reply FROM at_records r
      WHERE (r.record #>> '{subject,uri}') = ANY(${list}) AND r.is_active AND r.collection = 'canonical.reaction'
        AND r.record->>'_ingestContract' = 'MemoryLike'
      UNION ALL
      SELECT r.record #>> '{object,canonicalObjectId}', 'repost', r.author_did, NULL FROM at_records r
      WHERE (r.record #>> '{object,canonicalObjectId}') = ANY(${list}) AND r.is_active AND r.collection = 'canonical.share'
        -- Rows from before relays' own announcements were left out.
        AND r.source_relay IS DISTINCT FROM r.author_did
      UNION ALL
      SELECT a.reply_parent_uri, 'reply', a.author_web_id, a.object_uri FROM ap_remote_posts a
      WHERE a.reply_parent_uri = ANY(${list}) AND a.is_public AND a.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM posts own WHERE own.object_uri = a.object_uri)
      UNION ALL
      SELECT p.reply_parent_uri, 'reply', u.web_id, p.object_uri FROM posts p JOIN users u ON u.id = p.author_id
      WHERE p.reply_parent_uri = ANY(${list}) AND p.is_public
    ), named AS (
      -- One name per person: a repost made here is under the account's DID, and comes back over ActivityPub under its web address.
      SELECT x.uri, x.kind, x.reply, u.id IS NOT NULL AS here, starts_with(x.person, ${COPIED_ACCOUNT}) AS bridged, COALESCE(u.atproto_did, CASE WHEN starts_with(x.person, ${COPIED_ACCOUNT})
        THEN substr(x.person, ${sql.raw(String(COPIED_ACCOUNT.length + 1))}) ELSE x.person END) AS person
      FROM reactions x LEFT JOIN users u ON u.web_id = x.person
    )
    SELECT uri, kind, count(DISTINCT lower(COALESCE(reply, person)))::int AS count,
      CASE WHEN person NOT LIKE 'did:%' THEN 'off' WHEN bridged THEN 'bridged' ELSE 'ours' END AS side,
      -- Accounts of our own are never asked about elsewhere.
      CASE WHEN person NOT LIKE 'did:%' AND NOT here THEN lower(person) END AS outsider
    FROM named GROUP BY 1, 2, 4, 5`)
  // Their reaction to a post that is on both networks through the bridge is on Bluesky as well.
  const carried = bridgedAmong(rows.flatMap(row => (row.outsider && native.has(String(row.uri)) ? [String(row.outsider)] : [])))
  for (const row of rows) {
    if (row.outsider && native.has(String(row.uri)) && carried.has(String(row.outsider))) continue
    const entry = known.get(String(row.uri)) ?? { ours: {}, bridged: {}, off: {} }
    const counts = entry[row.side as keyof Known]
    counts[String(row.kind)] = (counts[String(row.kind)] ?? 0) + Number(row.count)
    known.set(String(row.uri), entry)
  }
  return known
}

const sum = (a: Counts = {}, b: Counts = {}): StatedCounts => Object.fromEntries(KINDS.map(kind => [kind, (a[kind] ?? 0) + (b[kind] ?? 0)]))
/** What the sidecar found only on the fediverse still has our own accounts in it, whose reactions went out on both. */
const lessOurs = (outside: StatedCounts, ours: Counts = {}): StatedCounts =>
  Object.fromEntries(KINDS.map(kind => [kind, outside[kind] == null ? null : Math.max(0, outside[kind] - (ours[kind] ?? 0))]))

/** What Memory knows of these posts, by the address they are shown under; those it doesn't have are missing. */
export async function readPostReadings({ own, remote, bluesky }: { own: string[], remote: string[], bluesky: string[] }, bridgedAmong = withBridgedAccount): Promise<Map<string, PostReadings>> {
  // A post shown under the address of its copy, as to someone who follows only that account, has the counts of its original.
  const copies = [...remote, ...bluesky]
  const originals = [...(copies.length ? await originalsOfCopies(copies) : [])]
  const onFediverse = originals.flatMap(([, original]) => (original.startsWith('https://') ? [original] : []))
  const onBluesky = originals.flatMap(([, original]) => (original.startsWith('at://') ? [original] : []))
  const all = (uris: string[], more: string[]) => [...new Set([...uris, ...more])]
  const [ownRows, remoteRows, blueskyRows] = await Promise.all([
    all(own, onFediverse).length ? readOwn(all(own, onFediverse)) : [],
    all(remote, onFediverse).length ? readRemote(all(remote, onFediverse)) : [],
    all(bluesky, onBluesky).length ? readBluesky(all(bluesky, onBluesky)) : [],
  ])
  // The bridge's own address says what its copy is of. Any other two are one post only when the original's reading says so.
  const originalOf = new Map(originals.filter(([copy, original]) => (original.startsWith('at://')
    ? blueskyRows.some(row => row.uri === original && (copy.startsWith(COPIED_POST) || row.pod_uri === copy))
    : [...ownRows, ...remoteRows].some(row => row.uri === original && row.copy_uri === copy))))
  const bridged = remoteRows.filter(row => row.copy_uri && !row.paired).map(row => String(row.uri))
  const native = blueskyRows.filter(row => !row.pod_uri && !originalOf.has(String(row.uri))).flatMap(row => [String(row.uri), COPIED_POST + String(row.uri)])
  const known = await reactionsKnown([...bridged, ...native], new Set(native), bridgedAmong)

  const readings = new Map<string, PostReadings>()
  for (const row of [...ownRows, ...remoteRows.map((row): Row => ({ paired: false, ...row }))]) {
    const uri = String(row.uri)
    const copy = copyOf(row)
    // A row without its copy never takes the place of one with it.
    if (!copy && readings.get(uri)?.bluesky) continue
    const { ours, bridged: carried } = known.get(uri) ?? {}
    readings.set(uri, {
      fediverse: readingOf(row, uri),
      ...(copy ? {
        bluesky: copy,
        ...(row.paired === false ? { both: sum(ours, carried), outside: lessOurs(outsideOf(row), ours) } : { outside: outsideOf(row) }),
      } : {}),
    })
  }
  for (const row of blueskyRows) {
    const uri = String(row.uri)
    readings.set(uri, {
      bluesky: readingOf(row, uri),
      ...(row.pod_uri ? {
        fediverse: { uri: String(row.pod_uri), like: number(row.pod_like), repost: number(row.pod_repost), reply: number(row.pod_reply), readAt: row.pod_at ? new Date(row.pod_at as string) : null },
        outside: outsideOf(row),
      } : { outside: sum(known.get(uri)?.off, known.get(COPIED_POST + uri)?.off) }),
    })
  }
  for (const [copy, original] of originalOf) readings.set(copy, readings.get(original)!)
  return readings
}
