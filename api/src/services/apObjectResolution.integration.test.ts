import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { eq, inArray } from 'drizzle-orm'
import { db } from '../db/client'
import { apActorCache, apObjectResolution as jobs, apRemotePosts, atRecords } from '../db/atBridgeSchema'
import { ingestApRemoteActivities, resolvePendingSubjects, withdrawGonePost } from './ApRemoteIngestionService'

const to = ['https://www.w3.org/ns/activitystreams#Public']
const enabled = process.env.MEMORY_REPOST_DB_TEST === 'true'

test.skipIf(!enabled)('public URI delivery survives a retry, deduplicates jobs and shares one subject read', async () => {
  const prefix = 'https://social.example/' + crypto.randomUUID()
  const object = prefix + '/note'
  const actors = [prefix + '/a', prefix + '/b']
  const author = prefix + '/author'
  const boosts = actors.map(actor => ({ id: actor + '/share', type: 'Announce', object, to, actor }))
  const pending = () => db.select().from(jobs).where(eq(jobs.objectUri, object))
  try {
    await db.insert(apActorCache).values({ actorUri: author })
    const first = await ingestApRemoteActivities(boosts)
    assert.equal(first.queued, 2)
    await ingestApRemoteActivities(boosts)
    assert.equal((await pending()).length, 2)
    let requests = 0
    await resolvePendingSubjects(async uri => {
      requests++
      return { finalUrl: uri, response: new Response(null, { status: 503 }) }
    })
    assert.equal(requests, 1)
    const rows = await pending()
    assert.equal(rows.length, 2)
    assert.ok(rows.every(row => row.attempts === 1 && !row.lease && row.dueAt > new Date()))
    await db.update(jobs).set({ dueAt: new Date(0) }).where(eq(jobs.objectUri, object))
    await resolvePendingSubjects(async uri => {
      requests++
      return { finalUrl: uri, response: Response.json({
        id: object, type: 'Note', attributedTo: author, to, content: 'public post',
      }) }
    })
    assert.equal(requests, 2)
    assert.equal((await pending()).length, 0)
    const posts = await db.select().from(apRemotePosts).where(eq(apRemotePosts.objectUri, object))
    assert.equal(posts.length, 1)
    assert.equal(posts[0].content, 'public post')
    assert.equal((await db.select().from(atRecords).where(inArray(atRecords.authorDid, actors))).length, 2)
  } finally {
    await db.delete(jobs).where(eq(jobs.objectUri, object))
    await db.delete(atRecords).where(inArray(atRecords.authorDid, actors))
    await db.delete(apRemotePosts).where(eq(apRemotePosts.objectUri, object))
    await db.delete(apActorCache).where(eq(apActorCache.actorUri, author))
  }
})

test.skipIf(!enabled)('unavailable, private, mismatched, oversized and foreign-attributed objects stay out of the feed', async () => {
  const actor = 'https://social.example/' + crypto.randomUUID()
  const uris = ['gone', 'private', 'wrong', 'large', 'foreign'].map(name => actor + '/' + name)
  try {
    const batch = uris.map(object => ({ type: 'Announce', actor, object, to, id: object + '/share' }))
    assert.equal((await ingestApRemoteActivities(batch)).queued, uris.length)
    await resolvePendingSubjects(async uri => {
      const doc = { id: uri, type: 'Note', to, attributedTo: actor, content: 'fixture' }
      const response = uri === uris[0] ? new Response(null, { status: 410 })
        : uri === uris[1] ? Response.json({ ...doc, to: [actor] })
        : uri === uris[2] ? Response.json({ ...doc, id: actor + '/different' })
        : uri === uris[3] ? Response.json({ ...doc, content: 'a'.repeat(513000) })
        : Response.json({ ...doc, attributedTo: 'https://different.example/actor' })
      return { finalUrl: uri, response }
    })
    assert.equal((await db.select().from(jobs).where(inArray(jobs.objectUri, uris))).length, 0)
    assert.equal((await db.select().from(atRecords).where(eq(atRecords.authorDid, actor))).length, 0)
    assert.equal((await db.select().from(apRemotePosts).where(inArray(apRemotePosts.objectUri, uris))).length, 0)
  } finally {
    await db.delete(jobs).where(inArray(jobs.objectUri, uris))
    await db.delete(atRecords).where(eq(atRecords.authorDid, actor))
    await db.delete(apRemotePosts).where(inArray(apRemotePosts.objectUri, [...uris, actor + '/different']))
  }
})

test.skipIf(!enabled)('a live lease excludes another worker and an expired final attempt is reclaimed', async () => {
  const actor = 'https://social.example/' + crypto.randomUUID()
  const object = actor + '/note'
  const boost = { id: actor + '/share', actor, object, to, type: 'Announce' }
  let calls = 0
  const unavailable = async (uri: string) => {
    calls++
    return { finalUrl: uri, response: new Response(null, { status: 429 }) }
  }
  try {
    assert.equal((await ingestApRemoteActivities(boost)).queued, 1)
    await db.update(jobs).set({
      lease: crypto.randomUUID(), dueAt: new Date(Date.now() + 60000), attempts: 4,
    }).where(eq(jobs.objectUri, object))
    await resolvePendingSubjects(unavailable)
    assert.equal(calls, 0)
    await db.update(jobs).set({ dueAt: new Date(0) }).where(eq(jobs.objectUri, object))
    await Promise.all([resolvePendingSubjects(unavailable), resolvePendingSubjects(unavailable)])
    assert.equal(calls, 1)
    assert.equal((await db.select().from(jobs).where(eq(jobs.objectUri, object))).length, 0)
  } finally {
    await db.delete(jobs).where(eq(jobs.objectUri, object))
  }
})

test.skipIf(!enabled)('withdrawal receipt survives Memory commit and retries without replaying the deleted content', async () => {
  const prefix = 'https://social.example/' + crypto.randomUUID()
  const object = prefix + '/note'
  const foreign = prefix + '/foreign'
  const unknown = prefix + '/unknown'
  const author = prefix + '/author#me'
  const pending = () => db.select().from(jobs).where(eq(jobs.objectUri, object))
  const activity = {type:'Delete',object}
  try {
    await db.insert(apRemotePosts).values([
      {objectUri:object,authorWebId:author,authorName:'fixture',content:'fixture',createdAt:new Date()},
      {objectUri:foreign,authorWebId:'https://other.example/u/a',authorName:'',content:'',createdAt:new Date(),deletedAt:new Date(),isPublic:false},
    ])
    // Repeated sidecar requests before the independent origin verification
    // create exactly one durable resolution job.
    assert.deepEqual(await withdrawGonePost(activity),{author})
    assert.deepEqual(await withdrawGonePost(activity),{author})
    assert.equal((await pending()).length,1)
    let originReads=0
    await resolvePendingSubjects(async uri=>{
      assert.equal(uri,object)
      originReads++
      return {finalUrl:uri,response:new Response(null,{status:410})}
    })
    assert.equal(originReads,1)
    assert.equal((await pending()).length,0)
    const [deleted]=await db.select().from(apRemotePosts).where(eq(apRemotePosts.objectUri,object))
    assert.ok(deleted?.deletedAt)
    assert.equal(deleted.isPublic,false)
    assert.equal(deleted.content,'')
    // Memory committed, but the sidecar search/broker receipt was lost.
    // The same exact author remains available, with zero new jobs/writes.
    assert.deepEqual(await withdrawGonePost(activity),{author})
    assert.deepEqual(await withdrawGonePost(activity),{author})
    assert.equal((await pending()).length,0)
    const [after]=await db.select().from(apRemotePosts).where(eq(apRemotePosts.objectUri,object))
    assert.equal(after.deletedAt?.getTime(),deleted.deletedAt?.getTime())
    assert.equal(after.content,'')
    assert.deepEqual(await withdrawGonePost({type:'Delete',object:foreign}),{})
    assert.deepEqual(await withdrawGonePost({type:'Delete',object:unknown}),{})
    assert.equal((await db.select().from(jobs).where(inArray(jobs.objectUri,[foreign,unknown]))).length,0)
  } finally {
    await db.delete(jobs).where(inArray(jobs.objectUri,[object,foreign,unknown]))
    await db.delete(apRemotePosts).where(inArray(apRemotePosts.objectUri,[object,foreign]))
  }
})
