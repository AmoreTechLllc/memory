/**
 * Reads an account's ATProto records from its own repository, on the PDS its DID document names.
 *
 * The account's repository is the origin and has the accurate state; Memory's at_records table is
 * only what the firehose has shown Memory so far. Every address is public and goes through
 * secureFetch (no private hosts, bounded redirects and time).
 */
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { atIdentities } from '../db/atBridgeSchema'
import { readJsonBodyCapped } from '../utils/readJsonBodyCapped'
import { secureFetch } from '../utils/secureFetch'

/** A page of records, each at most 1 MB and most far smaller. */
const MAX_JSON_BYTES = 16_000_000

export type JsonFetch = (url: string) => Promise<unknown>

export interface OwnRecord {
  uri: string
  cid: string
  collection: string
  rkey: string
  value: unknown
}

export interface OwnRecordsPage {
  pds: string
  collections: string[]
  collection: string
  items: OwnRecord[]
  cursor: string | null
}

export class AtprotoRepoError extends Error {
  constructor(readonly code: 'NO_PDS' | 'UPSTREAM' | 'RECORD_NOT_FOUND' | 'REPO_GONE', message: string, readonly status?: number) {
    super(message)
  }
}

const NSID = /^[a-zA-Z]([a-zA-Z0-9-]{0,62})(\.[a-zA-Z0-9-]{1,63}){2,}$/
export const isNsid = (value: string) => value.length <= 317 && NSID.test(value)

/** The #atproto_pds service endpoint of a DID document, if it is a public https origin. */
export function pdsFromDidDocument(doc: unknown, did: string): string | null {
  const services = (doc as { service?: unknown })?.service
  if (!Array.isArray(services)) return null
  for (const service of services) {
    const id = typeof service?.id === 'string' ? service.id : ''
    if ((id === '#atproto_pds' || id === `${did}#atproto_pds`) && service.type === 'AtprotoPersonalDataServer'
      && typeof service.serviceEndpoint === 'string') {
      try {
        const url = new URL(service.serviceEndpoint)
        if (url.protocol === 'https:' && !url.username && !url.password) return url.origin
      } catch { /* not a URL */ }
    }
  }
  return null
}

/** Where a DID's document lives: the PLC directory for did:plc, /.well-known/did.json for did:web. */
export function didDocumentUrl(did: string, plcDirectory = 'https://plc.directory'): string | null {
  if (/^did:plc:[a-z2-7]{24}$/.test(did)) return `${plcDirectory}/${did}`
  const web = /^did:web:([a-z0-9.-]+)$/i.exec(did)
  if (web) return `https://${web[1]}/.well-known/did.json`
  return null
}

/** com.atproto.sync's names for a repository that its server no longer gives out. */
const REPO_GONE = new Set(['RepoNotFound', 'RepoDeactivated', 'RepoTakendown'])

/** Only the server's own word that a record is gone counts as that: a 404 alone can come from anything on the way. */
export async function repoRefusal(response: Response): Promise<AtprotoRepoError> {
  const answer = [400, 404].includes(response.status) ? await readJsonBodyCapped(response, 10_000).catch(() => null) as { error?: unknown } | null : null
  await response.body?.cancel().catch(() => undefined)
  const code = answer?.error === 'RecordNotFound' ? 'RECORD_NOT_FOUND'
    : typeof answer?.error === 'string' && REPO_GONE.has(answer.error) ? 'REPO_GONE' : 'UPSTREAM'
  return new AtprotoRepoError(code, `HTTP ${response.status}`, response.status)
}

export async function publicJson(url: string): Promise<unknown> {
  const { response } = await secureFetch(url, {
    headers: { Accept: 'application/json' }, timeoutMs: 8_000, signal: AbortSignal.timeout(16_000),
  })
  if (!response.ok) {
    throw await repoRefusal(response)
  }
  const body = await readJsonBodyCapped(response, MAX_JSON_BYTES)
  if (!body) throw new AtprotoRepoError('UPSTREAM', 'The answer is not a JSON object, or too long')
  return body
}

async function cachedDidDocument(did: string): Promise<unknown> {
  const [row] = await db.select({ doc: atIdentities.didDocument }).from(atIdentities).where(eq(atIdentities.did, did)).limit(1)
  return row?.doc ?? null
}

export async function resolvePds(did: string, fetchJson: JsonFetch = publicJson,
  cached: (did: string) => Promise<unknown> = cachedDidDocument): Promise<string> {
  const fromCache = pdsFromDidDocument(await cached(did).catch(() => null), did)
  if (fromCache) return fromCache
  const url = didDocumentUrl(did)
  const fresh = url ? pdsFromDidDocument(await fetchJson(url).catch(() => null), did) : null
  if (!fresh) throw new AtprotoRepoError('NO_PDS', 'Your DID document names no PDS')
  return fresh
}

/**
 * One page of the account's own records in one collection, plus the collections its repository holds
 * (com.atproto.repo.describeRepo and com.atproto.repo.listRecords, both public).
 */
export async function listOwnRecords(did: string, options: { collection?: string, cursor?: string, limit: number },
  fetchJson: JsonFetch = publicJson, cached?: (did: string) => Promise<unknown>): Promise<OwnRecordsPage> {
  const pds = await resolvePds(did, fetchJson, cached)
  const repo = encodeURIComponent(did)
  const described = await fetchJson(`${pds}/xrpc/com.atproto.repo.describeRepo?repo=${repo}`)
    .catch(() => { throw new AtprotoRepoError('UPSTREAM', 'Your PDS did not describe your repository') }) as { collections?: unknown }
  const collections = Array.isArray(described?.collections)
    ? described.collections.filter((c): c is string => typeof c === 'string' && isNsid(c)).sort()
    : []
  const collection = options.collection ?? (collections.includes('app.bsky.feed.post') ? 'app.bsky.feed.post' : collections[0])
  if (!collection) return { pds, collections, collection: 'app.bsky.feed.post', items: [], cursor: null }
  const params = new URLSearchParams({ repo: did, collection, limit: String(options.limit) })
  if (options.cursor) params.set('cursor', options.cursor)
  const listed = await fetchJson(`${pds}/xrpc/com.atproto.repo.listRecords?${params}`)
    .catch(() => { throw new AtprotoRepoError('UPSTREAM', 'Your PDS did not list your records') }) as { records?: unknown, cursor?: unknown }
  const prefix = `at://${did}/${collection}/`
  const items = (Array.isArray(listed?.records) ? listed.records : [])
    .filter((r: any) => typeof r?.uri === 'string' && r.uri.startsWith(prefix) && typeof r.cid === 'string')
    .map((r: any) => ({ uri: r.uri, cid: r.cid, collection, rkey: r.uri.slice(prefix.length), value: r.value }))
  const cursor = typeof listed?.cursor === 'string' && listed.cursor && items.length ? listed.cursor : null
  return { pds, collections, collection, items, cursor }
}

/** One of the account's own records as its repository has it now (com.atproto.repo.getRecord, public). */
export async function ownRecord(did: string, collection: string, rkey: string,
  fetchJson: JsonFetch = publicJson, cached?: (did: string) => Promise<unknown>): Promise<Record<string, unknown>> {
  const pds = await resolvePds(did, fetchJson, cached)
  const answer = await fetchJson(`${pds}/xrpc/com.atproto.repo.getRecord?${new URLSearchParams({ repo: did, collection, rkey })}`) as { value?: unknown }
  if (!answer?.value || typeof answer.value !== 'object' || Array.isArray(answer.value)) throw new AtprotoRepoError('UPSTREAM', 'The PDS did not give the record')
  return answer.value as Record<string, unknown>
}

const SUBJECT_SCAN_PAGES = 20

/**
 * The account's own like or repost records of one post, whichever app made them, as its repository has them now.
 * Reads the newest 2,000 records of the collection.
 */
export async function ownRecordsOfSubject(did: string, collection: string, subjectUri: string,
  fetchJson: JsonFetch = publicJson, cached?: (did: string) => Promise<unknown>): Promise<string[]> {
  const pds = await resolvePds(did, fetchJson, cached)
  const prefix = `at://${did}/${collection}/`
  const uris: string[] = []
  let cursor: string | null = null
  for (let page = 0; page < SUBJECT_SCAN_PAGES; page += 1) {
    const params: URLSearchParams = new URLSearchParams({ repo: did, collection, limit: '100' })
    if (cursor) params.set('cursor', cursor)
    const listed = await fetchJson(`${pds}/xrpc/com.atproto.repo.listRecords?${params}`) as { records?: unknown, cursor?: unknown }
    if (!Array.isArray(listed?.records)) throw new AtprotoRepoError('UPSTREAM', 'The PDS did not list the records')
    for (const record of listed.records) {
      if (typeof record?.uri === 'string' && record.uri.startsWith(prefix) && record.value?.subject?.uri === subjectUri
        // A vote against is not a like.
        && record.value.direction !== 'down') uris.push(record.uri)
    }
    const next = typeof listed.cursor === 'string' && listed.records.length ? listed.cursor : null
    if (!next || next === cursor) break
    cursor = next
  }
  return uris
}
