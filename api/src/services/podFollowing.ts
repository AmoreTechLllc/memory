/**
 * Who an account follows, read from its own Pod's `following` collection: the Pod is the source of truth for
 * follows, whichever app or protocol made them (Memory, Paper, the Pod's own pages, an ActivityPub client).
 * A short cache keeps the Following feed from reading the Pod on every page.
 */
import { readAsAccount } from './podRead'
import { readOwnCollectionItemUris } from './podCollections'

const CACHE_TTL_MS = 60_000
const FAILURE_TTL_MS = 15_000
const MAX_CACHED_ACCOUNTS = 2_000
const MAX_FOLLOWING = 5_000
const MAX_PAGES = 50
const REQUEST_TIMEOUT_MS = 10_000
// A feed waits this long at most for a first read of the account's follows; the read goes on and fills the cache.
const FIRST_READ_WAIT_MS = 2_500
// How long a follow or unfollow may take to show in the Pod's collection: the Pod adds a follow only once the other
// server has accepted it. A read begun sooner than this after a change may still hold the follows from before it.
const SETTLE_MS = 10_000
// A read still running after this is abandoned, so a slow Pod can't hold a refresh forever.
const READ_DEADLINE_MS = 30_000

type Entry = {
  /** When the follows below are due for a fresh read. */
  expiresAt: number
  /** The last follows read, served while a fresh read runs. */
  ids: Set<string> | null
  /** The read under way, if any. */
  reading: Promise<Set<string>> | null
  /** When the account last followed or unfollowed someone from here. */
  changedAt: number
  /** Follows (true) and unfollows (false) made from here that a settled read has not confirmed yet, by actor URI. */
  changes: Map<string, { following: boolean; at: number }>
}
const cache = new Map<string, Entry>()

function idOf(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const id = record.id ?? record['@id']
  return typeof id === 'string' ? id : null
}

async function readFollowing(webId: string, token: string, signal: AbortSignal): Promise<Set<string>> {
  const account = { token, webId }
  const actor = await (await readAsAccount(account, webId, {
    accept: 'application/ld+json',
    timeout: REQUEST_TIMEOUT_MS,
    retry: 1,
  })).json() as Record<string, unknown>
  const following = idOf(actor.following) ?? idOf(actor['as:following'])
  if (!following) return new Set()
  signal.throwIfAborted()
  // readOwnCollectionItemUris only reads pages under the account's own WebID, so the token stays on its Pod.
  const uris = await readOwnCollectionItemUris({ webId }, token, following, MAX_FOLLOWING, MAX_PAGES, signal)
  return new Set(uris)
}

function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms)
  })
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer))
}

function entryFor(webId: string): Entry {
  let entry = cache.get(webId)
  if (!entry) {
    if (cache.size >= MAX_CACHED_ACCOUNTS) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    entry = { expiresAt: 0, ids: null, reading: null, changedAt: 0, changes: new Map() }
    cache.set(webId, entry)
  }
  return entry
}

/** The follows read, with the changes made from here that the Pod's collection may not show yet. */
function withChanges(ids: ReadonlySet<string>, { changes }: Entry): Set<string> {
  const followed = new Set(ids)
  for (const [uri, { following }] of changes) {
    if (following) followed.add(uri)
    else followed.delete(uri)
  }
  return followed
}

function startRead(webId: string, token: string, entry: Entry): Promise<Set<string>> {
  if (entry.reading) return entry.reading
  // At the deadline the traversal stops before its next page, and no new read starts until it has stopped,
  // so a slow Pod never has two traversals of the same account running against it.
  const controller = new AbortController()
  const startedAt = Date.now()
  const traversal = readFollowing(webId, token, controller.signal)
  const reading = withDeadline(traversal, READ_DEADLINE_MS)
    .then(ids => {
      if (cache.get(webId) === entry) {
        entry.ids = ids
        // From here on the Pod's own list decides, also about a follow the other server never accepted.
        for (const [uri, { at }] of entry.changes) if (startedAt >= at + SETTLE_MS) entry.changes.delete(uri)
        entry.expiresAt = Date.now() + (startedAt >= entry.changedAt + SETTLE_MS ? CACHE_TTL_MS : SETTLE_MS)
      }
      return ids
    })
    .catch(error => {
      controller.abort()
      console.warn('[podFollowing] Could not read the account\'s following collection:', error instanceof Error ? error.message : error)
      if (cache.get(webId) === entry) entry.expiresAt = Date.now() + FAILURE_TTL_MS
      return entry.ids ?? new Set<string>()
    })
  entry.reading = reading
  // Cleared only once the traversal itself has settled, not when the deadline gave up on it.
  void traversal.catch(() => undefined).finally(() => reading.finally(() => {
    if (entry.reading === reading) entry.reading = null
  }))
  return reading
}

/**
 * The actor URIs the account follows on its Pod. Follows read before are served at once while a fresh read runs
 * behind them; a first read is waited for briefly, so a slow or unreachable Pod never holds up a feed. Empty when
 * nothing has been read yet.
 */
export async function podFollowedActorIds(user: { token?: string | null; getWebId?: (() => string) | undefined }): Promise<Set<string>> {
  const webId = typeof user.getWebId === 'function' ? user.getWebId() : null
  const token = typeof user.token === 'string' ? user.token : null
  if (!webId || !token) return new Set()

  const entry = entryFor(webId)
  // Fresh follows, or a failed read waiting out its pause: no new read now.
  if (entry.expiresAt > Date.now()) return withChanges(entry.ids ?? new Set(), entry)
  const reading = startRead(webId, token, entry)
  if (entry.ids) return withChanges(entry.ids, entry)
  return withChanges(await withDeadline(reading, FIRST_READ_WAIT_MS).catch(() => new Set<string>()), entry)
}

/**
 * Forget an account's cached follows after it follows or unfollows someone. With `change`, that follow or unfollow
 * counts at once: the Pod's collection shows a follow only after the other server has accepted it, and a feed read
 * in between would leave the person out until the next read.
 */
export function forgetPodFollowing(webId: string | null | undefined, change?: { uri: string; following: boolean }) {
  if (!webId) return
  const changes = cache.get(webId)?.changes ?? new Map()
  // A new entry, so a read begun before the change can't fill it with the follows from before.
  cache.delete(webId)
  const entry = entryFor(webId)
  entry.changedAt = Date.now()
  entry.changes = changes
  if (change) changes.set(change.uri, { following: change.following, at: entry.changedAt })
}

async function collectionTotal(account: { token: string; webId: string }, uri: string | null, countItems = true): Promise<number | null> {
  if (!uri || !uri.startsWith(`${account.webId.replace(/\/$/, '')}/`)) return null
  const doc = await (await readAsAccount(account, uri, {
    accept: 'application/ld+json',
    timeout: REQUEST_TIMEOUT_MS,
    retry: 1,
  })).json() as Record<string, unknown>
  const total = doc.totalItems ?? doc['as:totalItems']
  if (typeof total === 'number' && Number.isFinite(total) && total >= 0) return total
  if (!countItems) return null
  // No total on the collection: count its items (up to the cap Memory reads for the Following feed).
  return (await readOwnCollectionItemUris({ webId: account.webId }, account.token, uri, MAX_FOLLOWING, MAX_PAGES)).length
}

/** How many posts the account has, how many accounts follow it and how many it follows, from its own Pod's collections. */
export async function podFollowCounts(user: { token?: string | null; getWebId?: (() => string) | undefined }): Promise<{ posts: number | null; followers: number | null; following: number | null }> {
  const webId = typeof user.getWebId === 'function' ? user.getWebId() : null
  const token = typeof user.token === 'string' ? user.token : null
  if (!webId || !token) return { posts: null, followers: null, following: null }
  const account = { token, webId }
  const actor = await (await readAsAccount(account, webId, {
    accept: 'application/ld+json',
    timeout: REQUEST_TIMEOUT_MS,
    retry: 1,
  })).json() as Record<string, unknown>
  const [posts, followers, following] = await Promise.all([
    // An outbox holds likes, follows and more beside posts: only the total the Pod gives says how many are posts.
    collectionTotal(account, idOf(actor.outbox), false).catch(() => null),
    collectionTotal(account, idOf(actor.followers)).catch(() => null),
    collectionTotal(account, idOf(actor.following)).catch(() => null),
  ])
  return { posts, followers, following }
}
