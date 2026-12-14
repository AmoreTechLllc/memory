import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { eq } from 'drizzle-orm'
import User from '../decorater/User'
import { db } from '../db/client'
import { atRecords } from '../db/atBridgeSchema'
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
