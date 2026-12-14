import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { apActorCache, apObjectResolution as jobs, apRemotePosts as posts, unifiedFeedView } from '../db/atBridgeSchema'
import { ingestApRemoteActivities as receive, resolvePendingSubjects as drain, ingestSidecarProjection } from './ApRemoteIngestionService'
import { parseSidecarProjection } from './sidecarApProjection'

const integration = test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')
const to = ['https://www.w3.org/ns/activitystreams#Public']
const published = '2025-01-01T00:00:00Z'
const first = '2025-02-01T00:00:00Z'
const second = '2025-03-01T00:00:00Z'

function fixture() {
  const actor = 'https://post.example/' + crypto.randomUUID()
  const uri = actor + '/note'
  const note = { type: 'Note', id: uri, attributedTo: actor, published, content: 'original', to }
  const create = { type: 'Create', actor, object: note, to }
  const signal = (type: string, sender = actor) => ({
    type, actor: sender, object: uri, id: sender + '/' + crypto.randomUUID(),
  })
  const read = async () => (await db.select().from(posts).where(eq(posts.objectUri, uri)))[0]
  const feed = () => db.select().from(unifiedFeedView).where(eq(unifiedFeedView.objectUri, uri))
  const resolve = (body: unknown) => drain(async url => ({
    finalUrl: url, response: body instanceof Response ? body : Response.json(body),
  }))
  async function seed() {
    await db.insert(apActorCache).values({ actorUri: actor })
    assert.equal((await receive(create)).ingested, 1)
  }
  async function clear() {
    await db.delete(jobs).where(eq(jobs.objectUri, uri))
    await db.delete(posts).where(eq(posts.objectUri, uri))
    await db.delete(apActorCache).where(eq(apActorCache.actorUri, actor))
  }
  return { actor, uri, note, create, signal, seed, resolve, read, feed, clear }
}

integration('edits use the origin representation and never reorder or roll back the feed', async () => {
  const f = fixture()
  try {
    await f.seed()
    const update = { ...f.signal('Update'), object: { ...f.note, content: 'relay payload' } }
    assert.equal((await receive(update)).queued, 1)
    assert.equal((await f.read()).content, 'original')
    await f.resolve({ ...f.note, updated: second, published: second, content: 'new', tag: [{ type: 'Hashtag', name: '#New' }] })
    const [item] = await f.feed()
    assert.equal(item.content, 'new')
    assert.deepEqual(item.hashtags, ['new'])
    assert.equal(item.createdAt?.getTime(), Date.parse(published))
    for (const updated of [first, second, 'not-a-date', '2099-01-01T00:00:00Z']) {
      await receive(f.signal('Update'))
      await f.resolve({ ...f.note, updated, content: 'stale' })
    }
    await receive(f.create)
    assert.equal((await f.read()).content, 'new')
  } finally { await f.clear() }
})

integration('private revision clears projected content and only a newer public edit restores it', async () => {
  const f = fixture()
  try {
    await f.seed()
    await receive(f.signal('Update'))
    await f.resolve({ ...f.note, updated: first, to: [f.actor], content: 'private' })
    assert.equal((await f.read()).content, '')
    assert.equal((await f.feed()).length, 0)
    assert.equal((await receive(f.create)).skipped, 1)
    await receive(f.signal('Update'))
    await f.resolve({ ...f.note, updated: second, content: 'restored' })
    assert.equal((await f.feed())[0].content, 'restored')
  } finally { await f.clear() }
})

integration('mismatched author and stale Delete leave live content intact, confirmed deletion is terminal', async () => {
  const f = fixture()
  try {
    await f.seed()
    await receive(f.signal('Delete', f.actor + '-other'))
    await f.resolve(new Response(null, { status: 410 }))
    assert.equal((await f.read()).isPublic, true)
    await receive(f.signal('Delete'))
    await f.resolve(f.note)
    assert.equal((await f.read()).content, 'original')
    await receive({ ...f.signal('Delete'), object: { type: 'Tombstone', id: f.uri } })
    await f.resolve({ type: 'Tombstone', id: f.uri })
    const removed = await f.read()
    assert.ok(removed.deletedAt)
    assert.equal(removed.content, '')
    assert.equal((await f.feed()).length, 0)
    await receive([f.create, f.signal('Update')])
    await f.resolve({ ...f.note, updated: second })
    assert.equal((await f.read()).isPublic, false)
  } finally { await f.clear() }
})

integration('a confirmed 410 before Create blocks delayed delivery', async () => {
  const f = fixture()
  try {
    await receive(f.signal('Delete'))
    await f.resolve(new Response(null, { status: 410 }))
    assert.equal((await receive(f.create)).skipped, 1)
    assert.ok((await f.read()).deletedAt)
    assert.equal((await f.feed()).length, 0)
  } finally { await f.clear() }
})

integration('private edit before Create preserves the publication time on restoration', async () => {
  const f = fixture()
  try {
    await db.insert(apActorCache).values({ actorUri: f.actor })
    await receive(f.signal('Update'))
    await f.resolve({ ...f.note, updated: first, to: [f.actor] })
    assert.equal((await f.read()).createdAt.getTime(), Date.parse(published))
    assert.equal((await receive(f.create)).skipped, 1)
    await receive(f.signal('Update'))
    await f.resolve({ ...f.note, updated: second })
    assert.equal((await f.feed())[0].createdAt?.getTime(), Date.parse(published))
    await receive(f.signal('Update'))
    await f.resolve({ ...f.note, to: [f.actor] })
    assert.equal((await f.feed()).length, 0)
    assert.equal((await f.read()).content, '')
  } finally { await f.clear() }
})

integration('sidecar projections converge without creating a duplicate resolution job', async () => {
  const f = fixture()
  const project = async (kind: string, fields: Record<string, unknown> = {}) => {
    const parsed = parseSidecarProjection({ schema: 'memory.ap.v1', actor: f.actor, subject: f.uri, kind, ...fields })
    assert.ok(parsed)
    return ingestSidecarProjection(parsed)
  }
  try {
    await db.insert(apActorCache).values({ actorUri: f.actor })
    assert.equal(await project('Create', { post: f.note }), 'applied')
    assert.equal(await project('Update', { post: { ...f.note, updated: first, content: 'edited' } }), 'applied')
    assert.equal((await f.feed())[0].content, 'edited')
    assert.equal(await project('Withdraw', { updated: second, published }), 'applied')
    assert.equal((await f.feed()).length, 0)
    assert.equal(await project('Update', { post: { ...f.note, updated: first, content: 'stale' } }), 'skipped')
    assert.equal(await project('Delete'), 'applied')
    assert.equal(await project('Create', { post: f.note }), 'skipped')
    assert.ok((await f.read()).deletedAt)
    assert.equal((await db.select().from(jobs).where(eq(jobs.objectUri, f.uri))).length, 0)
  } finally { await f.clear() }
})

integration('sidecar announces of missing subjects do not schedule a second network fetch', async () => {
  const f = fixture()
  try {
    const parsed = parseSidecarProjection({ schema: 'memory.ap.v1', kind: 'Announce',
      actor: f.actor, subject: f.uri, activityId: f.actor + '/announce', published })
    assert.ok(parsed)
    assert.equal(await ingestSidecarProjection(parsed), 'missing-subject')
    assert.equal((await db.select().from(jobs).where(eq(jobs.objectUri, f.uri))).length, 0)
  } finally { await f.clear() }
})
