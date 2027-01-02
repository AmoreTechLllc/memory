import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test'
import { and, eq, inArray, like, or, sql } from 'drizzle-orm'
import { Elysia } from 'elysia'
import { db } from '../db/client'
import { apActorCache, apRemotePosts, atIdentities, atPosts, atRecords, postPairs, wordMeanings } from '../db/atBridgeSchema'
import { publishedFeeds, users } from '../db/schema'
import User from '../decorater/User'
import { recordCommunityPosts } from '../services/ApRemoteIngestionService'
import { BlueskyAppViewClient } from '../services/BlueskyAppViewClient'
import { getTokenObject } from '../services/jwt'
import * as discovery from '../services/Discovery'
import { repostersOf } from '../services/Highlights'
import { encryptToken } from '../services/TokenVault'
import { labelSettingsCache, sessionKey } from '../services/labelPreferences'
import { setServerBlocks } from '../services/serverBlocks'
import { atBridgeIngestionService } from '../services/AtBridgeIngestionService'
import * as blacksky from '../services/blackskyCommunities'
import * as coves from '../services/covesCommunities'
import * as explore from '../services/Explore'
import * as labels from '../services/recommended'
import { communitiesOf, forgetFeedSources, takeInCommunities } from '../services/feedSources'
import * as repoReader from '../services/AtprotoRepoReader'
import { forgetPacks } from '../services/StarterPacks'
import { evidenceIn } from '../services/wordMeanings'
import feedGeneratorPlugin from './feedGenerator'
import feedsPlugin from './feeds'
import ownFeedsPlugin from './ownFeeds'
import setupPlugin from './setup'

const enabled = process.env.MEMORY_REPOST_DB_TEST === 'true'
const integration = test.skipIf(!enabled)
// Letters only, so that it is one word however it is cut.
const run = [...crypto.randomUUID().replace(/-/g, '').slice(0, 8)].map(digit => String.fromCharCode(97 + parseInt(digit, 16))).join('')
const [nier, persona, spoilers, lantern, kettle] = ['nier', 'persona', 'spoilers', 'lantern', 'kettle'].map(name => `${name}${run}`) as [string, string, string, string, string]
const host = `https://${run}.example`
const did = (name: string) => `did:plc:${run}${name}`
const at = (name: string) => `at://${did(name)}/app.bsky.feed.post/1`
const names = ['tag', 'word', 'out', 'quoted', 'quoting', 'other', 'friend', 'enemy', 'late', 'copy', 'copy2'] as const
const word = (value: string) => ({ type: 'word' as const, value })

const games = `${host}/c/games`
const packUri = `${host}/packs/1`
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
let pictureType = 'image/png'
/** A Pod that keeps feeds as the real one does, as far as Memory sees it. */
let feeds: Record<string, unknown>[] = []
let refuse: { status: number, type: string } | null = null
/** The account's ATProto repo, by record key, and what makes a write to it fail. */
const records = new Map<string, Record<string, any>>()
let repoDown = false
let packOpen = true
const myDid = `did:plc:${run}me`
/** Whom the account muted. */
let mutes: string[] = []
const pod = Bun.serve({
  port: 0,
  async fetch(request): Promise<Response> {
    const { pathname } = new URL(request.url)
    if (pathname === '/api/dashboard/starter-packs/view') return Response.json({ data: { source: 'local', discoverable: packOpen, uri: packUri, curator: `${host}/open`, name: 'Pack', members: [{ id: `${host}/open` }] } })
    if (request.method === 'POST' && pathname.endsWith('/data/semapps/file')) return new Response(null, { status: 201, headers: { location: `${pod.url.origin}/${run}/data/semapps/file/1.png` } })
    if (pathname === '/api/atproto/records/media') {
      const { avatar } = await request.json() as { avatar?: boolean }
      return Response.json({ blob: { $type: 'blob', ref: { $link: 'bafy' }, mimeType: avatar ? 'image/jpeg' : 'image/webp', size: 9 } })
    }
    if (pathname.startsWith('/api/atproto/records')) {
      if (repoDown) return Response.json({ error: 'UpstreamFailure' }, { status: 502 })
      const { collection, rkey, record } = await request.json() as { collection: string, rkey: string, record?: object }
      const action = pathname.split('/')[4]
      if (action && !records.has(rkey)) return Response.json({ type: 'RecordNotFound', error: 'RecordNotFound' }, { status: 404 })
      if (action === 'delete') records.delete(rkey)
      else records.set(rkey, record!)
      return Response.json({ uri: `at://${myDid}/${collection}/${rkey}`, cid: 'bafy' })
    }
    if (pathname === '/api/dashboard/apps/moderation/mutes') return Response.json({ data: mutes.map(subjectCanonicalId => ({ subjectCanonicalId })) })
    if (!pathname.startsWith('/api/dashboard/feeds/mine')) return Response.json({ data: [] })
    if (refuse) return Response.json({ type: refuse.type }, { status: refuse.status })
    const [id, , kind] = pathname.split('/').slice(5)
    if (kind) {
      const has = request.headers.get('authorization') === 'Bearer pod-token' && feeds.find(feed => feed.id === id)?.[kind]
      return has ? new Response(PNG, { headers: { 'content-type': pictureType } }) : Response.json({}, { status: 404 })
    }
    if (request.method === 'GET') return Response.json({ data: { max: 20, feeds } })
    if (request.method === 'DELETE') { feeds = feeds.filter(feed => feed.id !== id); return Response.json({ data: { deleted: true } }) }
    const body = await request.json() as object
    const feed = { description: null, onHome: false, exclude: [], ...feeds.find(known => known.id === id), ...body, id: id ?? 'f1' }
    feeds = [...feeds.filter(known => known.id !== feed.id), feed]
    return Response.json({ data: feed })
  },
})

const app = new Elysia({ aot: false })
  .use(setupPlugin)
  .get('/token', ({ jwt, query }: any) => {
    const user = new User(undefined, 'pod-token')
    user.userId = Number(query.id)
    user.userName = run
    user.endpoint = pod.url.origin
    return jwt.sign(getTokenObject(user))
  })
  .use(ownFeedsPlugin)
  .use(feedsPlugin)
  .use(feedGeneratorPlugin)

let token = ''
const ask = async (method: string, path: string, body?: object, signedIn = true) => {
  const response = await app.handle(new Request(`http://localhost${path}`, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(signedIn ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }))
  return { status: response.status, body: await response.json() as any }
}
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000)

beforeAll(async () => {
  if (!enabled) return
  const [me] = await db.insert(users).values({ name: 'viewer', webId: `${pod.url.origin}/${run}`, email: `v@${run}.example`, providerEndpoint: pod.url.origin, podToken: encryptToken('pod-token') }).returning({ id: users.id })
  token = await (await app.handle(new Request(`http://localhost/token?id=${me!.id}`))).text()
  await db.insert(apActorCache).values([{ actorUri: `${host}/open`, searchable: true }, { actorUri: `${host}/closed`, searchable: false }])
  const remote = (id: string, author: string, content: string, minutes: number, more: object = {}) =>
    ({ objectUri: `${host}/${id}`, authorWebId: `${host}/${author}`, authorName: author, authorDomain: `${run}.example`, content, createdAt: ago(minutes), searchable: true, ...more })
  await db.insert(apRemotePosts).values([
    remote('tag', 'closed', '<p>New</p>', 1, { hashtags: [nier] }),
    remote('word', 'open', `<p>I love ${persona.toUpperCase()}</p>`, 3),
    remote('closed-word', 'closed', `<p>${persona}</p>`, 4),
    remote('out', 'open', `<p>${persona} #${spoilers}</p>`, 5, { hashtags: [spoilers] }),
    remote('comment', 'passer', '<p>Me too</p>', 2, { replyParentUri: `${host}/word` }),
    remote('original', 'bridged', `<p>${lantern}</p>`, 20),
    remote('original2', 'bridged2', '<p>New</p>', 22, { hashtags: [kettle] }),
  ])
  await recordCommunityPosts(games, ['word', 'closed-word', 'out', 'comment'].map(id => ({ uri: `${host}/${id}`, at: ago(3).toISOString() })))
  const bluesky = (name: typeof names[number], content: string, minutes: number, more: object = {}) => ({ authorDid: did(name), rkey: '1', atUri: at(name), content, createdAt: ago(minutes), ...more })
  await db.insert(atPosts).values([
    bluesky('tag', `#${nier}`, 2, { hashtags: [`#${nier}`] }),
    bluesky('word', `Playing ${nier} again`, 6),
    bluesky('out', `${nier} ${spoilers}`, 7),
    bluesky('quoted', `All the ${spoilers}`, 8),
    bluesky('quoting', `${nier} news`, 9, { embeds: { $type: 'app.bsky.embed.record', record: { uri: at('quoted'), cid: 'bafy' } } }),
    bluesky('other', 'Nothing to see', 10),
    bluesky('friend', 'Good morning', 11),
    bluesky('enemy', `${nier} by someone unwanted`, 12),
    bluesky('copy', lantern, 21),
    bluesky('copy2', 'New', 23),
  ])
  // Two fediverse accounts' posts that the bridge copied to Bluesky; the first author may not be found by a word.
  const bridged = [{ name: 'copy' as const, author: 'bridged', original: 'original' }, { name: 'copy2' as const, author: 'bridged2', original: 'original2' }]
  await db.insert(atIdentities).values(bridged.map(({ name, author }) => ({ did: did(name), handle: `${author}.${run}.example.ap.brid.gy` })))
  await db.insert(atRecords).values(bridged.map(({ name, original }) =>
    ({ atUri: at(name), authorDid: did(name), collection: 'app.bsky.feed.post', rkey: '1', record: { bridgyOriginalUrl: `${host}/${original}` } })))
})

afterAll(async () => {
  pod.stop(true)
  if (!enabled) return
  await db.delete(users).where(like(users.webId, `%/${run}`))
  await db.delete(apRemotePosts).where(like(apRemotePosts.objectUri, `${host}/%`))
  await db.delete(atPosts).where(inArray(atPosts.atUri, names.map(at)))
  await db.delete(atRecords).where(or(inArray(atRecords.atUri, names.map(at)), eq(atRecords.authorDid, games)))
  await db.delete(atIdentities).where(inArray(atIdentities.did, names.map(did)))
  await db.delete(apActorCache).where(like(apActorCache.actorUri, `${host}/%`))
})
beforeEach(() => { feeds = []; refuse = null })

const rules = {
  include: [word(nier), word(persona), { type: 'account' as const, value: did('friend') }],
  exclude: [word(spoilers), { type: 'account' as const, value: did('enemy') }],
}
const uri = (item: any) => item.objectUri ?? item.atUri

integration('a feed has the posts of both networks that its rules let in, and never one with what stays out', async () => {
  const { status, body } = await ask('POST', '/feeds/mine/posts', rules)
  expect(status).toBe(200)
  expect(body.items.map(uri)).toEqual([`${host}/tag`, at('tag'), `${host}/word`, at('word'), at('friend')])
  expect(body.items.map((item: any) => item.because.value)).toEqual([nier, nier, persona, nier, did('friend')])
  // A fediverse post, two Bluesky ones (one for its quote) and an account's.
  expect(body).toMatchObject({ leftOut: 4, hasMore: false, nextCursor: null })
})

integration('a community lets in what people post to it, not the comments, and says so', async () => {
  const community = { type: 'community' as const, value: games, name: 'Games' }
  const { body } = await ask('POST', '/feeds/mine/posts', { include: [community] })
  expect(body.items.map(uri)).toEqual([`${host}/word`, `${host}/closed-word`, `${host}/out`])
  expect(body.items.map((item: any) => item.because.value)).toEqual([games, games, games])
  // The sidecar isn't there to ask for newer ones, which is said.
  expect(body.unread).toEqual([games])
  const both = await ask('POST', '/feeds/mine/posts', { include: [word(nier), community], exclude: [word(spoilers)] })
  expect(both.body.items.map(uri)).toContain(at('tag'))
  expect(both.body.items.map(uri)).toContain(`${host}/closed-word`)
  expect(both.body.items.map(uri)).not.toContain(`${host}/out`)
  const together = await ask('POST', '/feeds/mine/posts', { include: [word(persona), community], together: true })
  expect(together.body.items.map(uri)).toEqual([`${host}/word`, `${host}/out`])
})

integration('a community on ATProto lets in the posts it took, with their title, and lets go of those it removed', async () => {
  forgetFeedSources()
  const place = `did:plc:${'c'.repeat(24)}`
  const writer = `did:plc:${'w'.repeat(24)}`
  const community = { type: 'community' as const, value: `at://${place}/social.coves.community.profile/self`, name: 'Games' }
  const post = (rkey: string, minutes: number, more: object = {}, author = writer) => ({ post: {
    uri: `at://${writer}/social.coves.community.postv2/${run}${rkey}`, cid: 'bafy', author: { did: author, handle: `${run}.example` }, status: 'accepted',
    record: { $type: 'social.coves.community.postv2', community: place, title: `Title ${rkey}`, content: 'a é link', createdAt: ago(minutes).toISOString(), ...more },
  } })
  const link = [{ index: { byteStart: 5, byteEnd: 9 }, features: [{ $type: 'social.coves.richtext.facet#link', uri: 'https://example.com/' }] }]
  let feed = [post('a', 1, { facets: link }), post('b', 2, { community: writer }), post('c', 3, {}, place), post('d', 4), post('e', 5), post('f', 6), post('g', 7), post('h', 8)]
  // What the author's own server has: nothing of f, another version of g, and h can't be asked for now.
  const its = feed.flatMap(({ post: { uri, cid, record } }) => /[fh]$/.test(uri) ? [] : [{ uri, cid: uri.endsWith('g') ? 'other' : cid, value: record }])
  const written = spyOn(repoReader, 'publicJson').mockImplementation(async (url) => {
    if (url.startsWith('https://plc.directory/')) return { alsoKnownAs: [`at://${run}.example`], service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example' }] }
    const query = new URL(url).searchParams
    const rkey = query.get('rkey')!
    if (rkey.endsWith('h')) throw new Error('away')
    return its.find(({ uri }) => uri === `at://${query.get('repo')}/${query.get('collection')}/${rkey}`) ?? {}
  })
  const real = globalThis.fetch
  const asked = spyOn(globalThis, 'fetch').mockImplementation(((input: any, init: any) => String(input).startsWith('https://coves.social/')
    ? Promise.resolve(Response.json({ feed }))
    : real(input, init)) as typeof fetch)
  try {
    // Not one of another community, nor one that isn't in its author's own repository.
    const { body } = await ask('POST', '/feeds/mine/posts', { include: [community] })
    expect(body.unread).toEqual([])
    expect(body.items.map(uri)).toEqual(['a', 'd', 'e'].map(rkey => `at://${writer}/social.coves.community.postv2/${run}${rkey}`))
    expect(body.items[0]).toMatchObject({ because: community, content: 'Title a\n\na é link', canonicalUrl: expect.stringContaining(`https://coves.social/c/${encodeURIComponent(place)}/post/`) })
    const [kept] = await db.select({ facets: atPosts.facets }).from(atPosts).where(eq(atPosts.atUri, uri(body.items[0])))
    expect(kept!.facets).toMatchObject([{ index: { byteStart: 14, byteEnd: 18 }, features: [{ $type: 'app.bsky.richtext.facet#link' }] }])
    feed = [post('a', 1), post('e', 5)]
    forgetFeedSources()
    await takeInCommunities([community.value])
    expect((await ask('POST', '/feeds/mine/posts', { include: [community] })).body.items.map(uri)).toEqual(['a', 'e'].map(rkey => `at://${writer}/social.coves.community.postv2/${run}${rkey}`))
    // The oldest, then the only one: Coves gave all there is, so what is missing was taken out.
    for (const left of [['a'], []]) {
      feed = left.map(rkey => post(rkey, 1))
      forgetFeedSources()
      await takeInCommunities([community.value])
      expect((await ask('POST', '/feeds/mine/posts', { include: [community] })).body.items.map(uri)).toEqual(left.map(rkey => `at://${writer}/social.coves.community.postv2/${run}${rkey}`))
    }
    // Nothing of what they said is kept, as their authors may have deleted them.
    const first = `at://${writer}/social.coves.community.postv2/${run}a`
    const held = async () => [
      ...await db.select({ content: atPosts.content, title: atPosts.title, facets: atPosts.facets, shown: atPosts.isPublic }).from(atPosts).where(eq(atPosts.atUri, first)),
      ...await db.select({ record: atRecords.record, active: atRecords.isActive }).from(atRecords).where(eq(atRecords.atUri, first)),
    ]
    const nothing = [{ content: '', title: null, facets: null, shown: false }, { record: null, active: false }]
    expect(await held()).toEqual(nothing)
    // Put back: read from its author anew.
    feed = [post('a', 1)]
    forgetFeedSources()
    await takeInCommunities([community.value])
    expect((await ask('POST', '/feeds/mine/posts', { include: [community] })).body.items[0]).toMatchObject({ atUri: first, content: 'Title a\n\na é link' })
    // Its author deletes it.
    await atBridgeIngestionService.processIngressEvent({ seq: 1, did: writer, eventType: '#commit', verifiedAt: new Date().toISOString(), source: 'relay',
      commit: { rev: '', operation: 'delete', collection: 'social.coves.community.postv2', rkey: `${run}a`, cid: null, record: null, signatureValid: true } } as any)
    expect(await held()).toEqual(nothing)
  } finally {
    asked.mockRestore()
    written.mockRestore()
    await db.delete(atPosts).where(eq(atPosts.authorDid, writer))
    await db.delete(atRecords).where(inArray(atRecords.authorDid, [writer, community.value]))
  }
})

integration('a public community on Blacksky is found and lets in what is posted to it, which nobody reposted', async () => {
  forgetFeedSources()
  const place = `did:plc:${'k'.repeat(24)}`
  const feed = `at://${place}/app.bsky.feed.generator/books`
  const community = { type: 'community' as const, value: `at://${place}/community.blacksky.feed.config/books`, name: 'Books' }
  const key = '3jzfcijpj2z2a'
  const post = `at://${did('open')}/app.bsky.feed.post/${key}`
  let members = false
  let read = 0
  const written = spyOn(repoReader, 'publicJson').mockImplementation(async (url) => {
    if (url.startsWith('https://plc.directory/')) return { id: place, service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example' }] }
    return { uri: community.value, value: members ? { visibility: 'gated', contentType: 'communityRecord' } : { visibility: 'public', contentType: 'publicRecord' } }
  })
  const known = spyOn(discovery, 'discoveryRequest').mockImplementation((async (path: string) => {
    if (path === 'feed-info') return { feeds: [{ uri: feed, protocol: 'at', name: 'Books', description: '', avatarUrl: null, likes: 3, creator: { did: place, handle: 'books.example', name: 'Books', avatarUrl: null } }] }
    if (path === 'feed-posts') read++
    if (path === 'feed-posts') return { status: 'ok', uris: [post, `at://${did('open')}/app.bsky.feed.post/self`], cursor: null }
    throw new Error('not asked here')
  }) as typeof discovery.discoveryRequest)
  await db.insert(atPosts).values({ atUri: post, authorDid: did('open'), rkey: key, content: 'A good book', isPublic: true, createdAt: new Date('2023-06-30T00:00:00Z') } as any)
  try {
    const found = await ask('GET', `/feeds/sources?type=community&q=${encodeURIComponent(feed)}`)
    expect(found.body.data).toMatchObject([{ type: 'community', value: community.value, name: 'Books' }])
    const { body } = await ask('POST', '/feeds/mine/posts', { include: [community] })
    expect(body.unread).toEqual([])
    expect(body.items.map(uri)).toEqual([post])
    expect(body.items[0].because).toMatchObject(community)
    expect(body.items[0].repostCount ?? 0).toBe(0)
    expect((await repostersOf([post])).size).toBe(0)
    // It closes: its feed isn't even asked for, what was in it isn't shown as from it, and it isn't offered.
    expect(read).toBe(1)
    members = true
    forgetFeedSources()
    const closed = await ask('POST', '/feeds/mine/posts', { include: [community] })
    expect(closed.body).toMatchObject({ unread: [community.value], items: [] })
    expect(read).toBe(1)
    expect((await ask('GET', `/feeds/sources?type=community&q=${encodeURIComponent(feed)}`)).status).toBe(404)
  } finally {
    known.mockRestore()
    written.mockRestore()
    await db.delete(atPosts).where(eq(atPosts.atUri, post))
    await db.delete(atRecords).where(eq(atRecords.authorDid, community.value))
  }
})

integration('a post a community took out leaves its feed, and comes back with the community\'s list', async () => {
  const shown = async () => (await communitiesOf([`${host}/word`, `${host}/out`], [games])).size
  const list = (...ids: string[]) => recordCommunityPosts(games, ids.map(id => ({ uri: `${host}/${id}`, at: ago(3).toISOString() })))
  await recordCommunityPosts(games, [{ uri: `${host}/word`, at: ago(60).toISOString() }])
  expect(await shown()).toBe(1)
  await list('word', 'closed-word', 'out', 'comment')
  expect(await shown()).toBe(2)
})

integration('its pages follow on from each other, and the last says so', async () => {
  const seen: string[] = []
  let cursor: string | undefined
  for (let page = 0; page < 6; page++) {
    const { body } = await ask('POST', '/feeds/mine/posts', { ...rules, limit: 2, ...(cursor ? { cursor } : {}) })
    seen.push(...body.items.map(uri))
    cursor = body.nextCursor ?? undefined
    if (!body.hasMore) break
  }
  expect(cursor).toBeUndefined()
  expect(seen).toEqual([`${host}/tag`, at('tag'), `${host}/word`, at('word'), at('friend')])
  expect((await ask('POST', '/feeds/mine/posts', { ...rules, cursor: 'nonsense' })).status).toBe(400)
})

integration('puts a feed in order by reactions, page after page', async () => {
  await db.update(atPosts).set({ originLikeCount: 50, originCountsAt: new Date() }).where(eq(atPosts.atUri, at('word')))
  await db.update(apRemotePosts).set({ originLikeCount: 5, originCountsAt: new Date() }).where(eq(apRemotePosts.objectUri, `${host}/word`))
  try {
    const first = (await ask('POST', '/feeds/mine/posts', { ...rules, order: 'popular', limit: 2 })).body
    expect(first.items.map(uri)).toEqual([at('word'), `${host}/word`])
    // The fourth only shows with its quote, once its page is read.
    expect(first).toMatchObject({ hasMore: true, leftOut: 3 })
    const second = (await ask('POST', '/feeds/mine/posts', { ...rules, order: 'popular', limit: 5, cursor: first.nextCursor })).body
    expect(second.items.map(uri)).toEqual([`${host}/tag`, at('tag'), at('friend')])
    expect(second).toMatchObject({ hasMore: false, nextCursor: null, leftOut: 1 })
    expect((await ask('POST', '/feeds/mine/posts', { ...rules, order: 'mixed' })).body.items).toHaveLength(5)
    // A place in one order is none in another.
    expect((await ask('POST', '/feeds/mine/posts', { ...rules, order: 'mixed', cursor: first.nextCursor })).status).toBe(400)
    expect((await ask('POST', '/feeds/mine/posts', { ...rules, cursor: first.nextCursor })).status).toBe(400)
  } finally {
    await db.update(atPosts).set({ originLikeCount: null, originCountsAt: null }).where(eq(atPosts.atUri, at('word')))
    await db.update(apRemotePosts).set({ originLikeCount: null, originCountsAt: null }).where(eq(apRemotePosts.objectUri, `${host}/word`))
  }
})

integration('popular shows the original of a popular copy, however few reacted to it there', async () => {
  const group = Array.from({ length: 205 }, (_, index) => `${host}/crowd/${index}`)
  await db.insert(apRemotePosts).values(group.map(objectUri => ({ objectUri, authorWebId: `${host}/open`, authorName: 'open', authorDomain: `${run}.example`, content: `<p>${lantern}</p>`, createdAt: ago(1), searchable: true, originLikeCount: 10, originCountsAt: new Date() })))
  await db.update(atPosts).set({ originLikeCount: 500, originCountsAt: new Date() }).where(eq(atPosts.atUri, at('copy')))
  try {
    const { body } = await ask('POST', '/feeds/mine/posts', { include: [word(lantern), { type: 'account', value: `${host}/bridged` }], order: 'popular', limit: 5 })
    expect(uri(body.items[0])).toBe(`${host}/original`)
    expect(body.items.map(uri)).not.toContain(at('copy'))
    // Without its author in the feed the original isn't in it: the copy stays.
    expect(uri((await ask('POST', '/feeds/mine/posts', { include: [word(lantern)], order: 'popular' })).body.items[0])).toBe(at('copy'))
  } finally {
    await db.delete(apRemotePosts).where(like(apRemotePosts.objectUri, `${host}/crowd/%`))
    await db.update(atPosts).set({ originLikeCount: null, originCountsAt: null }).where(eq(atPosts.atUri, at('copy')))
  }
})

integration('lists what stays out, each with what keeps it out', async () => {
  const { body } = await ask('POST', '/feeds/mine/posts', { ...rules, leftOut: true })
  expect(body.items.map((item: any) => [uri(item), item.out.value])).toEqual([
    [`${host}/out`, spoilers], [at('out'), spoilers], [at('quoting'), spoilers], [at('enemy'), did('enemy')],
  ])
  expect(body).toMatchObject({ hasMore: false, arriving: false })
  const one = (await ask('POST', '/feeds/mine/posts', { ...rules, leftOut: true, limit: 1 })).body
  expect(one).toMatchObject({ hasMore: true, items: [{ objectUri: `${host}/out` }] })
  expect((await ask('POST', '/feeds/mine/posts', { ...rules, leftOut: true, limit: 2, cursor: one.nextCursor })).body.items.map(uri)).toEqual([at('out'), at('quoting')])
  expect((await ask('POST', '/feeds/mine/posts', { include: rules.include, leftOut: true })).body.items).toEqual([])
})

integration('a word that means one thing: posts that mean another stay out, and are listed with it', async () => {
  const about = { ...word(nier), about: { id: 'Q1572908', name: 'NieR' } }
  await db.insert(wordMeanings).values({ word: nier, item: 'Q1572908', withIt: ['Playing'], withOthers: [], needed: true, capital: false })
  try {
    const one = (await ask('POST', '/feeds/mine/posts', { include: [about] })).body
    expect(one.items.map(uri)).toEqual([at('word')])
    expect(one.items[0].because).toEqual(about)
    expect(one.leftOut).toBeGreaterThan(3)
    expect((await ask('POST', '/feeds/mine/posts', { include: [about], order: 'popular' })).body.items.map(uri)).toEqual([at('word')])
    const out = (await ask('POST', '/feeds/mine/posts', { include: [about], exclude: [word(spoilers)], leftOut: true })).body.items
    expect(out.map(uri)).not.toContain(at('word'))
    expect(out.find((item: any) => uri(item) === at('out')).out).toEqual(word(spoilers))
    expect(out.find((item: any) => uri(item) === at('enemy')).out).toEqual(about)
    // One nothing is known of, while Wikidata can't be asked, means whatever it means.
    expect((await ask('POST', '/feeds/mine/posts', { include: [{ ...about, about: { id: 'Q2', name: 'x' } }] })).body.items.length).toBeGreaterThan(3)
    expect((await ask('GET', `/feeds/meanings?word=${nier}`)).body).toEqual({ data: [] })
  } finally {
    await db.delete(wordMeanings).where(eq(wordMeanings.word, nier))
  }
})

integration('a pinned post at the top of a community\'s list takes nothing out, nor does a share that came by itself', async () => {
  const group = `${host}/c/pinned`
  const list = (...posts: [string, number][]) => recordCommunityPosts(group, posts.map(([id, minutes]) => ({ uri: `${host}/${id}`, at: ago(minutes).toISOString() })))
  const inIt = async () => [...(await communitiesOf([`${host}/word`, `${host}/out`, `${host}/tag`], [group])).keys()].sort()
  try {
    await list(['word', 50])
    // Its list now starts with an old pinned post and reaches back 30 minutes: the one from 50 minutes ago is only further down.
    await list(['out', 9000], ['tag', 30])
    expect(await inIt()).toEqual(['out', 'tag', 'word'].map(id => `${host}/${id}`))
    await db.update(atRecords).set({ sourceRelay: 'activitypub:relay' }).where(and(eq(atRecords.authorDid, group), like(sql`${atRecords.record}::text`, `%${host}/tag"%`)))
    await list(['tag', 20])
    await list(['word', 40])
    expect(await inIt()).toContain(`${host}/tag`)
  } finally {
    await db.delete(atRecords).where(eq(atRecords.authorDid, group))
  }
})

integration('a bridged copy gives way to its original, also when another entry let that one in', async () => {
  const shown = async (...include: object[]) => (await ask('POST', '/feeds/mine/posts', { include })).body.items.map(uri)
  const account = (value: string) => ({ type: 'account', value })
  expect(await shown(word(lantern))).toEqual([at('copy')])
  expect(await shown(word(lantern), account(`${host}/bridged`))).toEqual([`${host}/original`])
  expect(await shown(account(did('copy2')))).toEqual([at('copy2')])
  expect(await shown(word(kettle), account(did('copy2')))).toEqual([`${host}/original2`])
})

integration('looks a meaning up behind whoever reads, keeps it, and only so many for one account', async () => {
  const [word, wd] = [`Cloud${run}`, (item: string) => `http://www.wikidata.org/entity/${item}`]
  let asked = 0
  let answer = () => {}
  const held = new Promise<void>(resolve => { answer = resolve })
  const wikidata = async (query: string) => {
    asked++
    await held
    if (query.includes('?name ?item ?links')) return `name,item,links\r\n${word},${wd('Q1')},20\r\n`
    return query.includes('?item ?work ?of ?how') ? `item,work,of,how\r\n${wd('Q1')},${wd('Q1')},${wd('Q1')},self\r\n` : `of,name\r\n${wd('Q1')},Cloud Strife\r\n`
  }
  const entry = { type: 'word' as const, value: `#${word}`, about: { id: 'Q1', name: 'Cloud Strife' } }
  const kept = () => db.select().from(wordMeanings).where(eq(wordMeanings.word, word.toLowerCase()))
  const stale = `old${run}`
  try {
    await db.insert(wordMeanings).values({ word: stale, item: 'Q9', withIt: [], withOthers: [], needed: false, capital: false, readAt: new Date(Date.now() - 100 * 86_400_000) })
    expect(await evidenceIn([entry], run, wikidata, 5)).toEqual({ evidence: new Map(), pending: true })
    // Two readers ask once.
    expect((await evidenceIn([entry], run, wikidata, 5)).pending).toBe(true)
    expect(asked).toBe(1)
    answer()
    const { evidence, pending } = await evidenceIn([{ ...entry, value: word }], run, wikidata, 5_000)
    expect([[...evidence.values()][0]?.withIt, pending]).toEqual([['Cloud Strife', 'Cloud'], false])
    expect((await kept()).length).toBe(1)
    expect((await db.select().from(wordMeanings).where(eq(wordMeanings.word, stale))).length).toBe(0)
    // Things the word isn't the name of are never kept, and an account runs out of tries.
    const before = asked
    for (let index = 0; index < 60; index++) await evidenceIn([{ ...entry, about: { id: `Q${1000 + index}`, name: 'x' } }], run, wikidata, 5_000)
    expect(asked - before).toBe(39)
    expect((await kept()).length).toBe(1)
  } finally {
    await db.delete(wordMeanings).where(inArray(wordMeanings.word, [word.toLowerCase(), stale]))
  }
})

integration('a bridged copy stays in a community\'s feed, unless the feed has its original too', async () => {
  const group = `${host}/c/copies`
  const copy = `https://bsky.brid.gy/convert/ap/${at('friend')}`
  const community = { type: 'community', value: group }
  const shown = async (body: object) => (await ask('POST', '/feeds/mine/posts', body)).body.items.map(uri)
  await db.insert(apRemotePosts).values({ objectUri: copy, authorWebId: `https://bsky.brid.gy/ap/${did('friend')}`, authorName: 'friend', authorDomain: 'bsky.brid.gy', content: `<p>Good morning</p>`, hashtags: [lantern], createdAt: ago(11) })
  await recordCommunityPosts(group, [{ uri: copy, at: ago(11).toISOString() }])
  try {
    expect(await shown({ include: [community] })).toEqual([copy])
    expect(await shown({ include: [community, word(lantern)], together: true })).toEqual([copy])
    expect(await shown({ include: [community, { type: 'account', value: did('friend') }] })).toEqual([at('friend')])
  } finally {
    await db.delete(apRemotePosts).where(eq(apRemotePosts.objectUri, copy))
    await db.delete(atRecords).where(eq(atRecords.authorDid, group))
  }
})

integration('what a community had goes when its server says it is empty, not when only nothing in it is a post', async () => {
  const group = `${host}/c/emptied`
  let answer: object = { posts: [], read: true }
  const sidecar = Bun.serve({ port: 0, fetch: request => new URL(request.url).pathname === '/internal/discovery/community-posts' ? Response.json(answer) : new Response(null, { status: 404 }) })
  const before = { url: process.env.FEDIFY_SIDECAR_URL, token: process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN }
  process.env.FEDIFY_SIDECAR_URL = sidecar.url.origin
  process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN = 'sidecar-token'
  const left = async () => { forgetFeedSources(); expect(await takeInCommunities([group])).toEqual([]); return (await communitiesOf([`${host}/word`], [group])).size }
  try {
    await recordCommunityPosts(group, [{ uri: `${host}/word`, at: ago(3).toISOString() }])
    expect(await left()).toBe(1)
    answer = { posts: [], read: true, empty: true }
    expect(await left()).toBe(0)
  } finally {
    sidecar.stop(true)
    for (const [key, value] of [['FEDIFY_SIDECAR_URL', before.url], ['MEMORY_DISCOVERY_SIDECAR_TOKEN', before.token]] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await db.delete(atRecords).where(eq(atRecords.authorDid, group))
  }
})

integration('takes in everyone on a list or in a pack, or only what they post about the words', async () => {
  const maker = 'did:plc:abcdefghijklmnopqrstuvwx'
  const list = { type: 'list', value: `at://${maker}/app.bsky.graph.list/${run}` }
  const pack = { type: 'pack', value: packUri }
  const getList = spyOn(BlueskyAppViewClient.prototype, 'getList').mockImplementation(async uri => uri !== list.value ? null
    : { list: { uri, name: 'Friends', purpose: 'curation', avatar: null, members: 2, creator: maker, creatorHandle: null }, members: [did('friend'), did('word')], cursor: null })
  try {
    const shown = async (body: object) => (await ask('POST', '/feeds/mine/posts', body)).body
    expect((await shown({ include: [list] })).items.map(uri)).toEqual([at('word'), at('friend')])
    const both = await shown({ include: [list, pack] })
    expect(both.items.map(uri)).toEqual([`${host}/word`, `${host}/closed-word`, `${host}/out`, at('word'), at('friend')].filter(id => !id.endsWith('closed-word')))
    expect(both.items[0].because).toEqual(pack)
    expect((await shown({ include: [list, word(nier)], together: true })).items.map(uri)).toEqual([at('word')])
    // Words without people, or people without words, have nothing together.
    expect((await shown({ include: [word(nier)], together: true })).items).toEqual([])
    expect((await shown({ include: [list], together: true })).items).toEqual([])
    const gone = { type: 'list', value: `at://${maker}/app.bsky.graph.list/gone${run}` }
    expect(await shown({ include: [gone, word(persona)], exclude: [word(spoilers)] })).toMatchObject({ unread: [gone.value], items: [{ objectUri: `${host}/word` }] })
    expect((await ask('POST', '/feeds/mine/posts', { include: [word(nier)], exclude: [list] })).status).toBeGreaterThanOrEqual(400)
  } finally {
    getList.mockRestore()
  }
})

integration('packs for adults are found only once adult content is turned on, and hidden ones never', async () => {
  const maker = 'did:plc:abcdefghijklmnopqrstuvwx'
  const pack = (key: string, labels: object[] = [], more: object = {}, creator: object = {}) =>
    ({ uri: `at://${maker}/app.bsky.graph.starterpack/${key}`, record: { name: `Pack ${key}`, ...more }, creator: { did: maker, ...creator }, labels })
  const getJson = spyOn(BlueskyAppViewClient.prototype as any, 'getJson').mockResolvedValue({ starterPacks: [
    pack('plain', [{ val: 'porn', neg: true }], { description: 'No NSFW please' }), pack('labelled', [{ val: 'sexual' }]),
    pack('maker', [], {}, { labels: [{ val: 'porn' }] }), pack('words', [], { description: 'NSFW artists' }),
    pack('hidden', [{ val: '!hide' }]), pack('warned', [], {}, { labels: [{ val: '!warn' }] }),
  ] })
  const key = sessionKey({ endpoint: pod.url.origin, token: 'pod-token' })!
  const found = async (adultContentEnabled: boolean) => {
    labelSettingsCache.put(key, { labelers: [], labels: [], adultContentEnabled, sensitiveMedia: 'warn', expandContentWarnings: false })
    return (await ask('GET', '/feeds/sources?type=pack&q=pack')).body.data?.map(({ name }: any) => name)
  }
  try {
    expect(await found(false)).toEqual(['Pack plain'])
    expect(await found(true)).toEqual(['Pack plain', 'Pack labelled', 'Pack maker', 'Pack words'])
  } finally {
    getJson.mockRestore()
    labelSettingsCache.forget(key)
  }
})

integration('packs and communities by someone muted or hidden by a labeler are not found by words', async () => {
  const [ann, bo, cy] = ['a', 'b', 'c'].map(letter => `did:plc:${letter.repeat(24)}`) as [string, string, string]
  const group = (name: string) => ({ actorUri: `${host}/c/${name}`, did: name === 'labelled' ? cy : null, name, handle: `@${name}@${run}.example`, avatarUrl: null, group: true })
  const spies = [
    spyOn(BlueskyAppViewClient.prototype, 'searchStarterPacks').mockResolvedValue([ann, bo, cy].map(creator =>
      ({ uri: `at://${creator}/app.bsky.graph.starterpack/1`, name: creator, creator, creatorHandle: null, members: 3, adult: false }))),
    spyOn(explore, 'searchPeople').mockResolvedValue({ people: ['loud', 'labelled', 'calm'].map(group), partial: false } as any),
    spyOn(coves, 'searchAtCommunities').mockResolvedValue([ann, cy].map(did =>
      ({ did, uri: `at://${did}/social.coves.community.profile/self`, name: did === ann ? 'ours' : 'hidden', handle: null, avatar: null, members: 3 })) as any),
    spyOn(blacksky, 'searchBlackskyCommunities').mockResolvedValue([cy, ann, bo].map(did =>
      ({ uri: `at://${did}/community.blacksky.feed.config/books`, name: did === cy ? 'kept away' : did === ann ? 'books' : 'films', handle: null, avatar: null }))),
    spyOn(labels, 'labelledAccounts').mockImplementation(async (_user, ids) => new Map(ids.includes(cy) ? [[cy, 'hide']] : [])),
  ]
  const found = async (type: string) => (await ask('GET', `/feeds/sources?type=${type}&q=games`)).body.data.map(({ name }: any) => name)
  try {
    expect(await found('pack')).toEqual([ann, bo])
    expect(await found('community')).toEqual(['loud', 'ours', 'books', 'calm', 'films'])
    mutes = [bo, `${host}/c/loud`]
    expect(await found('pack')).toEqual([ann])
    expect(await found('community')).toEqual(['calm', 'ours', 'books'])
  } finally {
    mutes = []
    for (const spy of spies) spy.mockRestore()
  }
})

integration('a feed Memory has no posts for yet waits for those the sidecar takes in', async () => {
  const fresh = `fresh${run}`
  const asked: string[] = []
  const sidecar = Bun.serve({
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== '/internal/discovery/tag-posts') return new Response(null, { status: 404 })
      asked.push(((await request.json()) as { tag: string }).tag)
      await db.insert(atPosts).values({ authorDid: did('late'), rkey: '1', atUri: at('late'), content: `#${fresh}`, hashtags: [`#${fresh}`], createdAt: ago(1) }).onConflictDoNothing()
      return Response.json({ taken: 1 })
    },
  })
  const before = { url: process.env.FEDIFY_SIDECAR_URL, token: process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN }
  process.env.FEDIFY_SIDECAR_URL = sidecar.url.origin
  process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN = 'sidecar-token'
  try {
    const { body } = await ask('POST', '/feeds/mine/posts', { include: [word(fresh)] })
    expect(asked).toContain(fresh)
    expect(body.items.map(uri)).toEqual([at('late')])
    expect(body.arriving).toBe(false)
  } finally {
    sidecar.stop(true)
    for (const [key, value] of [['FEDIFY_SIDECAR_URL', before.url], ['MEMORY_DISCOVERY_SIDECAR_TOKEN', before.token]] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

integration('makes, lists, changes and deletes feeds in the account\'s Pod', async () => {
  const made = await ask('POST', '/feeds/mine', { name: 'Games', ...rules })
  expect(made.body.data.feed).toMatchObject({ id: 'f1', name: 'Games', include: rules.include, exclude: rules.exclude })
  await ask('PATCH', '/feeds/mine/f1', { onHome: true })
  // An entry of a kind this version doesn't know is left out of what it shows.
  feeds[0]!.include = [...rules.include, { type: 'meaning', value: 'calm games' }]
  const { data } = (await ask('GET', '/feeds/mine')).body
  expect(data).toMatchObject({ max: 20, feeds: [{ name: 'Games', onHome: true, include: rules.include }] })
  expect((await ask('DELETE', '/feeds/mine/f1')).body).toEqual({ data: { deleted: true } })
  expect(feeds).toEqual([])
})

integration('a feed has a picture of its own, which a link shows without a sign-in', async () => {
  const form = new FormData()
  form.set('file', new File([PNG], 'me.png', { type: 'image/png' }))
  const upload = (signedIn: boolean) => app.handle(new Request('http://localhost/feeds/mine/pictures', { method: 'POST', body: form, headers: signedIn ? { authorization: `Bearer ${token}` } : {} }))
  expect((await upload(false)).status).toBe(401)
  const { url } = await (await upload(true)).json() as { url: string }
  expect(url).toBe(`${pod.url.origin}/${run}/data/semapps/file/1.png`)

  const id = crypto.randomUUID()
  feeds = [{ id, name: 'Games', description: null, onHome: false, ...rules }]
  const { feed } = (await ask('PATCH', `/feeds/mine/${id}`, { avatar: url })).body.data
  expect(feeds[0]!.avatar).toBe(url)
  expect(feed.banner).toBeNull()
  // Never the address on the Pod, which nobody else can open.
  expect(feed.avatar).toStartWith('/feeds/pictures/')
  const show = (path: string) => app.handle(new Request(`http://localhost${path}`))
  const shown = await show(feed.avatar)
  expect([shown.status, shown.headers.get('content-type'), shown.headers.get('x-content-type-options')]).toEqual([200, 'image/png', 'nosniff'])
  expect(new Uint8Array(await shown.arrayBuffer())).toEqual(PNG)
  // The banner isn't there, and a link for one thing opens no other.
  expect((await show(feed.avatar.replace('.avatar.', '.banner.'))).status).toBe(404)
  pictureType = 'image/svg+xml'
  expect((await show(feed.avatar)).status).toBe(404)
  pictureType = 'image/png'
  await ask('PATCH', `/feeds/mine/${id}`, { avatar: null })
  expect((await ask('GET', '/feeds/mine')).body.data.feeds[0].avatar).toBeNull()
  expect((await show(feed.avatar)).status).toBe(404)
  feeds = []
})

integration('a published feed is there for everyone, in Paper and in other ATProto apps, until it is withdrawn', async () => {
  const identity = (atprotoDid: string | null) => db.update(users).set({ atprotoDid }).where(like(users.webId, `%/${run}`))
  await identity(myDid)
  const id = crypto.randomUUID()
  const address = `at://${myDid}/app.bsky.feed.generator/${id}`
  const q = (more: object = {}) => new URLSearchParams({ feed: address, ...more }).toString()
  const skeleton = (more?: object) => ask('GET', `/xrpc/app.bsky.feed.getFeedSkeleton?${q(more)}`, undefined, false)
  const banner = `${pod.url.origin}/${run}/data/semapps/file/2.png`
  feeds = [{ id, name: 'Games', description: 'All of them', onHome: false, avatar: `${pod.url.origin}/${run}/data/semapps/file/1.png`, banner, createdAt: '2026-12-31T04:00:00.000Z', ...rules }]
  expect(await skeleton()).toMatchObject({ status: 400, body: { error: 'UnknownFeed' } })
  expect((await ask('POST', `/feeds/mine/${id}/publish`, undefined, false)).status).toBe(401)

  // One that fails half-way leaves nothing public.
  repoDown = true
  expect((await ask('POST', `/feeds/mine/${id}/publish`)).status).toBeGreaterThanOrEqual(500)
  repoDown = false
  expect(await skeleton()).toMatchObject({ status: 400, body: { error: 'UnknownFeed' } })
  expect(feeds[0]!.publishedAs).toBeUndefined()

  expect((await ask('POST', `/feeds/mine/${id}/publish`)).body.data.feed.publishedAs).toBe(address)
  const server = (await ask('GET', '/.well-known/did.json', undefined, false)).body
  expect(records.get(id)).toMatchObject({ did: server.id, displayName: 'Games', description: 'All of them', avatar: { mimeType: 'image/jpeg' } })
  expect((await ask('GET', '/xrpc/app.bsky.feed.describeFeedGenerator', undefined, false)).body).toMatchObject({ did: server.id, feeds: expect.arrayContaining([{ uri: address }]) })

  // Another app gets its ATProto posts, page after page; Paper those of both networks.
  const first = (await skeleton({ limit: '2' })).body
  expect(first.feed).toEqual([{ post: at('tag') }, { post: at('word') }])
  expect((await skeleton({ limit: '2', cursor: first.cursor })).body).toEqual({ feed: [{ post: at('friend') }] })
  expect(await skeleton({ cursor: 'nonsense' })).toMatchObject({ status: 400, body: { error: 'InvalidRequest' } })
  const posts = async (cursor?: string) => (await ask('GET', `/feeds/posts?${new URLSearchParams({ uri: address, limit: '3', ...(cursor ? { cursor } : {}) })}`)).body
  const page = await posts()
  expect(page).toMatchObject({ status: 'ok', hasMore: true })
  expect([...page.items, ...(await posts(page.nextCursor)).items].map(uri)).toEqual([`${host}/tag`, at('tag'), `${host}/word`, at('word'), at('friend')])

  // One that Paper shows as its fediverse original goes out by its address on ATProto.
  const fresh = `both${run}`
  const inBoth = (id: string, author: string, minutes: number, authorDomain = `${run}.example`) => ({ objectUri: id, authorWebId: author, authorName: 'both', authorDomain, content: '<p>New</p>', hashtags: [fresh], createdAt: ago(minutes) })
  const copyOfOther = `https://bsky.brid.gy/convert/ap/${at('other')}`
  await db.insert(apRemotePosts).values([
    inBoth(`${host}/pair`, `${host}/open`, 1), inBoth(`${host}/unpaired`, `${host}/open`, 2), inBoth(copyOfOther, `https://bsky.brid.gy/ap/${did('other')}`, 3, 'bsky.brid.gy'),
  ])
  await db.insert(postPairs).values({ firstUri: `${host}/pair`, secondUri: at('friend') })
  await db.update(apRemotePosts).set({ hashtags: [kettle, fresh] }).where(eq(apRemotePosts.objectUri, `${host}/original2`))
  await db.update(atPosts).set({ hashtags: [`#${fresh}`] }).where(inArray(atPosts.atUri, [at('friend'), at('copy2')]))
  await ask('PATCH', `/feeds/mine/${id}`, { include: [word(fresh)] })
  try {
    expect((await posts()).items.map(uri)).toEqual([`${host}/pair`, `${host}/unpaired`, copyOfOther])
    expect((await skeleton()).body).toEqual({ feed: [at('friend'), at('other'), at('copy2')].map(post => ({ post })) })
    // The maker chose who is in it, not its readers: of a limited server they see only those they follow.
    await ask('PATCH', `/feeds/mine/${id}`, { include: [{ type: 'account', value: `${host}/open` }] })
    expect((await skeleton({ limit: '8' })).body.feed).toEqual([{ post: at('friend') }])
    const [reader] = await db.insert(users).values({ name: 'reader', webId: `${pod.url.origin}/reader${run}`, email: `r@${run}.example`, providerEndpoint: pod.url.origin, podToken: encryptToken('pod-token') }).returning({ id: users.id })
    const mine = token
    const byReader = async () => {
      token = await (await app.handle(new Request(`http://localhost/token?id=${reader!.id}`))).text()
      try { return (await posts()).items.map(uri) } finally { token = mine }
    }
    const all = (await posts()).items.map(uri)
    expect(all).toContain(`${host}/pair`)
    expect(await byReader()).toEqual(all)
    const follow = { authorDid: `${pod.url.origin}/reader${run}`, collection: 'canonical.follow', rkey: run, atUri: `at://follow${run}/canonical.follow/1`, isActive: true, createdAt: new Date(),
      record: { subject: { activityPubActorUri: `${host}/open` } } }
    setServerBlocks({ domains: [], servers: { rejected: [], suspended: [], limited: [{ domain: `${run}.example` }], allowed: [] } })
    try {
      expect((await skeleton({ limit: '9' })).body.feed).toEqual([])
      expect((await posts()).items.map(uri)).toEqual(all)
      expect(await byReader()).toEqual([])
      await db.insert(atRecords).values(follow as any)
      expect(await byReader()).toEqual(all)
    } finally {
      setServerBlocks(null)
      await db.delete(atRecords).where(eq(atRecords.atUri, follow.atUri))
      await db.delete(users).where(eq(users.id, reader!.id))
      await ask('PATCH', `/feeds/mine/${id}`, { include: [word(fresh)] })
    }
    // Gone from ATProto, or for fewer than everyone there.
    await db.update(atPosts).set({ isPublic: false }).where(eq(atPosts.atUri, at('friend')))
    expect((await skeleton({ limit: '7' })).body.feed).toEqual([{ post: at('other') }, { post: at('copy2') }])
  } finally {
    await db.delete(postPairs).where(eq(postPairs.firstUri, `${host}/pair`))
    await db.delete(apRemotePosts).where(inArray(apRemotePosts.objectUri, [`${host}/pair`, `${host}/unpaired`, copyOfOther]))
    await db.update(apRemotePosts).set({ hashtags: [kettle] }).where(eq(apRemotePosts.objectUri, `${host}/original2`))
    await db.update(atPosts).set({ hashtags: null, isPublic: true }).where(inArray(atPosts.atUri, [at('friend'), at('copy2')]))
    await ask('PATCH', `/feeds/mine/${id}`, { include: rules.include })
  }

  // What stays out can name people: that is the maker's own.
  const about = (await ask('GET', `/feeds/published?uri=${encodeURIComponent(address)}`)).body.data
  expect(about).toMatchObject({ banner, include: rules.include, order: 'newest' })
  expect(JSON.stringify(about)).not.toContain(did('enemy'))

  // A change shows at once, and only one to what the record says writes that again.
  records.get(id)!.untouched = true
  await ask('PATCH', `/feeds/mine/${id}`, { include: [word(persona)] })
  expect((await posts()).items.map(uri)).toEqual([`${host}/word`])
  expect(records.get(id)!.untouched).toBe(true)
  await ask('PATCH', `/feeds/mine/${id}`, { name: 'More games' })
  expect(records.get(id)).toMatchObject({ displayName: 'More games', createdAt: '2026-12-31T04:00:00.000Z' })

  expect((await ask('DELETE', `/feeds/mine/${id}/publish`)).body.data.feed.publishedAs).toBeNull()
  expect(records.has(id)).toBe(false)
  // At once, also a page that was just given.
  expect((await skeleton({ limit: '2' })).body.error).toBe('UnknownFeed')
  // Deleting a published feed takes its public side with it.
  await ask('POST', `/feeds/mine/${id}/publish`)
  await ask('DELETE', `/feeds/mine/${id}`)
  expect([records.size, feeds.length, (await skeleton({ limit: '8' })).body.error]).toEqual([0, 0, 'UnknownFeed'])

  // A starter pack that only its maker can open isn't shown to anyone else, and says why it can't go out.
  await identity(myDid)
  const pack = { type: 'pack', value: packUri, name: 'Pack' }
  const packed = async (openTo = true) => { packOpen = openTo; forgetPacks(); return (await ask('GET', `/feeds/published?uri=${encodeURIComponent(address)}`)).body.data.include }
  feeds = [{ id, name: 'Games', ...rules, include: [pack, word(nier)] }]
  packOpen = false
  forgetPacks()
  const closed = await ask('POST', `/feeds/mine/${id}/publish`)
  expect([closed.status, closed.body.error.code, records.size]).toEqual([409, 'PRIVATE_PACK', 0])
  expect(closed.body.error.message).toContain('Pack')
  packOpen = true
  forgetPacks()
  await ask('POST', `/feeds/mine/${id}/publish`)
  expect(await packed()).toHaveLength(2)
  expect((await skeleton({ limit: '9' })).body.feed).not.toEqual([])
  expect(await packed(false)).toEqual([word(nier)])
  expect((await ask('PATCH', `/feeds/mine/${id}`, { include: [pack] })).body.error.code).toBe('PRIVATE_PACK')
  packOpen = true
  forgetPacks()

  // The Pod can't make it stand for another feed, whoever wrote that there.
  const other = `at://did:plc:${run}other/app.bsky.feed.generator/whats-hot`
  feeds[0]!.publishedAs = other
  expect((await ask('GET', '/feeds/mine')).body.data.feeds[0].publishedAs).toBeNull()
  await ask('PATCH', `/feeds/mine/${id}`, { name: 'Taken' })
  expect((await ask('GET', `/feeds/published?uri=${encodeURIComponent(other)}`)).status).toBe(404)

  // A page is worked out so often a minute for one feed; the others stay open.
  for (let i = 0; i < 60; i++) await skeleton({ cursor: `none${i}` })
  expect((await skeleton({ cursor: 'one-more' })).status).toBe(429)
  expect((await ask('GET', '/xrpc/app.bsky.feed.getFeedSkeleton?feed=memory-latest&limit=1', undefined, false)).status).toBe(200)

  // Deleting takes back a record that the Pod knows nothing of, and one cut off half-way is taken back by itself.
  await ask('DELETE', `/feeds/mine/${id}`)
  expect(records.size).toBe(0)
  feeds = [{ id, name: 'Games', publishedAs: null, ...rules }]
  records.set(id, {})
  await db.insert(publishedFeeds).values({ atUri: address, userId: (await db.select({ id: users.id }).from(users).where(like(users.webId, `%/${run}`)))[0]!.id, feedId: id, rules: rules as never, pending: true, updatedAt: ago(5) })
  expect((await skeleton()).body.error).toBe('UnknownFeed')
  const settled = async (tries = 50) => {
    await ask('GET', '/feeds/mine')
    // Its record goes first, then what this server knows of it.
    for (let i = 0; i < tries && (records.size || await db.$count(publishedFeeds, eq(publishedFeeds.feedId, id))); i++) await Bun.sleep(20)
    return records.size
  }
  expect(await settled()).toBe(0)
  // An answer that isn't clear about the feed takes nothing back.
  await ask('POST', `/feeds/mine/${id}/publish`)
  await db.update(publishedFeeds).set({ updatedAt: ago(5) }).where(eq(publishedFeeds.feedId, id))
  const asItWas = feeds
  const { exclude: _, ...unreadable } = asItWas[0]!
  const { publishedAs: __, ...older } = asItWas[0]!
  for (const odd of [[unreadable], [older], [{ name: 'Games' }], undefined as unknown as typeof feeds]) {
    feeds = odd
    await ask('GET', '/feeds/mine')
    await Bun.sleep(100)
    expect([records.size, (await ask('GET', `/feeds/published?uri=${encodeURIComponent(address)}`)).status]).toEqual([1, 200])
  }
  feeds = asItWas
  // One that another app deleted on the Pod, or took back there, does go.
  for (const change of [() => { feeds[0]!.publishedAs = null }, () => { feeds = [] }]) {
    await ask('POST', `/feeds/mine/${id}/publish`)
    change()
    // Nothing goes yet: a short wait shows that.
    expect(await settled(10)).toBe(1)
    await db.update(publishedFeeds).set({ updatedAt: ago(5) }).where(eq(publishedFeeds.feedId, id))
    expect(await settled()).toBe(0)
    expect((await skeleton()).body.error).toBe('UnknownFeed')
  }

  // The general feeds have one limit, whatever address they are asked for by.
  const general = async (n: number) => (await ask('GET', `/xrpc/app.bsky.feed.getFeedSkeleton?feed=at://did:web:a${n}.example/app.bsky.feed.generator/memory-following&limit=1&cursor=none${n}`, undefined, false)).status
  const answers = []
  for (let n = 0; n < 61; n++) answers.push(await general(n))
  expect([answers[0], answers[60]]).toEqual([200, 429])

  await identity(null)
  feeds = [{ id, name: 'Games', ...rules }]
  const refused = await ask('POST', `/feeds/mine/${id}/publish`)
  expect([refused.status, refused.body.error.code]).toEqual([409, 'NO_ATPROTO_IDENTITY'])
})

integration('says what went wrong, in words of its own', async () => {
  for (const [status, type, code] of [
    [400, 'VALIDATION_ERROR', 'INVALID_FEED'], [403, 'APP_CONSENT_REQUIRED', 'FEEDS_ACCESS_REQUIRED'], [404, 'NOT_FOUND', 'FEED_NOT_FOUND'],
    [422, 'FEED_LIMIT_REACHED', 'TOO_MANY_FEEDS'], [503, 'FEEDS_LOCK', 'TRY_AGAIN'],
  ] as const) {
    refuse = { status, type }
    const answer = await ask('PATCH', '/feeds/mine/f1', { name: 'x' })
    expect([answer.status, answer.body.error.code]).toEqual([status, code])
  }
  expect((await ask('GET', '/feeds/mine', undefined, false)).status).toBe(401)
  expect((await ask('POST', '/feeds/mine/posts', { include: [] })).status).toBeGreaterThanOrEqual(400)
})
