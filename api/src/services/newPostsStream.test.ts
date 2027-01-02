import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import { stream } from '@durable-streams/client'
import { endLiveReads, readStream, readsUnderWay, responseCursor, SegmentedStream, StreamReadError } from './durableStreams'
import { flushNewPosts, headNewPosts, noteNewPost, readNewPosts, sendLastNewPosts, signalMatcher, type NewPostSignal, type TimelineOf } from './newPostsStream'

const HOUR = 3_600_000
const hourly = new SegmentedStream('new-posts', HOUR, true)
const segmentAt = (time: number) => hourly.segmentAt(time)
const parseOffset = (value: string | undefined, now?: number) => hourly.parseOffset(value, now)

describe('offsets', () => {
  const now = Date.UTC(2026, 11, 24, 3, 20)
  test('name an hour and a place in it, and sort by time', () => {
    expect(segmentAt(now)).toBe('2026122403')
    expect(parseOffset('2026122403_0000_0042', now)).toEqual({ segment: '2026122403', offset: '0000_0042' })
    expect('2026122403_-1' < '2026122403_0000_0042').toBe(true)
    expect('2026122403_0000_0042' < '2026122404_-1').toBe(true)
  })
  test('the protocol\'s own: the start is the oldest hour kept, now is the tail', () => {
    expect(parseOffset(undefined, now)).toEqual({ segment: '2026122402', offset: '-1' })
    expect(parseOffset('-1', now)).toEqual({ segment: '2026122402', offset: '-1' })
    expect(parseOffset('now', now)).toBeNull()
  })
  test('one too old is gone, and one this stream never gave is refused', () => {
    const status = (value: string) => { try { parseOffset(value, now); return 200 } catch (error) { return (error as StreamReadError).status } }
    expect(status('2026122401_0000_0042')).toBe(410)
    for (const bad of ['', 'x', '2026122403', '2026122406_1', '2026139903_1', '2026122403_now', '2026122403_../x', '2026122403_a?b']) expect(status(bad)).toBe(400)
  })
})

test('a cursor never stays where the client had it', () => {
  const current = Number(responseCursor(undefined))
  expect(Number(responseCursor(String(current - 5)))).toBe(current)
  expect(Number(responseCursor(String(current)))).toBeGreaterThan(current)
})

test('each timeline hears of its own posts only', () => {
  const post: NewPostSignal = { n: 'activitypods', a: ['https://a.example/users/ada'], t: ['tides'], u: ['https://a.example/1', 'https://a.example/root'], at: Date.now() }
  const hears = (timeline: TimelineOf, signal = post) => signalMatcher(timeline)(signal)
  expect(hears({ feed: 'following', authorIds: new Set(['https://a.example/users/ada']) })).toBe(true)
  expect(hears({ feed: 'following', authorIds: new Set(['did:plc:other']) })).toBe(false)
  const forYou = (author: string, ...tags: string[]): TimelineOf => ({ feed: 'foryou', authorIds: new Set([author]), tags: new Set(tags) })
  expect(hears(forYou('https://a.example/users/ada'))).toBe(true)
  expect(hears(forYou('did:plc:other', 'tides'))).toBe(true)
  expect(hears(forYou('did:plc:other', 'tide'))).toBe(false)
  expect(hears({ feed: 'everything' })).toBe(true)
  expect(hears({ feed: 'fediverse' })).toBe(true)
  expect(hears({ feed: 'bluesky' })).toBe(false)
  expect(hears({ hashtag: '#Tides' })).toBe(true)
  expect(hears({ hashtag: 'tide' })).toBe(false)
  expect(hears({ threadUri: 'https://a.example/root' })).toBe(true)
  // An answer to an answer is news too, and so are answers to it from then on.
  const inThread = signalMatcher({ threadUri: 'https://a.example/x', known: new Set(['https://a.example/y']) })
  const answer = (...u: string[]) => inThread({ ...post, u })
  expect([answer('https://a.example/z2', 'https://a.example/z'), answer('https://a.example/z', 'https://a.example/y'), answer('https://a.example/z2', 'https://a.example/z')]).toEqual([false, true, true])
  // A post from last week, read in late, isn't at the top of a feed, but it is in its author's list.
  const old = { ...post, at: Date.now() - 7 * 24 * HOUR }
  expect(hears({ feed: 'everything' }, old)).toBe(false)
  expect(hears(forYou('did:plc:other', 'tides'), old)).toBe(false)
  expect(hears({ authorIds: new Set(['https://a.example/users/ada']) }, old)).toBe(true)
})

test('with no server set up, posts are not kept and reads say so', async () => {
  noteNewPost({ network: 'atproto', authors: ['did:plc:a'] })
  await expect(readNewPosts({ offset: 'now', timeline: { feed: 'everything' }, signal: new AbortController().signal })).rejects.toMatchObject({ status: 503 })
})

/**
 * Against a real Durable Streams server (streams/ in this repository), read with the protocol's own client:
 * DURABLE_STREAMS_TEST_URL=http://localhost:4437/v1/stream DURABLE_STREAMS_TEST_TOKEN=... bun test newPostsStream
 */
describe.skipIf(!process.env.DURABLE_STREAMS_TEST_URL)('on a Durable Streams server', () => {
  let api: ReturnType<typeof Bun.serve>
  let aborts: AbortController[]
  let day = 0
  let pollWindowMs: number | undefined
  const requests: string[] = []
  const following: TimelineOf = { feed: 'following', authorIds: new Set(['did:plc:ada']) }
  const ada = () => noteNewPost({ network: 'atproto', authors: ['did:plc:ada'] })
  const other = () => noteNewPost({ network: 'atproto', authors: ['did:plc:other'] })
  const until = async (check: () => boolean, ms = 5_000) => {
    for (const started = performance.now(); !check() && performance.now() - started < ms;) await Bun.sleep(20)
    expect(check()).toBe(true)
  }

  beforeEach(() => {
    process.env.DURABLE_STREAMS_URL = `${process.env.DURABLE_STREAMS_TEST_URL}/test-${crypto.randomUUID()}`
    process.env.DURABLE_STREAMS_TOKEN = process.env.DURABLE_STREAMS_TEST_TOKEN
    // Each test in an hour of its own, later than the last one's, as the writer only moves forward.
    setSystemTime(new Date(Math.ceil(Date.now() / HOUR) * HOUR + (++day) * 24 * HOUR + 20 * 60_000))
    aborts = []
    requests.length = 0
    pollWindowMs = undefined
    api = Bun.serve({
      port: 0, idleTimeout: 30,
      async fetch(request) {
        const query = new URL(request.url).searchParams
        requests.push(String(query))
        if (request.method === 'HEAD') return headNewPosts(request.signal)
        try {
          return await readNewPosts({
            offset: query.get('offset') ?? undefined, live: query.get('live') ?? undefined, cursor: query.get('cursor') ?? undefined,
            ifNoneMatch: request.headers.get('if-none-match') ?? undefined, timeline: following, signal: request.signal, sseWindowMs: 60_000, pollWindowMs,
          })
        } catch (error) {
          return new Response(null, { status: (error as StreamReadError).status ?? 500 })
        }
      },
    })
  })
  afterEach(async () => {
    for (const abort of aborts) abort.abort()
    await api.stop(true)
    setSystemTime()
    delete process.env.DURABLE_STREAMS_URL
    delete process.env.DURABLE_STREAMS_TOKEN
  })

  async function follow(offset: string, live: 'sse' | 'long-poll' | false) {
    const abort = new AbortController()
    aborts.push(abort)
    const news: unknown[] = []
    const reading = await stream<{ new: boolean }>({ url: api.url.href, offset, live, json: true, signal: abort.signal, warnOnHttp: false })
    reading.subscribeJson(async batch => { news.push(...batch.items) })
    return { news, reading, stop: () => abort.abort() }
  }

  for (const live of ['sse', 'long-poll'] as const) {
    test(`${live}: the client hears within a moment of a followed account's post, and of nobody else's`, async () => {
      const { news } = await follow('now', live)
      await Bun.sleep(200)
      other()
      ada()
      const noted = performance.now()
      await until(() => news.length === 1)
      expect(performance.now() - noted).toBeLessThan(2_000)
      expect(news).toEqual([{ new: true }])
      await Bun.sleep(300)
      expect(news).toHaveLength(1)
    }, 15_000)
  }

  test('more readers than the process may have requests out share one wait, until the last of them leaves', async () => {
    const heard: number[] = []
    // Asked for here and not over HTTP, where this test's own requests would be too many.
    const readers = await Promise.all(Array.from({ length: 300 }, async (_, at) => {
      const abort = new AbortController()
      aborts.push(abort)
      const response = await readNewPosts({ offset: 'now', live: 'sse', timeline: following, signal: abort.signal, sseWindowMs: 60_000 })
      void (async () => {
        const decoder = new TextDecoder()
        for await (const part of response.body as any) if (decoder.decode(part).includes('event: data')) heard.push(at)
      })().catch(() => {})
      return abort
    }))
    await until(() => readsUnderWay() === 1)
    // Requests are left for everything else.
    expect((await fetch(new URL('/health', process.env.DURABLE_STREAMS_URL), { signal: AbortSignal.timeout(2_000) })).status).toBe(200)
    readers[0]!.abort()
    await Bun.sleep(100)
    expect(readsUnderWay()).toBe(1)
    ada()
    await until(() => heard.length === 299)
    expect(heard).not.toContain(0)
    for (const abort of readers) abort.abort()
    await until(() => readsUnderWay() === 0)
  }, 15_000)

  test('as many accounts, each waiting on a stream of its own, leave requests for everything else', async () => {
    const abort = new AbortController()
    aborts.push(abort)
    await Promise.all(Array.from({ length: 300 }, async (_, at) => {
      const own = new SegmentedStream(`accounts/${at}`, 24 * HOUR, false)
      const response = await readStream(own, { offset: 'now', live: 'sse', signal: abort.signal, sseWindowMs: 60_000 }, () => [])
      void (async () => { for await (const _ of response.body as any); })().catch(() => {})
    }))
    await until(() => readsUnderWay() === 300)
    await Bun.sleep(300)
    expect((await fetch(new URL('/health', process.env.DURABLE_STREAMS_URL), { signal: AbortSignal.timeout(2_000) })).status).toBe(200)
    abort.abort()
    await until(() => readsUnderWay() === 0)
  }, 15_000)

  test('a long poll ends on time though the server would hold on, and nothing after it is missed', async () => {
    pollWindowMs = 1_000
    const tail = (await fetch(api.url, { method: 'HEAD' })).headers.get('stream-next-offset')!
    const started = performance.now()
    setTimeout(other, 200)
    const answer = await fetch(`${api.url}?offset=${tail}&live=long-poll`)
    expect(answer.status).toBe(204)
    expect(performance.now() - started).toBeLessThan(3_000)
    ada()
    const next = await fetch(`${api.url}?offset=${answer.headers.get('stream-next-offset')}&live=long-poll`)
    expect(await next.json()).toEqual([{ new: true }])
  }, 15_000)

  test('a server that stops sends its readers on, and they miss nothing', async () => {
    const { news } = await follow('now', 'sse')
    await until(() => readsUnderWay() === 1)
    const asked = requests.length
    endLiveReads()
    ada()
    await until(() => news.length === 1)
    // By itself the client asked again, from its offset.
    expect(requests.length).toBeGreaterThan(asked)
  }, 15_000)

  test('after a dropped connection the client goes on from its offset and misses nothing', async () => {
    const first = await follow('now', 'sse')
    await Bun.sleep(200)
    ada()
    await until(() => first.news.length === 1)
    const offset = first.reading.offset
    first.stop()
    ada(); other(); ada()
    await flushNewPosts()
    const second = await follow(offset, 'sse')
    await until(() => second.news.length === 2)
    await Bun.sleep(300)
    expect(second.news).toHaveLength(2)
  }, 15_000)

  test('readers move on by themselves when the hour ends, live or later', async () => {
    const live = await follow('now', 'sse')
    await Bun.sleep(200)
    ada()
    await until(() => live.news.length === 1)
    const offset = live.reading.offset
    setSystemTime(new Date(Date.now() + HOUR))
    ada()
    await until(() => live.news.length === 2)
    // One who was away over the turn of the hour.
    const later = await follow(offset, false)
    await until(() => later.news.length === 1)
    // And one who was away too long is told so.
    const answer = await fetch(`${api.url}?offset=${segmentAt(Date.now() - 2 * HOUR)}_-1`)
    expect(answer.status).toBe(410)
  }, 20_000)

  test('catch-up: headers, ETag and an empty tail are as the protocol says', async () => {
    ada(); other(); ada()
    await flushNewPosts()
    const answer = await fetch(`${api.url}?offset=-1`)
    expect(await answer.json()).toEqual([{ new: true }, { new: true }])
    expect(answer.headers.get('stream-up-to-date')).toBe('true')
    const next = answer.headers.get('stream-next-offset')!
    const again = await fetch(`${api.url}?offset=-1`, { headers: { 'If-None-Match': answer.headers.get('etag')! } })
    expect(again.status).toBe(304)
    const empty = await fetch(`${api.url}?offset=${next}`)
    expect(empty.status).toBe(200)
    expect(await empty.json()).toEqual([])
    expect(empty.headers.get('stream-next-offset')).toBe(next)
    const head = await fetch(api.url, { method: 'HEAD' })
    expect(head.headers.get('stream-next-offset')).toBe(next)
    expect((await fetch(`${api.url}?live=sse`)).status).toBe(400)
    expect((await fetch(`${api.url}?offset=now&live=maybe`)).status).toBe(400)
  }, 15_000)

  test('a server that stops sends what came while a batch was on its way too', async () => {
    await flushNewPosts()
    const from = (await headNewPosts(new AbortController().signal)).headers.get('stream-next-offset')!
    noteNewPost({ network: 'atproto', authors: ['did:plc:first'] })
    const underWay = flushNewPosts()
    noteNewPost({ network: 'atproto', authors: ['did:plc:second'] })
    await sendLastNewPosts(2_000)
    await underWay
    const answer = await readNewPosts({ offset: from, timeline: { feed: 'everything' }, signal: new AbortController().signal })
    expect(await answer.json()).toHaveLength(2)
  })

  test('posts noted while the server is away are sent once it is back', async () => {
    const url = process.env.DURABLE_STREAMS_URL
    process.env.DURABLE_STREAMS_URL = 'http://127.0.0.1:9/v1/stream'
    ada()
    await flushNewPosts()
    process.env.DURABLE_STREAMS_URL = url
    await flushNewPosts()
    expect(await (await fetch(`${api.url}?offset=-1`)).json()).toEqual([{ new: true }])
  }, 15_000)
})
