import ky, { type KyResponse, type Options as KyOptions } from 'ky'

/**
 * Reads a JSON document as the account, without its Pod session ever leaving its own provider.
 *
 * The session token is a Pod credential, so it is sent only to the account's own provider origin. A document
 * anywhere else is read through the account's own Pod proxy (its actor's `endpoints.proxyUrl`, the SemApps proxy):
 * the Pod signs the request as the account, and its remote reads go through the sidecar, which applies domain
 * blocks and rate limits. Redirects are not followed on either path (redirect: 'manual', and ky rejects the 3xx it gets back), so the token
 * can't be carried off-origin by one.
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
  timeout?: number
  retry?: KyOptions['retry']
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
  const actor = await ky.get(webIdDocument.href, {
    headers: { Authorization: `Bearer ${account.token}`, Accept: 'application/activity+json, application/ld+json;q=0.9' },
    timeout: options.timeout ?? 10_000,
    retry: options.retry ?? 1,
    redirect: 'manual',
  }).json<Record<string, unknown>>()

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
export async function readAsAccount(account: AccountReadContext, url: string, options: AccountReadOptions): Promise<KyResponse> {
  const ownOrigin = originOf(account.webId)
  const targetOrigin = originOf(url)
  if (!ownOrigin || !targetOrigin) throw new Error('Blocked unsafe fetch URL')
  const headers = { Authorization: `Bearer ${account.token}`, Accept: options.accept }

  if (targetOrigin === ownOrigin) {
    return ky.get(url, { headers, timeout: options.timeout ?? 10_000, retry: options.retry ?? 1, redirect: 'manual' })
  }

  const form = new FormData()
  form.append('id', url)
  form.append('method', 'GET')
  form.append('headers', JSON.stringify({ accept: options.accept }))
  return ky.post(await accountProxyUrl(account, options), {
    headers,
    body: form,
    timeout: options.timeout ?? 10_000,
    // POST is not retried by ky by default; the proxy read is a GET, so it is safe to retry with the same limits.
    retry: options.retry ?? 1,
    redirect: 'manual',
  })
}

/** For tests only. */
export function clearAccountProxyCache() {
  proxyUrlCache.clear()
}
