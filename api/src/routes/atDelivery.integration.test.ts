import { afterAll, beforeAll, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { eq, inArray, like } from 'drizzle-orm'
import User from '../decorater/User'
import { db } from '../db/client'
import { atPosts, atRecords } from '../db/atBridgeSchema'
import { changeLike, changeRepost, queryFeedCandidates } from './atBridge'
import { publishPost, PublishError } from '../services/publishPost'
import { BlueskyAppViewClient } from '../services/BlueskyAppViewClient'

const integration = test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')

// Posts Memory doesn't hold are looked up at Bluesky. None of these exist there, and a slow answer must not fail the tests.
let lookUp: ReturnType<typeof spyOn<BlueskyAppViewClient, 'getPost'>>
beforeAll(() => { lookUp = spyOn(BlueskyAppViewClient.prototype, 'getPost').mockResolvedValue(null) })
afterAll(() => { lookUp.mockRestore() })

// path is the record's at-URI path (/atproto/record/did/collection/rkey) so assertions read the target; route is the URL path.
type Call = { method: string, path: string, route?: string, body?: { record?: Record<string, any> } }

// ActivityPods' app record routes: POST /api/atproto/records creates under the given key and
// POST /api/atproto/records/delete removes; both need the user's token and write the account's own repo.
function fakeActivityPods() {
  const calls: Call[] = []
  const repo = new Set<string>()
  const fail = { create: false, createAfterWrite: false, delete: false }
  const goneStatus: { value: 404 | 403 } = { value: 404 }
  const holder: { did?: string } = {}
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname
      const body = request.method === 'POST' ? await request.json() as any : undefined
      const uri = body ? `at://${holder.did}/${body.collection}/${body.rkey}` : ''
      calls.push({ method: request.method, path: body ? `/atproto/record/${holder.did}/${body.collection}/${body.rkey}` : path, body, route: path } as Call)
      if (request.headers.get('authorization') !== 'Bearer fixture') return new Response(null, { status: 401 })
      if (request.method !== 'POST') return new Response(null, { status: 405 })
      if (path === '/api/atproto/records') {
        if (fail.create) return new Response(null, { status: 500 })
        repo.add(uri)
        if (fail.createAfterWrite) return new Response(null, { status: 502 })
        return Response.json({ uri, cid: 'bafyreply' + body.rkey }, { status: 200 })
      }
      if (path === '/api/atproto/records/delete') {
        if (fail.delete) return new Response(null, { status: 500 })
        if (!repo.delete(uri)) {
          const error = goneStatus.value === 404 ? 'RecordNotFound' : 'WriteNotAllowed'
          return Response.json({ error, message: 'gone' }, { status: goneStatus.value })
        }
        return Response.json({})
      }
      return new Response(null, { status: 404 })
    },
  })
  const user = new User()
  user.endpoint = server.url.origin
  user.userName = 'alice'
  user.token = 'fixture'
  user.atprotoDid = `did:plc:alice${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`
  holder.did = user.atprotoDid
  return { calls, repo, fail, goneStatus, server, user }
}

const recordCalls = (calls: Call[]) => calls.filter(call => call.path.startsWith('/atproto/record/'))

async function blueskyPost(fields: {
  replyParentUri?: string, replyRootUri?: string, cid?: string | null, embeds?: unknown
} = {}) {
  const did = `did:plc:bob${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`
  const rkey = '3kpost' + crypto.randomUUID().slice(0, 6)
  const atUri = `at://${did}/app.bsky.feed.post/${rkey}`
  await db.insert(atPosts).values({
    authorDid: did, rkey, atUri, cid: fields.cid === undefined ? 'bafy' + rkey : fields.cid,
    content: 'fixture', isPublic: true, createdAt: new Date(),
    replyParentUri: fields.replyParentUri ?? null, replyRootUri: fields.replyRootUri ?? null,
    embeds: fields.embeds ?? null,
  })
  return atUri
}

async function cleanup(user: User, postUris: string[]) {
  await db.delete(atRecords).where(like(atRecords.authorDid, user.atprotoDid!))
  await db.delete(atPosts).where(inArray(atPosts.atUri, postUris))
  await db.delete(atPosts).where(eq(atPosts.authorDid, user.atprotoDid!))
}

integration('a like on a Bluesky post creates a like record with the post\'s CID, and unlike deletes it', async () => {
  const ap = fakeActivityPods()
  const post = await blueskyPost()
  try {
    const liked = await changeLike(ap.user, post, true)
    assert.ok('result' in liked)
    assert.equal(liked.result.delivery, 'announced')
    assert.equal(liked.result.nativeDelivered, true)
    const [create] = recordCalls(ap.calls)
    assert.equal(create.method, 'POST')
    assert.match(create.path, new RegExp(`^/atproto/record/${ap.user.atprotoDid}/app\\.bsky\\.feed\\.like/[2-7a-z]{13}$`))
    assert.deepEqual(create.body?.record?.subject, { uri: post, cid: 'bafy' + post.split('/').pop() })
    assert.equal(create.body?.record?.$type, 'app.bsky.feed.like')

    const unliked = await changeLike(ap.user, post, false)
    assert.ok('result' in unliked)
    assert.equal(unliked.result.liked, false)
    assert.equal(unliked.result.delivery, 'undone')
    const del = recordCalls(ap.calls)[1]
    assert.deepEqual([del.route, del.path], ['/api/atproto/records/delete', create.path])
    assert.equal(create.route, '/api/atproto/records')
    assert.equal(ap.repo.size, 0)
  } finally {
    ap.server.stop(true)
    await cleanup(ap.user, [post])
  }
})

integration('concurrent likes create one record; a repost uses app.bsky.feed.repost', async () => {
  const ap = fakeActivityPods()
  const post = await blueskyPost()
  try {
    await Promise.all([changeLike(ap.user, post, true), changeLike(ap.user, post, true)])
    const repost = await changeRepost(ap.user, post, true)
    assert.ok('result' in repost && repost.result.nativeAnnounced)
    const creates = recordCalls(ap.calls).filter(call => call.route === '/api/atproto/records')
    assert.deepEqual(creates.map(call => call.path.split('/')[4]), ['app.bsky.feed.like', 'app.bsky.feed.repost'])
  } finally {
    ap.server.stop(true)
    await cleanup(ap.user, [post])
  }
})

integration('a like whose reply was lost can still be removed, even after the post leaves the cache', async () => {
  const ap = fakeActivityPods()
  const post = await blueskyPost()
  try {
    ap.fail.createAfterWrite = true
    const liked = await changeLike(ap.user, post, true)
    assert.ok('result' in liked)
    assert.equal(liked.result.delivery, 'unknown')
    assert.equal(liked.result.liked, true)
    assert.equal(ap.repo.size, 1)

    await db.delete(atPosts).where(eq(atPosts.atUri, post))
    const unliked = await changeLike(ap.user, post, false)
    assert.ok('result' in unliked && unliked.result.delivery === 'undone')
    const [create, del] = recordCalls(ap.calls)
    assert.deepEqual([del.route, del.path], ['/api/atproto/records/delete', create.path])
    assert.equal(ap.repo.size, 0)
  } finally {
    ap.server.stop(true)
    await cleanup(ap.user, [post])
  }
})

integration('a failed delete keeps the like; a record already gone counts as removed', async () => {
  const ap = fakeActivityPods()
  const post = await blueskyPost()
  try {
    await changeLike(ap.user, post, true)
    ap.fail.delete = true
    assert.ok('failed' in await changeLike(ap.user, post, false))
    const [row] = await db.select().from(atRecords).where(eq(atRecords.authorDid, ap.user.atprotoDid!))
    assert.equal(row.isActive, true)

    ap.fail.delete = false
    ap.repo.clear()
    const unliked = await changeLike(ap.user, post, false, async () => [])
    assert.ok('result' in unliked && unliked.result.delivery === 'undone' && !unliked.result.liked)
  } finally {
    ap.server.stop(true)
    await cleanup(ap.user, [post])
  }
})

integration('unlike removes the like another app has made since in place of this one', async () => {
  const ap = fakeActivityPods()
  const post = await blueskyPost()
  try {
    await changeLike(ap.user, post, true)
    const other = `at://${ap.user.atprotoDid}/app.bsky.feed.like/3kother`
    // Once replaced, the record made here is gone; the sidecar answers so in one of two ways.
    for (const status of [404, 403] as const) {
      await changeLike(ap.user, post, true)
      ap.repo.clear()
      ap.repo.add(other)
      ap.goneStatus.value = status
      const looked: string[][] = []
      const unliked = await changeLike(ap.user, post, false, async (...asked) => { looked.push(asked); return [other] })
      assert.ok('result' in unliked && unliked.result.delivery === 'undone' && !unliked.result.liked)
      assert.deepEqual(looked, [[ap.user.atprotoDid!, 'app.bsky.feed.like', post]])
      assert.equal(ap.repo.size, 0)
    }

    // Refused, and the repository can't be read: the like may still be there, so it stays shown.
    await changeLike(ap.user, post, true)
    ap.repo.clear()
    assert.ok('failed' in await changeLike(ap.user, post, false, async () => { throw new Error('offline') }))
  } finally {
    ap.server.stop(true)
    await cleanup(ap.user, [post])
  }
})

integration('a like made only in another app can be removed here', async () => {
  const ap = fakeActivityPods()
  const post = await blueskyPost()
  try {
    const native = `at://${ap.user.atprotoDid}/app.bsky.feed.like/3knative`
    ap.repo.add(native)
    await db.insert(atRecords).values({
      authorDid: ap.user.atprotoDid!, collection: 'app.bsky.feed.like', rkey: '3knative',
      atUri: native, operation: 'create', isActive: true, createdAt: new Date(),
      record: { $type: 'app.bsky.feed.like', subject: { uri: post, cid: 'x' } },
    })
    const unliked = await changeLike(ap.user, post, false)
    assert.ok('result' in unliked && unliked.result.delivery === 'undone' && !unliked.result.liked)
    assert.equal(ap.repo.size, 0)
    const rows = await queryFeedCandidates({ fetchLimit: 500, source: 'atproto', viewerIds: new Set([ap.user.atprotoDid!]) })
    const row = rows.find(candidate => candidate.atUri === post)
    assert.equal(row?.viewerHasLiked, false)
    assert.equal(row?.likeCount, 0)
  } finally {
    ap.server.stop(true)
    await cleanup(ap.user, [post])
  }
})

integration('without a Bluesky identity or a known CID, likes stay in the app', async () => {
  const ap = fakeActivityPods()
  const unknownCid = await blueskyPost({ cid: null })
  const post = await blueskyPost()
  try {
    const noCid = await changeLike(ap.user, unknownCid, true)
    assert.ok('result' in noCid && noCid.result.delivery === 'local_only' && noCid.result.liked)

    const withoutDid = new User()
    withoutDid.endpoint = ap.user.endpoint
    withoutDid.userName = 'carol' + crypto.randomUUID().slice(0, 6)
    withoutDid.token = 'fixture'
    const noDid = await changeLike(withoutDid, post, true)
    assert.ok('result' in noDid && noDid.result.delivery === 'local_only')
    await db.delete(atRecords).where(eq(atRecords.authorDid, withoutDid.getWebId()))
    assert.equal(recordCalls(ap.calls).length, 0)
  } finally {
    ap.server.stop(true)
    await cleanup(ap.user, [unknownCid, post])
  }
})

integration('feeds (Bluesky-only and the default) count a like and its Bluesky echo once', async () => {
  const ap = fakeActivityPods()
  const post = await blueskyPost({ embeds: { $type: 'app.bsky.embed.images', images: [{ alt: '' }] } })
  try {
    const liked = await changeLike(ap.user, post, true)
    assert.ok('result' in liked)
    const [create] = recordCalls(ap.calls)
    const echo = 'at://' + create.path.slice('/atproto/record/'.length)
    await db.insert(atRecords).values({
      authorDid: ap.user.atprotoDid!, collection: 'app.bsky.feed.like', rkey: echo.split('/').pop()!,
      atUri: echo, operation: 'create', isActive: true, createdAt: new Date(),
      record: { $type: 'app.bsky.feed.like', subject: { uri: post, cid: 'x' } },
    })
    for (const source of ['atproto', null]) {
      const rows = await queryFeedCandidates({
        fetchLimit: 500, source, viewerIds: new Set([ap.user.atprotoDid!]),
      })
      const row = rows.find(candidate => candidate.atUri === post)
      assert.equal(row?.likeCount, 1)
      assert.equal(row?.viewerHasLiked, true)
      assert.equal(row?.hasMedia, true)
    }
  } finally {
    ap.server.stop(true)
    await cleanup(ap.user, [post])
  }
})

integration('a reply to a Bluesky post references its thread root and parent, and is stored', async () => {
  const ap = fakeActivityPods()
  const root = await blueskyPost()
  const parent = await blueskyPost({ replyParentUri: root, replyRootUri: root })
  try {
    const outcome = await publishPost(ap.user, { content: 'Agreed!', audience: 'public', replyTo: parent })
    assert.ok(outcome.network === 'atproto')
    const [create] = recordCalls(ap.calls)
    assert.match(create.path, /\/app\.bsky\.feed\.post\/[2-7a-z]{13}$/)
    assert.equal(create.body?.record?.text, 'Agreed!')
    assert.deepEqual(create.body?.record?.reply, {
      root: { uri: root, cid: 'bafy' + root.split('/').pop() },
      parent: { uri: parent, cid: 'bafy' + parent.split('/').pop() },
    })
    const [stored] = await db.select().from(atPosts).where(eq(atPosts.atUri, outcome.atUri))
    assert.equal(stored.replyParentUri, parent)
    assert.equal(stored.replyRootUri, root)
    assert.equal(stored.authorDid, ap.user.atprotoDid)
    assert.equal(stored.cid, outcome.cid)
  } finally {
    ap.server.stop(true)
    await cleanup(ap.user, [root, parent])
  }
})

integration('Bluesky replies are refused when they cannot be valid, and nothing is stored on failure', async () => {
  const ap = fakeActivityPods()
  const post = await blueskyPost()
  const orphan = await blueskyPost({ replyRootUri: 'at://did:plc:gone/app.bsky.feed.post/3kgone' })
  try {
    const status = async (user: User, uri: string, text: string) => {
      try {
        await publishPost(user, { content: text, audience: 'public', replyTo: uri })
        return 'ok'
      } catch (error) {
        assert.ok(error instanceof PublishError)
        return `${error.status} ${error.translationKey}`
      }
    }
    assert.equal(await status(ap.user, 'at://did:plc:nobody/app.bsky.feed.post/3kx', 'hi'), '422 reply.atParentUnknown')
    assert.equal(await status(ap.user, orphan, 'hi'), '422 reply.atParentUnknown')
    assert.equal(await status(ap.user, post, 'x'.repeat(301)), '400 reply.atTooLong')
    assert.equal(await status(ap.user, post, '👍🏽'.repeat(300)), 'ok')
    const withoutDid = new User()
    assert.equal(await status(withoutDid, post, 'hi'), '422 reply.atIdentityMissing')

    ap.fail.create = true
    assert.equal(await status(ap.user, post, 'hi'), '502 reply.atSubmitFailed')
    const mine = await db.select().from(atPosts).where(eq(atPosts.authorDid, ap.user.atprotoDid!))
    assert.equal(mine.length, 1)
  } finally {
    ap.server.stop(true)
    await cleanup(ap.user, [post, orphan])
  }
})
