import { podRequest } from './podRequest'


/**
 * Reads a JSON document as the account, without its Pod session ever leaving its own provider.
 *
 * The session token is a Pod credential, so it is sent only to the account's own provider origin. A document
 * anywhere else is read through the account's own Pod proxy (its actor's `endpoints.proxyUrl`, the SemApps proxy):
 * the Pod signs the request as the account, and its remote reads go through the sidecar, which applies domain
 * blocks and rate limits. Redirects are not followed on either path, so the token can't be carried off-origin by one.
 *
 * These calls use fetch with a plain init, not ky: ky builds a Request object, and Bun 1.2 (the API's runtime) drops a
 * Request's `redirect` and follows redirects anyway.
 */

const PROXY_CACHE_TTL_MS = 5 * 60_000
const PROXY_CACHE_MAX = 5_000
const proxyUrlCache = new Map<string, { url: string, expiresAt: number }>()

export interface AccountReadContext {
  token: string
  /** The account's WebID, on its own provider. */
  webId: string
}

export interface AccountReadOptions {
  accept: string
  /** Milliseconds per attempt. Default 10 s. */
  timeout?: number
  /** Further attempts after a network error, a timeout, 408, 429 or a 5xx. Default 1. */
  retry?: number
}

/** A read that came back with an error status (a 3xx included: redirects are never followed). */
export class AccountReadError extends Error {
  readonly url: string
  constructor(readonly status: number, url: string) {
    super(`Account read answered ${status}`)
    this.url = url
    this.name = 'AccountReadError'
  }
}

const RETRY_STATUSES = new Set([408, 429, 500, 502, 503, 504])

async function fetchOnce(url: string, init: RequestInit, timeout: number): Promise<Response> {
  const response = await podRequest(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(timeout) })
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    throw new AccountReadError(response.status, url)
  }
  return response
}

async function fetchWithRetry(url: string, init: RequestInit, options: Pick<AccountReadOptions, 'timeout' | 'retry'>): Promise<Response> {
  const attempts = 1 + Math.max(0, Math.min(3, options.retry ?? 1))
  let lastError: unknown
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 200 * 2 ** (attempt - 1)))
    try {
      return await fetchOnce(url, init, options.timeout ?? 10_000)
    } catch (error) {
      lastError = error
      if (error instanceof AccountReadError && !RETRY_STATUSES.has(error.status)) throw error
    }
  }
  throw lastError
}

function originOf(value: string): string | null {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null
  } catch {
    return null
  }
}

function idOf(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const id = record['@id'] ?? record.id
    return typeof id === 'string' ? id : null
  }
  if (Array.isArray(value)) return idOf(value[0])
  return null
}

/** The account's own Pod proxy URL, read from its actor and required to be on its own provider. */
export async function accountProxyUrl(account: AccountReadContext, options: Pick<AccountReadOptions, 'timeout' | 'retry'> = {}): Promise<string> {
  const ownOrigin = originOf(account.webId)
  if (!ownOrigin) throw new Error('The account has no usable WebID')
  const cached = proxyUrlCache.get(account.webId)
  if (cached && cached.expiresAt > Date.now()) return cached.url

  const webIdDocument = new URL(account.webId)
  webIdDocument.hash = ''
  const actor = await (await fetchWithRetry(webIdDocument.href, {
    headers: { Authorization: `Bearer ${account.token}`, Accept: 'application/activity+json, application/ld+json;q=0.9' },
  }, options)).json() as Record<string, unknown>

  const endpoints = actor && typeof actor === 'object' ? (actor.endpoints ?? actor['as:endpoints']) : null
  const endpointsRecord = Array.isArray(endpoints) ? endpoints[0] : endpoints
  const raw = endpointsRecord && typeof endpointsRecord === 'object'
    ? ((endpointsRecord as Record<string, unknown>).proxyUrl ?? (endpointsRecord as Record<string, unknown>)['as:proxyUrl'])
    : null
  const candidate = idOf(raw)
  let proxyUrl: URL | null = null
  try {
    proxyUrl = candidate ? new URL(candidate) : null
  } catch {
    proxyUrl = null
  }
  if (!proxyUrl || proxyUrl.origin !== ownOrigin || proxyUrl.username || proxyUrl.password || proxyUrl.hash) {
    throw new Error('The account\'s Pod has no proxy endpoint on its own provider')
  }

  if (proxyUrlCache.size >= PROXY_CACHE_MAX) {
    const oldest = proxyUrlCache.keys().next().value
    if (oldest !== undefined) proxyUrlCache.delete(oldest)
  }
  proxyUrlCache.set(account.webId, { url: proxyUrl.href, expiresAt: Date.now() + PROXY_CACHE_TTL_MS })
  return proxyUrl.href
}

/** GET `url` as the account: directly on its own provider, through its own Pod proxy anywhere else. */
export async function readAsAccount(account: AccountReadContext, url: string, options: AccountReadOptions): Promise<Response> {
  const ownOrigin = originOf(account.webId)
  const targetOrigin = originOf(url)
  if (!ownOrigin || !targetOrigin) throw new Error('Blocked unsafe fetch URL')
  const headers = { Authorization: `Bearer ${account.token}`, Accept: options.accept }

  if (targetOrigin === ownOrigin) return fetchWithRetry(url, { method: 'GET', headers }, options)

  const proxyUrl = await accountProxyUrl(account, options)
  // A new form per attempt: a request body can be read only once.
  const form = () => {
    const body = new FormData()
    body.append('id', url)
    body.append('method', 'GET')
    body.append('headers', JSON.stringify({ accept: options.accept }))
    return body
  }
  const attempts = 1 + Math.max(0, Math.min(3, options.retry ?? 1))
  let lastError: unknown
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 200 * 2 ** (attempt - 1)))
    try {
      return await fetchOnce(proxyUrl, { method: 'POST', headers, body: form() }, options.timeout ?? 10_000)
    } catch (error) {
      lastError = error
      if (error instanceof AccountReadError && !RETRY_STATUSES.has(error.status)) throw error
    }
  }
  throw lastError
}

/** For tests only. */
export function clearAccountProxyCache() {
  proxyUrlCache.clear()
}
