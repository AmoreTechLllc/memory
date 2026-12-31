/**
 * Reads ActivityStreams collections on the user's own Pod (inbox, followers, following) with the user's token.
 * Only URIs under the user's own WebID are ever read with the token; a page that points elsewhere is refused.
 */
import { readAsAccount } from './podRead'
import type { SelectUsers } from '../types'

const REQUEST_TIMEOUT_MS = 10_000
const MAX_PAGES = 5

/** One of the newest items of a collection on the user's own Pod, as the Pod keeps it; null when it isn't among them. */
export async function readOwnCollectionItem(
  user: Pick<SelectUsers, 'webId'>,
  token: string,
  collectionUri: string,
  itemUri: string,
  maxPages = 3,
): Promise<Record<string, unknown> | null> {
  for await (const items of ownCollectionPages(user, token, collectionUri, maxPages)) {
    const found = items.find(item => idOf(item) === itemUri)
    if (found) return found as Record<string, unknown>
  }
  return null
}

/** Up to `max` item URIs of a collection, following its pages (first, then next) on the user's own Pod. */
export async function readOwnCollectionItemUris(
  user: Pick<SelectUsers, 'webId'>,
  token: string,
  collectionUri: string,
  max: number,
  maxPages = MAX_PAGES,
  signal?: AbortSignal,
): Promise<string[]> {
  return (await readOwnCollection(user, token, collectionUri, max, maxPages, signal)).uris
}

/** The same, saying whether that was all of it: `complete` is false when `max` or `maxPages` ended the read. */
export async function readOwnCollection(
  user: Pick<SelectUsers, 'webId'>,
  token: string,
  collectionUri: string,
  max: number,
  maxPages = MAX_PAGES,
  signal?: AbortSignal,
): Promise<{ uris: string[], complete: boolean }> {
  const uris: string[] = []
  const pages = ownCollectionPages(user, token, collectionUri, maxPages, signal)
  while (true) {
    const { done, value } = await pages.next()
    if (done) return { uris, complete: value }
    for (const item of value) {
      const uri = typeof item === 'string' ? item : idOf(item)
      if (uri && /^https?:\/\//i.test(uri) && uri.length <= 2048 && !uris.includes(uri)) uris.push(uri)
      if (uris.length >= max) return { uris, complete: false }
    }
  }
}

/** The items of a collection, then of each of its pages (first, then next), read from the user's own Pod. Ends with whether there were no more pages. */
async function* ownCollectionPages(
  user: Pick<SelectUsers, 'webId'>,
  token: string,
  collectionUri: string,
  maxPages: number,
  signal?: AbortSignal,
): AsyncGenerator<unknown[], boolean> {
  const ownPrefix = `${String(user.webId).replace(/\/$/, '')}/`
  const read = async (uri: string) => {
    // Stop between pages once the caller has given up: each page read is itself bounded by its timeout.
    signal?.throwIfAborted()
    if (!uri.startsWith(ownPrefix)) throw new Error('The collection page is not on the user\'s Pod')
    // readAsAccount never follows a redirect, so the token cannot be carried off the user's own Pod.
    const response = await readAsAccount({ token, webId: String(user.webId) }, uri, {
      accept: 'application/ld+json',
      timeout: REQUEST_TIMEOUT_MS,
      retry: 1,
    })
    return await response.json() as Record<string, unknown>
  }

  const collection = await read(collectionUri)
  yield itemsOf(collection) ?? []
  let next: unknown = collection.first
  for (let pages = 0; next && pages < maxPages; pages++) {
    const page = typeof next === 'string' ? await read(next) : (next as Record<string, unknown>)
    // An embedded page with no items is only a link to the real page.
    const items = itemsOf(page)
    if (items === null && typeof next !== 'string' && idOf(next)) {
      next = idOf(next)
      continue
    }
    yield items ?? []
    next = page.next
  }
  return !next
}

function itemsOf(page: Record<string, unknown>): unknown[] | null {
  for (const key of ['orderedItems', 'items', 'as:orderedItems', 'as:items']) {
    const value = page[key]
    if (Array.isArray(value)) return value
    if (value && (typeof value === 'string' || typeof value === 'object')) return [value]
  }
  return null
}

function idOf(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const id = record.id ?? record['@id']
  return typeof id === 'string' ? id : null
}
