import { afterAll, expect, test } from 'bun:test'
import { Elysia } from 'elysia'
import { eq, inArray } from 'drizzle-orm'
import { db } from '../db/client'
import { onboardingPreferences, users } from '../db/schema'
import { apRemotePosts, atPosts } from '../db/atBridgeSchema'
import User from '../decorater/User'
import { normalizeOnboardingPreferences } from '../onboarding'
import { getTokenObject } from '../services/jwt'
import { encryptToken } from '../services/TokenVault'
import { queryFeedCandidates } from './atBridge'
import explorePlugin from './explore'
import setupPlugin from './setup'

const integration = test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')
const name = `explore-${crypto.randomUUID().slice(0, 8)}`
const sidecarCalls: { path: string, body: any }[] = []
/** What the stand-in Pod answers for blocks and mutes. */
let moderation = 200
const apPost = (id: string) => `https://a.example/${name}/${id}`
const atPost = `at://did:plc:shown/app.bsky.feed.post/${name}`
const blockedPost = apPost('blocked')

const sidecar = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname
    sidecarCalls.push({ path, body: await request.json() })
    if (path.endsWith('/trending')) {
      return Response.json({ trends: [{ name: '#tides', tag: 'tides', people: 5, posts: 9, networks: ['ap', 'at'], source: 'relays' }] })
    }
    if (path.endsWith('/popular-posts')) {
      return Response.json({ posts: [
        { uri: atPost, category: 'science', networks: ['at'] }, { uri: apPost('not-here-yet'), category: null, networks: ['ap'] },
        { uri: blockedPost, category: null, networks: ['ap'] }, { uri: apPost('tides'), category: 'science', networks: ['ap', 'at'] },
      ] })
    }
    return Response.json({ accounts: [
      { protocol: 'ap', actorUri: 'https://a.example/users/Blocked', handle: '@Blocked@a.example' },
      { protocol: 'at', did: 'did:plc:muted', handle: 'muted.bsky.social' },
      { protocol: 'at', did: 'did:plc:shown', handle: 'shown.bsky.social' },
    ], partial: false })
  },
})
const pod = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  fetch(request) {
    const { pathname } = new URL(request.url)
    if (!pathname.startsWith('/api/dashboard/apps/moderation/')) return Response.json({}, { status: 404 })
    if (moderation !== 200) return Response.json({ code: moderation }, { status: moderation })
    if (pathname.endsWith('/blocks')) return Response.json({ data: [{ subjectCanonicalId: 'https://a.example/users/Blocked', subjectProtocol: 'activitypub' }] })
    if (pathname.endsWith('/mutes')) return Response.json({ data: [{ subjectCanonicalId: 'did:plc:muted', subjectProtocol: 'atproto' }] })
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
  .use(explorePlugin)

let userId = 0
const before = { url: process.env.FEDIFY_SIDECAR_URL, token: process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN }
afterAll(async () => {
  pod.stop(true)
  sidecar.stop(true)
  for (const [key, value] of [['FEDIFY_SIDECAR_URL', before.url], ['MEMORY_DISCOVERY_SIDECAR_TOKEN', before.token]] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  if (!userId) return
  await db.delete(apRemotePosts).where(inArray(apRemotePosts.objectUri, [blockedPost, apPost('tides'), apPost('tidesong')]))
  await db.delete(atPosts).where(eq(atPosts.atUri, atPost))
  await db.delete(onboardingPreferences).where(eq(onboardingPreferences.userId, userId))
  await db.delete(users).where(eq(users.id, userId))
})

integration('Explore lists people without those the account blocks or mutes, and trends', async () => {
  process.env.FEDIFY_SIDECAR_URL = sidecar.url.origin
  process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN = 'sidecar-token'
  const [row] = await db.insert(users).values({
    name, email: `${name}@example.com`, webId: `${pod.url.origin}/${name}`, providerEndpoint: pod.url.origin,
    podToken: encryptToken('pod-token'), role: 'user',
  }).returning()
  userId = row.id
  const token = await (await app.handle(new Request(`http://localhost/token?id=${userId}`))).text()
  const get = async (path: string, signedIn = true) => {
    const response = await app.handle(new Request(`http://localhost${path}`, { headers: { 'accept-language': 'ja, en;q=0.8', ...(signedIn ? { authorization: `Bearer ${token}` } : {}) } }))
    return { status: response.status, body: await response.json().catch(() => null) as any }
  }

  expect((await get('/explore/people?q=sh', false)).status).toBe(401)
  expect((await get('/explore/people?q=%20s')).body.error.code).toBe('QUERY_TOO_SHORT')

  const found = await get('/explore/people?q=sh')
  expect(found.status).toBe(200)
  expect(found.body.data.map((person: any) => person.id)).toEqual(['did:plc:shown'])
  expect(sidecarCalls.at(-1)).toEqual({ path: '/internal/discovery/search-people', body: { q: 'sh', limit: 25 } })

  // No interests saved yet: popular accounts. Then the interests' hashtags.
  expect((await get('/explore/suggested')).body.data.map((person: any) => person.id)).toEqual(['did:plc:shown'])
  expect(sidecarCalls.at(-1)!.body).toEqual({ tags: [], limit: 30, popularOnly: true })
  await db.insert(onboardingPreferences).values({ userId, ...normalizeOnboardingPreferences({ interests: ['photography'] }) })
  await get('/explore/suggested')
  expect(sidecarCalls.at(-1)!.body.tags).toContain('photography')

  expect((await get('/explore/trending?limit=5')).body.data).toEqual([
    { name: '#tides', tag: 'tides', people: 5, posts: 9, networks: ['ap', 'at'], source: 'relays', category: null },
  ])

  // Popular posts keep the sidecar's order; those Memory doesn't have or the account hides are left out.
  const remote = (id: string, tag: string, author: string) => ({
    objectUri: apPost(id), authorName: author, authorWebId: `https://a.example/users/${author}`, isPublic: true, content: `<p>#<span>${tag}</span></p>`,
    hashtags: [tag], createdAt: new Date(),
  })
  await db.insert(apRemotePosts).values([remote('blocked', 'tides', 'Blocked'), remote('tides', 'tides', 'ada'), remote('tidesong', 'tidesong', 'ben')])
  await db.insert(atPosts).values({
    atUri: atPost, authorDid: 'did:plc:shown', rkey: name, cid: 'bafyfixture', content: 'High #tides!', isPublic: true, createdAt: new Date(Date.now() - 60_000),
  } as any)
  const popular = await get('/explore/popular?category=science')
  expect(popular.status).toBe(200)
  expect(sidecarCalls.find(call => call.path.endsWith('/popular-posts'))!.body).toEqual({ limit: 50, category: 'science', languages: ['ja', 'en'] })
  expect(popular.body.data.map((entry: any) => [entry.item.atUri ?? entry.item.objectUri, entry.category, entry.networks]))
    .toEqual([[atPost, 'science', ['at']], [apPost('tides'), 'science', ['ap', 'at']]])
  expect(popular.body.data[0].item).toMatchObject({ source: 'atproto', likeCount: 0, viewerHasLiked: false })
  expect((await get('/explore/popular?category=astrology')).status).toBe(422)

  // A hashtag feed has the posts with that tag, on both networks, and not those with a longer one.
  const tagged = (await queryFeedCandidates({ fetchLimit: 200, hashtag: 'tides' })).map(row => row.atUri ?? row.objectUri)
  expect(tagged).toContain(atPost)
  expect(tagged).toContain(apPost('tides'))
  expect(tagged).not.toContain(apPost('tidesong'))

  // Without the account's moderation access Memory can't know its blocks, as in the feeds; a Pod that fails may
  // have blocks to say, so nobody is listed.
  moderation = 403
  expect((await get('/explore/people?q=sh')).body.data).toHaveLength(3)
  moderation = 404
  expect((await get('/explore/people?q=sh')).body.error.code).toBe('TRY_AGAIN')
  expect((await get('/explore/popular')).body.error.code).toBe('TRY_AGAIN')
})
