import { afterAll, expect, test } from 'bun:test'
import { Elysia } from 'elysia'
import { eq, inArray, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { users } from '../db/schema'
import { apRemotePosts, atPosts, atRecords } from '../db/atBridgeSchema'
import User from '../decorater/User'
import { ingestApRemoteActivities } from '../services/ApRemoteIngestionService'
import { getTokenObject } from '../services/jwt'
import { forgetPopularVideosForTests } from '../services/popularVideos'
import { encryptToken } from '../services/TokenVault'
import atBridgePlugin from './atBridge'
import setupPlugin from './setup'

const enabled = process.env.MEMORY_REPOST_DB_TEST === 'true'
const run = crypto.randomUUID().slice(0, 8)
const name = `clips-${run}`
const did = `did:plc:${run}viewer`
const tag = `tide${run}`
const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public'
const uri = (id: string) => `https://tube.example/${run}/videos/${id}`
const bluesky = (id: string) => `at://did:plc:${run}cat/app.bsky.feed.post/${id}`
const follow = `at://${did}/canonical.follow/1`
const repost = `at://${did}/app.bsky.feed.repost/1`

const pod = enabled ? Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json({ data: [] }) }) : null
const sidecar = enabled ? Bun.serve({
  hostname: '127.0.0.1', port: 0,
  fetch(request) {
    const { pathname } = new URL(request.url)
    if (pathname === '/internal/discovery/clip-videos') return Response.json({ videos: [{ uri: uri('long-popular'), seconds: 1500 }, { uri: 'http://x' }, null] })
    if (pathname === '/internal/discovery/popular-posts') return Response.json({ posts: [] })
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
  .use(atBridgePlugin)

let userId = 0
const before = { url: process.env.FEDIFY_SIDECAR_URL, token: process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN }
const remote = ['short', 'long', 'long-popular', 'note', 'picture'].map(uri)
const posts = ['video', 'gif', 'words', 'quoting', 'array'].map(bluesky)
afterAll(async () => {
  pod?.stop(true)
  sidecar?.stop(true)
  if (!enabled) return
  forgetPopularVideosForTests()
  for (const [key, value] of [['FEDIFY_SIDECAR_URL', before.url], ['MEMORY_DISCOVERY_SIDECAR_TOKEN', before.token]] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await db.delete(apRemotePosts).where(inArray(apRemotePosts.objectUri, remote))
  await db.delete(atPosts).where(inArray(atPosts.atUri, posts))
  await db.delete(atRecords).where(inArray(atRecords.atUri, [follow, repost]))
  if (userId) await db.delete(users).where(eq(users.id, userId))
})

let minutes = 0
const published = () => new Date(Date.now() - ++minutes * 60_000)
const ada = `https://tube.example/${run}/accounts/ada`
const bob = `https://tube.example/${run}/accounts/bob`
const create = (author: string, id: string, object: object) => ({
  type: 'Create', id: `${uri(id)}/activity`, actor: author, to: [PUBLIC],
  object: { id: uri(id), attributedTo: author, content: `<p>${id}</p>`, to: [PUBLIC], published: published().toISOString(), tag: [{ type: 'Hashtag', name: `#${tag}` }], ...object },
})
const peertube = (id: string, seconds: number) => ({
  type: 'Video', name: id, duration: `PT${seconds}S`, url: [{ type: 'Link', mediaType: 'video/mp4', href: `${uri(id)}.mp4`, height: 720, width: 1280, size: 1000 }],
})
const blueskyPost = (id: string, embeds: unknown) => ({
  atUri: bluesky(id), authorDid: `did:plc:${run}cat`, rkey: id, content: id, hashtags: [], isPublic: true, embeds, createdAt: published(),
}) as typeof atPosts.$inferInsert

test.skipIf(!enabled)('clips=true: the videos of a feed, short unless popular or looked up', async () => {
  process.env.FEDIFY_SIDECAR_URL = sidecar!.url.origin
  process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN = `sidecar-${run}`
  forgetPopularVideosForTests()
  const [row] = await db.insert(users).values({
    name, email: `${name}@example.com`, webId: `${pod!.url.origin}/${name}`, providerEndpoint: pod!.url.origin,
    podToken: encryptToken('pod-token'), role: 'user', atprotoDid: did,
  }).returning()
  userId = row!.id
  const record = { authorDid: did, operation: 'create', isActive: true, createdAt: new Date(), ingestedAt: new Date(), sourceRelay: 'test' } as const
  await db.insert(atRecords).values([
    { ...record, collection: 'canonical.follow', rkey: '1', atUri: follow, record: { subject: ada } },
    { ...record, collection: 'app.bsky.feed.repost', rkey: '1', atUri: repost, record: { subject: { uri: bluesky('words') } } },
  ])
  await ingestApRemoteActivities([
    create(ada, 'short', peertube('short', 60)),
    create(ada, 'long', peertube('long', 1500)),
    create(bob, 'long-popular', peertube('long-popular', 1500)),
    create(ada, 'note', { type: 'Note' }),
    create(ada, 'picture', { type: 'Note', attachment: [{ type: 'Document', mediaType: 'image/png', url: `${uri('picture')}.png` }] }),
  ])
  await db.insert(atPosts).values([
    blueskyPost('video', { $type: 'app.bsky.embed.video', video: {} }),
    blueskyPost('gif', { $type: 'app.bsky.embed.video', video: {}, presentation: 'gif' }),
    blueskyPost('words', null),
    blueskyPost('quoting', { $type: 'app.bsky.embed.recordWithMedia', media: { $type: 'app.bsky.embed.video', video: {} } }),
    blueskyPost('array', [{ mediaType: 'video/mp4', cid: 'x' }]),
  ])

  const token = await (await app.handle(new Request(`http://localhost/token?id=${userId}`))).text()
  const mine = new Set([...remote, ...posts])
  const feed = async (query: string) => {
    const seen: string[] = []
    const popular: string[] = []
    for (let cursor: string | null = 'start', pages = 0; cursor && pages < 20; pages++) {
      const response = await app.handle(new Request(`http://localhost/at/feed?clips=true&limit=2&${query}&cursor=${encodeURIComponent(cursor)}`, { headers: { authorization: `Bearer ${token}` } }))
      expect(response.status).toBe(200)
      const page = await response.json() as any
      for (const item of page.items) {
        const at = item.atUri ?? item.objectUri
        if (!mine.has(at)) continue
        seen.push(at)
        if (item.popularVideo) popular.push(at)
      }
      cursor = page.nextCursor
    }
    return { seen, popular }
  }
  // Newest first, across both networks. The reposted post without a video isn't brought in.
  expect(await feed('mode=chronological')).toEqual({
    seen: [uri('short'), uri('long-popular'), bluesky('video'), bluesky('quoting'), bluesky('array')], popular: [uri('long-popular')],
  })
  expect((await feed('mode=following')).seen).toEqual([uri('short')])
  expect((await feed('mode=foryou')).seen).toEqual([uri('short'), uri('long-popular')])
  // Looked up: of any length.
  expect((await feed(`mode=chronological&hashtag=${tag}`)).seen).toEqual([uri('short'), uri('long'), uri('long-popular')])
  expect((await feed(`authorUri=${encodeURIComponent(ada)}`)).seen).toEqual([uri('short'), uri('long')])

  // The condition is written as the indexes have it, or they would never be used.
  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL enable_seqscan = off`)
    const { blueskyVideo, fediverseVideo } = await import('../db/clipPosts')
    const plan = async (query: ReturnType<typeof sql>) => JSON.stringify((await tx.execute(sql`EXPLAIN ${query}`) as any).rows)
    expect(await plan(sql`SELECT id FROM at_posts ap WHERE ${blueskyVideo(sql`ap.embeds`)}`)).toContain('at_posts_videos_idx')
    expect(await plan(sql`SELECT id FROM ap_remote_posts apr WHERE ${fediverseVideo(sql`apr.attachments`)}`)).toContain('ap_remote_posts_videos_idx')
  })
}, 30_000)
