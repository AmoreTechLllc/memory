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
 *
 * Every outcome is counted per server (see `signedFetchOutcomes`).
 */
import { passesSafeBrowsing } from '../utils/safeBrowsing'
import { secureFetch, type SecureFetchOptions, type SecureFetchResult } from '../utils/secureFetch'
import { sanitizeHttpUrl, UrlGuardError } from '../utils/urlGuards'
import { readJsonBodyCapped } from '../utils/readJsonBodyCapped'
import { outcomeOf, outcomeOfStatus, recordRead } from './signedFetchOutcomes'
import { onBlockedServer } from './serverBlocks'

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
  // One line of JSON: the log keeps every line as an entry of its own, which would part the host from the message.
  console.warn(`[signedFetch] a server refused a read ${JSON.stringify({ host, status, reason })}`)
}

/** The sidecar's answer as the response it stands for; null when the sidecar can't be asked. */
async function throughSidecar(url: string, accept: string | null, signal: AbortSignal, timeout: AbortSignal): Promise<SecureFetchResult | null> {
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
    if (signal.aborted) {
      // A caller that no longer wants the answer says nothing about the server.
      if (timeout.aborted) recordRead(url, 'timeout')
      throw error
    }
    return null
  }
  const body = await readJsonBodyCapped(answer, MAX_ANSWER_BYTES)
  if (signal.aborted) {
    if (timeout.aborted) recordRead(url, 'timeout')
    throw signal.reason
  }
  if (answer.ok) {
    const finalUrl = body?.['finalUrl']
    const document = body?.['body']
    if (typeof finalUrl !== 'string' || document === undefined) {
      recordRead(url, 'failed_here')
      return { response: new Response(null, { status: 502 }), finalUrl: url }
    }
    recordRead(url, body?.['cached'] === true ? 'cached' : 'ok')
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
  const remoteStatus = body?.['remoteStatus']
  const outcome = outcomeOf(answer.status, reason, typeof remoteStatus === 'number' ? remoteStatus : undefined)
  recordRead(url, outcome)
  if (outcome === 'refused') logRefusal(url, answer.status, reason)
  return { response: new Response(null, { status: answer.status }), finalUrl: url }
}

export async function signedFetch(rawUrl: string, options: SecureFetchOptions = {}): Promise<SecureFetchResult> {
  const headers = new Headers(options.headers)
  // As the sidecar answers; said here too for when it can't be asked.
  if (onBlockedServer(rawUrl)) return { response: new Response(null, { status: 403 }), finalUrl: rawUrl }
  if (sidecarBaseUrl() && sidecarToken()) {
    const url = sanitizeHttpUrl(rawUrl)
    if (!options.skipSafeBrowsing && !(await passesSafeBrowsing(url))) {
      throw new UrlGuardError('parse', 'url failed safe browsing check')
    }
    const timeout = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
    const result = await throughSidecar(url, headers.get('accept'), signal, timeout)
    if (result) return result
  }
  if (!headers.has('user-agent')) headers.set('user-agent', USER_AGENT)
  let direct: SecureFetchResult
  try {
    direct = await secureFetch(rawUrl, { ...options, headers })
  } catch (error) {
    // Neither an address our own checks turned down nor a caller that gave up says anything about the server.
    if (!(error instanceof UrlGuardError) && !options.signal?.aborted) {
      const timedOut = error instanceof Error && error.message === 'secureFetch timeout'
      recordRead(rawUrl, timedOut ? 'timeout' : 'unreachable', false)
    }
    throw error
  }
  const outcome = outcomeOfStatus(direct.response.status)
  recordRead(rawUrl, outcome, false)
  if (outcome === 'refused') logRefusal(rawUrl, direct.response.status, 'unsigned')
  return direct
}
