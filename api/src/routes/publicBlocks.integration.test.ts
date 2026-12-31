import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { eq, inArray } from 'drizzle-orm'
import { db } from '../db/client'
import { atPosts, blockMarks } from '../db/atBridgeSchema'
import { BlueskyAppViewClient } from '../services/BlueskyAppViewClient'
import { blockedBetween, blocksViewer, markBlocks, withoutBlocked } from '../services/blockMarks'
import { attachAnsweredPosts, moderateFeedRows } from './atBridge'
import type { ViewerModerationState } from './atBridgeViewerProjection'

const integration = test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')
const spy = spyOn(BlueskyAppViewClient.prototype, 'getBlockersAmong')
afterEach(() => { spy.mockReset() })
// The other test files share this class: without this, those that run later get no answer.
afterAll(() => { spy.mockRestore() })

integration('someone who blocks the viewer on Bluesky is not shown, as author, as reposter or as whom a reply answers', async () => {
  const id = crypto.randomUUID().replaceAll('-', '')
  const [viewer, blocker, other] = ['viewer', 'blocker', 'other'].map(name => `did:plc:${name}${id}`)
  spy.mockImplementation(async (_, others) => new Set(others.filter(did => did === blocker)))
  const viewed = (): ViewerModerationState => ({ hiddenSubjectKeys: new Set(), filters: [], sensitiveMediaAction: 'warn', viewerKeys: new Set(['https://pod.example/me', viewer]) })
  const row = (did: string, extra: object = {}) => ({ id: 1, content: 'words', hashtags: [], source: 'atproto', authorWebId: did, authorId: null, atUri: `at://${did}/app.bsky.feed.post/1`, objectUri: null, createdAt: new Date(0), hasMedia: false, repostGroup: null, repostCount: 0, ...extra }) as never
  const boosted = { count: 2, boostedAt: new Date(1), actors: [{ actorId: blocker, boostedAt: new Date(1) }, { actorId: viewer, boostedAt: new Date(0) }] }

  const { visible } = await moderateFeedRows([row(blocker), row(other, { repostGroup: boosted }), row(`https://bsky.brid.gy/ap/${blocker}`, { source: 'activitypods', atUri: null, objectUri: 'https://bsky.brid.gy/x' })], viewed())
  expect(visible.map(post => post.authorWebId)).toEqual([other])
  expect(visible[0].repostGroup?.actors.map(actor => actor.actorId)).toEqual([viewer])

  // Signed out, or without a Bluesky account, nobody is asked about.
  spy.mockClear()
  expect((await moderateFeedRows([row(blocker)], { ...viewed(), viewerKeys: new Set(['https://pod.example/me']) })).visible).toHaveLength(1)
  expect(spy).not.toHaveBeenCalled()

  const me = { webId: `https://pod.example/${id}`, did: viewer }
  expect(await blockedBetween(me, [blocker, other])).toEqual(new Set([blocker]))
  expect(await withoutBlocked({ webId: me.webId, atprotoDid: viewer }, [{ did: blocker }, { did: other }, { did: null }], person => [person.did])).toEqual([{ did: other }, { did: null }])

  // Whether they block the viewer: not the other way round, and never the viewer's own account.
  expect(await blocksViewer(me, [null, blocker])).toBe(true)
  expect(await blocksViewer(me, [other])).toBe(false)
  expect(await blocksViewer(me, [viewer, blocker])).toBe(false)
  const there = { webId: `https://pod.example/there-${id}`, did: null }
  try {
    await markBlocks(me, [{ subjectProtocol: 'atproto', subjectCanonicalId: other }])
    expect(await blocksViewer(me, [other])).toBe(false)
    await markBlocks(there, [{ subjectProtocol: 'atproto', subjectCanonicalId: viewer }])
    expect(await blocksViewer(me, [there.webId])).toBe(true)
  } finally {
    await db.delete(blockMarks).where(inArray(blockMarks.ownerWebId, [me.webId, there.webId]))
  }

  try {
    await db.insert(atPosts).values({ authorDid: blocker, rkey: '1', atUri: `at://${blocker}/app.bsky.feed.post/1`, content: 'first', isPublic: true, createdAt: new Date() })
    const [reply] = await attachAnsweredPosts([row(other, { replyParentUri: `at://${blocker}/app.bsky.feed.post/1` })], viewed(), new Set())
    expect(reply.answered).toMatchObject({ post: null, hidden: { reason: 'unavailable' } })
  } finally {
    await db.delete(atPosts).where(eq(atPosts.authorDid, blocker))
  }
})
