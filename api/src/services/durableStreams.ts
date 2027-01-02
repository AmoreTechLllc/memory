/**
 * The Durable Streams server (streams/ in this repository), and the protocol's read side for what Memory serves from it
 * (https://github.com/durable-streams/durable-streams/blob/main/PROTOCOL.md).
 *
 * Memory keeps every stream in segments, one per period, so that what is kept stays small: each expires a period after
 * it ended. Readers see a single stream with retention, as the protocol allows: an offset is
 * `<segment>_<offset in that segment>`, still opaque and in order, and one that is too old answers 410.
 */

import http from 'node:http'
import https from 'node:https'

const CONTENT_TYPE = 'application/json'
const REQUEST_TIMEOUT_MS = 5_000
/** The server holds a long poll 20 s; past this it is stuck. */
const LONG_POLL_TIMEOUT_MS = 30_000
const POLL_WINDOW_MS = 20_000
/** The protocol has servers end SSE connections about every minute; the client goes on from its offset. */
const SSE_WINDOW_MS = 55_000
const PING_MS = 15_000
const CURSOR_EPOCH_MS = Date.UTC(2024, 9, 9)
const CURSOR_INTERVAL_MS = 20_000
/** How long a segment that nobody closes is still waited on after its period, for a writer whose clock is behind. */
const LATE_MS = 5_000

type Settings = { url: string, token: string }

export function streamSettings(): Settings | null {
  const url = (process.env.DURABLE_STREAMS_URL || '').trim().replace(/\/+$/, '')
  const token = (process.env.DURABLE_STREAMS_TOKEN || '').trim()
  return url && token ? { url, token } : null
}

export type Position = { segment: string, offset: string }
const joinOffset = ({ segment, offset }: Position) => `${segment}_${offset}`

export class StreamReadError extends Error {
  constructor(readonly status: 400 | 410 | 503, message: string) {
    super(message)
    this.name = 'StreamReadError'
  }
}

export const isClosed = (response: Response) => response.headers.get('stream-closed')?.toLowerCase() === 'true'

/** Shared by everyone who reads from the same place, so never changed. */
type Chunk = { readonly entries: readonly unknown[], readonly next: Position, readonly upToDate: boolean }

/**
 * Reads under way that others can join. Everybody at the tail of a stream waits for the same news, so one wait on the
 * server answers them all, and what it brings is parsed once.
 */
const underWay = new Map<string, { answer: Promise<unknown>, readers: number, stop: AbortController }>()

/** For tests and logs: how many reads the Durable Streams server is asked for now. */
export const readsUnderWay = () => underWay.size

/** Joins the read of that name, or begins it. It is given up once nobody waits for it any more. */
function together<T>(name: string, signal: AbortSignal | undefined, begin: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (signal?.aborted) return Promise.reject(signal.reason)
  let read = underWay.get(name)
  if (!read) {
    const stop = new AbortController()
    read = { answer: begin(stop.signal), readers: 0, stop }
    underWay.set(name, read)
    const mine = read
    const over = () => { if (underWay.get(name) === mine) underWay.delete(name) }
    read.answer.then(over, over)
  }
  const joined = read
  joined.readers++
  return new Promise<T>((resolve, reject) => {
    const leave = () => {
      signal?.removeEventListener('abort', gone)
      if (--joined.readers > 0) return
      // Forgotten first, so that whoever comes next begins anew instead of joining one that is being given up.
      if (underWay.get(name) === joined) underWay.delete(name)
      joined.stop.abort()
    }
    const gone = () => {
      leave()
      reject(signal!.reason)
    }
    signal?.addEventListener('abort', gone, { once: true })
    joined.answer.then((value) => {
      if (signal?.aborted) return
      leave()
      resolve(value as T)
    }, (error) => {
      if (signal?.aborted) return
      leave()
      reject(error)
    })
  })
}

/** Connections of their own for waits, as many as it takes, kept open between them. */
const waits = { 'http:': new http.Agent({ keepAlive: true }), 'https:': new https.Agent({ keepAlive: true }) }

/**
 * A GET that the server may hold open. Not with fetch: Bun has at most 256 of those under way in the whole process
 * (https://bun.sh/docs/runtime/networking/fetch#simultaneous-connection-limit), so as many open apps, each waiting for
 * news of its own account, would leave nothing else here able to ask anybody anything.
 */
function getAndWait(address: string, headers: Record<string, string>, signal: AbortSignal): Promise<Response> {
  const url = new URL(address)
  const secure = url.protocol === 'https:'
  return new Promise((resolve, reject) => {
    const request = (secure ? https : http).get(url, { headers, signal, agent: waits[secure ? 'https:' : 'http:'] }, (incoming) => {
      const answer = incoming as unknown as NodeJS.ReadableStream & Pick<http.IncomingMessage, 'complete' | 'statusCode' | 'headers'>
      let body = ''
      answer.setEncoding('utf8')
      answer.on('data', (part: string) => { body += part })
      answer.on('error', reject)
      // Cut off in the middle, 'end' never comes.
      answer.on('close', () => { if (!answer.complete) reject(new Error('the answer was cut off')) })
      answer.on('end', () => {
        const status = answer.statusCode ?? 502
        const known = new Headers()
        for (const [name, value] of Object.entries(answer.headers)) if (value !== undefined) known.set(name, String(value))
        // A redirect is no answer here, as with fetch below.
        if (status < 200 || (status >= 300 && status < 400)) return reject(new Error(`the stream answered ${status}`))
        resolve(new Response(status === 204 ? null : body, { status, headers: known }))
      })
    })
    request.on('error', reject)
  })
}

export class SegmentedStream {
  /**
   * @param path Its address on the server, before the segment.
   * @param periodMs How long a segment lasts: whole hours, a day at most.
   * @param closes Whether its writer closes each segment as the next begins. Otherwise readers go by the clock.
   */
  constructor(readonly path: string, readonly periodMs: number, readonly closes: boolean) {}

  /** The segment's first hour as ten digits (2026122403), so that text order is time order. */
  segmentAt(time: number): string {
    return new Date(Math.floor(time / this.periodMs) * this.periodMs).toISOString().slice(0, 13).replace(/[-T]/g, '')
  }

  startOf(segment: string): number {
    const at = Date.UTC(+segment.slice(0, 4), +segment.slice(4, 6) - 1, +segment.slice(6, 8), +segment.slice(8, 10))
    return Number.isFinite(at) && this.segmentAt(at) === segment ? at : NaN
  }

  next(segment: string): string {
    return this.segmentAt(this.startOf(segment) + this.periodMs)
  }

  /** Where a reader's offset is. Null: at the tail (`now`). */
  parseOffset(value: string | undefined, now = Date.now()): Position | null {
    const oldest = this.segmentAt(now - this.periodMs)
    if (value === undefined || value === '-1') return { segment: oldest, offset: '-1' }
    if (value === 'now') return null
    const match = /^(\d{10})_(-1|[A-Za-z0-9_.~-]{1,128})$/.exec(value)
    if (!match || match[2] === 'now' || Number.isNaN(this.startOf(match[1]!))) throw new StreamReadError(400, 'That offset is not one this stream gave.')
    const position = { segment: match[1]!, offset: match[2]! }
    if (position.segment < oldest) throw new StreamReadError(410, 'That offset is older than what this stream keeps. Read from now.')
    // One period ahead is a stream just begun by a server whose clock is a little ahead.
    if (position.segment > this.segmentAt(now + this.periodMs)) throw new StreamReadError(400, 'That offset is not one this stream gave.')
    return position
  }

  async call(method: string, segment: string, init: { query?: string, headers?: Record<string, string>, body?: string, signal?: AbortSignal, waits?: boolean } = {}): Promise<Response> {
    const server = streamSettings()
    if (!server) throw new StreamReadError(503, 'Live updates are not set up here.')
    const timeout = AbortSignal.timeout(init.waits ? LONG_POLL_TIMEOUT_MS : REQUEST_TIMEOUT_MS)
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout
    const url = `${server.url}/${this.path}/${segment}${init.query ? `?${init.query}` : ''}`
    const headers = { ...init.headers, Authorization: `Bearer ${server.token}` }
    if (init.waits) return getAndWait(url, headers, signal)
    return fetch(url, { method, headers, body: init.body, redirect: 'error', signal })
  }

  /** Creates a segment, or finds it there. False: it has been closed already. */
  async ensure(segment: string): Promise<boolean> {
    const response = await this.call('PUT', segment, {
      headers: {
        'Content-Type': CONTENT_TYPE,
        'Stream-Expires-At': new Date(this.startOf(segment) + 2 * this.periodMs).toISOString().replace('.000Z', 'Z'),
      },
    })
    await response.body?.cancel()
    if (response.status === 409) return false
    if (!response.ok) throw new Error(`creating the stream answered ${response.status}`)
    return !isClosed(response)
  }

  /** Appends a batch. The caller deals with a segment that is missing (404) or closed (409). */
  async append(segment: string, entries: unknown[]): Promise<Response> {
    const response = await this.call('POST', segment, { headers: { 'Content-Type': CONTENT_TYPE }, body: JSON.stringify(entries) })
    await response.body?.cancel()
    return response
  }

  async close(segment: string): Promise<void> {
    const response = await this.call('POST', segment, { headers: { 'Stream-Closed': 'true' } })
    await response.body?.cancel()
    if (!response.ok && response.status !== 404 && response.status !== 410) throw new Error(`closing the stream answered ${response.status}`)
  }

  /** The tail of the current segment, which is made if nothing has made it yet. */
  tail(signal?: AbortSignal): Promise<Position> {
    return together(`${streamSettings()?.url}/${this.path} tail`, signal, stop => this.findTail(stop))
  }

  private async findTail(signal: AbortSignal): Promise<Position> {
    let segment = this.segmentAt(Date.now())
    for (let tries = 0; tries < 3; tries++) {
      const response = await this.call('HEAD', segment, { signal })
      if (response.ok && !isClosed(response)) return { segment, offset: response.headers.get('stream-next-offset') ?? '-1' }
      if (response.ok) segment = this.next(segment)
      else if (response.status === 404) await this.ensure(segment)
      else throw new Error(`the stream answered ${response.status}`)
    }
    throw new Error('no open stream was found')
  }

  /** What comes after a position, going on into the next segment where one ends. With `wait`, holds for news at the tail. */
  readAfter(position: Position, wait: boolean, signal?: AbortSignal): Promise<Chunk> {
    return together(`${streamSettings()?.url}/${this.path} ${joinOffset(position)} ${wait}`, signal, stop => this.readOn(position, wait, stop))
  }

  private async readOn(position: Position, wait: boolean, signal: AbortSignal): Promise<Chunk> {
    let { segment, offset } = position
    for (let moves = 0; moves < 4; moves++) {
      const over = !this.closes && segment < this.segmentAt(Date.now() - LATE_MS)
      const holds = wait && !over
      const query = new URLSearchParams(holds ? { live: 'long-poll', offset } : { offset }).toString()
      const response = await this.call('GET', segment, { query, signal, waits: holds })
      if (response.status === 404 || response.status === 410) {
        await response.body?.cancel()
        // Nothing was written in that period, or it has expired since.
        if (segment < this.segmentAt(Date.now())) segment = this.next(segment)
        else await this.ensure(segment)
        offset = '-1'
        continue
      }
      if (!response.ok) {
        await response.body?.cancel()
        throw new Error(`the stream answered ${response.status}`)
      }
      const body = response.status === 204 ? [] : await response.json() as unknown
      const entries = Array.isArray(body) ? body : []
      offset = response.headers.get('stream-next-offset') ?? offset
      const upToDate = response.headers.get('stream-up-to-date') === 'true'
      if (isClosed(response) || (over && upToDate)) {
        const next = { segment: this.next(segment), offset: '-1' }
        if (entries.length) return { entries, next, upToDate: false }
        segment = next.segment
        offset = next.offset
        continue
      }
      return { entries, next: { segment, offset }, upToDate }
    }
    return { entries: [], next: { segment, offset }, upToDate: false }
  }
}

/** The protocol's cursor: the current 20 s interval, moved on when the client has it already. */
export function responseCursor(asked: string | undefined, now = Date.now()): string {
  const current = Math.floor((now - CURSOR_EPOCH_MS) / CURSOR_INTERVAL_MS)
  const given = asked && /^\d{1,15}$/.test(asked) ? Number(asked) : -1
  return String(given < current ? current : given + 1 + Math.floor(Math.random() * 180))
}

const COMMON = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }
const bodyOf = (messages: string[]) => `[${messages.join(',')}]`

export type StreamRequest = {
  offset?: string
  live?: string
  cursor?: string
  ifNoneMatch?: string
  signal: AbortSignal
  /** Called once when an SSE connection ends. */
  onEnd?: () => void
  /** For tests. */
  sseWindowMs?: number
  pollWindowMs?: number
}

let closing = new AbortController()

/** Ends every live read here as at the end of its time, with its offset, so its app goes on from there at the next server. */
export function endLiveReads(): void {
  closing.abort()
  closing = new AbortController()
}

/** What a reader gets for the entries stored: JSON messages, or none when the entries aren't for them. */
type MessagesOf = (entries: readonly unknown[]) => string[]

/** The protocol's HEAD: the tail offset, without a body. */
export async function headStream(stream: SegmentedStream, signal: AbortSignal): Promise<Response> {
  const at = await stream.tail(signal).catch(unavailable)
  return new Response(null, { headers: { ...COMMON, 'Content-Type': CONTENT_TYPE, 'Stream-Next-Offset': joinOffset(at) } })
}

function unavailable(error: unknown): never {
  if (error instanceof StreamReadError) throw error
  throw new StreamReadError(503, `The Durable Streams server could not be read: ${error instanceof Error ? error.message : error}`)
}

/** The protocol's GET, in its three modes. Throws StreamReadError for an answer other than 200, 204 or 304. */
export async function readStream(source: SegmentedStream, request: StreamRequest, messagesOf: MessagesOf): Promise<Response> {
  const { live, signal } = request
  if (live !== undefined && live !== 'long-poll' && live !== 'sse') throw new StreamReadError(400, 'live is long-poll or sse.')
  if (live && request.offset === undefined) throw new StreamReadError(400, 'A live read needs an offset.')
  const asked = source.parseOffset(request.offset)
  const position = asked ?? await source.tail(signal).catch(unavailable)

  if (live === 'sse') return sse(source, request, position, messagesOf)

  if (live === 'long-poll') {
    // Ends our wait even in the middle of the server's own: together they could outlast what the connection may be silent.
    const window = AbortSignal.any([AbortSignal.timeout(request.pollWindowMs ?? POLL_WINDOW_MS), closing.signal])
    const waiting = AbortSignal.any([signal, window])
    let next = position
    for (;;) {
      const chunk = await source.readAfter(next, true, waiting)
        .catch(error => window.aborted && !signal.aborted ? { entries: [], next, upToDate: true } : unavailable(error))
      next = chunk.next
      const messages = messagesOf(chunk.entries)
      const headers = { ...COMMON, 'Stream-Next-Offset': joinOffset(next), 'Stream-Cursor': responseCursor(request.cursor) }
      if (messages.length) return new Response(bodyOf(messages), { headers: { ...headers, 'Content-Type': CONTENT_TYPE, ...(chunk.upToDate ? { 'Stream-Up-To-Date': 'true' } : {}) } })
      // Entries that aren't for this reader don't end the wait.
      if (window.aborted) return new Response(null, { status: 204, headers: { ...headers, 'Stream-Up-To-Date': 'true' } })
    }
  }

  if (!asked) {
    return new Response('[]', { headers: { ...COMMON, 'Content-Type': CONTENT_TYPE, 'Stream-Next-Offset': joinOffset(position), 'Stream-Up-To-Date': 'true' } })
  }
  const chunk = await source.readAfter(position, false, signal).catch(unavailable)
  const body = bodyOf(messagesOf(chunk.entries))
  // The body is part of the tag: the same offsets can hold something else for this reader later (whom they follow changed).
  const etag = `"${joinOffset(position)}:${joinOffset(chunk.next)}:${Bun.hash(body).toString(36)}"`
  const headers = {
    ...COMMON,
    ETag: etag,
    'Stream-Next-Offset': joinOffset(chunk.next),
    ...(chunk.upToDate ? { 'Stream-Up-To-Date': 'true' } : {}),
  }
  if (request.ifNoneMatch === etag) return new Response(null, { status: 304, headers })
  return new Response(body, { headers: { ...headers, 'Content-Type': CONTENT_TYPE } })
}

function sse(source: SegmentedStream, request: StreamRequest, start: Position, messagesOf: MessagesOf): Response {
  const encoder = new TextEncoder()
  const reading = new AbortController()
  let ping: ReturnType<typeof setInterval> | undefined
  let ended = false
  const end = () => {
    if (ended) return
    ended = true
    clearInterval(ping)
    request.signal.removeEventListener('abort', end)
    reading.abort()
    request.onEnd?.()
  }
  if (request.signal.aborted) end()
  else request.signal.addEventListener('abort', end, { once: true })

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (text: string) => {
        if (ended) return
        try { controller.enqueue(encoder.encode(text)) } catch { end() }
      }
      const control = (next: Position, upToDate: boolean) => send(`event: control\ndata: ${JSON.stringify({
        streamNextOffset: joinOffset(next),
        streamCursor: responseCursor(request.cursor),
        ...(upToDate ? { upToDate: true } : {}),
      })}\n\n`)
      ping = setInterval(() => send(': ping\n\n'), PING_MS)
      void (async () => {
        const closeAt = Date.now() + (request.sseWindowMs ?? SSE_WINDOW_MS)
        let over = false
        const finish = () => {
          over = true
          reading.abort()
        }
        const late = setTimeout(finish, closeAt - Date.now())
        const { signal: closed } = closing
        closed.addEventListener('abort', finish, { once: true })
        let next = start
        let told = false
        let upToDate = false
        try {
          while (!ended && !over) {
            // The first read doesn't wait, so the client knows at once where it stands.
            const chunk = await source.readAfter(next, told, reading.signal)
            next = chunk.next
            upToDate = chunk.upToDate
            const messages = messagesOf(chunk.entries)
            if (messages.length) send(`event: data\ndata: ${bodyOf(messages)}\n\n`)
            // Nothing for this reader: the client's offset may lag, and is brought up at the end.
            if (messages.length || !told) control(next, chunk.upToDate)
            told = true
          }
        } catch (error) {
          if (!reading.signal.aborted) console.warn('[durableStreams] A live read ended:', error instanceof Error ? error.message : error)
        } finally {
          clearTimeout(late)
          closed.removeEventListener('abort', finish)
          if (told) control(next, upToDate)
          const open = !ended
          end()
          if (open) try { controller.close() } catch { /* already closed */ }
        }
      })()
    },
    cancel: end,
  })
  return new Response(stream, {
    headers: { ...COMMON, 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' },
  })
}
