import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { eq, inArray } from 'drizzle-orm'
import User from '../decorater/User'
import { db } from '../db/client'
import { apRemotePosts, atRecords } from '../db/atBridgeSchema'
import { runAtBridgeRetention } from '../services/AtBridgeRetentionService'
import { changeLike, changeRepost, queryFeedCandidates } from './atBridge'

const integration = test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')

// A Pod outbox that records each activity, answers with a Location receipt and can reject Undo.
function fakePod() {
  const calls: { type: string, object: string }[] = []
  const state = { rejectUndo: false, missingRight: null as string | null }
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      const body = await request.json() as { type: string, object: string }
      calls.push(body)
      if (state.missingRight) return Response.json({ name: 'ForbiddenError', code: 403, type: 'APP_RIGHT_MISSING', data: { missingRight: state.missingRight } }, { status: 403 })
      if (body.type === 'Undo' && state.rejectUndo) return new Response(null, { status: 503 })
      return new Response(null, { status: 201, headers: { Location: `/alice/activities/${calls.length}` } })
    },
  })
  const user = new User()
  user.endpoint = server.url.origin
  user.userName = 'alice'
  user.token = 'fixture'
  return { calls, state, server, user }
}

async function insertRemotePost(objectUri: string) {
  await db.insert(apRemotePosts).values({
    objectUri, authorName: 'test', authorWebId: 'https://social.example/users/bob', isPublic: true,
    content: 'fixture', createdAt: new Date(),
  })
}

async function feedRow(objectUri: string, viewerId: string) {
  const rows = await queryFeedCandidates({ fetchLimit: 500, source: 'activitypods', viewerIds: new Set([viewerId]) })
  return rows.find(row => row.objectUri === objectUri)
}

integration('concurrent likes send one Like; a rejected Undo keeps the like until the Pod accepts it', async () => {
  const pod = fakePod()
  const target = 'https://social.example/posts/' + crypto.randomUUID()
  let uri: string | undefined
  try {
    const attempts = await Promise.all([changeLike(pod.user, target, true), changeLike(pod.user, target, true)])
    const delivered = attempts.find(value => 'result' in value && value.result.nativeDelivered)
    assert.ok(delivered && 'result' in delivered)
    uri = delivered.result.likeUri
    assert.ok(uri.startsWith('canonical://reaction/'))
    assert.equal(pod.calls.length, 1)
    assert.equal(pod.calls[0].type, 'Like')
    assert.equal(pod.calls[0].object, target)

    const active = async () => (await db.select().from(atRecords).where(eq(atRecords.atUri, uri!)))[0].isActive
    pod.state.rejectUndo = true
    assert.ok('failed' in await changeLike(pod.user, target, false))
    assert.equal(await active(), true)

    pod.state.rejectUndo = false
    const removed = await changeLike(pod.user, target, false)
    assert.ok('result' in removed && removed.result.liked === false)
    assert.equal(await active(), false)
    assert.deepEqual(pod.calls.map(call => call.type), ['Like', 'Undo', 'Undo'])
    assert.equal(pod.calls[1].object, pod.user.endpoint + '/alice/activities/1')
  } finally {
    pod.server.stop(true)
    if (uri) await db.delete(atRecords).where(eq(atRecords.atUri, uri))
  }
})

integration('a like the Pod refuses for want of a right does not look made, and goes out once it is given', async () => {
  const pod = fakePod()
  const target = 'https://social.example/posts/' + crypto.randomUUID()
  const uris: string[] = []
  try {
    await insertRemotePost(target)
    const viewer = pod.user.getWebId()
    pod.state.missingRight = 'apods:Interact'
    assert.deepEqual(await changeLike(pod.user, target, true), { missingRight: 'apods:Interact' })
    assert.deepEqual(await changeRepost(pod.user, target, true), { missingRight: 'apods:Interact' })
    let row = await feedRow(target, viewer)
    assert.equal(row?.viewerHasLiked, false)
    assert.equal(row?.likeCount, 0)

    pod.state.missingRight = null
    const like = await changeLike(pod.user, target, true)
    const repost = await changeRepost(pod.user, target, true)
    assert.ok('result' in like && like.result.nativeDelivered && 'result' in repost && repost.result.nativeAnnounced)
    uris.push(like.result.likeUri, repost.result.repostUri)

    // Taken away again: the like is still out there, so it stays liked.
    pod.state.missingRight = 'apods:Interact'
    assert.deepEqual(await changeLike(pod.user, target, false), { missingRight: 'apods:Interact' })
    row = await feedRow(target, viewer)
    assert.equal(row?.viewerHasLiked, true)
    pod.state.missingRight = null
    const removed = await changeLike(pod.user, target, false)
    assert.ok('result' in removed && !removed.result.liked)
  } finally {
    pod.server.stop(true)
    if (uris.length) await db.delete(atRecords).where(inArray(atRecords.atUri, uris))
    await db.delete(apRemotePosts).where(eq(apRemotePosts.objectUri, target))
  }
})

integration('a like and a repost of the same post are separate records', async () => {
  const pod = fakePod()
  const target = 'https://social.example/posts/' + crypto.randomUUID()
  const uris: string[] = []
  try {
    const like = await changeLike(pod.user, target, true)
    const repost = await changeRepost(pod.user, target, true)
    assert.ok('result' in like && 'result' in repost)
    uris.push(like.result.likeUri, repost.result.repostUri)
    assert.notEqual(like.result.likeUri, repost.result.repostUri)
    assert.deepEqual(pod.calls.map(call => call.type), ['Like', 'Announce'])
  } finally {
    pod.server.stop(true)
    await db.delete(atRecords).where(inArray(atRecords.atUri, uris))
  }
})

integration('AT posts are liked locally without contacting the Pod', async () => {
  const pod = fakePod()
  const target = `at://did:plc:${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}/app.bsky.feed.post/3kabc`
  let uri: string | undefined
  try {
    const like = await changeLike(pod.user, target, true)
    assert.ok('result' in like)
    uri = like.result.likeUri
    assert.equal(like.result.delivery, 'local_only')
    assert.equal(like.result.liked, true)
    assert.equal(pod.calls.length, 0)
  } finally {
    pod.server.stop(true)
    if (uri) await db.delete(atRecords).where(eq(atRecords.atUri, uri))
  }
})

integration('feeds count app likes with native likes and flag the viewer', async () => {
  const pod = fakePod()
  const target = 'https://social.example/posts/' + crypto.randomUUID()
  const nativeLike = `at://did:plc:other/app.bsky.feed.like/${crypto.randomUUID()}`
  let uri: string | undefined
  try {
    await insertRemotePost(target)
    await db.insert(atRecords).values({
      authorDid: 'did:plc:other', collection: 'app.bsky.feed.like', rkey: nativeLike.split('/').pop()!,
      atUri: nativeLike, operation: 'create', isActive: true, createdAt: new Date(),
      record: { $type: 'app.bsky.feed.like', subject: { uri: target } },
    })
    const viewer = pod.user.getWebId()

    let row = await feedRow(target, viewer)
    assert.equal(row?.likeCount, 1)
    assert.equal(row?.viewerHasLiked, false)

    const like = await changeLike(pod.user, target, true)
    assert.ok('result' in like)
    uri = like.result.likeUri
    row = await feedRow(target, viewer)
    assert.equal(row?.likeCount, 2)
    assert.equal(row?.viewerHasLiked, true)
    assert.equal((await feedRow(target, 'https://pod.example/someone-else'))?.viewerHasLiked, false)

    await changeLike(pod.user, target, false)
    row = await feedRow(target, viewer)
    assert.equal(row?.likeCount, 1)
    assert.equal(row?.viewerHasLiked, false)
  } finally {
    pod.server.stop(true)
    await db.delete(atRecords).where(inArray(atRecords.atUri, [nativeLike, ...(uri ? [uri] : [])]))
    await db.delete(apRemotePosts).where(eq(apRemotePosts.objectUri, target))
  }
})

integration('cleanup keeps users\' own likes and reposts but removes old cached records', async () => {
  const pod = fakePod()
  const target = 'https://social.example/posts/' + crypto.randomUUID()
  const cached = `at://did:plc:other/app.bsky.feed.like/${crypto.randomUUID()}`
  const uris: string[] = [cached]
  const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
  try {
    const like = await changeLike(pod.user, target, true)
    const repost = await changeRepost(pod.user, target, true)
    assert.ok('result' in like && 'result' in repost)
    uris.push(like.result.likeUri, repost.result.repostUri)
    await db.insert(atRecords).values({
      authorDid: 'did:plc:other', collection: 'app.bsky.feed.like', rkey: cached.split('/').pop()!,
      atUri: cached, operation: 'create', isActive: true, createdAt: old,
      record: { $type: 'app.bsky.feed.like', subject: { uri: target } },
    })
    await db.update(atRecords).set({ ingestedAt: old }).where(inArray(atRecords.atUri, uris))

    await runAtBridgeRetention({
      enabled: true, intervalMs: 60_000, batchSize: 1000, maxBatchesPerRun: 4,
      apPostsRetentionDays: 30, atPostsRetentionDays: 30, atRecordsRetentionDays: 14, followedRetentionDays: 14, inactiveRecordsRetentionDays: 3,
      storyRecordsRetentionHours: 24, dryRun: false,
    })

    const kept = (await db.select({ uri: atRecords.atUri }).from(atRecords).where(inArray(atRecords.atUri, uris)))
      .map(row => row.uri).sort()
    assert.deepEqual(kept, [like.result.likeUri, repost.result.repostUri].sort())
  } finally {
    pod.server.stop(true)
    await db.delete(atRecords).where(inArray(atRecords.atUri, uris))
  }
})
