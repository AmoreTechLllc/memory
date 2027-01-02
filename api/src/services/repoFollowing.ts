/**
 * Whom an account follows on Bluesky's network, read from its own repository, the origin of its follow records,
 * whichever app made them. Memory's at_records table only has what an ingest showed it, and an account's own
 * follow records may never come that way, so it is only used while the repository can't be read.
 *
 * A follow or unfollow made here counts at once (noteFollow, noteUnfollow), also when a read that began before it
 * ends after it.
 */
import { and, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { atRecords } from '../db/atBridgeSchema'
import { publicJson, resolvePds, type JsonFetch } from './AtprotoRepoReader'
import { parseAtRecordUri } from './atprotoRecords'

const COLLECTION = 'app.bsky.graph.follow'
const PAGE = 100
const MAX_FOLLOWS = 5_000
const CACHE_TTL_MS = 60_000
const FAILURE_TTL_MS = 15_000
const CHANGE_TTL_MS = 10 * 60_000
const MAX_CACHED_ACCOUNTS = 2_000
// A feed or profile waits this long at most for a first read; the read goes on and fills the cache.
const FIRST_READ_WAIT_MS = 2_500

/** Followed DID → the record keys of the follow records (more than one when an app wrote it twice). */
export type RepoFollows = Map<string, string[]>

type Entry = {
  expiresAt: number
  /** The last read failed: what is kept is older, or nothing. */
  failed: boolean
  follows: RepoFollows | null
  reading: Promise<RepoFollows | null> | null
  /** What was followed (its record key) or unfollowed (null) here lately, by DID. */
  changes: Map<string, { rkey: string | null, at: number }>
}
const cache = new Map<string, Entry>()
/** Lists that ended at the cap, with more in the repository. */
const cutOff = new WeakSet<RepoFollows>()
export const repoFollowsCutOff = (follows: RepoFollows) => cutOff.has(follows)

export interface FollowSources {
  read(did: string): Promise<RepoFollows>
  stored(did: string): Promise<RepoFollows>
}

function add(follows: RepoFollows, uri: unknown, did: string, record: unknown) {
  const parsed = parseAtRecordUri(uri)
  const subject = (record as { subject?: unknown } | null)?.subject
  if (!parsed || parsed.did !== did || parsed.collection !== COLLECTION || typeof subject !== 'string' || !subject.startsWith('did:')) return
  const keys = follows.get(subject)
  if (keys) keys.push(parsed.rkey)
  else follows.set(subject, [parsed.rkey])
}

/** Every follow record in the account's repository (com.atproto.repo.listRecords, public), up to the cap. */
export async function readRepoFollows(did: string, fetchJson: JsonFetch = publicJson, cachedDoc?: (did: string) => Promise<unknown>): Promise<RepoFollows> {
  const pds = await resolvePds(did, fetchJson, cachedDoc)
  const follows: RepoFollows = new Map()
  const seen = new Set<string>()
  let cursor: string | null = null
  for (let read = 0; read < MAX_FOLLOWS; read += PAGE) {
    const params: URLSearchParams = new URLSearchParams({ repo: did, collection: COLLECTION, limit: String(PAGE) })
    if (cursor) params.set('cursor', cursor)
    const page = await fetchJson(`${pds}/xrpc/com.atproto.repo.listRecords?${params}`) as { records?: unknown, cursor?: unknown }
    if (!Array.isArray(page?.records)) throw new Error('the PDS did not list the follow records')
    for (const record of page.records) add(follows, record?.uri, did, record?.value)
    cursor = typeof page.cursor === 'string' && page.cursor && page.records.length && !seen.has(page.cursor) ? page.cursor : null
    if (!cursor) break
    seen.add(cursor)
  }
  if (cursor) cutOff.add(follows)
  return follows
}

async function storedFollows(did: string): Promise<RepoFollows> {
  const rows = await db
    .select({ atUri: atRecords.atUri, record: atRecords.record })
    .from(atRecords)
    .where(and(eq(atRecords.isActive, true), eq(atRecords.authorDid, did), eq(atRecords.collection, COLLECTION)))
    .limit(MAX_FOLLOWS)
  const follows: RepoFollows = new Map()
  for (const row of rows) add(follows, row.atUri, did, row.record)
  return follows
}

const SOURCES: FollowSources = { read: readRepoFollows, stored: storedFollows }

function entryFor(did: string): Entry {
  let entry = cache.get(did)
  if (!entry) {
    if (cache.size >= MAX_CACHED_ACCOUNTS) cache.delete(cache.keys().next().value as string)
    entry = { expiresAt: 0, failed: false, follows: null, reading: null, changes: new Map() }
    cache.set(did, entry)
  }
  return entry
}

function startRead(did: string, entry: Entry, sources: FollowSources): Promise<RepoFollows | null> {
  if (entry.reading) return entry.reading
  const started = Date.now()
  entry.reading = sources.read(did)
    .then((follows) => {
      // The repository already had what was changed before this read began.
      for (const [subject, change] of entry.changes) if (change.at < started) entry.changes.delete(subject)
      entry.follows = follows
      entry.failed = false
      entry.expiresAt = Date.now() + CACHE_TTL_MS
      return follows
    })
    .catch((error) => {
      console.warn('[repoFollowing] Could not read the account\'s follow records:', error instanceof Error ? error.message : error)
      entry.expiresAt = Date.now() + FAILURE_TTL_MS
      entry.failed = true
      return entry.follows
    })
    .finally(() => { entry.reading = null })
  return entry.reading
}

/**
 * The account's Bluesky follows. Those read before are served at once while a fresh read runs behind them; `fresh`
 * waits for that read to end (for changing a follow).
 */
export async function repoFollows(did: string, options: { fresh?: boolean } = {}, sources: FollowSources = SOURCES): Promise<RepoFollows> {
  const entry = entryFor(did)
  let follows = entry.follows
  if (options.fresh) {
    follows = await startRead(did, entry, sources)
  } else if (entry.expiresAt <= Date.now()) {
    const reading = startRead(did, entry, sources)
    follows ??= await Promise.race([reading, Bun.sleep(FIRST_READ_WAIT_MS).then(() => null)])
  }
  const answer = new Map(follows ?? await sources.stored(did))
  for (const [subject, change] of entry.changes) {
    if (Date.now() - change.at > CHANGE_TTL_MS) entry.changes.delete(subject)
    else if (change.rkey === null) answer.delete(subject)
    else answer.set(subject, [...new Set([...answer.get(subject) ?? [], change.rkey])])
  }
  return answer
}

/** Freshly read follows. `complete` is false when the repository couldn't be read now, or has more than the cap. */
export async function allRepoFollows(did: string, sources: FollowSources = SOURCES): Promise<{ follows: RepoFollows, complete: boolean }> {
  const follows = await repoFollows(did, { fresh: true }, sources)
  const entry = entryFor(did)
  return { follows, complete: !entry.failed && !!entry.follows && !cutOff.has(entry.follows) }
}

/** A follow record was written here. */
export function noteFollow(did: string, subject: string, rkey: string) {
  entryFor(did).changes.set(subject, { rkey, at: Date.now() })
}

/** Every follow record of the subject was deleted here. */
export function noteUnfollow(did: string, subject: string) {
  entryFor(did).changes.set(subject, { rkey: null, at: Date.now() })
}

export function forgetRepoFollows() {
  cache.clear()
}
