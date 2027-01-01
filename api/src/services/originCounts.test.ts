import { afterAll, describe, expect, it, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { apRemotePosts, movedPosts } from '../db/atBridgeSchema'
import { attachOriginCounts, raiseCounts, parseOriginCountsHeader, recordOriginCounts } from './originCounts'
import { posts, users } from '../db/schema'
import { ingestApRemoteActivities, ingestPodPost } from './ApRemoteIngestionService'
import { withOriginCounts } from '../routes/atBridge'

const integration = test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')
const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public'
const suffix = Math.random().toString(36).slice(2)
const AUTHOR = `https://origin-${suffix}.example/users/alice`
const POST = `https://origin-${suffix}.example/users/alice/statuses/1`

it('raises counts to the stated ones, never lowers them, and keeps a repost group in step', () => {
  const item = { likeCount: 2, repostCount: 5, threadReplyCount: null as number | null, replyCount: 1, repostGroup: { count: 5, actors: ['a'] } }
  expect(raiseCounts(item, { like: 9, repost: 7, reply: 3 })).toEqual({ likeCount: 9, repostCount: 7, threadReplyCount: 3, replyCount: 3, repostGroup: { count: 7, actors: ['a'] } })
  expect(raiseCounts(item, { like: 1, repost: 0 })).toEqual(item)
})

describe('parseOriginCountsHeader', () => {
  const now = new Date('2026-12-21T12:00:00Z')

  it('reads whole, non-negative counts and the reading time', () => {
    expect(parseOriginCountsHeader('{"likeCount":3,"repostCount":1,"replyCount":0,"readAt":"2026-12-21T11:00:00Z"}', now)).toEqual({
      likeCount: 3, repostCount: 1, replyCount: 0, readAt: new Date('2026-12-21T11:00:00Z'),
    })
  })

  it('drops what it cannot trust instead of guessing', () => {
    expect(parseOriginCountsHeader(undefined, now)).toBeNull()
    expect(parseOriginCountsHeader('not json', now)).toBeNull()
    expect(parseOriginCountsHeader('[1,2]', now)).toBeNull()
    expect(parseOriginCountsHeader('{"likeCount":-1,"repostCount":1.5,"replyCount":"9"}', now)).toBeNull()
    expect(parseOriginCountsHeader(`{"likeCount":1,"pad":"${'x'.repeat(600)}"}`, now)).toBeNull()
    expect(parseOriginCountsHeader('{"likeCount":2000000000}', now)).toBeNull()
  })

  it('accepts only subsets of a corresponding total, including exact zero', () => {
    expect(parseOriginCountsHeader('{"likeCount":3,"repostCount":0,"outsideLikeCount":4,"outsideRepostCount":0,"outsideReplyCount":5}', now)).toEqual({
      likeCount: 3, repostCount: 0, outsideRepostCount: 0, readAt: now,
    })
  })

  it('takes a missing or future reading time as now, so it cannot block later readings', () => {
    expect(parseOriginCountsHeader('{"likeCount":1}', now)?.readAt).toEqual(now)
    expect(parseOriginCountsHeader('{"likeCount":1,"readAt":"2030-01-01T00:00:00Z"}', now)?.readAt).toEqual(now)
  })
})

describe('origin counts in Memory', () => {
  afterAll(async () => {
    if (process.env.MEMORY_REPOST_DB_TEST === 'true') {
      await db.delete(apRemotePosts).where(eq(apRemotePosts.authorWebId, AUTHOR))
    }
  })

  integration('stores the counts sent with a post, keeps the newest, and shows the larger of Memory\'s and the origin\'s', async () => {
    const create = {
      id: `urn:fedify-sidecar:origin-fetch:${suffix}`,
      type: 'Create',
      actor: AUTHOR,
      to: [PUBLIC],
      object: { id: POST, type: 'Note', attributedTo: AUTHOR, to: [PUBLIC], content: '<p>hi</p>', published: '2026-12-20T00:00:00Z' },
    }
    const first = await ingestApRemoteActivities(create, undefined, {
      originCounts: { likeCount: 12, repostCount: 3, replyCount: 4, readAt: new Date('2026-12-21T10:00:00Z') },
    })
    expect(first.ingested).toBe(1)

    // The same post again, read later: its counts move on although its content didn't.
    await ingestApRemoteActivities(create, undefined, {
      originCounts: { likeCount: 15, readAt: new Date('2026-12-21T11:00:00Z') },
    })
    // An older reading arriving late changes nothing.
    await recordOriginCounts(POST, AUTHOR, { likeCount: 1, repostCount: 0, readAt: new Date('2026-12-21T09:00:00Z') })
    // Someone else can't set the counts of alice's post.
    await recordOriginCounts(POST, 'https://evil.example/users/mallory', { likeCount: 999, readAt: new Date('2026-12-21T12:00:00Z') })

    const [row] = await db.select().from(apRemotePosts).where(eq(apRemotePosts.objectUri, POST))
    expect(row).toMatchObject({ originLikeCount: 15, originRepostCount: 3, originReplyCount: 4 })

    const [shown] = await attachOriginCounts([
      { source: 'activitypods', authorId: null, objectUri: POST, likeCount: 20, repostCount: 0, threadReplyCount: null, replyCount: 1 },
    ])
    expect(shown).toMatchObject({ likeCount: 20, repostCount: 3, threadReplyCount: 4, replyCount: 4 })

    // A first post that passes the thread-summary threshold only by its origin's reply count is classified again.
    await recordOriginCounts(POST, AUTHOR, { replyCount: 9, readAt: new Date('2026-12-21T11:30:00Z') })
    const [summary] = await withOriginCounts([
      { source: 'activitypods', authorId: null, objectUri: POST, likeCount: 0, threadReplyCount: 2, replyParentUri: null, replyRootUri: null, type: 'post' } as any,
    ])
    expect(summary).toMatchObject({ threadReplyCount: 9, type: 'thread_summary' })

    // A known boost group carries the origin's total, so a viewer's boost moves it by one from there.
    const [boosted] = await attachOriginCounts([
      { source: 'activitypods', authorId: null, objectUri: POST, repostCount: 1, repostGroup: { count: 1, actors: [{ actorId: 'a' }] } } as any,
    ])
    expect(boosted).toMatchObject({ repostCount: 3, repostGroup: { count: 3, actors: [{ actorId: 'a' }] } })

    // What another server says of an address isn't what the author's Pod says of a post written here.
    const [own] = await attachOriginCounts([
      { source: 'activitypods', authorId: 7, objectUri: POST, likeCount: 2, repostCount: 0, threadReplyCount: 0 },
    ])
    expect(own).toMatchObject({ likeCount: 2, repostCount: 0, threadReplyCount: 0 })
  })

  integration('keeps each total and its outside subset together across partial, decreasing and out-of-order readings', async () => {
    const uri = POST + '-overlap'
    const create = { type: 'Create', actor: AUTHOR, to: [PUBLIC], object: {
      id: uri, type: 'Note', attributedTo: AUTHOR, to: [PUBLIC], content: 'count snapshot', published: '2026-12-20T00:00:00Z',
    } }
    expect((await ingestApRemoteActivities(create)).ingested).toBe(1)
    const read = async () => (await db.select().from(apRemotePosts).where(eq(apRemotePosts.objectUri, uri)))[0]
    const at = (hour: number) => new Date(Date.UTC(2026, 11, 21, hour))
    await recordOriginCounts(uri, AUTHOR, { likeCount: 60, outsideLikeCount: 35, repostCount: 4, outsideRepostCount: 3, readAt: at(10) })
    await recordOriginCounts(uri, AUTHOR, { likeCount: 5, readAt: at(11) })
    expect(await read()).toMatchObject({ originLikeCount: 5, originOutsideLikeCount: null, originRepostCount: 4, originOutsideRepostCount: 3 })
    await recordOriginCounts(uri, AUTHOR, { likeCount: 99, outsideLikeCount: 88, readAt: at(9) })
    expect(await read()).toMatchObject({ originLikeCount: 5, originOutsideLikeCount: null })
    await recordOriginCounts(uri, AUTHOR, { likeCount: 5, outsideLikeCount: 2, readAt: at(12) })
    expect(await read()).toMatchObject({ originLikeCount: 5, originOutsideLikeCount: 2 })
    await recordOriginCounts(uri, AUTHOR, { likeCount: 5, readAt: at(13) })
    expect(await read()).toMatchObject({ originLikeCount: 5, originOutsideLikeCount: null })
    await recordOriginCounts(uri, AUTHOR, { repostCount: 1, outsideRepostCount: 3, readAt: at(14) })
    expect(await read()).toMatchObject({ originRepostCount: 1, originOutsideRepostCount: null })
    // Subset-only input cannot update the reading time or inject overlap.
    await recordOriginCounts(uri, AUTHOR, { outsideLikeCount: 1, readAt: at(15) })
    expect(await read()).toMatchObject({ originOutsideLikeCount: null, originCountsAt: at(14) })
  })

  integration('shows the likes a Pod holds for a post written here, and adds nothing for one Memory has not', async () => {
    const pod = `https://pod-${suffix}.example`
    const webId = `${pod}/ana`
    const [user] = await db.insert(users).values({ name: 'ana', email: `${suffix}@example.com`, webId, providerEndpoint: pod, providerName: 'pod', password: '' } as any).returning()
    const uri = (id: string) => `${webId}/data/${id}`
    const create = (id: string, author = webId) => ({
      type: 'Create', actor: author, to: [PUBLIC],
      object: { id: uri(id), type: 'Note', attributedTo: author, to: [PUBLIC], content: '<p>hi</p>', published: '2026-12-20T00:00:00Z' },
    })
    const reading = (likeCount: number, hour: number) => ({ likeCount, repostCount: 2, replyCount: 1, readAt: new Date(Date.UTC(2026, 11, 21, hour)) })
    const copies = (id: string) => db.select().from(apRemotePosts).where(eq(apRemotePosts.objectUri, uri(id)))
    try {
      await db.insert(posts).values({ authorId: user!.id, objectUri: uri('mine'), content: 'hi', isPublic: true })
      const shown = async () => (await attachOriginCounts([
        { source: 'activitypods', authorId: user!.id, objectUri: uri('mine'), likeCount: 1, repostCount: 0, threadReplyCount: 3 },
      ]))[0]
      expect(await shown()).toMatchObject({ likeCount: 1, repostCount: 0 })
      await ingestPodPost(create('mine'), reading(5, 10), true)
      expect(await shown()).toMatchObject({ likeCount: 5, repostCount: 2, threadReplyCount: 3 })
      // A like taken back; then a reading that arrives late, and one for someone else's post.
      await ingestPodPost(create('mine'), reading(4, 11), false)
      await ingestPodPost(create('mine'), reading(9, 9), true)
      await ingestPodPost(create('mine', `${pod}/mallory`), reading(99, 12), true)
      expect(await shown()).toMatchObject({ likeCount: 4 })
      expect(await copies('mine')).toHaveLength(0)

      // Made in another app: only taken in when asked for, and then its counts are kept too.
      await ingestPodPost(create('other'), reading(6, 10), true)
      expect(await copies('other')).toHaveLength(0)
      expect((await ingestPodPost(create('other'), reading(6, 10), false)).ingested).toBe(1)
      await ingestPodPost(create('other'), reading(7, 11), true)
      expect((await copies('other'))[0]).toMatchObject({ originLikeCount: 7 })

      // Where it was before its author moved here, which is the sidecar's word and never the post's own.
      const was = async () => (await db.select().from(movedPosts).where(eq(movedPosts.copyUri, uri('other'))))[0]?.originalUri
      expect(await was()).toBeUndefined()
      for (const unusable of ['javascript:alert(1)', uri('other'), '']) await ingestPodPost(create('other'), reading(7, 12), true, unusable)
      expect(await was()).toBeUndefined()
      await ingestPodPost(create('other'), reading(7, 12), true, 'https://old.example/users/ana/statuses/1')
      await ingestPodPost(create('other'), reading(7, 13), true)
      expect(await was()).toBe('https://old.example/users/ana/statuses/1')
    } finally {
      await db.delete(apRemotePosts).where(eq(apRemotePosts.authorWebId, webId))
      await db.delete(movedPosts).where(eq(movedPosts.copyUri, uri('other')))
      await db.delete(posts).where(eq(posts.authorId, user!.id))
      await db.delete(users).where(eq(users.id, user!.id))
    }
  })

  integration('ignores counts sent with a batch: a reading belongs to one post', async () => {
    const other = `${POST}-batch`
    const note = { id: other, type: 'Note', attributedTo: AUTHOR, to: [PUBLIC], content: '<p>batch</p>', published: '2026-12-20T00:00:00Z' }
    await ingestApRemoteActivities([{ id: `${other}/a`, type: 'Create', actor: AUTHOR, to: [PUBLIC], object: note }], undefined, {
      originCounts: { likeCount: 50, readAt: new Date('2026-12-21T10:00:00Z') },
    })
    const [row] = await db.select().from(apRemotePosts).where(eq(apRemotePosts.objectUri, other))
    expect(row?.originLikeCount ?? null).toBeNull()
  })
})
