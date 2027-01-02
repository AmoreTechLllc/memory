import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { readOnceArrived, requestConversationRefresh, resetConversationRefreshAsks } from './conversationRefresh'

const asks: Array<{ authorization: string | null; body: unknown }> = []
let server: ReturnType<typeof Bun.serve>
const saved = { url: process.env.FEDIFY_SIDECAR_URL, token: process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN }

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      asks.push({ authorization: request.headers.get('authorization'), body: await request.json() })
      return new Response('{"status":"started"}', { status: 202 })
    },
  })
  process.env.FEDIFY_SIDECAR_URL = `http://127.0.0.1:${server.port}/`
  process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN = 'sidecar-token'
})

afterAll(() => {
  server.stop(true)
  process.env.FEDIFY_SIDECAR_URL = saved.url
  process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN = saved.token
})

afterEach(() => {
  asks.length = 0
  resetConversationRefreshAsks()
})

const settle = () => new Promise(resolve => setTimeout(resolve, 50))

describe('requestConversationRefresh', () => {
  it('asks the sidecar once per thread in a minute, with its token', async () => {
    const post = 'https://origin.example/users/alice/statuses/1'
    expect(requestConversationRefresh(post, 1_000)).toBe(true)
    expect(requestConversationRefresh(post, 30_000)).toBe(false)
    await settle()
    expect(asks).toEqual([{ authorization: 'Bearer sidecar-token', body: { postId: post } }])
    expect(requestConversationRefresh(post, 62_000)).toBe(true)
  })

  it('asks for nothing but remote https posts', () => {
    expect(requestConversationRefresh('at://did:plc:abc/app.bsky.feed.like/1')).toBe(false)
    expect(requestConversationRefresh('at://did:plc:abc/app.bsky.feed.post/1')).toBe(true)
    expect(requestConversationRefresh('http://origin.example/notes/1')).toBe(false)
    expect(requestConversationRefresh('https://user:pw@origin.example/notes/1')).toBe(false)
    expect(requestConversationRefresh('not a url')).toBe(false)
  })

  it('does nothing without a sidecar address or token', () => {
    process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN = ''
    const previous = process.env.SIDECAR_TOKEN
    process.env.SIDECAR_TOKEN = ''
    try {
      expect(requestConversationRefresh('https://origin.example/notes/2')).toBe(false)
    } finally {
      process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN = 'sidecar-token'
      process.env.SIDECAR_TOKEN = previous
    }
  })
})

describe('readOnceArrived', () => {
  const post = 'https://origin.example/users/alice/statuses/9'

  it('gives the post once it has come, and stops reading', async () => {
    let reads = 0
    expect(await readOnceArrived(post, async () => ++reads === 3 ? 'post' : undefined, { waitMs: 1_000, everyMs: 5 })).toBe('post')
    expect(reads).toBe(3)
  })

  it('gives up in time, and does not wait again for the same post', async () => {
    expect(await readOnceArrived(post, async () => undefined, { waitMs: 30, everyMs: 5 })).toBeUndefined()
    let reads = 0
    expect(await readOnceArrived(post, async () => { reads += 1; return 'post' }, { waitMs: 1_000, everyMs: 5 })).toBeUndefined()
    expect(reads).toBe(0)
  })
})
