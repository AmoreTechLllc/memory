import { afterAll, describe, expect, test } from 'bun:test'
import { forgetPodFollowing, podFollowCounts, podFollowedActorIds } from './podFollowing'

let origin = ''
let followingReads = 0
let outboxTotal: number | undefined = 5
const pod = Bun.serve({
  port: 0,
  fetch(request) {
    const url = new URL(request.url)
    if (request.headers.get('authorization') !== 'Bearer pod-session') return new Response('no', { status: 401 })
    if (url.pathname === '/alice') {
      return Response.json({ id: `${origin}/alice`, type: 'Person', outbox: `${origin}/alice/outbox`, following: `${origin}/alice/following`, followers: { id: `${origin}/alice/followers` } })
    }
    if (url.pathname === '/alice/following' && !url.search) {
      followingReads++
      return Response.json({ id: `${origin}/alice/following`, type: 'OrderedCollection', totalItems: 3, first: `${origin}/alice/following?page=1` })
    }
    if (url.pathname === '/alice/outbox') return Response.json({ id: `${origin}/alice/outbox`, type: 'OrderedCollection', totalItems: outboxTotal, orderedItems: ['https://x.example/like', 'https://x.example/follow'] })
    if (url.pathname === '/alice/followers') return Response.json({ id: `${origin}/alice/followers`, type: 'OrderedCollection', orderedItems: ['https://x.example/u/1', 'https://x.example/u/2'] })
    if (url.search === '?page=1') {
      return Response.json({ type: 'OrderedCollectionPage', orderedItems: ['https://flipboard.example/users/damon_', { id: 'https://masto.example/users/kim' }], next: `${origin}/alice/following?page=2` })
    }
    if (url.search === '?page=2') return Response.json({ type: 'OrderedCollectionPage', orderedItems: ['https://bsky.brid.example/ap/did:plc:abc'] })
    return new Response('not found', { status: 404 })
  },
})
origin = `http://127.0.0.1:${pod.port}`
const user = (token = 'pod-session') => ({ token, getWebId: () => `${origin}/alice` })

afterAll(() => pod.stop(true))

describe('podFollowedActorIds', () => {
  test('reads every page of the Pod following collection and caches it', async () => {
    const ids = await podFollowedActorIds(user())
    expect([...ids].sort()).toEqual([
      'https://bsky.brid.example/ap/did:plc:abc',
      'https://flipboard.example/users/damon_',
      'https://masto.example/users/kim',
    ])
    const before = followingReads
    await podFollowedActorIds(user())
    expect(followingReads).toBe(before)
    forgetPodFollowing(`${origin}/alice`)
    await podFollowedActorIds(user())
    expect(followingReads).toBe(before + 1)
  })

  test('answers empty when the Pod refuses, without throwing', async () => {
    forgetPodFollowing(`${origin}/alice`)
    expect((await podFollowedActorIds(user('wrong'))).size).toBe(0)
    forgetPodFollowing(`${origin}/alice`)
  })

  test('answers empty with no session', async () => {
    expect((await podFollowedActorIds({ token: null, getWebId: () => `${origin}/alice` })).size).toBe(0)
  })
})

describe('podFollowedActorIds right after a follow or unfollow', () => {
  const SAM = 'https://masto.example/users/sam'
  const KIM = 'https://masto.example/users/kim'
  const realNow = Date.now
  const alice = () => `${origin}/alice`
  // Lets a read running behind the answer finish.
  const settle = () => Bun.sleep(50)

  test('a change counts at once, and the Pod decides once it has had time to settle', async () => {
    let offset = 0
    Date.now = () => realNow() + offset
    try {
      forgetPodFollowing(alice(), { uri: SAM, following: true })
      forgetPodFollowing(alice(), { uri: KIM, following: false })
      // The Pod's list does not hold either change yet.
      let ids = await podFollowedActorIds(user())
      expect(ids.has(SAM)).toBe(true)
      expect(ids.has(KIM)).toBe(false)
      expect(ids.has('https://flipboard.example/users/damon_')).toBe(true)

      // That early read is kept for a short time only; the changes still count while the next one runs.
      const before = followingReads
      offset = 11_000
      ids = await podFollowedActorIds(user())
      expect(ids.has(SAM)).toBe(true)
      await settle()
      expect(followingReads).toBe(before + 1)

      // The settled read is the Pod's word: it never got Sam's acceptance, and still has Kim.
      ids = await podFollowedActorIds(user())
      expect(ids.has(SAM)).toBe(false)
      expect(ids.has(KIM)).toBe(true)
      expect(followingReads).toBe(before + 1)
    } finally {
      Date.now = realNow
      forgetPodFollowing(alice())
    }
  })

  test('a follow still counts when the Pod can not be read', async () => {
    forgetPodFollowing(alice(), { uri: SAM, following: true })
    expect([...await podFollowedActorIds(user('wrong'))]).toEqual([SAM])
    forgetPodFollowing(alice(), { uri: SAM, following: false })
    expect((await podFollowedActorIds(user('wrong'))).size).toBe(0)
    forgetPodFollowing(alice())
  })
})

describe('podFollowCounts', () => {
  test('reads the totals of the Pod collections, counting items where a total is missing', async () => {
    expect(await podFollowCounts(user())).toEqual({ posts: 5, followers: 2, following: 3 })
  })

  test('an outbox without a total gives no post count, never the number of its activities', async () => {
    outboxTotal = undefined
    try {
      expect((await podFollowCounts(user())).posts).toBeNull()
    } finally {
      outboxTotal = 5
    }
  })
})

describe('podFollowedActorIds on a slow Pod', () => {
  test('waits briefly for a first read, then serves the read follows while refreshing behind them', async () => {
    const delayMs = 4_000
    let reads = 0
    let slowOrigin = ''
    const slow: ReturnType<typeof Bun.serve> = Bun.serve({
      port: 0,
      async fetch(request: Request): Promise<Response> {
        const url = new URL(request.url)
        if (url.pathname === '/bo') {
          reads++
          await Bun.sleep(delayMs)
          return Response.json({ id: `${slowOrigin}/bo`, following: { id: `${slowOrigin}/bo/following`, type: 'OrderedCollection', orderedItems: ['https://masto.example/users/kim'] } })
        }
        if (url.pathname === '/bo/following') return Response.json({ id: `${slowOrigin}/bo/following`, type: 'OrderedCollection', orderedItems: ['https://masto.example/users/kim'] })
        return new Response('not found', { status: 404 })
      },
    })
    slowOrigin = `http://127.0.0.1:${slow.port}`
    const bo = { token: 'pod-session', getWebId: () => `${slowOrigin}/bo` }
    try {
      const started = Date.now()
      expect((await podFollowedActorIds(bo)).size).toBe(0)
      expect(Date.now() - started).toBeLessThan(3_500)
      // The first read carries on and fills the cache.
      await Bun.sleep(delayMs)
      expect([...await podFollowedActorIds(bo)]).toEqual(['https://masto.example/users/kim'])
      expect(reads).toBe(1)
    } finally {
      forgetPodFollowing(`${slowOrigin}/bo`)
      slow.stop(true)
    }
  }, 15_000)
})

describe('readOwnCollectionItemUris with a signal', () => {
  test('stops before the next page once the signal is aborted', async () => {
    const { readOwnCollectionItemUris } = await import('./podCollections')
    const controller = new AbortController()
    const pagesBefore = followingReads
    controller.abort()
    await expect(readOwnCollectionItemUris({ webId: `${origin}/alice` }, 'pod-session', `${origin}/alice/following`, 100, 50, controller.signal)).rejects.toThrow()
    expect(followingReads).toBe(pagesBefore)
  })

  test('says whether it read all of a collection', async () => {
    const { readOwnCollection } = await import('./podCollections')
    const read = (max: number, pages: number) => readOwnCollection({ webId: `${origin}/alice` }, 'pod-session', `${origin}/alice/following`, max, pages)
    expect(await read(100, 50)).toMatchObject({ uris: { length: 3 }, complete: true })
    expect(await read(100, 2)).toMatchObject({ uris: { length: 3 }, complete: true })
    expect(await read(100, 1)).toMatchObject({ uris: { length: 2 }, complete: false })
    expect(await read(1, 50)).toMatchObject({ uris: { length: 1 }, complete: false })
  })
})
