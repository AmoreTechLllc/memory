import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import { stream } from '@durable-streams/client'
import Elysia from 'elysia'
import atBridgeWebhookPlugin from '../routes/atBridgeWebhook'
import { headAccountStream, noteAccountChanges, readAccountStream } from './accountStream'
import type { StreamReadError } from './durableStreams'

const DAY = 24 * 3_600_000
const account = (name: string) => `https://pod.example/${name}`
const userOf = (name: string) => ({ getWebId: () => account(name) }) as any

test('with no server set up, changes are let go and reads say so', async () => {
  expect(await noteAccountChanges([{ account: account('ada'), what: 'activity' }])).toBe(false)
  await expect(readAccountStream(userOf('ada'), { offset: 'now', signal: new AbortController().signal })).rejects.toMatchObject({ status: 503 })
})

describe('the webhook', () => {
  const app = new Elysia({ aot: false }).use(atBridgeWebhookPlugin)
  const send = (body: unknown, secret?: string) => app.handle(new Request('http://memory/at/webhook/account-events', {
    method: 'POST', headers: { 'content-type': 'application/json', ...(secret ? { 'x-bridge-secret': secret } : {}) }, body: JSON.stringify(body),
  }))
  const events = [{ account: account('ada'), what: 'activity' }]
  const before = process.env.FIREHOSE_BRIDGE_SECRET
  beforeEach(() => { process.env.FIREHOSE_BRIDGE_SECRET = 'bridge-secret' })
  afterEach(() => {
    if (before === undefined) delete process.env.FIREHOSE_BRIDGE_SECRET
    else process.env.FIREHOSE_BRIDGE_SECRET = before
  })

  test('takes changes from the sidecar alone, and only kinds it knows', async () => {
    expect((await send({ events })).status).toBe(401)
    expect((await send({ events }, 'another-word')).status).toBe(401)
    expect((await send({ events: [{ account: account('ada'), what: 'password' }] }, 'bridge-secret')).status).toBe(422)
    const taken = await send({ events }, 'bridge-secret')
    expect([taken.status, await taken.json()]).toEqual([200, { stored: false }])
  })

  test('asks for them again when the stream could not be written', async () => {
    process.env.DURABLE_STREAMS_URL = 'http://127.0.0.1:9/v1/stream'
    process.env.DURABLE_STREAMS_TOKEN = 'token'
    try {
      expect((await send({ events }, 'bridge-secret')).status).toBe(503)
    } finally {
      delete process.env.DURABLE_STREAMS_URL
      delete process.env.DURABLE_STREAMS_TOKEN
    }
  })
})

/** Against a real Durable Streams server, as newPostsStream.test.ts. */
describe.skipIf(!process.env.DURABLE_STREAMS_TEST_URL)('on a Durable Streams server', () => {
  let api: ReturnType<typeof Bun.serve>
  let abort: AbortController
  beforeEach(() => {
    abort = new AbortController()
    process.env.DURABLE_STREAMS_URL = `${process.env.DURABLE_STREAMS_TEST_URL}/test-${crypto.randomUUID()}`
    process.env.DURABLE_STREAMS_TOKEN = process.env.DURABLE_STREAMS_TEST_TOKEN
    setSystemTime(new Date(Math.ceil(Date.now() / DAY) * DAY + 40 * DAY + DAY / 2))
    api = Bun.serve({
      port: 0, idleTimeout: 30,
      async fetch(request) {
        const url = new URL(request.url)
        const user = userOf(url.pathname.slice(1))
        if (request.method === 'HEAD') return headAccountStream(user, request.signal)
        try {
          return await readAccountStream(user, {
            offset: url.searchParams.get('offset') ?? undefined, live: url.searchParams.get('live') ?? undefined, signal: request.signal,
          })
        } catch (error) {
          return new Response(null, { status: (error as StreamReadError).status ?? 500 })
        }
      },
    })
  })
  afterEach(async () => {
    abort.abort()
    await api.stop(true)
    setSystemTime()
    delete process.env.DURABLE_STREAMS_URL
    delete process.env.DURABLE_STREAMS_TOKEN
  })
  const follow = async (name: string, offset: string, live: 'sse' | 'long-poll' | false = 'sse') => {
    const own = new AbortController()
    const heard: unknown[] = []
    const reading = await stream({ url: `${api.url}${name}`, offset, live, json: true, signal: AbortSignal.any([abort.signal, own.signal]), warnOnHttp: false })
    reading.subscribeJson(async batch => { heard.push(...batch.items) })
    return { heard, reading, stop: () => own.abort() }
  }
  const until = async (check: () => boolean) => {
    for (const started = performance.now(); !check() && performance.now() - started < 5_000;) await Bun.sleep(20)
    expect(check()).toBe(true)
  }

  test('an account hears of its own changes within a moment, and never of another\'s', async () => {
    const ada = await follow('ada', 'now')
    const poll = await follow('ada', 'now', 'long-poll')
    const bob = await follow('bob', 'now')
    await Bun.sleep(200)
    const sent = performance.now()
    await noteAccountChanges([
      { account: account('ada'), what: 'activity' }, { account: account('ada'), what: 'activity' }, { account: account('ada'), what: 'chat' },
      { account: 'not an address', what: 'activity' },
    ])
    await until(() => ada.heard.length === 2 && poll.heard.length === 2)
    expect(performance.now() - sent).toBeLessThan(2_000)
    expect(ada.heard).toEqual([{ changed: 'activity' }, { changed: 'chat' }])
    await Bun.sleep(300)
    expect(bob.heard).toEqual([])
  }, 15_000)

  test('what came while nobody was connected is there on return, also the day after', async () => {
    const first = await follow('eve', 'now')
    await Bun.sleep(200)
    const offset = first.reading.offset
    first.stop()
    await noteAccountChanges([{ account: account('eve'), what: 'chat' }])
    const back = await follow('eve', offset)
    await until(() => back.heard.length === 1)
    back.stop()
    setSystemTime(new Date(Date.now() + DAY))
    await noteAccountChanges([{ account: account('eve'), what: 'activity' }])
    const later = await follow('eve', offset)
    await until(() => later.heard.length === 2)
    expect(later.heard).toEqual([{ changed: 'chat' }, { changed: 'activity' }])
    // And it is live from there on.
    await noteAccountChanges([{ account: account('eve'), what: 'chat' }])
    await until(() => later.heard.length === 3)
    setSystemTime(new Date(Date.now() + DAY))
    expect((await fetch(`${api.url}eve?offset=${offset}`)).status).toBe(410)
  }, 20_000)

  test('the server\'s addresses don\'t name the account', async () => {
    const asked: string[] = []
    const real = globalThis.fetch
    globalThis.fetch = ((url: any, init: any) => { asked.push(String(url)); return real(url, init) }) as typeof fetch
    try {
      await noteAccountChanges([{ account: account('mallory'), what: 'chat' }])
    } finally {
      globalThis.fetch = real
    }
    expect(asked.length).toBeGreaterThan(0)
    expect(asked.join()).not.toContain('mallory')
  })
})
