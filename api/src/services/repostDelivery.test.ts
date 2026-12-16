import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { activityReceipt, announceReceipt, engagementActivity, planRepost, repostActivity } from './repostDelivery.ts'

const actor = 'https://pod.example/alice'
const outbox = actor + '/outbox'
const target = 'https://social.example/note/2'
const id = actor + '/activities/1'
const receipt = (data: unknown, location?: string) => announceReceipt(
  new Response(JSON.stringify(data), { headers: location ? { location } : {} }), outbox, target, actor,
)

test('resolves Location on empty 201 and top-level JSON-LD identifiers', async () => {
  assert.equal(await announceReceipt(new Response(null, {
    status: 201, headers: { location: '/alice/activities/1' },
  }), outbox, target, actor), id)
  assert.equal(await receipt({ '@id': id, type: 'Announce', actor, object: target }), id)
})

test('never treats a nested post, foreign receipt or contradictory response as an Announce', async () => {
  for (const data of [
    { object: { id: target } }, { id: target }, { id, type: 'Note' },
    { id, actor: actor + '2' }, { id: 'https://other.example/boost' },
  ]) assert.equal(await receipt(data), undefined)
  assert.equal(await receipt({ id }, id + '2'), undefined)
})

test('Undo targets the activity and preserves recipients', () => {
  const add = repostActivity(actor, actor + '/followers', target)
  const undo = repostActivity(actor, actor + '/followers', target, id)
  assert.equal(add.type, 'Announce')
  assert.equal(add.object, target)
  assert.deepEqual(undo, { ...add, type: 'Undo', object: id })
})

test('repeated operations and expired claims never automatically resend Announce', () => {
  const pending = { state: 'pending', started: 0 } as const
  assert.equal(planRepost(true, false, pending, 900), 'busy')
  assert.equal(planRepost(true, true, pending, 61000), 'unchanged')
  assert.equal(planRepost(false, false, undefined, 0), 'unchanged')
  assert.equal(planRepost(false, true, undefined, 0), 'announce')
})

test('only undoes known receipts, including explicit retry after rejection', () => {
  assert.equal(planRepost(true, false, undefined, 0), 'local_only')
  assert.equal(planRepost(true, false, { state: 'unknown' }, 0), 'local_only')
  assert.equal(planRepost(true, false, { state: 'undo_failed', announceId: id }, 0), 'undo')
})

test('likes use the same receipts, but only accept a Like', async () => {
  const like = (data: unknown) => activityReceipt(new Response(JSON.stringify(data)), outbox, target, actor, 'like')
  assert.equal(await like({ id, type: 'Like', actor, object: target }), id)
  assert.equal(await like({ id, type: 'https://www.w3.org/ns/activitystreams#Like', actor }), id)
  assert.equal(await like({ id, type: 'Announce', actor, object: target }), undefined)
  assert.equal(await receipt({ id, type: 'Like', actor, object: target }), undefined)
})

test('a Like and its Undo keep the same recipients as a repost', () => {
  const add = engagementActivity('like', actor, actor + '/followers', target)
  const undo = engagementActivity('like', actor, actor + '/followers', target, id)
  assert.equal(add.type, 'Like')
  assert.equal(add.object, target)
  assert.deepEqual(undo, { ...add, type: 'Undo', object: id })
  assert.deepEqual(add.to, repostActivity(actor, actor + '/followers', target).to)
})
