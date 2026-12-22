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

type Entry = { expiresAt: number; ids: Promise<Set<string>> }
const cache = new Map<string, Entry>()

function idOf(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const id = record.id ?? record['@id']
  return typeof id === 'string' ? id : null
}

async function readFollowing(webId: string, token: string): Promise<Set<string>> {
  const account = { token, webId }
  const actor = await (await readAsAccount(account, webId, {
    accept: 'application/ld+json',
    timeout: REQUEST_TIMEOUT_MS,
    retry: 1,
  })).json() as Record<string, unknown>
  const following = idOf(actor.following) ?? idOf(actor['as:following'])
  if (!following) return new Set()
  // readOwnCollectionItemUris only reads pages under the account's own WebID, so the token stays on its Pod.
  const uris = await readOwnCollectionItemUris({ webId }, token, following, MAX_FOLLOWING, MAX_PAGES)
  return new Set(uris)
}

/** The actor URIs the account follows on its Pod; empty when the Pod can't be read just now. */
export async function podFollowedActorIds(user: { token?: string | null; getWebId?: (() => string) | undefined }): Promise<Set<string>> {
  const webId = typeof user.getWebId === 'function' ? user.getWebId() : null
  const token = typeof user.token === 'string' ? user.token : null
  if (!webId || !token) return new Set()

  const now = Date.now()
  const cached = cache.get(webId)
  if (cached && cached.expiresAt > now) return cached.ids

  const entry: Entry = {
    expiresAt: now + CACHE_TTL_MS,
    ids: readFollowing(webId, token).catch(error => {
      console.warn('[podFollowing] Could not read the account\'s following collection:', error instanceof Error ? error.message : error)
      entry.expiresAt = Date.now() + FAILURE_TTL_MS
      return new Set<string>()
    }),
  }
  if (cache.size >= MAX_CACHED_ACCOUNTS) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.delete(webId)
  cache.set(webId, entry)
  return entry.ids
}

/** Forget an account's cached follows after it follows or unfollows someone. */
export function forgetPodFollowing(webId: string | null | undefined) {
  if (webId) cache.delete(webId)
}

async function collectionTotal(account: { token: string; webId: string }, uri: string | null): Promise<number | null> {
  if (!uri || !uri.startsWith(`${account.webId.replace(/\/$/, '')}/`)) return null
  const doc = await (await readAsAccount(account, uri, {
    accept: 'application/ld+json',
    timeout: REQUEST_TIMEOUT_MS,
    retry: 1,
  })).json() as Record<string, unknown>
  const total = doc.totalItems ?? doc['as:totalItems']
  if (typeof total === 'number' && Number.isFinite(total) && total >= 0) return total
  // No total on the collection: count its items (up to the cap Memory reads for the Following feed).
  return (await readOwnCollectionItemUris({ webId: account.webId }, account.token, uri, MAX_FOLLOWING, MAX_PAGES)).length
}

/** How many accounts follow the account and how many it follows, from its own Pod's collections. */
export async function podFollowCounts(user: { token?: string | null; getWebId?: (() => string) | undefined }): Promise<{ followers: number | null; following: number | null }> {
  const webId = typeof user.getWebId === 'function' ? user.getWebId() : null
  const token = typeof user.token === 'string' ? user.token : null
  if (!webId || !token) return { followers: null, following: null }
  const account = { token, webId }
  const actor = await (await readAsAccount(account, webId, {
    accept: 'application/ld+json',
    timeout: REQUEST_TIMEOUT_MS,
    retry: 1,
  })).json() as Record<string, unknown>
  const [followers, following] = await Promise.all([
    collectionTotal(account, idOf(actor.followers)).catch(() => null),
    collectionTotal(account, idOf(actor.following)).catch(() => null),
  ])
  return { followers, following }
}
