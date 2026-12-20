import { afterEach, expect, test } from 'bun:test'
import { and, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { notifications, users } from '../db/schema'
import { catchUpInbox, readInboxItemUris, resetCatchUpState } from './InboxCatchUp'
import { encryptToken } from './TokenVault'

const integration = test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')

afterEach(() => resetCatchUpState())

function fakePod(pages: (origin: string) => Record<string, Record<string, unknown>>) {
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      if (request.headers.get('authorization') !== 'Bearer pod-token') return new Response(null, { status: 401 })
      const url = new URL(request.url)
      const page = pages(url.origin)[url.pathname + url.search]
      return page ? Response.json(page) : new Response(null, { status: 404 })
    },
  })
  return server
}

test('reads item URIs from the inbox or its first page, newest first, on the user\'s own Pod only', async () => {
  const server = fakePod(origin => ({
    '/alice/inbox': { type: 'OrderedCollection', first: `${origin}/alice/inbox?page=1` },
    '/alice/inbox?page=1': { type: 'OrderedCollectionPage', orderedItems: [`${origin}/a/2`, { id: `${origin}/a/1` }, 'not a uri'] },
  }))
  try {
    const origin = server.url.origin
    const user = { webId: `${origin}/alice` } as any
    expect(await readInboxItemUris(user, 'pod-token', `${origin}/alice/inbox`)).toEqual([`${origin}/a/2`, `${origin}/a/1`])
    // A first page elsewhere is never read with the user's token.
    const elsewhere = fakePod(() => ({ '/alice/inbox': { first: 'https://evil.example/page' } }))
    try {
      const other = { webId: `${elsewhere.url.origin}/alice` } as any
      await expect(readInboxItemUris(other, 'pod-token', `${elsewhere.url.origin}/alice/inbox`)).rejects.toThrow('not on the user')
    } finally {
      elsewhere.stop(true)
    }
  } finally {
    server.stop(true)
  }
})

integration('records inbox items Memory missed, once', async () => {
  const run = `${Date.now()}${Math.floor(Math.random() * 1000)}`
  const server = fakePod(origin => ({
    [`/catch${run}/inbox`]: { type: 'OrderedCollection', orderedItems: [`${origin}/remote/1`, `${origin}/remote/2`] },
  }))
  const origin = server.url.origin
  const name = `catch${run}`
  const [user] = await db.insert(users).values({
    name, email: `${name}@example.com`, webId: `${origin}/${name}`, providerEndpoint: origin, podToken: encryptToken('pod-token'),
  }).returning()
  try {
    // One item was already delivered by the webhook.
    await db.insert(notifications).values({
      userId: user.id, deliveryHash: `seen-${run}`, activityType: 'Add', objectUri: `${origin}/remote/1`, payload: {},
    })
    expect(await catchUpInbox(user.id, { force: true })).toEqual({ seen: 2, processed: 1 })
    const rows = await db.select().from(notifications).where(and(eq(notifications.userId, user.id), eq(notifications.objectUri, `${origin}/remote/2`)))
    expect(rows.length).toBe(1)
    // A second pass finds nothing new, and a pass right after an unforced one is skipped.
    expect(await catchUpInbox(user.id, { force: true })).toEqual({ seen: 2, processed: 0 })
    expect(await catchUpInbox(user.id)).toBeNull()
  } finally {
    await db.delete(notifications).where(eq(notifications.userId, user.id))
    await db.delete(users).where(eq(users.id, user.id))
    server.stop(true)
  }
})
