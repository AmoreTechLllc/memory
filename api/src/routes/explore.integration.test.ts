import { afterAll, expect, test } from 'bun:test'
import { Elysia } from 'elysia'
import { eq, inArray, like, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { onboardingPreferences, posts, users } from '../db/schema'
import { apRemotePosts, atPosts, atRecords } from '../db/atBridgeSchema'
import User from '../decorater/User'
import { forgetHighlights, repostersOf, sharedPosts } from '../services/Highlights'
import { normalizeOnboardingPreferences } from '../onboarding'
import { getTokenObject } from '../services/jwt'
import { markBlocks } from '../services/blockMarks'
import { encryptToken } from '../services/TokenVault'
import atBridgePlugin, { queryFeedCandidates } from './atBridge'
import explorePlugin from './explore'
import { addMembers, removePack } from '../services/StarterPacks'
import starterPacksPlugin from './starterPacks'
import setupPlugin from './setup'

const integration = test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')
const name = `explore-${crypto.randomUUID().slice(0, 8)}`
/** How long the stand-in sidecar takes to list an account. */
let slowListing = 0
/** How long the stand-in Pod takes to answer. */
let slowPod = 0
const LABELER = 'did:plc:labeler'
/** Accounts the reader's labeler labels as adult. */
const labelled = new Set<string>()
/** Whom the reader mutes. */
const mutes = ['did:plc:muted']
/** What the reader said they want less of. */
let choices: unknown[] = []
const sidecarCalls: { path: string, body: any }[] = []
/** What the stand-in Pod answers for blocks and mutes. */
let moderation = 200
const apPost = (id: string) => `https://a.example/${name}/${id}`
const atPost = `at://did:plc:shown/app.bsky.feed.post/${name}`
const blockedPost = apPost('blocked')

const openedTag = `opened${name.slice(8)}`
const remote = (id: string, tag: string, author: string) => ({
  objectUri: apPost(id), authorName: author, authorWebId: `https://a.example/users/${author}`, isPublic: true, content: `<p>#<span>${tag}</span></p>`,
  hashtags: [tag], createdAt: new Date(),
})

const author = `https://a.example/users/${name}`
const now = Date.now()
const hoursAgo = (hours: number) => new Date(now - hours * 3_600_000)
/** A post by the author whose profile is opened, as many hours old as its number. */
const authored = (id: string) => ({ ...remote(id, 'none', name), authorWebId: author, createdAt: hoursAgo(Number(id.slice(1))) })
const firstStretch = ['a1', 'a1.2', 'a1.4', 'a1.6', 'a2']
// One with a single post before the rest of a short history, and one whose outbox holds little else than likes.
const seldom = `${author}-seldom`
const liker = `${author}-liker`

const sidecar = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname
    // Posts shown have their counts read again in the background (countsRefresh.test.ts).
    if (path === '/internal/ap/counts/refresh') return Response.json({ taken: 0 }, { status: 202 })
    // Asked apart from the lists, for whoever is on them.
    if (path === '/internal/labels/query') {
      const { subjects } = await request.json() as any
      return Response.json({ subjects: subjects.map((subject: any) => ({ uri: subject.uri ?? subject, labels: labelled.has(subject) ? [{ src: LABELER, val: 'porn' }] : [] })) })
    }
    if (path === '/internal/labels/labelers') return Response.json({ labelers: [] })
    sidecarCalls.push({ path, body: await request.json() })
    if (path.endsWith('/author-posts')) {
      const { actorUri, before } = sidecarCalls.at(-1)!.body
      if (actorUri === seldom) {
        const id = before ? 's3' : 's1'
        setTimeout(async () => { await db.insert(apRemotePosts).values({ ...authored(id), authorWebId: seldom }).onConflictDoNothing() }, 200)
        return Response.json({ uris: [apPost(id)], through: hoursAgo(before ? 3 : 1).toISOString(), more: !before, read: true })
      }
      // Has far more than is listed: two hours of it at a time.
      if (actorUri === `${author}-long`) return Response.json({ uris: [], through: new Date((before ? Date.parse(before) : now) - 2 * 3_600_000).toISOString(), more: true, read: true })
      if (actorUri === liker) return Response.json({ uris: [], through: hoursAgo(before ? 2 : 1).toISOString(), more: true, read: true })
      // Lists a post that Memory never gets, above any it has.
      if (actorUri === `${author}-busy` || actorUri === `${author}-quiet`) {
        await Bun.sleep(slowListing)
        return Response.json({ uris: [apPost(`${actorUri.slice(-4)}-gone`)], through: hoursAgo(90).toISOString(), more: false, read: true })
      }
      if (actorUri === `${author}-pod`) {
        await Bun.sleep(slowListing)
        return Response.json({ uris: [], through: hoursAgo(90).toISOString(), more: false, read: true })
      }
      if (actorUri === `${author}-packed-new`) {
        setTimeout(async () => { await db.insert(apRemotePosts).values({ ...authored('p1'), authorWebId: actorUri }).onConflictDoNothing() }, 200)
        return Response.json({ uris: [apPost('p1')], through: hoursAgo(1).toISOString(), more: false, read: true })
      }
      if (actorUri !== author) return Response.json({ uris: [], through: null, more: false, read: false })
      const older = before && Date.parse(before) <= hoursAgo(2).getTime()
      const ids = older ? ['a3'] : before ? [] : firstStretch
      setTimeout(async () => { if (ids.length) await db.insert(apRemotePosts).values(ids.map(authored)).onConflictDoNothing() }, 200)
      return Response.json({ uris: ids.map(apPost), through: hoursAgo(older ? 3 : 2).toISOString(), more: !older, read: true })
    }
    if (path.endsWith('/tag-posts')) {
      const { tag } = sidecarCalls.at(-1)!.body
      if (tag !== openedTag) return Response.json({ taken: 0 })
      // As the sidecar does: answers first, and the posts arrive a moment later.
      setTimeout(async () => { await db.insert(apRemotePosts).values(remote('opened', openedTag, 'ada')) }, 300)
      return Response.json({ taken: 1 })
    }
    if (path.endsWith('/popular-kits') || path.endsWith('/pack-search')) {
      const kit = { uri: 'https://loops.example/kits/1', protocol: 'ap', curator: 'https://loops.example/users/1', curatorHandle: '@kit@loops.example', name: 'Kites', members: 3, tags: ['kites'], avatar: 'https://cdn.example/1.png' }
      return Response.json({ packs: [kit, { ...kit, uri: 'https://elsewhere.example/2' }] })
    }
    if (path.endsWith('/trending')) {
      return Response.json({ trends: [{ name: '#tides', tag: 'tides', people: 5, posts: 9, networks: ['ap', 'at'], source: 'relays' }] })
    }
    if (path.endsWith('/popular-posts-day')) {
      return Response.json({ posts: [{ uri: apPost('tides'), category: 'science', networks: ['ap', 'at'] }, { uri: atPost, category: 'science', networks: ['at'] }] })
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
const pack = `https://a.example/${name}/pack`
const emptyPack = `https://a.example/${name}/empty-pack`
let packReads = 0
const pod = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request) {
    await Bun.sleep(slowPod)
    const { pathname, searchParams } = new URL(request.url)
    if (pathname === '/api/dashboard/starter-packs/view') {
      packReads++
      const uri = searchParams.get('uri')
      if (uri === emptyPack) return Response.json({ data: { uri, curator: 'https://a.example/users/curator', members: [] } })
      if (uri !== pack) return Response.json({ type: 'NOT_FOUND', code: 404 }, { status: 404 })
      return Response.json({ data: { uri, curator: 'https://a.example/users/curator', members: ['packed', 'packed-new'].map(id => ({ id: `${author}-${id}` })) } })
    }
    if (pathname === '/api/dashboard/feeds/choices') return Response.json({ data: { canonicalAccountId: `${new URL(request.url).origin}/${name}`, max: 500, days: 90, choices } })
    if (!pathname.startsWith('/api/dashboard/apps/moderation/')) return Response.json({}, { status: 404 })
    if (moderation !== 200) return Response.json({ code: moderation }, { status: moderation })
    if (pathname.endsWith('/blocks')) return Response.json({ data: [{ subjectCanonicalId: 'https://a.example/users/Blocked', subjectProtocol: 'activitypub' }] })
    if (pathname.endsWith('/mutes')) return Response.json({ data: mutes.map(id => ({ subjectCanonicalId: id, subjectProtocol: id.startsWith('did:') ? 'atproto' : 'activitypub' })) })
    if (pathname.endsWith('/filters')) return Response.json({ data: [{ pattern: 'homeonly', action: 'hide', contexts: ['home'], enabled: true }] })
    if (pathname.endsWith('/labels')) return Response.json({ data: { labelers: [{ did: LABELER }], labels: [] } })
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
  .use(starterPacksPlugin)
  .use(atBridgePlugin)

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
  await db.delete(apRemotePosts).where(inArray(apRemotePosts.objectUri, [blockedPost, apPost('tides'), apPost('tidesong'), apPost('opened'), ...[...firstStretch, 'a3', 'a9', 's1', 's3', 'l9'].map(apPost)]))
  await db.delete(apRemotePosts).where(inArray(apRemotePosts.objectUri, ['sharer', 'blocked-sharer'].map(apPost)))
  await db.delete(apRemotePosts).where(like(apRemotePosts.objectUri, apPost('%')))
  await db.delete(atPosts).where(like(atPosts.rkey, `${name}%`))
  await db.delete(atRecords).where(eq(atRecords.rkey, name))
  await db.delete(posts).where(eq(posts.authorId, userId))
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
  expect(sidecarCalls.at(-2)).toEqual({ path: '/internal/discovery/search-people', body: { q: 'sh', limit: 25 } })
  // Who was found first is most likely opened next: their posts are taken in ahead.
  expect(sidecarCalls.at(-1)).toEqual({ path: '/internal/discovery/author-posts', body: { did: 'did:plc:shown' } })

  // Someone who blocks the account isn't found either, nor suggested.
  const blocker = { webId: `https://a.example/users/${name}-blocker`, did: 'did:plc:shown' }
  await markBlocks(blocker, [{ subjectProtocol: 'activitypub', subjectActorUri: row.webId }])
  try {
    expect((await get('/explore/people?q=sh')).body).toEqual({ data: [], partial: false })
    expect((await get('/explore/suggested')).body.data).toEqual([])
  } finally {
    await markBlocks(blocker, [])
  }

  // No interests saved yet: popular accounts. Then the interests' hashtags.
  expect((await get('/explore/suggested')).body.data.map((person: any) => person.id)).toEqual(['did:plc:shown'])
  expect(sidecarCalls.at(-1)!.body).toEqual({ tags: [], limit: 30, popularOnly: true })

  // Nor is someone their labeler calls adult, while adult content is off, or whom they asked for less of.
  labelled.add('did:plc:shown')
  expect((await get('/explore/suggested')).body.data).toEqual([])
  expect((await get('/explore/people?q=sh')).body.data).toEqual([])
  expect((await get('/explore/people?q=shown.bsky.social')).body.data).toMatchObject([{ id: 'did:plc:shown', avatarUrl: null }])
  labelled.clear()
  for (const [reason, left] of [['person', 0], ['topic', 1]] as const) {
    choices = [{ post: atPost, event: 'less', reason, at: new Date().toISOString() }]
    expect((await get('/explore/suggested')).body.data).toHaveLength(left)
  }
  choices = []

  await db.insert(onboardingPreferences).values({ userId, ...normalizeOnboardingPreferences({ interests: ['photography'] }) })
  await get('/explore/suggested')
  expect(sidecarCalls.at(-1)!.body.tags).toContain('photography')

  // Nothing with the tag yet: not listed, and the sidecar is asked for posts.
  expect((await get('/explore/trending?limit=5')).body.data).toEqual([])
  for (let wait = 0; wait < 50 && !sidecarCalls.at(-1)!.path.endsWith('/tag-posts'); wait++) await Bun.sleep(10)
  expect(sidecarCalls.at(-1)).toEqual({ path: '/internal/discovery/tag-posts', body: { tags: ['tides'] } })

  // Popular posts keep the sidecar's order; those Memory doesn't have or the account hides are left out.
  await db.insert(apRemotePosts).values([remote('blocked', 'tides', 'Blocked'), remote('tides', 'tides', 'ada'), remote('tidesong', 'tidesong', 'ben')])
  await db.insert(atPosts).values({
    atUri: atPost, authorDid: 'did:plc:shown', rkey: name, cid: 'bafyfixture', content: 'High #tides!', hashtags: ['#tides'], isPublic: true, createdAt: new Date(Date.now() - 60_000),
  } as any)
  const popular = await get('/explore/popular?category=science')
  expect(popular.status).toBe(200)
  expect(sidecarCalls.find(call => call.path.endsWith('/popular-posts'))!.body).toEqual({ limit: 50, category: 'science', languages: ['ja', 'en'] })
  expect(popular.body.data.map((entry: any) => [entry.item.atUri ?? entry.item.objectUri, entry.category, entry.networks]))
    .toEqual([[atPost, 'science', ['at']], [apPost('tides'), 'science', ['ap', 'at']]])
  expect(popular.body.data[0].item).toMatchObject({ source: 'atproto', likeCount: 0, viewerHasLiked: false })
  expect((await get('/explore/popular?category=astrology')).status).toBe(422)

  // Across the day: the sidecar's other list, in its order, kept apart from the first.
  const day = await get('/explore/popular?category=science&across=day')
  expect(day.status).toBe(200)
  expect(sidecarCalls.find(call => call.path.endsWith('/popular-posts-day'))!.body).toEqual({ limit: 50, category: 'science', languages: ['ja', 'en'] })
  expect(day.body.data.map((entry: any) => entry.item.atUri ?? entry.item.objectUri)).toEqual([apPost('tides'), atPost])
  expect((await get('/explore/popular?category=science')).body.data.map((entry: any) => entry.item.atUri ?? entry.item.objectUri)).toEqual([atPost, apPost('tides')])
  expect((await get('/explore/popular?across=week')).status).toBe(422)

  // The carousel: a Bluesky video and a page two networks share, without what is marked sensitive or by a blocked account.
  const did = `did:plc:${'a'.repeat(24)}`
  const embedded = (id: string, embeds: unknown, extra: object = {}) => ({
    atUri: `at://${did}/app.bsky.feed.post/${name}-${id}`, authorDid: `${did.slice(0, -1)}${id}`, rkey: `${name}-${id}`, cid: `bafy${id}`, content: `Post ${id}`,
    embeds, isPublic: true, createdAt: new Date(Date.now() - 60_000), ...extra,
  })
  const videoEmbed = { $type: 'app.bsky.embed.video', video: { ref: { $link: 'bafkreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' } } }
  const external = (uri: string) => ({ $type: 'app.bsky.embed.external', external: { uri, title: 'The page', description: '', thumb: { ref: { $link: 'bafkreibbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' } } } })
  // An address that can't be looked up: the page isn't read, and the post's own card stands.
  const shared = `https://${name}.invalid/story`
  await db.insert(atPosts).values([
    embedded('b', videoEmbed), embedded('c', external(`${shared}?utm_source=x`)), embedded('d', videoEmbed, { sensitive: true }),
    // What the account hides on Home.
    embedded('f', videoEmbed, { content: 'homeonly' }),
    // A Standard.site article is one by itself.
    { ...embedded('g', null), atUri: `at://${did}/site.standard.document/${name}`, postType: 'article', title: 'A document', canonicalUrl: `https://${name}.invalid/document` },
    embedded('e', { $type: 'app.bsky.embed.recordWithMedia', media: videoEmbed }, { createdAt: new Date(Date.now() - 5 * 86_400_000) }),
  ] as any)
  const document = `at://${did}/site.standard.document/${name}`
  const coverImage = { $type: 'blob', ref: { $link: 'bafkreicccccccccccccccccccccccccccccccccc' }, mimeType: 'image/png', size: 1 }
  await db.insert(atRecords).values({ authorDid: `${did.slice(0, -1)}g`, collection: 'site.standard.document', rkey: name, atUri: document, record: { title: 'A document', coverImage } } as any)
  await db.insert(apRemotePosts).values([
    { ...remote('sharer', 'none', 'ada'), content: `<p><a href="${shared}">story</a></p>` },
    { ...remote('blocked-sharer', 'none', 'Blocked'), content: `<p><a href="https://${name}.invalid/other">story</a></p>` },
  ])
  // A fediverse post that carries a video needs no link, and one too small to be sharp is left out.
  const clip = (id: string, height: number) => ({
    ...remote(id, 'waves', 'ada'), content: '<p>Big waves</p>', language: 'en-GB', attachments: [{ type: 'video' as const, url: `https://a.example/${id}.mp4`, alt: 'A storm', width: height * 2, height }],
  })
  await db.insert(apRemotePosts).values([clip('clip', 720), clip('small-clip', 240)])
  // Reposted on both networks, once more undone.
  const reposted = `at://${did}/app.bsky.feed.post/${name}-b`
  const repost = (by: string, uri: string, minutes: number, extra: object = {}) => ({
    authorDid: by, rkey: `${name}-${minutes}`, atUri: `at://${by}/repost/${name}-${minutes}`, createdAt: new Date(Date.now() - minutes * 60_000), ...extra,
    ...(uri.startsWith('at:') ? { collection: 'app.bsky.feed.repost', record: { subject: { uri } } } : { collection: 'canonical.share', record: { object: { canonicalObjectId: uri }, sourceAccountRef: { canonicalAccountId: by } } }),
  })
  await db.insert(atRecords).values([
    repost('did:plc:one', reposted, 3), repost('did:plc:two', reposted, 2), repost('did:plc:gone', reposted, 1, { isActive: false }), repost('https://a.example/users/three', apPost('clip'), 4),
  ] as any)
  expect(await repostersOf([reposted, apPost('clip'), apPost('none')])).toEqual(new Map([[reposted, ['did:plc:two', 'did:plc:one']], [apPost('clip'), ['https://a.example/users/three']]]))
  // Paper's own posts keep to the same days: a link of two days ago, not of five; a podcast of five.
  const own = (id: string, days: number, url: string) => ({
    authorId: userId, objectUri: apPost(id), content: `<p><a href="${url}">${id}</a></p>`, isPublic: true, createdAt: new Date(Date.now() - days * 86_400_000),
    originLikeCount: 4, originReplyCount: 1,
  })
  await db.insert(posts).values([
    own('own-new', 2, `https://${name}.invalid/new`), own('own-old', 5, `https://${name}.invalid/old`), own('own-podcast', 5, `https://share.transistor.fm/s/${name}`),
  ] as any)
  forgetHighlights()
  expect((await sharedPosts()).map(({ uri }) => uri).filter(uri => uri.startsWith(apPost('own'))).sort()).toEqual([apPost('own-new'), apPost('own-podcast')])
  // The likes their Pod holds count, whichever app they came from.
  expect((await sharedPosts()).find(({ uri }) => uri === apPost('own-new'))!.reactions).toBe(5)
  expect((await sharedPosts()).find(({ uri }) => uri.includes('site.standard.document') && uri.endsWith(name))!.link).toEqual({
    url: `https://${name}.invalid/document`, article: true, title: 'A document',
    image: `https://cdn.bsky.app/img/feed_fullsize/plain/${did.slice(0, -1)}g/bafkreicccccccccccccccccccccccccccccccccc`,
  })
  expect((await sharedPosts()).filter(({ uri }) => uri.endsWith('clip'))).toMatchObject([{ uri: apPost('clip'), video: { poster: null }, text: 'Big waves\nA storm', hashtags: ['waves'], language: 'en' }])
  const highlights = await get('/explore/highlights?limit=20')
  expect(highlights.status).toBe(200)
  const ours = highlights.body.data.filter((entry: any) => `${entry.url} ${entry.item.atUri}`.includes(name))
  expect(ours.map((entry: any) => [entry.kind, entry.url, entry.title, entry.people]).sort()).toEqual([
    // The article's page can't be read, and its own cover stands.
    ['link', `https://${name}.invalid/document`, 'A document', 1], ['link', shared, 'The page', 2], ['video', null, null, 1],
  ])
  // A card's picture fills a slide, so it comes in full size.
  expect(ours.find((entry: any) => entry.url === shared)).toMatchObject({ authors: [], authorName: null, article: false })
  expect(ours.find((entry: any) => entry.url === shared).image).toContain('/img/feed_fullsize/')
  expect(ours.find((entry: any) => entry.kind === 'video')).toMatchObject({ image: expect.stringContaining('/thumbnail.jpg'), captions: [], repostedBy: [], topic: null, item: { source: 'atproto', media: [{ type: 'video' }] } })
  expect((await get('/explore/highlights', false)).status).toBe(401)

  // Now that there are posts with it, the hashtag is listed.
  expect((await get('/explore/trending?limit=5')).body.data).toEqual([
    { name: '#tides', tag: 'tides', people: 5, posts: 9, networks: ['ap', 'at'], source: 'relays', category: null },
  ])

  // Opening a hashtag Memory has nothing of brings posts in, and shows them.
  const opened = await get(`/at/feed?hashtag=${openedTag}&context=search&cursor=start&limit=10`)
  expect(opened.status).toBe(200)
  expect(opened.body.items.map((item: any) => item.objectUri)).toEqual([apPost('opened')])
  expect(sidecarCalls.at(-1)).toEqual({ path: '/internal/discovery/tag-posts', body: { tag: openedTag } })

  // Opening a profile takes in the account's posts. One stored earlier isn't shown above a gap, only once the
  // listing has reached it.
  await db.insert(apRemotePosts).values(authored('a9'))
  const page = (cursor: string, uri = author) => get(`/at/feed?${new URLSearchParams({ authorUri: uri, context: 'account', cursor, limit: '10' })}`)
  const ids = (answer: any) => answer.body.items.map((item: any) => item.objectUri)
  const newest = await page('start')
  expect(ids(newest)).toEqual(firstStretch.map(apPost))
  expect(newest.body.hasMore).toBe(true)
  const older = await page(newest.body.nextCursor)
  expect(ids(older)).toEqual([apPost('a3'), apPost('a9')])
  expect(older.body).toMatchObject({ hasMore: false, nextCursor: null })
  expect(sidecarCalls.at(-1)).toEqual({ path: '/internal/discovery/author-posts', body: { actorUri: author, before: hoursAgo(2).toISOString() } })
  // Filtered to a hashtag it is read from what Memory has, at once and without listing the account's posts again.
  const asked = sidecarCalls.length
  expect((await get(`/at/feed?${new URLSearchParams({ authorUri: author, hashtag: openedTag, context: 'account', cursor: 'start' })}`)).body.items).toEqual([])
  expect(sidecarCalls).toHaveLength(asked)
  expect((await page('start', 'https://a.example/users/unreadable')).body).toEqual({ items: [], nextCursor: null, hasMore: false, originUnread: true })
  // Too few to scroll: the rest is listed at once, or nobody would ever see it.
  const short = await page('start', seldom)
  expect(ids(short)).toEqual([apPost('s1'), apPost('s3')])
  expect(short.body.hasMore).toBe(false)
  // No posts within reach: what Memory has is shown rather than nothing.
  await db.insert(apRemotePosts).values({ ...authored('l9'), authorWebId: liker })
  expect(ids(await page('start', liker))).toEqual([apPost('l9')])
  // Someone who uses Memory is listed like anyone: what they posted with another app is taken in too. When the
  // listing fails, their page has what Memory has, without a warning.
  await db.update(users).set({ webId: author }).where(eq(users.id, userId))
  expect(ids(await page('start'))).toEqual(firstStretch.map(apPost))
  await db.update(users).set({ webId: 'https://a.example/users/unreadable' }).where(eq(users.id, userId))
  const unlisted = await page('start', 'https://a.example/users/unreadable')
  expect(unlisted.body.originUnread).toBeUndefined()
  expect(ids(unlisted)).toContain(apPost('own-old'))
  await db.update(users).set({ webId: `${pod.url.origin}/${name}` }).where(eq(users.id, userId))

  // With a first screen of posts the page doesn't wait for the rest, and says so.
  await db.insert(apRemotePosts).values([1, 2, 3, 4, 5].map(hours => ({ ...authored(`b${hours}`), authorWebId: `${author}-busy` })))
  const busyStarted = Date.now()
  const busy = await page('start', `${author}-busy`)
  expect(Date.now() - busyStarted).toBeLessThan(1000)
  expect(ids(busy)).toEqual([1, 2, 3, 4, 5].map(hours => apPost(`b${hours}`)))
  expect(busy.body.arriving).toBe(true)
  // Opened again, a profile doesn't wait for where the account lives, which is asked again only after a while.
  const listings = () => sidecarCalls.filter(({ path, body }) => path.endsWith('/author-posts') && body.actorUri === `${author}-busy`).length
  const listedOnce = listings()
  expect(ids(await page('start', `${author}-busy`))).toEqual(ids(busy))
  expect(listings()).toBe(listedOnce)
  const realNow = Date.now
  try {
    Date.now = () => realNow() + 60_000
    slowListing = 2_000
    const againStarted = realNow()
    const again = await page('start', `${author}-busy`)
    expect(realNow() - againStarted).toBeLessThan(1000)
    expect(ids(again)).toEqual(ids(busy))
    expect(again.body.arriving).toBe(true)
    expect(listings()).toBe(listedOnce + 1)
  } finally {
    Date.now = realNow
    slowListing = 0
  }
  // An account with few posts shows them after a moment, though one that is listed never comes.
  await db.insert(apRemotePosts).values({ ...authored('q1'), authorWebId: `${author}-quiet` })
  const quietStarted = Date.now()
  const quiet = await page('start', `${author}-quiet`)
  expect(Date.now() - quietStarted).toBeLessThan(2000)
  expect(ids(quiet)).toEqual([apPost('q1')])
  expect(quiet.body.arriving).toBe(true)
  // It is waited for once, not at every visit: when the account is listed again, nothing is on its way any more.
  await Bun.sleep(6000)
  try {
    Date.now = () => realNow() + 60_000
    expect(ids(await page('start', `${author}-quiet`))).toEqual([apPost('q1')])
    await Bun.sleep(500)
    const settled = await page('start', `${author}-quiet`)
    expect(ids(settled)).toEqual([apPost('q1')])
    expect(settled.body.arriving).toBeUndefined()
  } finally {
    Date.now = realNow
  }

  // Someone who uses Memory has a long outbox: their posts here don't wait until all of it is listed, and a second
  // look while it is being listed doesn't begin another listing.
  const podListings = () => sidecarCalls.filter(({ path, body }) => path.endsWith('/author-posts') && body.actorUri === `${author}-pod`).length
  await db.insert(apRemotePosts).values([1, 2].map(hours => ({ ...authored(`o${hours}`), authorWebId: `${author}-pod` })))
  await db.update(users).set({ webId: `${author}-pod` }).where(eq(users.id, userId))
  // Their own page also has the posts this account made with Memory above.
  const podPosts = ['o1', 'o2', 'own-new', 'own-podcast', 'own-old'].map(apPost)
  try {
    slowListing = 2_700
    for (let look = 0; look < 2; look++) {
      const podStarted = Date.now()
      const early = await page('start', `${author}-pod`)
      expect(Date.now() - podStarted).toBeLessThan(2000)
      expect(ids(early)).toEqual(podPosts)
      expect(early.body.arriving).toBe(true)
      expect(early.body.hasMore).toBe(true)
      expect(podListings()).toBe(1)
    }
    await Bun.sleep(1_200)
    const whole = await page('start', `${author}-pod`)
    expect(ids(whole)).toEqual(podPosts)
    expect(whole.body.arriving).toBeUndefined()
    expect(whole.body.hasMore).toBe(false)
    expect(podListings()).toBe(1)
  } finally {
    slowListing = 0
    await db.update(users).set({ webId: `${pod.url.origin}/${name}` }).where(eq(users.id, userId))
  }

  // What a page with a filter found of an account doesn't pass for all there is: the next page of everything stops
  // where the listing did, and not at an old post below what was never listed.
  await db.insert(apRemotePosts).values(['l1', 'l1.2', 'l1.4', 'l1.6', 'l1.8', 'l50'].map(id => ({ ...authored(id), authorWebId: `${author}-long` })))
  const since = hoursAgo(1.3).toISOString()
  const recent = await get(`/at/feed?${new URLSearchParams({ authorUri: `${author}-long`, context: 'account', cursor: 'start', limit: '10', since })}`)
  expect(ids(recent)).toEqual([apPost('l1'), apPost('l1.2')])
  const everything = await page('start', `${author}-long`)
  expect(ids(everything)).toEqual(['l1', 'l1.2', 'l1.4', 'l1.6', 'l1.8'].map(apPost))
  expect(everything.body.hasMore).toBe(true)

  // The posts of a starter pack's people, newest first: what Memory lacks is taken in, and the next page follows on without reading the pack again.
  await db.insert(apRemotePosts).values([
    { ...authored('p2'), authorWebId: `${author}-packed` }, { ...authored('p3'), authorWebId: `${author}-packed` },
  ])
  const packPage = (uri: string, cursor = 'start', limit = '2') => get(`/at/feed?${new URLSearchParams({ pack: uri, context: 'public', cursor, limit })}`)
  expect(ids(await packPage(pack, 'start', '10'))).toEqual(['p1', 'p2', 'p3'].map(apPost))
  const again = await packPage(pack)
  expect(ids(again)).toEqual([apPost('p1'), apPost('p2')])
  expect(ids(await packPage(pack, again.body.nextCursor))).toEqual([apPost('p3')])
  expect(packReads).toBe(1)
  // A reply by one of them whom the reader follows stays that reply: the post it answers is by someone else.
  const packed = `${author}-packed`
  await db.insert(atRecords).values({
    atUri: `${pod.url.origin}/${name}-follow`, authorDid: `${pod.url.origin}/${name}`, collection: 'canonical.follow', rkey: name,
    record: { sourceAccountRef: { canonicalAccountId: `${pod.url.origin}/${name}` }, subject: { canonicalAccountId: packed } },
  })
  await db.insert(apRemotePosts).values([
    { ...authored('p5'), authorWebId: `${author}-outside` },
    { ...authored('p0'), authorWebId: packed, replyParentUri: apPost('p5'), replyRootUri: apPost('p5') },
  ])
  expect(ids(await packPage(pack, 'start', '10'))).toEqual(['p0', 'p1', 'p2', 'p3'].map(apPost))
  // A block by the curator closes the pack at once, though its people are still kept.
  const curator = { webId: 'https://a.example/users/curator', did: null }
  await markBlocks(curator, [{ subjectProtocol: 'activitypub', subjectActorUri: `${pod.url.origin}/${name}` }])
  expect((await packPage(pack)).status).toBe(404)
  await markBlocks(curator, [])
  expect((await packPage(pack)).status).toBe(200)
  expect(packReads).toBe(1)
  // After a change to the account's own packs, whom they hold is read again.
  const owner = Object.assign(new User(), { webId: `${pod.url.origin}/${name}`, endpoint: pod.url.origin, token: 'pod-token' })
  await addMembers(owner, 'any', []).catch(() => undefined)
  expect((await packPage(pack)).status).toBe(200)
  expect(packReads).toBe(2)
  await removePack(owner, 'any').catch(() => undefined)
  expect((await packPage(pack)).status).toBe(200)
  expect(packReads).toBe(3)
  expect((await packPage(emptyPack)).body).toEqual({ items: [], nextCursor: null, hasMore: false })
  expect((await packPage('https://a.example/gone')).status).toBe(404)

  // Loops' popular kits, only those at their curator's own server.
  const kits = await get('/starter-packs/popular')
  expect(kits.body.packs.map((kit: any) => [kit.uri, kit.avatar])).toEqual([['https://loops.example/kits/1', 'https://cdn.example/1.png']])

  // None by someone the reader mutes.
  mutes.push('https://loops.example/users/1')
  expect((await get('/starter-packs/popular')).body.packs).toEqual([])
  mutes.pop()

  // A search finds them like any other pack.
  expect((await get('/starter-packs/search?q=kites')).body.packs.map((pack: any) => pack.uri)).toEqual(['https://loops.example/kits/1'])
  // Only whether packs for adults may be among them goes along, off unless the account turned them on.
  expect(sidecarCalls.find(call => call.path.endsWith('/pack-search'))!.body).toEqual({ q: 'kites', limit: 30, adult: false })

  // Pages of a feed follow on from each other, also when most of the newest posts are left out for the reader.
  const crowd = `crowd${name.slice(8)}`
  await db.insert(apRemotePosts).values(Array.from({ length: 40 }, (_, index) => ({
    ...remote(`crowd-${index}`, crowd, index < 25 ? 'Blocked' : 'ada'), createdAt: new Date(now - index * 60_000),
  })))
  const crowdPage = (cursor: string) => get(`/at/feed?${new URLSearchParams({ hashtag: crowd, context: 'search', mode: 'chronological', cursor, limit: '6' })}`)
  const shownInTurn: string[] = []
  for (let cursor: string | null = 'start'; cursor;) {
    const answer = await crowdPage(cursor)
    shownInTurn.push(...ids(answer))
    cursor = answer.body.nextCursor
  }
  expect(shownInTurn).toEqual(Array.from({ length: 15 }, (_, index) => apPost(`crowd-${index + 25}`)))

  // A slow Pod doesn't hold a feed up, and what the reader hides stays hidden meanwhile.
  slowPod = 5_000
  try {
    const slowStarted = Date.now()
    const slow = await get('/at/feed?hashtag=tides&context=search&cursor=start&limit=10')
    expect(Date.now() - slowStarted).toBeLessThan(3_500)
    expect(ids(slow)).toContain(apPost('tides'))
    expect(ids(slow)).not.toContain(blockedPost)
  } finally {
    slowPod = 0
  }

  // A hashtag feed has the posts with that tag, on both networks, and not those with a longer one.
  const tagged = (await queryFeedCandidates({ fetchLimit: 200, hashtag: 'tides' })).map(row => row.atUri ?? row.objectUri)
  expect(tagged).toContain(atPost)
  expect(tagged).toContain(apPost('tides'))
  expect(tagged).not.toContain(apPost('tidesong'))

  // Without the account's moderation access Memory can't know its mutes, only the blocks it noted before; a Pod that
  // fails may have blocks to say, so nobody is listed.
  moderation = 403
  expect((await get('/explore/people?q=sh')).body.data.map((person: any) => person.id)).toEqual(['did:plc:muted', 'did:plc:shown'])
  moderation = 404
  expect((await get('/explore/people?q=sh')).body.error.code).toBe('TRY_AGAIN')
  expect((await get('/explore/popular')).body.error.code).toBe('TRY_AGAIN')
  // One of the pages above waits its six seconds.
}, 30_000)

integration('a filter on the candidates view reaches the tables behind it, where their indexes can serve it', async () => {
  const { rows } = await db.execute(sql`EXPLAIN SELECT id FROM unified_feed_candidates_view
    WHERE reply_root_uri IN ('https://a.example/1', 'https://a.example/2') OR reply_parent_uri IN ('https://a.example/1', 'https://a.example/2')`)
  const filters = (rows as Record<string, string>[]).map(row => row['QUERY PLAN']!).filter(line => /(Filter|Cond): .*reply_root_uri/.test(line))
  expect(filters.length).toBeGreaterThanOrEqual(3)
  // A filter on the view itself runs only after every post was read.
  expect(filters.filter(line => line.includes('ufv.'))).toEqual([])
})
