/**
 * Live word of new activity, for Paper: the account's private notification stream on the fedify-sidecar
 * (FEP-3ab2), opened with the account's Pod token, as the sidecar's streaming API asks.
 *
 * The sidecar asks the account's Pod who the token belongs to (the Pod checks it as its API does) and which
 * topics it may read, then sends the Pod's private events for that account. Memory passes on only that something
 * changed: Paper then reads the list again through GET /activity, where the Pod's mutes and blocks and this
 * account's keyword filters apply. No text, actor or link from the stream reaches Paper.
 *
 * Paper's events (text/event-stream):
 *   event: activity   data: {}   a notification came in, or the read marker moved: read the list and badge again.
 *   : ping                       every 25 s, so proxies keep the connection open.
 */

import type User from '../decorater/User'

const sidecarBaseUrl = () => (process.env.FEDIFY_SIDECAR_URL || process.env.ACTIVITYPODS_SIDECAR_URL || '').replace(/\/+$/, '')
const TICKET_COOKIE = () => process.env.FEP_3AB2_COOKIE_NAME || 'ap_stream_ticket'
const SETUP_TIMEOUT_MS = 8000
const PING_MS = 25_000
/** A frame past this is not one of the sidecar's: the stream is dropped rather than buffered without end. */
const MAX_FRAME_BYTES = 256 * 1024
const TOPICS = ['notifications']
/** Open streams per account here (tabs and devices); one more is refused until one closes. */
const MAX_STREAMS_PER_ACCOUNT = 6
const openStreams = new Map<number, number>()

export class PodStreamUnavailable extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PodStreamUnavailable'
  }
}

/** The sidecar refused the account's token (401): the account signs in to its Pod again. */
/** The account already holds MAX_STREAMS_PER_ACCOUNT streams here. */
export class PodStreamTooMany extends Error {
  constructor() {
    super('Too many live streams are open for this account')
    this.name = 'PodStreamTooMany'
  }
}

export class PodStreamLoginRequired extends Error {
  constructor() {
    super('The Pod did not accept the account token for its live stream')
    this.name = 'PodStreamLoginRequired'
  }
}

/** The ticket from the control call's Set-Cookie, as a Cookie header; null without one. */
export function ticketCookie(setCookie: string | null, name = TICKET_COOKIE()): string | null {
  if (!setCookie) return null
  for (const part of setCookie.split(/,(?=\s*[^;,=\s]+=)/)) {
    const [pair] = part.trim().split(';')
    const at = pair.indexOf('=')
    if (at > 0 && pair.slice(0, at).trim() === name) {
      const value = pair.slice(at + 1).trim()
      if (/^[A-Za-z0-9._~+/=-]{1,512}$/.test(value)) return `${name}=${value}`
    }
  }
  return null
}

/** Whether one SSE frame from the sidecar means the account's activity changed. */
export function frameMeansChange(frame: string): boolean {
  let event = 'message'
  for (const line of frame.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim()
  }
  // notification: a new notification or a read marker; feed: the sidecar asks for a full refresh.
  return event === 'notification' || event === 'feed'
}

async function step(url: string, init: RequestInit): Promise<Response> {
  let response: Response
  try {
    response = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(SETUP_TIMEOUT_MS) })
  } catch (error) {
    throw new PodStreamUnavailable(`The live stream could not be reached: ${(error as Error)?.message ?? error}`)
  }
  if (response.status === 401) throw new PodStreamLoginRequired()
  if (!response.ok) throw new PodStreamUnavailable(`The live stream answered ${response.status}`)
  return response
}

/**
 * Opens the account's stream and turns it into Paper's events. Resolves once the sidecar has accepted the
 * account and the topic, so a refusal is an HTTP error and not a stream that closes at once.
 */
export async function openActivityStream(user: User, abort: AbortSignal): Promise<ReadableStream<Uint8Array>> {
  const base = sidecarBaseUrl()
  if (!base) throw new PodStreamUnavailable('No FEDIFY_SIDECAR_URL')
  if (!user.token) throw new PodStreamLoginRequired()
  const account = Number(user.userId)
  const held = openStreams.get(account) ?? 0
  if (held >= MAX_STREAMS_PER_ACCOUNT) throw new PodStreamTooMany()
  // Counted from here, so streams being set up count too; given back once if setting up fails or when it closes.
  openStreams.set(account, held + 1)
  let released = false
  const release = () => {
    if (released) return
    released = true
    const now = (openStreams.get(account) ?? 1) - 1
    if (now <= 0) openStreams.delete(account)
    else openStreams.set(account, now)
  }
  try {
    return await openCounted(user, abort, base, release)
  } catch (error) {
    release()
    throw error
  }
}

async function openCounted(user: User, abort: AbortSignal, base: string, release: () => void): Promise<ReadableStream<Uint8Array>> {
  const auth = { Authorization: `Bearer ${user.token}` }

  const control = await step(`${base}/streaming/control`, { method: 'POST', headers: { ...auth, Accept: 'application/json' } })
  const setCookies = typeof control.headers.getSetCookie === 'function' ? control.headers.getSetCookie() : []
  const cookie = setCookies.map(value => ticketCookie(value)).find(Boolean) ?? ticketCookie(control.headers.get('set-cookie'))
  await control.body?.cancel().catch(() => undefined)
  if (!cookie) throw new PodStreamUnavailable('The live stream gave no ticket')

  const subscribed = await step(`${base}/streaming/control/subscriptions`, {
    method: 'POST',
    headers: { ...auth, Cookie: cookie, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ topics: TOPICS }),
  })
  await subscribed.body?.cancel().catch(() => undefined)

  // The stream's own signal: Paper leaving ends it, and so does a sidecar that sends no headers in time. Once the
  // headers are in, only Paper leaving ends it.
  const stream = new AbortController()
  const leave = () => stream.abort()
  if (abort.aborted) leave()
  else abort.addEventListener('abort', leave, { once: true })
  const headersLate = setTimeout(() => stream.abort(), SETUP_TIMEOUT_MS)
  let upstream: Response
  try {
    upstream = await fetch(`${base}/streaming/stream`, {
      headers: { ...auth, Cookie: cookie, Accept: 'text/event-stream' },
      redirect: 'error',
      signal: stream.signal,
    })
  } catch (error) {
    abort.removeEventListener('abort', leave)
    throw new PodStreamUnavailable(`The live stream could not be opened: ${(error as Error)?.message ?? error}`)
  } finally {
    clearTimeout(headersLate)
  }
  if (upstream.status === 401) throw new PodStreamLoginRequired()
  if (!upstream.ok || !upstream.body) throw new PodStreamUnavailable(`The live stream answered ${upstream.status}`)

  const reader = upstream.body.getReader()
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  let ping: ReturnType<typeof setInterval> | undefined
  let closed = false

  return new ReadableStream<Uint8Array>({
    start(controller) {
      const close = () => {
        if (closed) return
        closed = true
        release()
        clearInterval(ping)
        reader.cancel().catch(() => undefined)
        try { controller.close() } catch { /* already closed */ }
      }
      abort.addEventListener('abort', close, { once: true })
      controller.enqueue(encoder.encode('retry: 5000\n\n'))
      ping = setInterval(() => {
        try { controller.enqueue(encoder.encode(': ping\n\n')) } catch { close() }
      }, PING_MS)
      let buffer = ''
      void (async () => {
        try {
          for (;;) {
            const { value, done } = await reader.read()
            if (done || closed) break
            buffer += decoder.decode(value, { stream: true }).replace(/\r\n?/g, '\n')
            if (buffer.length > MAX_FRAME_BYTES) break
            let end = buffer.indexOf('\n\n')
            let changed = false
            while (end >= 0) {
              if (frameMeansChange(buffer.slice(0, end))) changed = true
              buffer = buffer.slice(end + 2)
              end = buffer.indexOf('\n\n')
            }
            // Several notifications in one read are one word to Paper: it reads the list once.
            if (changed) controller.enqueue(encoder.encode('event: activity\ndata: {}\n\n'))
          }
        } catch {
          /* The sidecar went away: Paper reconnects. */
        } finally {
          close()
        }
      })()
    },
    cancel() {
      if (!closed) release()
      closed = true
      clearInterval(ping)
      reader.cancel().catch(() => undefined)
    },
  })
}
