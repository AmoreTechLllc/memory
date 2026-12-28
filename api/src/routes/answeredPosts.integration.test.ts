import { expect, test } from 'bun:test'
import { eq, inArray } from 'drizzle-orm'
import { db } from '../db/client'
import { apActorCache, apRemotePosts } from '../db/atBridgeSchema'
import { ingestApRemoteActivities } from '../services/ApRemoteIngestionService'
import { forgetAskedQuotes } from '../services/quotedPosts'
import { attachAnsweredPosts } from './atBridge'
import type { ViewerModerationState } from './atBridgeViewerProjection'

const integration = test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')
const to = ['https://www.w3.org/ns/activitystreams#Public']
const nobody = new Set<string>()

integration('replies carry the post they answer, or why it is not shown, and a missing one is asked for', async () => {
  const author = `https://social.example/${crypto.randomUUID()}`
  const [first, answer] = ['first', 'answer'].map(name => `${author}/${name}`)
  const asked: string[][] = []
  const kept = { fetch: globalThis.fetch, url: process.env.FEDIFY_SIDECAR_URL, token: process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN }
  process.env.FEDIFY_SIDECAR_URL = 'http://sidecar.test'
  process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN = 'token'
  globalThis.fetch = (async (input: Request) => {
    asked.push(((await input.json()) as { uris: string[] }).uris)
    return Response.json({ asked: 1 }, { status: 202 })
  }) as unknown as typeof fetch
  forgetAskedQuotes()
  const row = (extra: object) => ({ id: 1, content: '', source: 'activitypods', authorId: null, atUri: null, objectUri: answer, replyParentUri: first, ...extra }) as never
  const viewer = (extra: Partial<ViewerModerationState>): ViewerModerationState => ({ hiddenSubjectKeys: new Set(), filters: [], sensitiveMediaAction: 'warn', ...extra })
  const filter = (action: 'hide' | 'warn') => ({ action, matchType: 'word' as const, terms: ['spiders'], includeHashtagVariants: true, title: 'Bugs' })
  const seenBy = async (state: ViewerModerationState | null) => (await attachAnsweredPosts([row({})], state, nobody))[0]
  try {
    await db.insert(apActorCache).values({ actorUri: author })
    await ingestApRemoteActivities([
      { id: `${first}/create`, type: 'Create', actor: author, to, object: { id: first, type: 'Note', attributedTo: author, to, content: '<p>look at my spiders</p>' } },
    ])
    expect(await seenBy(null)).toMatchObject({ replyTo: { uri: first, authorId: author }, answered: { uri: first, post: { objectUri: first, content: '<p>look at my spiders</p>' } } })

    // A filter that warns covers the post; one that hides takes it away and says so.
    expect((await seenBy(viewer({ filters: [filter('warn')] }))).answered).toMatchObject({ post: { moderation: { action: 'cover' } } })
    const filtered = await seenBy(viewer({ filters: [filter('hide')] }))
    expect(filtered.answered).toEqual({ uri: first, post: null, hidden: { reason: 'filter', title: 'Bugs' } })
    expect(filtered).not.toHaveProperty('replyTo')

    const key = new Set([author.toLowerCase()])
    expect((await seenBy(viewer({ hiddenSubjectKeys: key, blockedKeys: key }))).answered?.hidden).toEqual({ reason: 'blocked' })
    expect((await seenBy(viewer({ hiddenSubjectKeys: key, mutedKeys: key }))).answered?.hidden).toEqual({ reason: 'muted' })
    // Someone who blocks the viewer: the viewer isn't told.
    expect((await seenBy(viewer({ hiddenSubjectKeys: key }))).answered?.hidden).toEqual({ reason: 'unavailable' })
    expect(asked).toEqual([])

    const [lost, plain] = await attachAnsweredPosts([row({ replyParentUri: `${author}/unknown` }), row({ replyParentUri: null })], null, nobody)
    expect(lost.answered).toEqual({ uri: `${author}/unknown`, post: null, hidden: { reason: 'unavailable' } })
    expect(plain).not.toHaveProperty('answered')
    await Bun.sleep(50)
    expect(asked).toEqual([[`${author}/unknown`]])
  } finally {
    globalThis.fetch = kept.fetch
    for (const [name, value] of [['FEDIFY_SIDECAR_URL', kept.url], ['MEMORY_DISCOVERY_SIDECAR_TOKEN', kept.token]] as const) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await db.delete(apRemotePosts).where(inArray(apRemotePosts.objectUri, [first]))
    await db.delete(apActorCache).where(eq(apActorCache.actorUri, author))
  }
})
