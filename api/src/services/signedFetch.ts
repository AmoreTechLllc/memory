/**
 * Reads of ActivityPub documents (actors, posts, collections), signed as this server.
 *
 * Servers in Mastodon's secure mode, GoToSocial and others answer 401 to a read that isn't signed. The sidecar
 * holds this server's own actor and key (the one its relays use) and signs each read with it, as Mastodon does with
 * its instance actor. It never signs as a person here, so a read says which server asks and not who. The sidecar's
 * domain blocks and rate limits apply.
 *
 * Every read is signed, not only those refused without: that costs a second request, and a server may answer an
 * unsigned read with less instead of refusing it.
 *
 * It takes and returns what `secureFetch` does. Without a sidecar, or when it can't be reached, the read goes
 * out directly and unsigned; what the sidecar itself answers, a refusal included, is final.
 */
import { passesSafeBrowsing } from '../utils/safeBrowsing'
import { secureFetch, type SecureFetchOptions, type SecureFetchResult } from '../utils/secureFetch'
import { sanitizeHttpUrl, UrlGuardError } from '../utils/urlGuards'
import { readJsonBodyCapped } from '../utils/readJsonBodyCapped'

const sidecarBaseUrl = () => (process.env.FEDIFY_SIDECAR_URL || process.env.ACTIVITYPODS_SIDECAR_URL || '').replace(/\/+$/, '')
// Only the sidecar's own token: never another service's secret sent to the sidecar's address.
const sidecarToken = () => process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN || process.env.SIDECAR_TOKEN || ''
const DEFAULT_TIMEOUT_MS = 5_000
/** A little more than the sidecar's own cap on a document (1 MB), for what it wraps around it. */
const MAX_ANSWER_BYTES = 1_200_000
const USER_AGENT = 'Memory/1.0 (ActivityPub)'
/** A server that refuses is logged once an hour, by host only. */
const LOG_EVERY_MS = 60 * 60_000
const MAX_LOGGED = 1_000
const logged = new Map<string, number>()

function logRefusal(url: string, status: number, reason: string) {
  const host = new URL(url).host
  const now = Date.now()
  if (now - (logged.get(host) ?? 0) < LOG_EVERY_MS) return
  if (logged.size >= MAX_LOGGED) logged.delete(logged.keys().next().value as string)
  logged.set(host, now)
  console.warn('[signedFetch] a server refused a read', { host, status, reason })
}

/** The sidecar's answer as the response it stands for; null when the sidecar can't be asked. */
async function throughSidecar(url: string, accept: string | null, signal: AbortSignal): Promise<SecureFetchResult | null> {
  let answer: Response
  try {
    answer = await fetch(`${sidecarBaseUrl()}/internal/ap/fetch`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${sidecarToken()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, ...(accept ? { accept } : {}) }),
      redirect: 'error',
      signal,
    })
  } catch (error) {
    // Out of time: a second, direct read would only take longer.
    if (signal.aborted) throw error
    return null
  }
  const body = await readJsonBodyCapped(answer, MAX_ANSWER_BYTES)
  if (signal.aborted) throw signal.reason
  if (answer.ok) {
    const finalUrl = body?.['finalUrl']
    const document = body?.['body']
    if (typeof finalUrl !== 'string' || document === undefined) {
      return { response: new Response(null, { status: 502 }), finalUrl: url }
    }
    const type = body?.['contentType']
    return {
      response: new Response(JSON.stringify(document), {
        status: 200,
        headers: { 'content-type': typeof type === 'string' && type ? type : 'application/activity+json' },
      }),
      finalUrl,
    }
  }
  const reason = body?.['error']
  // Not this route's own answer: another token, an older sidecar, or a gateway in front of one that is down.
  if (typeof reason !== 'string' || reason === 'unauthorized' || reason === 'Not Found') return null
  if (answer.status === 401 || answer.status === 403) logRefusal(url, answer.status, reason)
  return { response: new Response(null, { status: answer.status }), finalUrl: url }
}

export async function signedFetch(rawUrl: string, options: SecureFetchOptions = {}): Promise<SecureFetchResult> {
  const headers = new Headers(options.headers)
  if (sidecarBaseUrl() && sidecarToken()) {
    const url = sanitizeHttpUrl(rawUrl)
    if (!options.skipSafeBrowsing && !(await passesSafeBrowsing(url))) {
      throw new UrlGuardError('parse', 'url failed safe browsing check')
    }
    const timeout = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
    const result = await throughSidecar(url, headers.get('accept'), signal)
    if (result) return result
  }
  if (!headers.has('user-agent')) headers.set('user-agent', USER_AGENT)
  const direct = await secureFetch(rawUrl, { ...options, headers })
  if (direct.response.status === 401 || direct.response.status === 403) {
    logRefusal(rawUrl, direct.response.status, 'unsigned')
  }
  return direct
}
