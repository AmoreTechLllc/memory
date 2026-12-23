import { afterAll, expect, test } from 'bun:test'
import { Elysia } from 'elysia'
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { onboardingPreferences, users } from '../db/schema'
import User from '../decorater/User'
import { normalizeOnboardingPreferences } from '../onboarding'
import { getTokenObject } from '../services/jwt'
import { encryptToken } from '../services/TokenVault'
import explorePlugin from './explore'
import setupPlugin from './setup'

const integration = test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')
const name = `explore-${crypto.randomUUID().slice(0, 8)}`
const sidecarCalls: { path: string, body: any }[] = []
/** What the stand-in Pod answers for blocks and mutes. */
let moderation = 200

const sidecar = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname
    sidecarCalls.push({ path, body: await request.json() })
    if (path.endsWith('/trending')) {
      return Response.json({ trends: [{ name: '#tides', tag: 'tides', people: 5, posts: 9, networks: ['ap', 'at'], source: 'relays' }] })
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
    const response = await app.handle(new Request(`http://localhost${path}`, { headers: signedIn ? { authorization: `Bearer ${token}` } : {} }))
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
    { name: '#tides', tag: 'tides', people: 5, posts: 9, networks: ['ap', 'at'], source: 'relays' },
  ])

  // Without the account's moderation access Memory can't know its blocks, as in the feeds; a Pod that fails may
  // have blocks to say, so nobody is listed.
  moderation = 403
  expect((await get('/explore/people?q=sh')).body.data).toHaveLength(3)
  moderation = 404
  expect((await get('/explore/people?q=sh')).body.error.code).toBe('TRY_AGAIN')
})
