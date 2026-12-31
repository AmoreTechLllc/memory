import { afterAll, beforeEach, describe, expect, it } from 'bun:test'
import User from '../decorater/User'
import { listPostedStories, pastStories, postStory, storiesOf, storyMedia, storyMediaPath, storyMediaTarget } from './PodStories'

const BOB = 'https://pod.example/bob'
const [LIVE, NEW, OLD] = ['3mbf2vtakc22a', '3mbf2vtakc22b', '3mbf2vtakc22c']
const DAN = 'did:plc:abcdefghijklmnopqrstuvwx'
const CDN = 'https://media.example/abc.jpg'
const story = (id: string, over: object = {}) => ({
  id, uri: `https://pod.example/alice/data/stories/${id}`, author: BOB, type: 'image', alt: 'Waves', text: 'Low tide #Beach', warning: null, seconds: 5,
  width: 1080, height: 1920, createdAt: '2026-12-28T01:00:00.000Z', expiresAt: '2026-12-29T01:00:00.000Z', media: { url: CDN, type: 'image/jpeg' }, ...over,
})

let status = 200
const calls: { method: string, path: string, range: string | null, auth: string | null, body: any }[] = []
const pod = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request) {
    const url = new URL(request.url)
    const range = request.headers.get('range')
    calls.push({ method: request.method, path: `${url.pathname}${url.search}`, range, auth: request.headers.get('authorization'), body: await request.json().catch(() => null) })
    if (status !== 200) return Response.json({ type: 'x', message: 'secret detail' }, { status })
    if (url.pathname === `/api/stories/${OLD}/media`) {
      return new Response('jp', { status: range ? 206 : 200, headers: { 'Content-Type': 'image/jpeg', 'Content-Range': 'bytes 0-1/10', 'Set-Cookie': 'a=b' } })
    }
    if (url.pathname === `/api/stories/${NEW}/media`) return new Response('<script>', { headers: { 'Content-Type': 'text/html' } })
    if (url.pathname === '/api/stories/past') return Response.json({ items: [story(OLD, { media: null })], next: '2026-12-20T00:00:00.000Z' })
    if (url.pathname === '/api/stories/account') {
      if (url.searchParams.get('did') === DAN) return Response.json({ account: { uri: null, did: DAN }, unseen: true, items: [{ ...story(LIVE), unseen: true }] })
      const none = url.searchParams.get('did') !== 'did:web:bob'
      return Response.json(none ? { account: null, unseen: false, items: [] } : { account: { uri: BOB, did: 'did:web:bob' }, unseen: true, items: [{ ...story(LIVE), unseen: true }] })
    }
    if (request.method === 'POST') return Response.json(story(NEW, { media: null, warning: 'nudity' }), { status: 201 })
    return Response.json({
      own: [story(NEW, { media: { url: 'javascript:alert(1)' } })],
      people: [
        { account: { uri: BOB }, unseen: true, items: [{ ...story(LIVE), unseen: false }, { ...story('../x'), unseen: true }] },
        { account: { uri: 'https://pod.example/empty' }, unseen: false, items: [] },
        { account: { uri: null, did: DAN }, unseen: true, items: [{ ...story(OLD, { uri: `at://${DAN}/so.sprk.story.post/x`, author: DAN, seconds: null }), unseen: true }] },
      ],
    })
  },
})
afterAll(() => pod.stop(true))
beforeEach(() => {
  status = 200
  calls.length = 0
})

function account() {
  const user = new User()
  // No userId for lists: blocks are then not looked up in the database.
  Object.assign(user, { endpoint: pod.url.origin, token: 'pod-token', webId: `${pod.url.origin}/alice` })
  return user
}
const people = async (accounts: any[]) =>
  new Map(accounts.filter(a => a.uri).map(a => [a.uri, { id: a.uri, name: 'Bob', handle: '@bob@pod.example', avatarUrl: null, protocol: 'activitypub' } as const]))
const tokenOf = (path: string) => path.split('/').at(-1)!

describe('stories through the Pod', () => {
  it('gives each person their name and only what an app needs of a story', async () => {
    const { own, people: rows } = await listPostedStories(account(), 'following', people as any)
    expect(calls[0]!.path).toBe('/api/stories?people=following')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ uri: BOB, person: { name: 'Bob' }, unseen: false })
    expect(rows[0]!.items).toEqual([{
      id: LIVE, type: 'image', url: CDN, alt: 'Waves', text: 'Low tide #Beach', warning: null, seconds: 5, width: 1080, height: 1920,
      createdAt: '2026-12-28T01:00:00.000Z', expiresAt: '2026-12-29T01:00:00.000Z', unseen: false,
    }])
    // Someone from Spark has no address: their DID stands for them, also for marking what was seen.
    expect(rows[1]).toMatchObject({ uri: DAN, person: { id: DAN, protocol: 'atproto' }, unseen: true, items: [{ id: OLD, seconds: 5 }] })
    // An address that isn't one never reaches the app: the file comes from the Pod instead.
    expect(own[0]!.url).toStartWith('/stories/media/')
  })

  it('gives one person\'s stories for their profile', async () => {
    expect(await storiesOf(account(), { did: 'did:web:bob' })).toMatchObject({ uri: BOB, unseen: true, items: [{ id: LIVE, url: CDN, unseen: true }] })
    expect(calls[0]!.path).toBe('/api/stories/account?did=did%3Aweb%3Abob')
    expect(await storiesOf(account(), { did: DAN })).toMatchObject({ uri: DAN, unseen: true })
    expect(await storiesOf(account(), { uri: 'https://pod.example/carol' })).toEqual({ uri: null, unseen: false, items: [] })
  })

  it('posts with the account\'s Pod sign-in, and shows the file from the Pod until it is public', async () => {
    const { uri, story: posted } = await postStory(account(), { media: 'https://pod.example/f.jpg', type: 'image', alt: 'Waves', warning: 'nudity' })
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/api/stories', auth: 'Bearer pod-token', body: { media: 'https://pod.example/f.jpg', alt: 'Waves', warning: 'nudity' } })
    expect(uri).toEndWith(NEW)
    expect(posted).toMatchObject({ id: NEW, warning: 'nudity' })
    expect(posted.url).toStartWith('/stories/media/')
    status = 422
    await expect(postStory(account(), { media: 'x', type: 'image', alt: 'x' })).rejects.toMatchObject({ status: 422 })
  })

  it('pages through the account\'s own past stories', async () => {
    expect(await pastStories(account(), '2026-12-25T00:00:00.000Z')).toMatchObject({ items: [{ id: OLD }], next: '2026-12-20T00:00:00.000Z' })
    expect(calls[0]!.path).toBe('/api/stories/past?limit=30&before=2026-12-25T00%3A00%3A00.000Z')
  })
})

describe('a link to a file only the Pod has', () => {
  const now = Date.UTC(2026, 11, 28, 5)

  it('names one account and story, ends after a day, and can\'t be made by anyone else', () => {
    const token = tokenOf(storyMediaPath(7, OLD, now))
    expect(storyMediaTarget(token, now)).toEqual({ userId: 7, id: OLD })
    expect(tokenOf(storyMediaPath(7, OLD, now + 3_600_000))).toBe(token)
    expect(storyMediaTarget(token, now + 2 * 86_400_000)).toBeNull()
    expect(storyMediaTarget(token.replace(/^7/, '8'), now)).toBeNull()
    expect(storyMediaTarget(token.replace(OLD, NEW), now)).toBeNull()
    expect(storyMediaTarget('x', now)).toBeNull()
  })

  it('streams the part a player asks for, and nothing that isn\'t a picture or video', async () => {
    const read = (id: string, range?: string) => storyMedia(tokenOf(storyMediaPath(7, id)), range, undefined, async userId => (userId === 7 ? account() : null))
    const part = (await read(OLD, 'bytes=0-1'))!
    expect([part.status, part.headers.get('content-type'), part.headers.get('content-range'), await part.text()]).toEqual([206, 'image/jpeg', 'bytes 0-1/10', 'jp'])
    expect(part.headers.get('set-cookie')).toBeNull()
    expect(calls[0]).toMatchObject({ path: `/api/stories/${OLD}/media`, range: 'bytes=0-1', auth: 'Bearer pod-token' })
    expect(await read(NEW)).toBeNull()
    status = 404
    expect(await read(OLD)).toBeNull()
  })
})
