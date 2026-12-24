/**
 * Live word of new posts, over the Durable Streams protocol
 * (https://github.com/durable-streams/durable-streams/blob/main/PROTOCOL.md).
 *
 * Writing: every public post Memory stores is noted here and appended, a moment later and in batches, to a JSON
 * stream on the Durable Streams server. Memory writes it, not the sidecar, because a timeline only has a post once
 * Memory has stored it.
 *
 * Reading: apps read one timeline's stream from Memory (GET /v1/streams/new-posts), which serves the protocol's read
 * side: catch-up, long-poll and SSE, from any offset. The viewer gets one `{"new":true}` for each post that timeline
 * may now have, and never who wrote it or what it says: the app then loads the timeline as always, where mutes,
 * blocks and filters apply. A dropped connection resumes from the last offset, so nothing in between is missed.
 *
 * Storage: the server keeps one stream per hour ("segments"). Each is closed when the next begins and expires an hour
 * after it ended, so what is kept stays small. Readers see a single stream with retention, as the protocol allows: an
 * offset is `<hour>_<offset in that hour>`, still opaque and in order, and one that is too old answers 410.
 */

const CONTENT_TYPE = 'application/json'
const HOUR_MS = 3_600_000
const FLUSH_MS = 500
const REQUEST_TIMEOUT_MS = 5_000
/** The server holds a long poll 20 s; past this it is stuck. */
const LONG_POLL_TIMEOUT_MS = 30_000
const MAX_BATCH = 500
const MAX_WAITING = 5_000
/** A post older than this isn't news to a timeline sorted by time; to its author's page, tag or thread it is. */
const RECENT_MS = 24 * HOUR_MS
const POLL_WINDOW_MS = 20_000
/** The protocol has servers end SSE connections about every minute; the client goes on from its offset. */
const SSE_WINDOW_MS = 55_000
const PING_MS = 15_000
const CURSOR_EPOCH_MS = Date.UTC(2024, 9, 9)
const CURSOR_INTERVAL_MS = 20_000

export type NewPost = {
  network: 'activitypods' | 'atproto'
  /** Every address its author (or who reposted it) is known by: WebID or actor address, DID. */
  authors: Array<string | null | undefined>
  hashtags?: string[] | null
  /** Its own address and those of the posts it answers. */
  uris?: Array<string | null | undefined>
  createdAt?: Date | null
}

/** A post as stored in the stream. */
export type NewPostSignal = { n: 'activitypods' | 'atproto', a: string[], t?: string[], u?: string[], at: number }

type Settings = { url: string, token: string }

function settings(): Settings | null {
  const url = (process.env.DURABLE_STREAMS_URL || '').trim().replace(/\/+$/, '')
  const token = (process.env.DURABLE_STREAMS_TOKEN || '').trim()
  return url && token ? { url, token } : null
}

export const newPostsStreamReady = () => settings() !== null

// ---------------------------------------------------------------------------
// Segments and offsets
// ---------------------------------------------------------------------------

/** An hour as ten digits (2026122403), so that text order is time order. */
export function segmentAt(time: number): string {
  return new Date(time).toISOString().slice(0, 13).replace(/[-T]/g, '')
}

function segmentStart(segment: string): number {
  const at = Date.UTC(+segment.slice(0, 4), +segment.slice(4, 6) - 1, +segment.slice(6, 8), +segment.slice(8, 10))
  return Number.isFinite(at) && segmentAt(at) === segment ? at : NaN
}

const nextSegment = (segment: string) => segmentAt(segmentStart(segment) + HOUR_MS)

type Position = { segment: string, offset: string }
const joinOffset = ({ segment, offset }: Position) => `${segment}_${offset}`

export class StreamReadError extends Error {
  constructor(readonly status: 400 | 410 | 503, message: string) {
    super(message)
    this.name = 'StreamReadError'
  }
}

/** Where a reader's offset is. Null: at the tail (`now`). */
export function parseOffset(value: string | undefined, now = Date.now()): Position | null {
  const oldest = segmentAt(now - HOUR_MS)
  if (value === undefined || value === '-1') return { segment: oldest, offset: '-1' }
  if (value === 'now') return null
  const match = /^(\d{10})_(-1|[A-Za-z0-9_.~-]{1,128})$/.exec(value)
  if (!match || match[2] === 'now' || Number.isNaN(segmentStart(match[1]!))) throw new StreamReadError(400, 'That offset is not one this stream gave.')
  const position = { segment: match[1]!, offset: match[2]! }
  if (position.segment < oldest) throw new StreamReadError(410, 'That offset is older than what this stream keeps. Read from now.')
  // One hour ahead is a stream just begun by a server whose clock is a little ahead.
  if (position.segment > segmentAt(now + HOUR_MS)) throw new StreamReadError(400, 'That offset is not one this stream gave.')
  return position
}

// ---------------------------------------------------------------------------
// The Durable Streams server
// ---------------------------------------------------------------------------

async function call(method: string, segment: string, init: { query?: string, headers?: Record<string, string>, body?: string, signal?: AbortSignal, timeout?: number } = {}): Promise<Response> {
  const server = settings()
  if (!server) throw new StreamReadError(503, 'Live updates are not set up here.')
  const timeout = AbortSignal.timeout(init.timeout ?? REQUEST_TIMEOUT_MS)
  return fetch(`${server.url}/new-posts/${segment}${init.query ? `?${init.query}` : ''}`, {
    method,
    headers: { ...init.headers, Authorization: `Bearer ${server.token}` },
    body: init.body,
    redirect: 'error',
    signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
  })
}

const isClosed = (response: Response) => response.headers.get('stream-closed')?.toLowerCase() === 'true'

/** Creates an hour's stream, or finds it there. False: it has been closed already. */
async function ensureSegment(segment: string): Promise<boolean> {
  const response = await call('PUT', segment, {
    headers: {
      'Content-Type': CONTENT_TYPE,
      'Stream-Expires-At': new Date(segmentStart(segment) + 2 * HOUR_MS).toISOString().replace('.000Z', 'Z'),
    },
  })
  await response.body?.cancel()
  if (response.status === 409) return false
  if (!response.ok) throw new Error(`creating the stream answered ${response.status}`)
  return !isClosed(response)
}

async function closeSegment(segment: string): Promise<void> {
  const response = await call('POST', segment, { headers: { 'Stream-Closed': 'true' } })
  await response.body?.cancel()
  if (!response.ok && response.status !== 404 && response.status !== 410) throw new Error(`closing the stream answered ${response.status}`)
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

let waiting: NewPostSignal[] = []
let flushTimer: ReturnType<typeof setTimeout> | null = null
let flushing: Promise<void> | null = null
let failures = 0
/** The hour being written to, once its stream is known to exist. */
let writingTo: string | null = null
/** Hours that ended and still have to be closed. */
const toClose = new Set<string>()

const unique = (values: Array<string | null | undefined>, most: number) =>
  [...new Set(values.filter((value): value is string => typeof value === 'string' && value.length > 0 && value.length <= 3072))].slice(0, most)

const tagKey = (tag: string) => tag.trim().replace(/^#/, '').toLowerCase()

/** Notes a public post (or repost) that Memory has just stored. Never throws and never waits. */
export function noteNewPost(post: NewPost): void {
  if (!settings()) return
  const tags = unique((post.hashtags ?? []).map(tagKey), 50)
  const uris = unique(post.uris ?? [], 4)
  // While the server is away the newest are kept: a reader needs one word of news, not all of them.
  if (waiting.length >= MAX_WAITING) waiting.shift()
  waiting.push({
    n: post.network,
    a: unique(post.authors, 6),
    ...(tags.length ? { t: tags } : {}),
    ...(uris.length ? { u: uris } : {}),
    at: post.createdAt?.getTime() || Date.now(),
  })
  scheduleFlush(FLUSH_MS)
}

function scheduleFlush(ms: number) {
  if (flushTimer) return
  flushTimer = setTimeout(() => {
    flushTimer = null
    void flushNewPosts()
  }, ms)
  flushTimer.unref?.()
}

/** Moves on to the current hour's stream when the last one ended, so readers of the last one are sent on. */
async function openSegment(): Promise<string> {
  let segment = segmentAt(Date.now())
  // Another copy of this server, its clock a little ahead, may have moved on already.
  if (writingTo && writingTo > segment) segment = writingTo
  if (segment === writingTo) return segment
  const before = writingTo ?? segmentAt(segmentStart(segment) - HOUR_MS)
  if (!await ensureSegment(segment)) {
    segment = nextSegment(segment)
    if (!await ensureSegment(segment)) throw new Error('the current stream is closed')
  }
  writingTo = segment
  if (before < segment) toClose.add(before)
  return segment
}

async function flushOnce(): Promise<void> {
  let segment = await openSegment()
  for (let moved = 0; waiting.length;) {
    const batch = waiting.slice(0, MAX_BATCH)
    const response = await call('POST', segment, { headers: { 'Content-Type': CONTENT_TYPE }, body: JSON.stringify(batch) })
    await response.body?.cancel()
    if (response.ok) {
      const sent = new Set(batch)
      waiting = waiting.filter(signal => !sent.has(signal))
      continue
    }
    const ended = response.status === 409 && isClosed(response)
    // The stream ended under us, or the server lost it: go on in the next one, or make it again.
    if ((ended || response.status === 404) && moved++ < 2) {
      if (ended) {
        const next = nextSegment(segment)
        await ensureSegment(next)
        writingTo = segment = next
      } else {
        writingTo = null
        segment = await openSegment()
      }
      continue
    }
    throw new Error(`the stream answered ${response.status}`)
  }
  // Last, so that an hour that won't close never holds up new posts.
  for (const ended of toClose) {
    await closeSegment(ended)
    toClose.delete(ended)
  }
}

/** Sends what waits. Tried again later, waiting longer each time, when the server doesn't answer. */
export async function flushNewPosts(): Promise<void> {
  if (flushing) {
    await flushing
    if (waiting.length) scheduleFlush(FLUSH_MS)
    return
  }
  flushing = flushOnce().then(() => {
    if (failures) console.info('[newPostsStream] The Durable Streams server answers again')
    failures = 0
  }, error => {
    failures++
    if (failures === 1 || failures % 20 === 0) console.warn('[newPostsStream] Could not write new posts:', error instanceof Error ? error.message : error)
    scheduleFlush(Math.min(FLUSH_MS * 2 ** failures, 60_000))
  }).finally(() => { flushing = null })
  await flushing
}

/** Keeps the current hour's stream in place even while no post comes in, so readers move on with the clock. */
export function startNewPostsStream(): void {
  if (!settings()) {
    console.info('[newPostsStream] DURABLE_STREAMS_URL and DURABLE_STREAMS_TOKEN are not set: apps check for new posts on a timer')
    return
  }
  void flushNewPosts()
  setInterval(() => { if (!failures) void flushNewPosts() }, 15_000).unref?.()
}

// ---------------------------------------------------------------------------
// Which posts a timeline cares about
// ---------------------------------------------------------------------------

export type TimelineOf =
  | { feed: 'following', authorIds: ReadonlySet<string> }
  | { feed: 'everything' | 'fediverse' | 'bluesky' }
  | { hashtag: string }
  | { authorIds: ReadonlySet<string> }
  | { threadUri: string }

export function signalMatcher(timeline: TimelineOf): (signal: NewPostSignal, now?: number) => boolean {
  if ('hashtag' in timeline) {
    const tag = tagKey(timeline.hashtag)
    return signal => signal.t?.includes(tag) ?? false
  }
  if ('threadUri' in timeline) return signal => signal.u?.includes(timeline.threadUri) ?? false
  const recent = (signal: NewPostSignal, now = Date.now()) => now - signal.at < RECENT_MS
  if (!('feed' in timeline)) return signal => signal.a.some(id => timeline.authorIds.has(id))
  if (timeline.feed === 'following') return (signal, now) => recent(signal, now) && signal.a.some(id => timeline.authorIds.has(id))
  if (timeline.feed === 'fediverse') return (signal, now) => signal.n === 'activitypods' && recent(signal, now)
  if (timeline.feed === 'bluesky') return (signal, now) => signal.n === 'atproto' && recent(signal, now)
  return recent
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

type Chunk = { signals: NewPostSignal[], next: Position, upToDate: boolean }

/** The tail of the current stream, which is made if no post has made it yet. */
async function tail(signal?: AbortSignal): Promise<Position> {
  let segment = segmentAt(Date.now())
  for (let tries = 0; tries < 3; tries++) {
    const response = await call('HEAD', segment, { signal })
    if (response.ok && !isClosed(response)) return { segment, offset: response.headers.get('stream-next-offset') ?? '-1' }
    if (response.ok) segment = nextSegment(segment)
    else if (response.status === 404) await ensureSegment(segment)
    else throw new Error(`the stream answered ${response.status}`)
  }
  throw new Error('no open stream was found')
}

/** What comes after a position, going on into the next hour's stream where one ends. With `wait`, holds for news at the tail. */
async function readAfter(position: Position, wait: boolean, signal?: AbortSignal): Promise<Chunk> {
  let { segment, offset } = position
  for (let moves = 0; moves < 4; moves++) {
    const query = new URLSearchParams(wait ? { live: 'long-poll', offset } : { offset }).toString()
    const response = await call('GET', segment, { query, signal, timeout: wait ? LONG_POLL_TIMEOUT_MS : undefined })
    if (response.status === 404 || response.status === 410) {
      await response.body?.cancel()
      if (segment < segmentAt(Date.now())) {
        // Nothing was written that hour, or it has expired since.
        segment = nextSegment(segment)
        offset = '-1'
      } else {
        await ensureSegment(segment)
        offset = '-1'
      }
      continue
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`the stream answered ${response.status}`)
    }
    const body = response.status === 204 ? [] : await response.json() as unknown
    const signals = Array.isArray(body) ? body.filter((entry): entry is NewPostSignal => Array.isArray(entry?.a) && typeof entry?.n === 'string') : []
    offset = response.headers.get('stream-next-offset') ?? offset
    if (isClosed(response)) {
      const next = { segment: nextSegment(segment), offset: '-1' }
      if (signals.length) return { signals, next, upToDate: false }
      segment = next.segment
      offset = next.offset
      continue
    }
    return { signals, next: { segment, offset }, upToDate: response.headers.get('stream-up-to-date') === 'true' }
  }
  return { signals: [], next: { segment, offset }, upToDate: false }
}

/** The protocol's cursor: the current 20 s interval, moved on when the client has it already. */
export function responseCursor(asked: string | undefined, now = Date.now()): string {
  const current = Math.floor((now - CURSOR_EPOCH_MS) / CURSOR_INTERVAL_MS)
  const given = asked && /^\d{1,15}$/.test(asked) ? Number(asked) : -1
  return String(given < current ? current : given + 1 + Math.floor(Math.random() * 180))
}

const NEWS = '{"new":true}'
const bodyOf = (count: number) => `[${Array(count).fill(NEWS).join(',')}]`
const COMMON = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }

export type StreamRequest = {
  offset?: string
  live?: string
  cursor?: string
  ifNoneMatch?: string
  timeline: TimelineOf
  signal: AbortSignal
  /** Called once when an SSE connection ends. */
  onEnd?: () => void
  /** For tests. */
  sseWindowMs?: number
}

/** The protocol's HEAD: the tail offset, without a body. */
export async function headNewPosts(signal: AbortSignal): Promise<Response> {
  const at = await tail(signal).catch(unavailable)
  return new Response(null, { headers: { ...COMMON, 'Content-Type': CONTENT_TYPE, 'Stream-Next-Offset': joinOffset(at) } })
}

function unavailable(error: unknown): never {
  if (error instanceof StreamReadError) throw error
  throw new StreamReadError(503, `The Durable Streams server could not be read: ${error instanceof Error ? error.message : error}`)
}

/** The protocol's GET, in its three modes. Throws StreamReadError for an answer other than 200, 204 or 304. */
export async function readNewPosts(request: StreamRequest): Promise<Response> {
  const { live, signal } = request
  if (live !== undefined && live !== 'long-poll' && live !== 'sse') throw new StreamReadError(400, 'live is long-poll or sse.')
  if (live && request.offset === undefined) throw new StreamReadError(400, 'A live read needs an offset.')
  const asked = parseOffset(request.offset)
  const position = asked ?? await tail(signal).catch(unavailable)
  const matches = signalMatcher(request.timeline)
  const countOf = (signals: NewPostSignal[]) => signals.filter(entry => matches(entry)).length

  if (live === 'sse') return sse(request, position, countOf)

  if (live === 'long-poll') {
    const until = Date.now() + POLL_WINDOW_MS
    let next = position
    for (;;) {
      const chunk = await readAfter(next, true, signal).catch(unavailable)
      next = chunk.next
      const count = countOf(chunk.signals)
      const headers = { ...COMMON, 'Stream-Next-Offset': joinOffset(next), 'Stream-Cursor': responseCursor(request.cursor) }
      if (count) return new Response(bodyOf(count), { headers: { ...headers, 'Content-Type': CONTENT_TYPE, ...(chunk.upToDate ? { 'Stream-Up-To-Date': 'true' } : {}) } })
      // Posts for other timelines don't end the wait. The server's own wait may run a little past ours.
      if (Date.now() >= until) return new Response(null, { status: 204, headers: { ...headers, 'Stream-Up-To-Date': 'true' } })
    }
  }

  if (!asked) {
    return new Response('[]', { headers: { ...COMMON, 'Content-Type': CONTENT_TYPE, 'Stream-Next-Offset': joinOffset(position), 'Stream-Up-To-Date': 'true' } })
  }
  const chunk = await readAfter(position, false, signal).catch(unavailable)
  const body = bodyOf(countOf(chunk.signals))
  // The body is part of the tag: whom the viewer follows can change what the same offsets hold.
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

function sse(request: StreamRequest, start: Position, countOf: (signals: NewPostSignal[]) => number): Response {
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
            const chunk = await readAfter(next, told, reading.signal)
            next = chunk.next
            upToDate = chunk.upToDate
            const count = countOf(chunk.signals)
            if (count) send(`event: data\ndata: ${bodyOf(count)}\n\n`)
            // Nothing for this timeline: the client's offset may lag, and is brought up at the end.
            if (count || !told) control(next, chunk.upToDate)
            told = true
          }
        } catch (error) {
          if (!reading.signal.aborted) console.warn('[newPostsStream] A live read ended:', error instanceof Error ? error.message : error)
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
