import { afterAll, beforeAll, expect, test } from 'bun:test'
import { conversationOrder, hasWords, postsAbout } from './linkConversation'

const post = (author: string, content: string, more = {}) => ({ content, authorWebId: author, createdAt: '2026-12-26T10:00:00Z', ...more })
const LINK = '<p><a href="https://news.example/tides">https://news.example/tides</a></p>'
const before = { url: process.env.FEDIFY_SIDECAR_URL, token: process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN }
let sidecar: ReturnType<typeof Bun.serve>
const asked: unknown[] = []

beforeAll(() => {
  sidecar = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: async (request) => {
    asked.push([new URL(request.url).pathname, await request.json()])
    return Response.json({ posts: [{ uri: 'at://did:plc:a/app.bsky.feed.post/1' }, { uri: 'at://did:plc:a/app.bsky.feed.post/1' }, { uri: 'https://a.example/s/1' }, { uri: 'http://127.0.0.1/s' }, { uri: 'javascript:alert(1)' }, null, {}] })
  } })
  process.env.FEDIFY_SIDECAR_URL = sidecar.url.origin
  process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN = 'sidecar-token'
})
afterAll(() => {
  sidecar.stop(true)
  for (const [key, value] of [['FEDIFY_SIDECAR_URL', before.url], ['MEMORY_DISCOVERY_SIDECAR_TOKEN', before.token]] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

test('posts are asked for by the page alone, and only real addresses are used, once', async () => {
  expect(await postsAbout('https://news.example/tides')).toEqual(['at://did:plc:a/app.bsky.feed.post/1', 'https://a.example/s/1'])
  expect(asked).toEqual([['/internal/discovery/link-posts', { url: 'https://news.example/tides' }]])
})

test('a post with only the link, its title or hashtags says nothing about it', () => {
  expect(hasWords(LINK, 'The tides are rising')).toBe(false)
  expect(hasWords(`The tides are rising! ${LINK} #tides #climate`, 'The tides are rising')).toBe(false)
  expect(hasWords(`${LINK} We lost the lower road to this last winter`, 'The tides are rising')).toBe(true)
  expect(hasWords(`潮位の上昇について詳しく書かれた良い記事です ${LINK}`, null)).toBe(true)
})

test('people the reader follows come first, then words, then what drew answers, one post each', () => {
  const words = 'This is well worth reading today'
  const order = conversationOrder([
    post('bot', LINK, { likeCount: 90 }),
    post('quiet', words),
    post('loud', words, { likeCount: 5 }),
    post('friend', LINK),
    post('loud', `${words} again`, { likeCount: 2 }),
  ], new Set(['friend']), null)
  expect(order.map(({ item, followed }) => [item.authorWebId, followed])).toEqual([['friend', true], ['loud', false], ['quiet', false], ['bot', false]])
  expect(order[1]!.item.content).toBe(words)
})
