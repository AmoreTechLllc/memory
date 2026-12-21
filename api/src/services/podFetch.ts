import { clearAccountProxyCache, readAsAccount } from './podRead'
import type { SelectUsers } from '../types'

/**
 * Reads ActivityPub documents for a Pod user the way an ActivityPods app should: a document on the user's
 * own Pod is read from the Pod with the user's token, and anything else through the user's Pod proxy
 * (`endpoints.proxyUrl`), which fetches it signed by the Pod. The token is never sent to another host.
 */

const TIMEOUT_MS = 10_000
const MAX_BYTES = 1024 * 1024
const ACCEPT = 'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams"'

type PodUser = Pick<SelectUsers, 'id' | 'name' | 'providerEndpoint' | 'webId'>
type JsonObject = Record<string, unknown>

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

/**
 * The ActivityPub document at `uri`, read as the user (see podRead.ts: the token goes only to the user's own
 * provider, anything else is read through the user's own Pod proxy, and no redirect is followed); null when it
 * cannot be read. The returned document's `id` must be `uri`, so a proxy cannot substitute another object.
 */
export async function fetchThroughPod(user: PodUser, token: string, uri: string): Promise<JsonObject | null> {
  const target = parseHttpUrl(uri)
  if (!target || !token || uri.length > 2048 || !user.webId) return null
  if (!isOnUserPod(user, uri) && target.protocol !== 'https:') return null
  try {
    const response = await readAsAccount({ token, webId: user.webId }, uri, { accept: ACCEPT, timeout: TIMEOUT_MS, retry: 0 })
    const document = await readJson(response)
    if (!document) return null
    const id = document['id'] ?? document['@id']
    return id === uri ? document : null
  } catch {
    return null
  }
}

export function clearProxyUrlCacheForTests() {
  clearAccountProxyCache()
}
