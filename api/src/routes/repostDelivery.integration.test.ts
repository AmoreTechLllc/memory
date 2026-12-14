import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { eq } from 'drizzle-orm'
import User from '../decorater/User'
import { db } from '../db/client'
import { ingestApRemoteActivities } from '../services/ApRemoteIngestionService'
import { apRemotePosts, atRecords } from '../db/atBridgeSchema'
import { changeRepost } from './atBridge'

test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')('concurrent repost and rejected Undo against PostgreSQL and a test Pod', async () => {
  const calls: { type: string, object: string }[] = []
  let rejectUndo = true
  const pod = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      const body = await request.json() as { type: string, object: string }
      calls.push(body)
      if (body.type === 'Undo' && rejectUndo) return new Response(null, { status: 503 })
      return new Response(null, { status: 201, headers: { Location: '/alice/activities/123' } })
    },
  })
  const user = new User()
  user.endpoint = pod.url.origin
  user.userName = 'alice'
  user.token = 'fixture'
  const target = 'https://social.example/posts/' + crypto.randomUUID()
  let uri: string | undefined
  try {
    const attempts = await Promise.all([changeRepost(user, target, true), changeRepost(user, target, true)])
    const completed = attempts.find(value => 'result' in value && value.result?.nativeAnnounced)
    assert.ok(completed && 'result' in completed && completed.result)
    uri = completed.result.repostUri
    assert.equal(calls.length, 1)
    const active = async () => {
      const [row] = await db.select().from(atRecords).where(eq(atRecords.atUri, uri!))
      return row.isActive
    }
    assert.ok('failed' in await changeRepost(user, target, false))
    assert.equal(await active(), true)
    rejectUndo = false
    await changeRepost(user, target, false)
    await changeRepost(user, target, false)
    assert.equal(await active(), false)
    assert.deepEqual(calls.map(call => call.type), ['Announce', 'Undo', 'Undo'])
    assert.equal(calls[0].object, target)
    assert.equal(calls[1].object, user.endpoint + '/alice/activities/123')
    assert.equal(calls[2].object, calls[1].object)
  } finally {
    pod.stop(true)
    if (uri) await db.delete(atRecords).where(eq(atRecords.atUri, uri))
  }
})

test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')('URI boosts require a public cached subject and public wrapper', async () => {
  const actor = 'https://social.example/users/' + crypto.randomUUID()
  const object = 'https://social.example/posts/' + crypto.randomUUID()
  const to = ['https://www.w3.org/ns/activitystreams#Public']
  const boost = { type: 'Announce', actor, object, to }
  try {
    assert.equal((await ingestApRemoteActivities(boost)).skipped, 1)
    await db.insert(apRemotePosts).values({
      objectUri: object, authorName: 'test', authorWebId: actor, isPublic: false,
      content: 'fixture', createdAt: new Date(),
    })
    assert.equal((await ingestApRemoteActivities(boost)).skipped, 1)
    await db.update(apRemotePosts).set({ isPublic: true }).where(eq(apRemotePosts.objectUri, object))
    assert.equal((await ingestApRemoteActivities({ ...boost, to: [] })).skipped, 1)
    const nested = { ...boost, object: { type: 'Create', object, to } }
    const privateNote = { type: 'Note', id: object, attributedTo: actor, to: [actor], content: 'private' }
    const result = await ingestApRemoteActivities([
      { ...boost, object: privateNote }, boost, nested, { ...nested, object: { ...nested.object, to: [] } },
    ])
    assert.deepEqual(result, { ingested: 2, skipped: 2, errors: 0 })
    const rows = await db.select().from(atRecords).where(eq(atRecords.authorDid, actor))
    assert.equal(rows.length, 1)
    assert.equal(rows[0].isActive, true)
  } finally {
    await db.delete(atRecords).where(eq(atRecords.authorDid, actor))
    await db.delete(apRemotePosts).where(eq(apRemotePosts.objectUri, object))
  }
})

test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')('relay echoes cannot revive a removal, but a later distinct Announce can', async () => {
  const user = new User()
  user.endpoint = 'https://pod.example'
  user.userName = crypto.randomUUID()
  const actor = user.getWebId()
  const object = 'https://social.example/posts/' + crypto.randomUUID()
  const oldId = actor + '/activities/1'
  const newId = actor + '/activities/2'
  const removed = new Date(Date.now() - 60000)
  const later = new Date(removed.getTime() + 10000).toISOString()
  const boost = { type: 'Announce', actor, object, to: ['https://www.w3.org/ns/activitystreams#Public'] }
  try {
    await db.insert(apRemotePosts).values({
      objectUri: object, authorName: 'test', authorWebId: actor, isPublic: true,
      content: 'fixture', createdAt: removed,
    })
    const response = await changeRepost(user, object, false)
    assert.ok('result' in response && response.result)
    const uri = response.result.repostUri
    await db.insert(atRecords).values({
      authorDid: actor, collection: 'canonical.share', rkey: uri.split('/').pop()!, atUri: uri,
      operation: 'delete', isActive: false, createdAt: removed,
      record: { _ingestContract: 'MemoryRepost', delivery: { state: 'undone', announceId: oldId } },
    })
    const read = async () => (await db.select().from(atRecords).where(eq(atRecords.atUri, uri)))[0]
    await ingestApRemoteActivities([
      { ...boost, id: oldId, published: later },
      { ...boost, id: newId, published: removed.toISOString() },
      { ...boost, id: newId },
      { ...boost, id: newId, published: 'invalid' },
      { ...boost, published: later },
    ])
    assert.equal((await read()).isActive, false)
    await ingestApRemoteActivities({ ...boost, id: newId, published: later })
    assert.equal((await read()).isActive, true)
    await ingestApRemoteActivities({ ...boost, id: oldId, published: removed.toISOString() })
    assert.equal((await read()).createdAt?.toISOString(), later)
  } finally {
    await db.delete(atRecords).where(eq(atRecords.authorDid, actor))
    await db.delete(apRemotePosts).where(eq(apRemotePosts.objectUri, object))
  }
})
