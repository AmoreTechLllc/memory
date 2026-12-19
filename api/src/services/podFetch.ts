import ky from 'ky'
import type { SelectUsers } from '../types'

/**
 * Reads ActivityPub documents for a Pod user the way an ActivityPods app should: a document on the user's
 * own Pod is read from the Pod with the user's token, and anything else through the user's Pod proxy
 * (`endpoints.proxyUrl`), which fetches it signed by the Pod. The token is never sent to another host.
 */

const TIMEOUT_MS = 10_000
const MAX_BYTES = 1024 * 1024
const PROXY_CACHE_MS = 10 * 60 * 1000
const ACCEPT = 'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams"'

type PodUser = Pick<SelectUsers, 'id' | 'name' | 'providerEndpoint' | 'webId'>
type JsonObject = Record<string, unknown>

const proxyUrlCache = new Map<number, { url: string; expires: number }>()

function podBase(user: PodUser): string {
  return `${user.providerEndpoint.replace(/\/$/, '')}/${encodeURIComponent(user.name)}`
}

function parseHttpUrl(value: string): URL | null {
  try {
    const url = new URL(value)
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return null
    return url
  } catch {
    return null
  }
}

/** True when `uri` is a document of this user's own Pod (same origin, under the user's path). */
export function isOnUserPod(user: PodUser, uri: string): boolean {
  const target = parseHttpUrl(uri)
  const base = parseHttpUrl(podBase(user))
  if (!target || !base || target.origin !== base.origin) return false
  return target.pathname === base.pathname || target.pathname.startsWith(`${base.pathname}/`)
}

async function readJson(response: Response): Promise<JsonObject | null> {
  const text = await response.text()
  if (text.length > MAX_BYTES) return null
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as JsonObject) : null
  } catch {
    return null
  }
}

function proxyUrlOf(actor: JsonObject): string | null {
  const endpoints = actor['endpoints'] ?? actor['as:endpoints']
  if (!endpoints || typeof endpoints !== 'object' || Array.isArray(endpoints)) return null
  const value = (endpoints as JsonObject)['proxyUrl'] ?? (endpoints as JsonObject)['as:proxyUrl']
  const url = typeof value === 'string' ? value : (value as JsonObject | undefined)?.['id']
  return typeof url === 'string' ? url : null
}

async function getProxyUrl(user: PodUser, token: string): Promise<string | null> {
  const cached = proxyUrlCache.get(user.id)
  if (cached && cached.expires > Date.now()) return cached.url
  if (!isOnUserPod(user, user.webId)) return null
  const response = await ky.get(user.webId, {
    headers: { Authorization: `Bearer ${token}`, Accept: ACCEPT },
    timeout: TIMEOUT_MS,
    retry: 0,
    redirect: 'error',
  })
  const actor = await readJson(response)
  const url = actor && proxyUrlOf(actor)
  // The proxy must be the user's own Pod endpoint: the token goes to it.
  if (!url || !isOnUserPod(user, url)) return null
  proxyUrlCache.set(user.id, { url, expires: Date.now() + PROXY_CACHE_MS })
  return url
}

/**
 * The ActivityPub document at `uri`, read from the user's Pod or through its proxy; null when it cannot be read.
 * The returned document's `id` must be `uri`, so a proxy or redirect cannot substitute another object.
 */
export async function fetchThroughPod(user: PodUser, token: string, uri: string): Promise<JsonObject | null> {
  const target = parseHttpUrl(uri)
  if (!target || !token || uri.length > 2048) return null
  try {
    let response: Response
    if (isOnUserPod(user, uri)) {
      response = await ky.get(uri, {
        headers: { Authorization: `Bearer ${token}`, Accept: ACCEPT },
        timeout: TIMEOUT_MS,
        retry: 0,
        redirect: 'error',
      })
    } else {
      if (target.protocol !== 'https:') return null
      const proxyUrl = await getProxyUrl(user, token)
      if (!proxyUrl) return null
      const form = new FormData()
      form.set('id', uri)
      form.set('method', 'GET')
      form.set('headers', JSON.stringify({ Accept: ACCEPT }))
      response = await ky.post(proxyUrl, {
        headers: { Authorization: `Bearer ${token}`, Accept: ACCEPT },
        body: form,
        timeout: TIMEOUT_MS,
        retry: 0,
        redirect: 'error',
      })
    }
    const document = await readJson(response)
    if (!document) return null
    const id = document['id'] ?? document['@id']
    return id === uri ? document : null
  } catch {
    return null
  }
}

export function clearProxyUrlCacheForTests() {
  proxyUrlCache.clear()
}
