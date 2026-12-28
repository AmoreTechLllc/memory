import { afterAll, expect, test } from 'bun:test'
import { eq, inArray } from 'drizzle-orm'
import { db } from '../db/client'
import { receivedBlocks } from '../db/atBridgeSchema'
import { notifications, users } from '../db/schema'
import { processInboxNotification, listNotificationsForUser, recordNotificationDelivery } from './ActivityPodsNotifications'
import { blockedBetween, blockersOf, blocksViewer, subjectHashOf } from './blockMarks'
import { catchUpInbox, resetCatchUpState } from './InboxCatchUp'
import { isAboutBlock, noteReceivedBlock } from './receivedBlocks'
import { encryptToken } from './TokenVault'

const integration = test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')
const run = `${Date.now()}${Math.floor(Math.random() * 1000)}`
const me = `https://pod.example/Me${run}`
const actor = 'https://social.example/users/Ann'
const viewer = { webId: me, did: null }
const block = (id: string, object: unknown = me) => ({ id: `https://social.example/${run}-${id}`, type: 'Block', actor, object })
const marked: string[] = [me]
const usersMade: number[] = []

afterAll(async () => {
  if (process.env.MEMORY_REPOST_DB_TEST !== 'true') return
  await db.delete(receivedBlocks).where(inArray(receivedBlocks.subjectHash, marked.map(subjectHashOf)))
  if (!usersMade.length) return
  await db.delete(notifications).where(inArray(notifications.userId, usersMade))
  await db.delete(users).where(inArray(users.id, usersMade))
})

const isBlocked = async () => (await blockersOf(viewer)).has(actor.toLowerCase())

integration('a Block another server sends hides its sender until it is undone', async () => {
  await noteReceivedBlock(me, block('1'))
  expect(await blockedBetween(viewer, [actor, 'https://social.example/users/bo'])).toEqual(new Set([actor]))
  expect(await blocksViewer(viewer, [actor])).toBe(true)

  // Someone else's Undo, or one of something else, changes nothing.
  await noteReceivedBlock(me, { type: 'Undo', id: 'https://evil.example/1', actor: 'https://evil.example/u', object: block('1') })
  await noteReceivedBlock(me, { type: 'Undo', id: 'https://evil.example/2', actor: 'https://evil.example/u', object: block('1').id })
  await noteReceivedBlock(me, { type: 'Undo', id: `${actor}#undo-like`, actor, object: { type: 'Like', id: `${actor}#like`, object: me } })
  expect(await isBlocked()).toBe(true)

  // The Block whole, or only its address; a late copy of it doesn't bring it back.
  await noteReceivedBlock(me, { type: 'Undo', id: `${actor}#undo`, actor, object: block('1') })
  expect(await isBlocked()).toBe(false)
  await noteReceivedBlock(me, block('1'))
  expect(await isBlocked()).toBe(false)
  await noteReceivedBlock(me, block('2'))
  expect(await isBlocked()).toBe(true)
  await noteReceivedBlock(me, { type: 'Undo', id: `${actor}#undo2`, actor, object: block('2').id })
  expect(await isBlocked()).toBe(false)

  // An Undo that comes before its Block, and a Follow, which says that the block is over.
  await noteReceivedBlock(me, { type: 'Undo', id: `${actor}#undo3`, actor, object: block('3') })
  await noteReceivedBlock(me, block('3'))
  expect(await isBlocked()).toBe(false)
  await noteReceivedBlock(me, block('4'))
  await noteReceivedBlock(me, { type: 'Follow', id: `${actor}#follow`, actor, object: me })
  expect(await isBlocked()).toBe(false)
})

integration('a Block that is forged, about someone else or by oneself is not noted', async () => {
  await noteReceivedBlock(me, { ...block('5'), id: 'https://evil.example/5' })
  await noteReceivedBlock(me, block('6', 'https://pod.example/other'))
  await noteReceivedBlock(me, { ...block('7'), actor: me, id: `${me}/7` })
  await noteReceivedBlock(me, { ...block('8'), actor: 'not a uri' })
  expect((await blockersOf(viewer)).size).toBe(0)
})

integration('a Block that only the inbox can show is read there, once, before what came after it', async () => {
  const name = `rb${run}`
  let undone = false
  const pod = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      const webId = `${url.origin}/${name}`
      if (url.pathname !== `/${name}/inbox`) return new Response(null, { status: 404 })
      return Response.json({
        type: 'OrderedCollection',
        orderedItems: [
          ...(undone ? [{ id: `https://social.example/${run}-undo`, type: 'Undo', actor, object: `https://social.example/${run}-b` }] : []),
          { id: `https://social.example/${run}-b`, type: 'Block', actor, object: webId },
        ],
      })
    },
  })
  const webId = `${pod.url.origin}/${name}`
  marked.push(webId)
  const [user] = await db.insert(users).values({ name, email: `${name}@example.com`, webId, providerEndpoint: pod.url.origin, podToken: encryptToken('pod-token') }).returning()
  usersMade.push(user.id)
  try {
    const blocked = async () => (await blockersOf({ webId, did: null })).has(actor.toLowerCase())
    expect(await processInboxNotification(user.id, { type: 'Add', object: `https://social.example/${run}-b` })).toBe(true)
    expect(await blocked()).toBe(true)
    // Not among the newest items: tried again later.
    expect(await processInboxNotification(user.id, { type: 'Add', object: `https://social.example/${run}-none` })).toBe(false)

    await db.delete(receivedBlocks).where(eq(receivedBlocks.subjectHash, subjectHashOf(webId)))
    undone = true
    expect(await catchUpInbox(user.id, { force: true })).toEqual({ seen: 2, processed: 2 })
    expect(await blocked()).toBe(false)

    // Nobody is told of a block by the raw list of what arrived.
    await recordNotificationDelivery(user.id, { type: 'Add', object: { type: 'Block', actor, object: webId } })
    await recordNotificationDelivery(user.id, { type: 'Add', object: { type: 'Like', id: `${actor}#l`, actor, object: webId } })
    const kinds = (await listNotificationsForUser(user.id)).map(row => (row.payload as any).object?.type).filter(Boolean)
    expect(kinds).toEqual(['Like'])
  } finally {
    resetCatchUpState()
    pod.stop(true)
  }
}, 20_000)

integration('an account whose blocks Memory reads from its own Pod is left to its Pod', async () => {
  const webId = `https://social.example/users/own${run}`
  const [user] = await db.insert(users).values({ name: `own${run}`, email: `own${run}@example.com`, webId, providerEndpoint: 'https://social.example', podToken: 'x' }).returning()
  usersMade.push(user.id)
  await noteReceivedBlock(me, { ...block('9'), actor: webId })
  expect((await blockersOf(viewer)).has(webId.toLowerCase())).toBe(false)
})

test('knows what tells of a block', () => {
  expect(isAboutBlock({ type: 'Block' })).toBe(true)
  expect(isAboutBlock({ type: ['Undo'], object: { type: 'as:Block' } })).toBe(true)
  expect(isAboutBlock({ type: 'Undo', object: 'https://a.example/1' })).toBe(false)
  expect(isAboutBlock('Block')).toBe(false)
})
