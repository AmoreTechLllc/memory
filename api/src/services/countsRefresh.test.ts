import { afterAll, describe, expect, it, mock, test } from 'bun:test'
import { eq, inArray } from 'drizzle-orm'
import { db } from '../db/client'
import { atPosts, postPairs } from '../db/atBridgeSchema'
import { posts, users } from '../db/schema'
import { BlueskyAppViewClient, type BlueskyPostCounts } from './BlueskyAppViewClient'
import { createCountsRefresh, freshFor, keepBlueskyCounts, type ShownPost } from './countsRefresh'
import { combinedCounts } from './bothNetworks'
import { attachOriginCounts, parseOriginCountsHeader, recordOriginCounts } from './originCounts'

const integration = test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')
const NOW = Date.parse('2026-12-27T18:00:00Z')
const ago = (minutes: number) => new Date(NOW - minutes * 60_000)
const DAY = 24 * 60
const at = (key: string | number) => `at://did:plc:abc/app.bsky.feed.post/${key}`
const counts = (like: number) => ({ like, repost: 1, reply: 2, quote: 3 })

function setup(readBluesky = async (uris: string[]) => new Map(uris.map(uri => [uri, counts(9)]))) {
  const sources = { readBluesky: mock(readBluesky), readCommunities: mock(readBluesky), askSidecar: mock(async (_uris: string[]) => {}) }
  return { ...sources, refresh: createCountsRefresh(sources, 20) }
}

describe('when counts are read again', () => {
  it('depends on the age of the post', () => {
    const [hour, day, week, old, unknown] = [ago(5), ago(5 * 60), ago(3 * DAY), ago(90 * DAY), null].map(created => freshFor(created, NOW) / 60_000)
    expect([hour, day, week, old, unknown]).toEqual([2, 10, 60, 360, 360])
  })

  it('reads an old post whose reading is old, and leaves a recent reading alone', async () => {
    const { refresh, askSidecar, readBluesky } = setup()
    const post = (uri: string, readAt: Date | null): ShownPost => ({ uri, createdAt: ago(90 * DAY), readAt })
    await refresh([post('https://a.example/1', ago(400)), post('https://a.example/2', ago(300)), post('https://a.example/3', null), post(at(1), ago(400)), post(at(2), ago(1))], NOW)
    expect(askSidecar.mock.calls).toEqual([[['https://a.example/1', 'https://a.example/3']]])
    expect(readBluesky.mock.calls).toEqual([[[at(1)]]])
  })

  it('does not ask again for a post that could not be read, until later', async () => {
    const { refresh, askSidecar, readBluesky } = setup(async () => { throw new Error('down') })
    const shown = [{ uri: 'https://a.example/1', createdAt: ago(90 * DAY), readAt: null }, { uri: at(1), createdAt: ago(90 * DAY), readAt: null }]
    expect((await refresh(shown, NOW)).size).toBe(0)
    await refresh(shown, NOW + 9 * 60_000)
    expect([askSidecar.mock.calls.length, readBluesky.mock.calls.length]).toEqual([1, 1])
    await refresh(shown, NOW + 11 * 60_000)
    expect([askSidecar.mock.calls.length, readBluesky.mock.calls.length]).toEqual([2, 2])
  })

  it('asks in batches, and not without end', async () => {
    const { refresh, askSidecar, readBluesky } = setup()
    await refresh(Array.from({ length: 120 }, (_, i) => [{ uri: `https://a.example/${i}`, createdAt: null, readAt: null }, { uri: at(i), createdAt: null, readAt: null }]).flat(), NOW)
    expect(askSidecar.mock.calls.map(([uris]) => uris.length)).toEqual([50, 50, 20])
    expect(readBluesky.mock.calls.map(([uris]) => uris.length)).toEqual([25, 25, 25, 25])
  })

  it('reads posts in ATProto communities from there', async () => {
    const { refresh, readBluesky, readCommunities } = setup()
    const post = `at://did:plc:${'a'.repeat(24)}/social.coves.community.postv2/1`
    const read = await refresh([post, at(1)].map(uri => ({ uri, createdAt: null, readAt: null })), NOW)
    expect([readBluesky.mock.calls, readCommunities.mock.calls]).toEqual([[[[at(1)]]], [[[post]]]])
    expect([...read.keys()].sort()).toEqual([at(1), post].sort())
  })

  it('takes no address that is not a Bluesky post or on a server', async () => {
    const { refresh, askSidecar, readBluesky } = setup()
    await refresh(['http://a.example/1', 'at://did:plc:abc/site.standard.document/1', 'at://x&uris=y/app.bsky.feed.post/1', 'urn:x'].map(uri => ({ uri, createdAt: null, readAt: null })), NOW)
    expect([askSidecar.mock.calls.length, readBluesky.mock.calls.length]).toEqual([0, 0])
  })

  it('waits a moment for Bluesky posts never read, and for nothing else', async () => {
    const quick = setup()
    expect((await quick.refresh([{ uri: at(1), createdAt: null, readAt: null }], NOW)).get(at(1))).toEqual(counts(9))
    const slow = setup(() => new Promise(resolve => setTimeout(() => resolve(new Map()), 5_000).unref()))
    slow.askSidecar.mockImplementation(() => new Promise(() => {}))
    const started = performance.now()
    await slow.refresh([{ uri: at(1), createdAt: null, readAt: null }, { uri: 'https://a.example/1', createdAt: null, readAt: null }], NOW)
    expect(performance.now() - started).toBeLessThan(1_000)
  })
})

describe('the AppView\'s counts', () => {
  it('are asked for together, and only those that make sense are taken', async () => {
    const fetchImpl = mock(async (_url: string) => Response.json({ posts: [
      { uri: at(1), likeCount: 5, repostCount: 0, replyCount: -1, quoteCount: '2' }, { uri: at(9), likeCount: 1 }, null,
    ] }))
    const client = new BlueskyAppViewClient({ fetchImpl: fetchImpl as unknown as typeof fetch })
    expect([...await client.getPostCounts([at(1), at(2), at(1)])]).toEqual([[at(1), { like: 5, repost: 0, reply: null, quote: null }]])
    expect(new URL(fetchImpl.mock.calls[0]![0]).searchParams.getAll('uris')).toEqual([at(1), at(2)])
  })
})

it('a post on both networks counts Bluesky and other fediverse servers, and an echo once', () => {
  const reading = (counts: object) => ({ uri: 'x', readAt: null, ...counts })
  expect(combinedCounts({ fediverse: reading({ like: 5, repost: 1, reply: 0 }), outside: { like: 2, repost: 0 }, bluesky: reading({ like: 10, repost: 0, reply: 4, quote: 1 }) }))
    .toEqual({ like: 12, repost: 1, reply: 4, quote: 1 })
  expect(combinedCounts({ fediverse: reading({ like: 5 }), outside: { like: 2 }, bluesky: reading({}) })).toMatchObject({ like: 5 })
  // A copy by Bridgy Fed: both counts, less those known to be on both, and never less than one of them.
  expect(combinedCounts({ fediverse: reading({ like: 60, repost: 3 }), bluesky: reading({ like: 40, repost: 2 }), both: { like: 5, repost: 9 } })).toMatchObject({ like: 95, repost: 3 })
  // What the sidecar found goes before that, kind by kind.
  expect(combinedCounts({ fediverse: reading({ like: 60, repost: 3 }), bluesky: reading({ like: 40, repost: 2 }), outside: { like: 25, repost: null }, both: { like: 5, repost: 1 } })).toMatchObject({ like: 65, repost: 4 })
})

it('does not present an impossible legacy outside subset as additional engagement', () => {
  const reading = (counts: object) => ({ uri: 'x', readAt: null, ...counts })
  expect(combinedCounts({ fediverse: reading({ like: 5 }), bluesky: reading({ like: 30 }),
    outside: { like: 95 }, both: { like: 1 } })).toMatchObject({ like: 30 })
  expect(combinedCounts({ bluesky: reading({ like: 30 }), outside: { like: 2 } })).toMatchObject({ like: 32 })
})

describe('shown counts', () => {
  const suffix = Math.random().toString(36).slice(2)
  const did = `did:plc:counts${suffix}`
  const uri = (key: string) => `at://${did}/app.bsky.feed.post/${key}`
  const webId = `https://pod-${suffix}.example/ana`
  const own = `${webId}/data/1`
  let userId = 0
  afterAll(async () => {
    if (process.env.MEMORY_REPOST_DB_TEST !== 'true') return
    await db.delete(postPairs).where(eq(postPairs.firstUri, own))
    await db.delete(atPosts).where(inArray(atPosts.authorDid, [did, `${did}x`]))
    if (userId) {
      await db.delete(posts).where(eq(posts.authorId, userId))
      await db.delete(users).where(eq(users.id, userId))
    }
  })
  const row = (rkey: string, authorDid = did) => ({ authorDid, rkey, atUri: `at://${authorDid}/app.bsky.feed.post/${rkey}`, content: 'hi', createdAt: ago(DAY * 30) })
  const nothing = async () => new Map()

  integration('of a Bluesky post are the network\'s, at once and afterwards, and an older reading never replaces a newer one', async () => {
    await db.insert(atPosts).values([row('a'), row('b')])
    const item = (key: string) => ({ source: 'atproto', authorId: null, objectUri: null, atUri: uri(key), isPublic: true, createdAt: ago(DAY * 30), likeCount: 1, quoteCount: 0, repostGroup: { count: 0 } })
    const refresh = mock(async (shown: readonly ShownPost[]) => new Map(shown.map(post => [post.uri, counts(7)])))
    const [first] = await attachOriginCounts([item('a')], { refresh })
    expect(first).toMatchObject({ likeCount: 7, repostCount: 1, replyCount: 2, quoteCount: 3, repostGroup: { count: 1 } })
    expect(refresh.mock.calls[0]![0]).toEqual([{ uri: uri('a'), createdAt: ago(DAY * 30), readAt: null }])

    await keepBlueskyCounts(new Map<string, BlueskyPostCounts>([[uri('a'), counts(20)], [uri('b'), { like: null, repost: 4, reply: null, quote: null }], [uri('unknown'), counts(1)]]), ago(5))
    await keepBlueskyCounts(new Map([[uri('a'), counts(3)]]), ago(50))
    const [a, b] = await attachOriginCounts([item('a'), item('b')], { refresh: nothing })
    expect([a!.likeCount, b!.likeCount, (b as { repostCount?: number }).repostCount]).toEqual([20, 1, 4])
  })

  integration('of a post not public are not asked for', async () => {
    await db.insert(atPosts).values(row('private'))
    const refresh = mock(nothing)
    await attachOriginCounts([{ source: 'atproto', authorId: null, objectUri: null, atUri: uri('private'), isPublic: false }], { refresh })
    expect(refresh).not.toHaveBeenCalled()
  })

  integration('of our own post hold those of its own Bluesky copy, and of no other', async () => {
    const [user] = await db.insert(users).values({ name: 'Ana', email: `ana-${suffix}@example.test`, webId, providerEndpoint: 'https://pod.example', providerName: 'activitypods', atprotoDid: did } as typeof users.$inferInsert).returning()
    userId = user!.id
    await db.insert(posts).values({ content: 'hi', authorId: userId, isPublic: true, objectUri: own } as typeof posts.$inferInsert)
    await db.insert(atPosts).values([row('copy'), row('forged', `${did}x`)])
    await db.insert(postPairs).values([{ firstUri: own, secondUri: uri('copy') }, { firstUri: own, secondUri: `at://${did}x/app.bsky.feed.post/forged` }])
    await keepBlueskyCounts(new Map([[uri('copy'), counts(10)], [`at://${did}x/app.bsky.feed.post/forged`, counts(500)]]), ago(5))
    await recordOriginCounts(own, webId, parseOriginCountsHeader('{"likeCount":5,"repostCount":0,"replyCount":0,"outsideLikeCount":2}', new Date(NOW))!)
    const refresh = mock(nothing)
    const [shown] = await attachOriginCounts([{ source: 'activitypods', authorId: userId, objectUri: own, isPublic: true, createdAt: ago(DAY), likeCount: 1 }], { refresh })
    expect(shown!.likeCount).toBe(12)
    expect((refresh.mock.calls[0] as unknown as [ShownPost[]])[0].map(post => post.uri).sort()).toEqual([uri('copy'), own].sort())

    // Replies refused on Bluesky go from its part alone: those from the fediverse still count.
    await recordOriginCounts(own, webId, parseOriginCountsHeader('{"replyCount":3,"outsideReplyCount":3}', new Date(NOW + 1))!)
    const item = { source: 'activitypods', authorId: userId, objectUri: own, isPublic: true, createdAt: ago(DAY), replyCount: 1, threadReplyCount: 1 }
    const replies = async (allowedOnBluesky?: Map<string, number>) =>
      (await attachOriginCounts([item], { refresh: async () => new Map([[uri('copy'), { like: null, repost: null, reply: 9, quote: null }]]), allowedOnBluesky }))[0]
    expect(await replies()).toMatchObject({ replyCount: 12, threadReplyCount: 12 })
    expect(await replies(new Map([[uri('copy'), 2]]))).toMatchObject({ replyCount: 5, threadReplyCount: 5 })
    expect(await replies(new Map([[uri('copy'), 0]]))).toMatchObject({ replyCount: 3 })
  })
})
