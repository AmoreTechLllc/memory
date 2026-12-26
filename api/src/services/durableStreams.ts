/**
 * The Durable Streams server (streams/ in this repository), and the protocol's read side for what Memory serves from it
 * (https://github.com/durable-streams/durable-streams/blob/main/PROTOCOL.md).
 *
 * Memory keeps every stream in segments, one per period, so that what is kept stays small: each expires a period after
 * it ended. Readers see a single stream with retention, as the protocol allows: an offset is
 * `<segment>_<offset in that segment>`, still opaque and in order, and one that is too old answers 410.
 */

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

type Chunk = { entries: unknown[], next: Position, upToDate: boolean }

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

  async call(method: string, segment: string, init: { query?: string, headers?: Record<string, string>, body?: string, signal?: AbortSignal, timeout?: number } = {}): Promise<Response> {
    const server = streamSettings()
    if (!server) throw new StreamReadError(503, 'Live updates are not set up here.')
    const timeout = AbortSignal.timeout(init.timeout ?? REQUEST_TIMEOUT_MS)
    return fetch(`${server.url}/${this.path}/${segment}${init.query ? `?${init.query}` : ''}`, {
      method,
      headers: { ...init.headers, Authorization: `Bearer ${server.token}` },
      body: init.body,
      redirect: 'error',
      signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    })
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
  async tail(signal?: AbortSignal): Promise<Position> {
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
  async readAfter(position: Position, wait: boolean, signal?: AbortSignal): Promise<Chunk> {
    let { segment, offset } = position
    for (let moves = 0; moves < 4; moves++) {
      const over = !this.closes && segment < this.segmentAt(Date.now() - LATE_MS)
      const holds = wait && !over
      const query = new URLSearchParams(holds ? { live: 'long-poll', offset } : { offset }).toString()
      const response = await this.call('GET', segment, { query, signal, timeout: holds ? LONG_POLL_TIMEOUT_MS : undefined })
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
}

/** What a reader gets for the entries stored: JSON messages, or none when the entries aren't for them. */
type MessagesOf = (entries: unknown[]) => string[]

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
    const until = Date.now() + POLL_WINDOW_MS
    let next = position
    for (;;) {
      const chunk = await source.readAfter(next, true, signal).catch(unavailable)
      next = chunk.next
      const messages = messagesOf(chunk.entries)
      const headers = { ...COMMON, 'Stream-Next-Offset': joinOffset(next), 'Stream-Cursor': responseCursor(request.cursor) }
      if (messages.length) return new Response(bodyOf(messages), { headers: { ...headers, 'Content-Type': CONTENT_TYPE, ...(chunk.upToDate ? { 'Stream-Up-To-Date': 'true' } : {}) } })
      // Entries that aren't for this reader don't end the wait. The server's own wait may run a little past ours.
      if (Date.now() >= until) return new Response(null, { status: 204, headers: { ...headers, 'Stream-Up-To-Date': 'true' } })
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
        const late = setTimeout(() => reading.abort(), closeAt - Date.now())
        let next = start
        let told = false
        let upToDate = false
        try {
          while (!ended && Date.now() < closeAt) {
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
