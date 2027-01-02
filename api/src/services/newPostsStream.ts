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
 * Storage: one segment per hour (services/durableStreams). Each is closed when the next begins and expires an hour after
 * it ended.
 */

import { headStream, isClosed, readStream, SegmentedStream, streamSettings, type StreamRequest } from './durableStreams'

const HOUR_MS = 3_600_000
const FLUSH_MS = 500
const MAX_BATCH = 500
const MAX_WAITING = 5_000
/** A post older than this isn't news to a timeline sorted by time; to its author's page, tag or thread it is. */
const RECENT_MS = 24 * HOUR_MS

const posts = new SegmentedStream('new-posts', HOUR_MS, true)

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
  if (!streamSettings()) return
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
  let segment = posts.segmentAt(Date.now())
  // Another copy of this server, its clock a little ahead, may have moved on already.
  if (writingTo && writingTo > segment) segment = writingTo
  if (segment === writingTo) return segment
  const before = writingTo ?? posts.segmentAt(posts.startOf(segment) - HOUR_MS)
  if (!await posts.ensure(segment)) {
    segment = posts.next(segment)
    if (!await posts.ensure(segment)) throw new Error('the current stream is closed')
  }
  writingTo = segment
  if (before < segment) toClose.add(before)
  return segment
}

async function flushOnce(): Promise<void> {
  let segment = await openSegment()
  for (let moved = 0; waiting.length;) {
    const batch = waiting.slice(0, MAX_BATCH)
    const response = await posts.append(segment, batch)
    if (response.ok) {
      const sent = new Set(batch)
      waiting = waiting.filter(signal => !sent.has(signal))
      continue
    }
    const ended = response.status === 409 && isClosed(response)
    // The stream ended under us, or the server lost it: go on in the next one, or make it again.
    if ((ended || response.status === 404) && moved++ < 2) {
      if (ended) {
        const next = posts.next(segment)
        await posts.ensure(next)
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
    await posts.close(ended)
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

/** Sends all that waits before this server goes, for as long as it may take. What came while a batch was on its way is sent too. */
export async function sendLastNewPosts(forMs: number): Promise<void> {
  const until = Date.now() + forMs
  const trying = async () => {
    for (let again = false; (waiting.length || flushing) && Date.now() < until; again = true) {
      if (again && failures) await new Promise(resolve => setTimeout(resolve, 200))
      await flushNewPosts()
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([trying(), new Promise(resolve => { timer = setTimeout(resolve, forMs) })])
  clearTimeout(timer)
}

/** Keeps the current hour's stream in place even while no post comes in, so readers move on with the clock. */
export function startNewPostsStream(): void {
  if (!streamSettings()) {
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
  /** Followed people and followed tags (lower case, without the #). */
  | { feed: 'foryou', authorIds: ReadonlySet<string>, tags: ReadonlySet<string> }
  | { feed: 'everything' | 'fediverse' | 'bluesky' }
  | { hashtag: string }
  | { authorIds: ReadonlySet<string> }
  /** `known`: every address that a post of the conversation has. An answer to one of them joins them. */
  | { threadUri: string, known?: Set<string> }

export function signalMatcher(timeline: TimelineOf): (signal: NewPostSignal, now?: number) => boolean {
  if ('hashtag' in timeline) {
    const tag = tagKey(timeline.hashtag)
    return signal => signal.t?.includes(tag) ?? false
  }
  if ('threadUri' in timeline) {
    const known = timeline.known ?? new Set<string>()
    known.add(timeline.threadUri)
    return signal => {
      if (!signal.u?.some(uri => known.has(uri))) return false
      known.add(signal.u[0]!)
      return true
    }
  }
  const recent = (signal: NewPostSignal, now = Date.now()) => now - signal.at < RECENT_MS
  if (!('feed' in timeline)) return signal => signal.a.some(id => timeline.authorIds.has(id))
  if (timeline.feed === 'following') return (signal, now) => recent(signal, now) && signal.a.some(id => timeline.authorIds.has(id))
  if (timeline.feed === 'foryou') {
    return (signal, now) => recent(signal, now)
      && (signal.a.some(id => timeline.authorIds.has(id)) || (signal.t?.some(tag => timeline.tags.has(tag)) ?? false))
  }
  if (timeline.feed === 'fediverse') return (signal, now) => signal.n === 'activitypods' && recent(signal, now)
  if (timeline.feed === 'bluesky') return (signal, now) => signal.n === 'atproto' && recent(signal, now)
  return recent
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

const NEWS = '{"new":true}'

/** The protocol's HEAD: the tail offset, without a body. */
export const headNewPosts = (signal: AbortSignal) => headStream(posts, signal)

const isSignal = (entry: any): entry is NewPostSignal => Array.isArray(entry?.a) && typeof entry?.n === 'string'

/** The protocol's GET, in its three modes. Throws StreamReadError for an answer other than 200, 204 or 304. */
export function readNewPosts({ timeline, ...request }: StreamRequest & { timeline: TimelineOf }): Promise<Response> {
  const matches = signalMatcher(timeline)
  return readStream(posts, request, entries => entries.filter(entry => isSignal(entry) && matches(entry)).map(() => NEWS))
}
