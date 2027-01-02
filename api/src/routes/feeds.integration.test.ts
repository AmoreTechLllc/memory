import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { Elysia } from 'elysia'
import { eq, inArray, like } from 'drizzle-orm'
import { db } from '../db/client'
import { onboardingPreferences, users } from '../db/schema'
import { atPosts, atRecords } from '../db/atBridgeSchema'
import User from '../decorater/User'
import { normalizeOnboardingPreferences } from '../onboarding'
import { getTokenObject } from '../services/jwt'
import { encryptToken } from '../services/TokenVault'
import { canonicalEngagementUri } from './atBridge'
import feedsPlugin from './feeds'
import setupPlugin from './setup'

const integration = test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')
const name = `feeds-${crypto.randomUUID().slice(0, 8)}`
const feedUri = (did: string, rkey = 'birds') => `at://did:plc:${did}/app.bsky.feed.generator/${rkey}`
const feed = (did: string, rkey = 'birds') => ({ uri: feedUri(did, rkey), protocol: 'at', name: rkey, creator: { did: `did:plc:${did}` }, likes: 1 })
const postUri = (did: string, id: string) => `at://did:plc:${did}/app.bsky.feed.post/${name}-${id}`
const post = (did: string, id: string, content = id) => ({
  atUri: postUri(did, id), authorDid: `did:plc:${did}`, rkey: `${name}-${id}`, cid: 'bafyfixture', content, hashtags: [], isPublic: true,
  // The order in time is the other way round from the order in the feed.
  createdAt: new Date(Date.now() - 100_000 + id.charCodeAt(0) * 1000),
})

const calls: { path: string, body: any }[] = []
let sidecarStatus = 200
let podStatus = 200
let withSurf = true
let page: Record<string, unknown> = {}
const sidecar = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname.replace('/internal/discovery/', '')
    if (path === '/internal/labels/query') {
      const { subjects } = await request.json() as any
      return Response.json({ subjects: subjects.map((uri: string) => ({ uri, labels: uri === 'did:plc:spammer' ? [{ src: 'did:plc:labeler', val: '!hide' }] : [] })) })
    }
    if (path === '/internal/labels/labelers') return Response.json({ labelers: [] })
    calls.push({ path, body: await request.json() })
    if (sidecarStatus !== 200) return Response.json({}, { status: sidecarStatus })
    if (path === 'feeds') {
      const feeds = [feed('maker'), feed('blocked'), feed('maker'), feed('muted'), feed('spammer'), { uri: 'nonsense' }]
      return Response.json({ popular: feeds, trending: [], forTags: feeds, byPeople: feeds, paper: 'none', surf: withSurf ? feeds : undefined, categories: [
        { category: 'nature', feeds }, { category: 'astrology', feeds }, { category: 'music', feeds: [feed('blocked')] },
      ] })
    }
    if (path === 'search-feeds') return Response.json({ feeds: [feed('blocked'), feed('spammer'), feed('maker')], cursor: 'more' })
    // Out of order, with one nobody asked for.
    if (path === 'feed-info') return Response.json({ feeds: [feed('maker', 'extra'), feed('maker', 'b'), feed('maker', 'a')] })
    return Response.json(page)
  },
})
const pod = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  fetch(request) {
    const { pathname } = new URL(request.url)
    if (pathname === '/api/dashboard/hashtags/follows') return Response.json({ data: { canonicalAccountId: people[0]?.webId, hashtags: [{ tag: 'tides' }] } })
    if (!pathname.startsWith('/api/dashboard/apps/moderation/')) return Response.json({}, { status: 404 })
    if (podStatus !== 200) return Response.json({}, { status: podStatus })
    if (pathname.endsWith('/blocks')) return Response.json({ data: [{ subjectCanonicalId: 'did:plc:blocked', subjectProtocol: 'atproto' }] })
    if (pathname.endsWith('/mutes')) return Response.json({ data: [{ subjectCanonicalId: 'did:plc:muted', subjectProtocol: 'atproto' }] })
    if (pathname.endsWith('/filters')) {
      return Response.json({ data: [
        { pattern: 'spoiler', action: 'hide', contexts: ['feeds'], enabled: true },
        { pattern: 'homeonly', action: 'hide', contexts: ['home'], enabled: true },
      ] })
    }
    if (pathname.endsWith('/labels')) return Response.json({ data: { labelers: [{ did: 'did:plc:labeler' }], labels: [], adultContentEnabled: true } })
    return Response.json({ data: [] })
  },
})

const app = new Elysia({ aot: false })
  .use(setupPlugin)
  .get('/token', ({ jwt, query }: any) => {
    const user = new User()
    user.userId = Number(query.id)
    user.userName = name
    user.endpoint = pod.url.origin
    return jwt.sign(getTokenObject(user))
  })
  .use(feedsPlugin)

const people: { id: number, webId: string, token: string }[] = []
const get = async (path: string, who = 0) => {
  const response = await app.handle(new Request(`http://localhost${path}`, { headers: people[who] ? { authorization: `Bearer ${people[who]!.token}` } : {} }))
  return { status: response.status, headers: response.headers, body: await response.json().catch(() => null) as any }
}
const read = (query: Record<string, string>, who = 0) => get(`/feeds/posts?${new URLSearchParams({ uri: feedUri('maker'), ...query })}`, who)
const addresses = (body: any) => body.items.map((item: any) => item.atUri)

const before = { url: process.env.FEDIFY_SIDECAR_URL, token: process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN }
beforeAll(async () => {
  if (process.env.MEMORY_REPOST_DB_TEST !== 'true') return
  process.env.FEDIFY_SIDECAR_URL = sidecar.url.origin
  process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN = 'sidecar-token'
  for (const person of ['ann', 'ben']) {
    const webId = `${pod.url.origin}/${name}-${person}`
    const [row] = await db.insert(users).values({
      name: `${name}-${person}`, email: `${name}-${person}@example.com`, webId, providerEndpoint: pod.url.origin, podToken: encryptToken('pod-token'), role: 'user',
    }).returning()
    people.push({ id: row!.id, webId, token: await (await app.handle(new Request(`http://localhost/token?id=${row!.id}`))).text() })
  }
})
beforeEach(() => {
  calls.length = 0
  sidecarStatus = podStatus = 200
})
afterAll(async () => {
  pod.stop(true)
  sidecar.stop(true)
  for (const [key, value] of [['FEDIFY_SIDECAR_URL', before.url], ['MEMORY_DISCOVERY_SIDECAR_TOKEN', before.token]] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  if (!people.length) return
  const ids = people.map(({ id }) => id)
  await db.delete(atPosts).where(like(atPosts.rkey, `${name}-%`))
  await db.delete(atRecords).where(like(atRecords.rkey, `${name}-%`))
  await db.delete(onboardingPreferences).where(inArray(onboardingPreferences.userId, ids))
  await db.delete(users).where(inArray(users.id, ids))
})

integration('feeds to explore leave out those by accounts the account blocks or mutes, or its labelers hide', async () => {
  expect((await get('/feeds/explore', 9)).status).toBe(401)
  await db.insert(onboardingPreferences).values({ userId: people[0]!.id, ...normalizeOnboardingPreferences({ interests: ['photography', 'music'] }) })
  const { status, body } = await get('/feeds/explore')
  expect(status).toBe(200)
  const uris = (feeds: any[]) => feeds.map(({ uri }) => uri)
  expect(uris(body.data.popular)).toEqual([feedUri('maker')])
  expect(uris(body.data.forYou)).toEqual([feedUri('maker')])
  expect(uris(body.data.fromFollows)).toEqual([feedUri('maker')])
  expect(body.data.paper).toEqual([])
  expect(uris(body.data.surf)).toEqual([feedUri('maker')])
  expect(body.data.categories.map((entry: any) => [entry.category, uris(entry.feeds)])).toEqual([['nature', [feedUri('maker')]]])
  // Hashtags and whether adult feeds may be found: nobody is followed, and nothing says who is asking.
  expect(Object.keys(calls[0]!.body).sort()).toEqual(['adult', 'limit', 'tags'])
  expect(calls[0]!.body.adult).toBe(true)
  expect(calls[0]!.body.tags.slice(0, 3)).toEqual(['tides', 'photography', 'music'])
  // A sidecar from before Surf's list.
  withSurf = false
  expect((await get('/feeds/explore')).body.data.surf).toEqual([])
})

integration('feeds are found by words and by address', async () => {
  expect((await get('/feeds/search?q=%20b')).body.error.code).toBe('QUERY_TOO_SHORT')
  const found = await get('/feeds/search?q=birds&cursor=page2')
  expect(found.body.data.map((entry: any) => entry.uri)).toEqual([feedUri('maker')])
  expect(found.body.nextCursor).toBe('more')
  expect(calls[0]).toEqual({ path: 'search-feeds', body: { q: 'birds', limit: 25, adult: true, cursor: 'page2' } })

  const uris = [feedUri('maker', 'a'), 'at://did:plc:maker/app.bsky.graph.list/x', feedUri('maker', 'b'), feedUri('maker', 'unknown')]
  const info = await get(`/feeds/info?${uris.map(uri => `uri=${encodeURIComponent(uri)}`).join('&')}`)
  expect(info.body.data.map((entry: any) => entry.uri)).toEqual([uris[0], uris[2]])
  expect(calls.at(-1)!.body).toEqual({ uris: [uris[0], uris[2], uris[3]], adult: true })
  const single = await get(`/feeds/info?uri=${encodeURIComponent(uris[0]!)}`)
  expect(single.body.data.map((entry: any) => entry.uri)).toEqual([uris[0]])
})

integration('a feed\'s posts keep its order, with the reader\'s blocks, mutes and filters for feeds applied', async () => {
  await db.insert(atPosts).values([
    post('ada', 'a'), post('ada', 'b'), post('blocked', 'c'), post('muted', 'd'), post('ada', 'e', 'a spoiler'), post('ada', 'f', 'homeonly'),
    { ...post('ada', 'g'), isPublic: false },
  ] as any)
  const viewer = people[0]!.webId
  const repost = canonicalEngagementUri('repost', viewer, postUri('ada', 'b'))
  await db.insert(atRecords).values([
    { atUri: `at://did:plc:fan/app.bsky.feed.repost/${name}-1`, authorDid: 'did:plc:fan', collection: 'app.bsky.feed.repost', rkey: `${name}-1`, record: { subject: { uri: postUri('ada', 'b') } } },
    { atUri: repost, authorDid: viewer, collection: 'canonical.share', rkey: `${name}-2`, record: { object: { canonicalObjectId: postUri('ada', 'b') } } },
  ])
  const order = ['a', 'c', 'f', 'd', 'e', 'g', 'b'].map(id => postUri(({ c: 'blocked', d: 'muted' } as Record<string, string>)[id] ?? 'ada', id))
  // One post is still on its way. A screenful is here, so the page doesn't wait for it but says so.
  page = { status: 'ok', uris: [order[0], postUri('ada', 'late'), ...order.slice(1), order[0], 'https://a.example/not-a-post'], cursor: 'page-2' }
  const early = await read({ limit: '10' })
  expect(addresses(early.body)).toEqual([order[0], order[2], order[6]])
  expect(early.body).toMatchObject({ status: 'ok', hasMore: true, arriving: 1 })

  // Asked again once it is here, the page has it in its place.
  await db.insert(atPosts).values(post('ada', 'late') as any)
  const first = await read({ limit: '10' })
  expect(first.status).toBe(200)
  expect(addresses(first.body)).toEqual([order[0], postUri('ada', 'late'), order[2], order[6]])
  expect(first.body).toMatchObject({ status: 'ok', hasMore: true, arriving: 0 })
  expect(first.body.items[3]).toMatchObject({ source: 'atproto', repostCount: 2, viewerHasReposted: true, viewerHasLiked: false })
  expect(first.body.items[3].repostGroup ?? null).toBeNull()
  expect(first.headers.get('cache-control')).toBe('private, no-store')
  expect(calls[0]).toEqual({ path: 'feed-posts', body: { uri: feedUri('maker'), limit: 10 } })
  // Another reader's own state.
  expect((await read({}, 1)).body.items.find((item: any) => item.atUri === order[6])).toMatchObject({ repostCount: 1, viewerHasReposted: false })

  // The next page: the feed's own cursor reaches the sidecar, and only from the account and feed it was given for.
  const cursor = first.body.nextCursor
  expect(cursor).not.toContain('page-2')
  expect((await read({ cursor }, 1)).body.error.code).toBe('INVALID_CURSOR')
  expect((await get(`/feeds/posts?${new URLSearchParams({ uri: feedUri('other'), cursor })}`)).status).toBe(400)
  expect((await read({ cursor, personal: '1' })).status).toBe(400)
  calls.length = 0
  page = { status: 'ok', uris: [], cursor: 'page-2' }
  // The same cursor again would never end.
  expect((await read({ cursor })).body).toEqual({ status: 'ok', items: [], hasMore: false, nextCursor: null, arriving: 0 })
  expect(calls.map(({ body }) => body.cursor)).toEqual(['page-2'])

  // With the Pod away, what it last said still holds, as in the other feeds.
  page = { status: 'ok', uris: order, cursor: null }
  podStatus = 404
  expect(addresses((await read({})).body)).toEqual([order[0], order[2], order[6]])
})

integration('posts have the counts of both networks together, and say whose author the reader follows', async () => {
  const friend = `did:plc:friend${name.slice(6)}`
  const by = (did: string, id: string) => ({ ...post('x', id), atUri: `at://${did}/app.bsky.feed.post/${name}-${id}`, authorDid: did })
  const rows = [by('did:plc:idol', 'h'), by(friend, 'i'), by('did:plc:stranger', 'j')]
  await db.insert(atPosts).values(rows as any)
  // The friend's account is here too, and is followed by its web address alone.
  await db.update(users).set({ atprotoDid: friend }).where(eq(users.id, people[1]!.id))
  await db.insert(atRecords).values(['did:plc:idol', people[1]!.webId].map((id, n) => ({
    atUri: `https://a.example/${name}-follow-${n}`, authorDid: people[0]!.webId, collection: 'canonical.follow', rkey: `${name}-follow-${n}`,
    record: { sourceAccountRef: { canonicalAccountId: people[0]!.webId }, subject: { canonicalAccountId: id } },
  })))
  const uris = rows.map(row => row.atUri)
  // Two who like the first post here: one has no Bluesky identity, the friend has one and is in Bluesky's count already.
  await db.insert(atRecords).values(people.map(({ webId }, n) => ({
    atUri: `https://a.example/${name}-like-${n}`, authorDid: webId, collection: 'canonical.reaction', rkey: `${name}-like-${n}`,
    record: { subject: { uri: uris[0] }, reactionType: 'like', _ingestContract: 'MemoryLike' },
  })))
  page = { status: 'ok', uris, cursor: null, counts: { [uris[0]!]: { likes: 40, reposts: 3, replies: 7 }, [uris[1]!]: { likes: 'many', reposts: -1 }, [postUri('x', 'other')]: { likes: 1 } } }
  const { items } = (await read({})).body
  expect(items[0]).toMatchObject({ likeCount: 41, repostCount: 3, threadReplyCount: 7, type: 'thread_summary', viewerFollowsAuthor: true, viewerHasLiked: true })
  expect(items[1]).toMatchObject({ viewerFollowsAuthor: true })
  expect(items[1].likeCount ?? 0).toBe(0)
  expect(items[2]).not.toHaveProperty('viewerFollowsAuthor')
  // Someone who follows nobody, and a sidecar from before the counts.
  delete page.counts
  const other = (await read({}, 1)).body.items
  expect(other).toHaveLength(3)
  expect(other.some((item: any) => 'viewerFollowsAuthor' in item)).toBe(false)
  expect(other[0].likeCount).toBeLessThan(3)
})

integration('the feed is told who reads only when the reader asked for that', async () => {
  page = { status: 'sign-in', uris: [postUri('ada', 'a')], cursor: 'x' }
  expect((await read({})).body).toEqual({ status: 'sign-in', items: [], hasMore: false, nextCursor: null, arriving: 0 })
  expect(calls[0]!.body).not.toHaveProperty('viewer')
  page = { status: 'ok', uris: [], cursor: null }
  await read({ personal: '1' })
  expect(calls[1]!.body.viewer).toBe(people[0]!.webId)
  // What a feed wants back with feedback reaches only a reader it knows.
  const own = postUri('ada', 'k')
  await db.insert(atPosts).values(post('ada', 'k') as any)
  page = { status: 'ok', uris: [own], cursor: null, tokens: { [own]: 'back-to-feed' } }
  expect((await read({ personal: '1' })).body.items[0].feedToken).toBe('back-to-feed')
  expect((await read({})).body.items[0]).not.toHaveProperty('feedToken')
  page.tokens = { [own]: 'x'.repeat(9001) }
  expect((await read({ personal: '1' })).body.items[0]).not.toHaveProperty('feedToken')
  expect((await read({ personal: 'true' })).status).toBe(422)
  expect((await get('/feeds/posts?uri=https%3A%2F%2Fa.example')).status).toBe(422)
})

integration('a post says which feed it shares, unless the reader hides the feed\'s maker', async () => {
  const sharing = (id: string, maker: string) => ({ ...post('ada', id), embeds: { $type: 'app.bsky.embed.record', record: { uri: feedUri(maker), cid: 'x' } } })
  await db.insert(atPosts).values([sharing('l', 'maker'), sharing('m', 'blocked'), sharing('n', 'muted')] as any)
  page = { status: 'ok', uris: ['l', 'm', 'n'].map(id => postUri('ada', id)), cursor: null }
  const { items } = (await read({})).body
  expect(items.map((item: any) => item.sharedFeedUri)).toEqual([feedUri('maker'), undefined, undefined])
  expect(items[0]).not.toHaveProperty('quoted')
})

integration('feedback goes to the feed once, as the account itself', async () => {
  const send = async (body: object, who = 0) => {
    const response = await app.handle(new Request('http://localhost/feeds/feedback', {
      method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...(people[who] ? { authorization: `Bearer ${people[who]!.token}` } : {}) },
    }))
    return { status: response.status, body: await response.json().catch(() => null) as any }
  }
  const said = { uri: feedUri('maker'), post: postUri('ada', 'a'), event: 'less', token: 'back-to-feed' }
  page = { status: 'sent' }
  expect(await send(said)).toEqual({ status: 200, body: { status: 'sent' } })
  expect(calls).toEqual([{ path: 'feed-feedback', body: { ...said, viewer: people[0]!.webId } }])
  for (const wrong of [{ viewer: 'https://a.example/someone-else' }, { event: 'hide' }, { post: said.uri }, { uri: said.post }, { token: 'x'.repeat(9001) }]) expect((await send({ ...said, ...wrong })).status).toBe(422)
  expect((await send(said, 9)).status).toBe(401)
  expect(calls).toHaveLength(1)
  page = { status: 'whatever' }
  expect((await send(said)).body).toEqual({ status: 'unavailable' })
  // A sidecar that fails is not asked again: the feed may have been told already.
  for (const [status, answer] of [[500, 'unavailable'], [404, 'unavailable'], [503, 'unavailable'], [400, 'refused']] as const) {
    calls.length = 0
    sidecarStatus = status
    expect((await send(said)).body).toEqual({ status: answer })
    expect(calls).toHaveLength(1)
  }
})

integration('posts that never come are counted, and the page does not wait for them long', async () => {
  page = { status: 'ok', uris: [postUri('ada', 'never')], cursor: null }
  const started = Date.now()
  expect((await read({})).body).toMatchObject({ items: [], arriving: 1 })
  expect(Date.now() - started).toBeLessThan(4000)
})

integration('feeds turned off on the sidecar are empty lists; a sidecar that fails is an error', async () => {
  // A community only its members can read is said to be that.
  page = { status: 'members' }
  expect((await read({})).body).toMatchObject({ status: 'members', items: [], hasMore: false })
  sidecarStatus = 503
  expect((await get('/feeds/explore')).body.data).toEqual({ popular: [], trending: [], forYou: [], fromFollows: [], paper: [], surf: [], categories: [] })
  expect((await get('/feeds/search?q=birds')).body).toEqual({ data: [], nextCursor: null })
  expect((await get(`/feeds/info?uri=${encodeURIComponent(feedUri('maker'))}`)).body).toEqual({ data: [] })
  expect((await read({})).body).toEqual({ status: 'unavailable', items: [], hasMore: false, nextCursor: null, arriving: 0 })
  sidecarStatus = 400
  expect((await read({})).body).toMatchObject({ status: 'gone', items: [], hasMore: false })
  sidecarStatus = 500
  const failed = await get('/feeds/explore')
  expect([failed.status, failed.body.error.code]).toEqual([503, 'TRY_AGAIN'])
})
