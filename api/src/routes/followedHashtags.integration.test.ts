import { afterAll, expect, test } from 'bun:test'
import { Elysia } from 'elysia'
import { eq, inArray } from 'drizzle-orm'
import { readFileSync } from 'node:fs'
import { db } from '../db/client'
import { users } from '../db/schema'
import { apRemotePosts, atPosts, atRecords } from '../db/atBridgeSchema'
import User from '../decorater/User'
import { ingestApRemoteActivities } from '../services/ApRemoteIngestionService'
import { getTokenObject } from '../services/jwt'
import { encryptToken } from '../services/TokenVault'
import atBridgePlugin from './atBridge'
import followedHashtagsPlugin from './followedHashtags'
import setupPlugin from './setup'

const enabled = process.env.MEMORY_REPOST_DB_TEST === 'true'
const integration = test.skipIf(!enabled)
const run = crypto.randomUUID().slice(0, 8)
const name = `tags-${run}`
const jazz = `jazz${run}`
const hindi = `हिन्दी${run}`
const did = `did:plc:${run}viewer`
const ada = `https://a.example/${run}/ada`
const bob = `https://a.example/${run}/bob`
const uri = (id: string) => `https://a.example/${run}/${id}`
const follow = `at://${did}/canonical.follow/1`
const blueskyPost = `at://did:plc:${run}cat/app.bsky.feed.post/1`

// A stand-in Pod: its followed hashtags, and nothing hidden.
let followed: string[] = []
let refused = false
const calls: { method: string, path: string, auth: string | null, body: any }[] = []
const pod = enabled ? Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request) {
    const { pathname } = new URL(request.url)
    const body = request.method === 'GET' ? null : await request.json().catch(() => null) as any
    if (pathname.startsWith('/api/dashboard/apps/moderation/')) return Response.json({ data: [] })
    if (!pathname.startsWith('/api/dashboard/hashtags/follows')) return Response.json({}, { status: 404 })
    calls.push({ method: request.method, path: pathname, auth: request.headers.get('authorization'), body })
    if (refused) return Response.json({ type: 'APP_CONSENT_REQUIRED' }, { status: 403 })
    if (request.method === 'POST') followed = [...new Set([...followed, body.data.tag])].sort()
    if (request.method === 'DELETE') followed = followed.filter(tag => tag !== body.data.tag)
    return Response.json({ data: { canonicalAccountId: `${new URL(request.url).origin}/${name}`, hashtags: followed.map(tag => ({ tag, displayTag: `#${tag}`, notify: false })) } })
  },
}) : null

const takenIn: string[] = []
const sidecar = enabled ? Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request) {
    const body = await request.json().catch(() => null) as any
    if (new URL(request.url).pathname === '/internal/discovery/tag-posts') takenIn.push(body.tag)
    return Response.json({ taken: 0 })
  },
}) : null

const app = new Elysia({ aot: false })
  .use(setupPlugin)
  .get('/token', ({ jwt, query }: any) => {
    const user = new User()
    user.userId = Number(query.id)
    user.userName = name
    user.endpoint = pod!.url.origin
    return jwt.sign(getTokenObject(user))
  })
  .use(followedHashtagsPlugin)
  .use(atBridgePlugin)

let userId = 0
const before = { url: process.env.FEDIFY_SIDECAR_URL, token: process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN }
const posts = ['ada', 'ada-jazz', 'bob', 'bob-jazz', 'bob-hindi', 'bob-private'].map(uri)
afterAll(async () => {
  pod?.stop(true)
  sidecar?.stop(true)
  if (!enabled) return
  for (const [key, value] of [['FEDIFY_SIDECAR_URL', before.url], ['MEMORY_DISCOVERY_SIDECAR_TOKEN', before.token]] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await db.delete(apRemotePosts).where(inArray(apRemotePosts.objectUri, posts))
  await db.delete(atPosts).where(eq(atPosts.atUri, blueskyPost))
  await db.delete(atRecords).where(eq(atRecords.atUri, follow))
  if (userId) await db.delete(users).where(eq(users.id, userId))
})

test('the followed hashtags routes are part of the signed-in API and need an account', async () => {
  const source = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
  const chain = source.slice(source.indexOf('const protectedRoutes'), source.indexOf('const apiRoutes'))
  expect(chain).toContain('.use(followedHashtagsPlugin)')
  expect((await followedHashtagsPlugin.handle(new Request('http://localhost/hashtags/follows'))).status).toBe(401)
  expect((await followedHashtagsPlugin.handle(new Request('http://localhost/hashtags/follows', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tag: 'jazz', follow: true }),
  }))).status).toBe(401)
})

let minutes = 0
const note = (author: string, id: string, tags: string[] = [], to = 'https://www.w3.org/ns/activitystreams#Public') => ({
  type: 'Create', id: `${uri(id)}/activity`, actor: author, to: [to],
  object: {
    type: 'Note', id: uri(id), attributedTo: author, content: `<p>${id}</p>`, to: [to],
    published: new Date(Date.now() - ++minutes * 60_000).toISOString(),
    tag: tags.map(tag => ({ type: 'Hashtag', name: `#${tag}` })),
  },
})

integration('a followed hashtag is kept on the Pod and its posts are in For You, and only there', async () => {
  process.env.FEDIFY_SIDECAR_URL = sidecar!.url.origin
  process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN = `sidecar-${run}`
  const [row] = await db.insert(users).values({
    name, email: `${name}@example.com`, webId: `${pod!.url.origin}/${name}`, providerEndpoint: pod!.url.origin,
    podToken: encryptToken('pod-token'), role: 'user', atprotoDid: did,
  }).returning()
  userId = row!.id
  await db.insert(atRecords).values({
    authorDid: did, collection: 'canonical.follow', rkey: '1', atUri: follow, operation: 'create', isActive: true,
    record: { subject: ada }, createdAt: new Date(), ingestedAt: new Date(), sourceRelay: 'test',
  })
  await ingestApRemoteActivities(note(ada, 'ada'))
  await ingestApRemoteActivities(note(bob, 'bob-jazz', [jazz.toUpperCase()]))
  await ingestApRemoteActivities(note(ada, 'ada-jazz', [jazz]))
  await ingestApRemoteActivities(note(bob, 'bob'))
  await ingestApRemoteActivities(note(bob, 'bob-hindi', [hindi]))
  await ingestApRemoteActivities(note(bob, 'bob-private', [jazz], 'https://a.example/followers'))
  await db.insert(atPosts).values({
    atUri: blueskyPost, authorDid: `did:plc:${run}cat`, rkey: '1', content: `Cats #${jazz}`, hashtags: [`#${jazz}`],
    isPublic: true, createdAt: new Date(Date.now() - 30 * 60_000),
  } as typeof atPosts.$inferInsert)

  const token = await (await app.handle(new Request(`http://localhost/token?id=${userId}`))).text()
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
  const change = (tag: string, wanted: boolean) => app.handle(new Request('http://localhost/hashtags/follows', {
    method: 'POST', headers, body: JSON.stringify({ tag, follow: wanted }),
  }))
  const list = async () => (await app.handle(new Request('http://localhost/hashtags/follows', { headers }))).json()
  // Every page of a feed, two posts at a time: [post, the tag it is there for].
  const feed = async (query: string) => {
    const seen: [string, string | null][] = []
    for (let cursor: string | null = 'start', pages = 0; cursor && pages < 10; pages++) {
      const response = await app.handle(new Request(`http://localhost/at/feed?limit=2&${query}&cursor=${encodeURIComponent(cursor)}`, { headers }))
      expect(response.status).toBe(200)
      const page = await response.json() as any
      seen.push(...page.items.map((item: any) => [item.atUri ?? item.objectUri, item.viaHashtag ?? null]))
      cursor = page.nextCursor
    }
    return seen.sort((a, b) => a[0].localeCompare(b[0]))
  }
  const sorted = (rows: [string, string | null][]) => rows.sort((a, b) => a[0].localeCompare(b[0]))
  const people = sorted([[uri('ada'), null], [uri('ada-jazz'), null]])

  expect(await list()).toEqual({ data: { hashtags: [] } })
  expect(await feed('mode=foryou')).toEqual(people)

  const response = await change(`#${jazz.toUpperCase()}`, true)
  expect(await response.json()).toEqual({ data: { hashtags: [jazz] } })
  expect(calls.at(-1)).toEqual({
    method: 'POST', path: '/api/dashboard/hashtags/follows', auth: 'Bearer pod-token',
    body: { data: { tag: jazz, options: { notify: false } } },
  })
  // At once, not a minute later: people's posts, and the tag's from both networks, the private one left out.
  expect(await feed('mode=foryou')).toEqual(sorted([...people, [uri('bob-jazz'), jazz], [blueskyPost, jazz]]))
  expect(await feed('mode=foryou&source=atproto')).toEqual([[blueskyPost, jazz]])
  expect(await feed('mode=following')).toEqual(people)
  // For the app to order them by, when it asks.
  const tasted = await (await app.handle(new Request('http://localhost/at/feed?cursor=start&limit=10&mode=foryou&taste=true', { headers }))).json() as any
  expect(tasted.items.length).toBe(4)
  expect(tasted.items.every((item: any) => item.taste.numbers === null && Array.isArray(item.taste.about))).toBe(true)
  expect(tasted.items.find((item: any) => item.objectUri === uri('bob-jazz')).taste.about).toContain(`#${jazz}`)
  // Without a cursor too, a hashtag's post sits between people's posts by time.
  const plain = await app.handle(new Request('http://localhost/at/feed?limit=3&mode=foryou&source=activitypods', { headers }))
  expect((await plain.json() as any).map((item: any) => item.objectUri)).toEqual([uri('ada'), uri('bob-jazz'), uri('ada-jazz')])

  // A tag in a script that writes vowels with marks.
  expect((await (await change(hindi, true)).json() as any).data.hashtags).toContain(hindi)
  expect(await feed('mode=foryou')).toContainEqual([uri('bob-hindi'), hindi])
  expect(await feed(`mode=chronological&hashtag=${encodeURIComponent(`#${hindi}`)}`)).toEqual([[uri('bob-hindi'), null]])
  // Something that can't be a hashtag has no posts, rather than all of them.
  expect(await feed(`mode=chronological&hashtag=${encodeURIComponent('#a b')}`)).toEqual([])
  expect((await change('a b', true)).status).toBe(400)

  await Bun.sleep(100)
  expect(takenIn).toEqual([jazz, hindi])

  await change(hindi, false)
  expect(await (await change(jazz, false)).json()).toEqual({ data: { hashtags: [] } })
  expect(await feed('mode=foryou')).toEqual(people)

  // Without the Pod's permission the app hears why.
  refused = true
  const denied = await change(jazz, true)
  expect([denied.status, (await denied.json() as any).error.code]).toEqual([403, 'HASHTAGS_ACCESS_REQUIRED'])
}, 30_000)
