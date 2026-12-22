import { describe, expect, it } from 'bun:test'
import Elysia, { t } from 'elysia'
import { threadPostResponse } from './atBridge'

// GET /at/thread answers with a response schema. Elysia removes every property a closed schema
// doesn't list, which stripped counts, media and warnings from threads. The thread post schema
// must keep the feed item's other fields.
describe('GET /at/thread response schema', () => {
  it('keeps counts, origin counts, media, repost groups and warnings on root and replies', async () => {
    const post = {
      id: 7,
      content: '<p>Hello</p>',
      hashtags: [],
      postType: 'Note',
      title: null,
      summary: 'cw',
      canonicalUrl: null,
      createdAt: null,
      isPublic: true,
      authorId: null,
      authorName: 'Remote',
      authorWebId: 'https://remote.example/users/a',
      authorProviderEndpoint: 'https://remote.example',
      authorAvatar: null,
      source: 'activitypods' as const,
      atUri: null,
      objectUri: 'https://remote.example/notes/1',
      replyParentUri: null,
      replyRootUri: null,
      type: 'post' as const,
      likeCount: 12,
      repostCount: 3,
      threadReplyCount: 9,
      repostGroup: { count: 4, actors: [] },
      media: [{ url: 'https://cdn.example/a.avif', alt: 'a cat' }],
      sensitive: true,
    }
    const app = new Elysia({ aot: false }).get(
      '/thread',
      () => ({ root: post, items: [post] }),
      { response: { 200: t.Object({ root: t.Union([t.Null(), threadPostResponse]), items: t.Array(threadPostResponse) }) } },
    )

    const body = await app.handle(new Request('http://localhost/thread')).then((res) => res.json())

    for (const item of [body.root, body.items[0]]) {
      expect(item.likeCount).toBe(12)
      expect(item.repostCount).toBe(3)
      expect(item.threadReplyCount).toBe(9)
      expect(item.repostGroup).toEqual({ count: 4, actors: [] })
      expect(item.media).toEqual([{ url: 'https://cdn.example/a.avif', alt: 'a cat' }])
      expect(item.sensitive).toBe(true)
    }
  })

  it('still refuses an item missing a listed field', async () => {
    const app = new Elysia({ aot: false }).get('/thread', () => ({ items: [{ id: 1 }] }) as never, {
      response: { 200: t.Object({ items: t.Array(threadPostResponse) }) },
    })
    const res = await app.handle(new Request('http://localhost/thread'))
    expect(res.status).not.toBe(200)
  })
})
