import { afterAll, expect, test } from 'bun:test'
import { Elysia } from 'elysia'
import { eq, inArray } from 'drizzle-orm'
import { db } from '../db/client'
import { users } from '../db/schema'
import { apRemotePosts, atRecords } from '../db/atBridgeSchema'
import User from '../decorater/User'
import { ingestApRemoteActivities } from '../services/ApRemoteIngestionService'
import { getTokenObject } from '../services/jwt'
import { encryptToken } from '../services/TokenVault'
import atBridgePlugin from './atBridge'
import setupPlugin from './setup'

const enabled = process.env.MEMORY_REPOST_DB_TEST === 'true'
const integration = test.skipIf(!enabled)
const run = crypto.randomUUID().slice(0, 8)
const name = `away-${run}`
const did = `did:plc:${run}viewer`
const HOUR = 3_600_000
const person = (who: string) => `https://a.example/${run}/${who}`
const uri = (id: string) => `https://a.example/${run}/posts/${id}`
const followed = ['ada', 'bob', 'cat']
const followUri = (who: string) => `at://${did}/canonical.follow/${who}`

// A stand-in Pod with nothing hidden and no follows of its own: the follows are Memory's records.
const pod = enabled ? Bun.serve({
  hostname: '127.0.0.1', port: 0,
  fetch(request) {
    return new URL(request.url).pathname.startsWith('/api/dashboard/apps/moderation/') ? Response.json({ data: [] }) : Response.json({}, { status: 404 })
  },
}) : null

const app = new Elysia({ aot: false })
  .use(setupPlugin)
  .get('/token', ({ jwt, query }: any) => {
    const user = new User()
    user.userId = Number(query.id)
    user.userName = name
    user.endpoint = pod!.url.origin
    return jwt.sign(getTokenObject(user))
  })
  .use(atBridgePlugin)

let userId = 0
const posted: string[] = []
afterAll(async () => {
  pod?.stop(true)
  if (!enabled) return
  if (posted.length) await db.delete(apRemotePosts).where(inArray(apRemotePosts.objectUri, posted))
  await db.delete(atRecords).where(inArray(atRecords.atUri, followed.map(followUri)))
  if (userId) await db.delete(users).where(eq(users.id, userId))
})

const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public'
const post = async (who: string, id: string, hoursAgo: number, inReplyTo?: string) => {
  posted.push(uri(id))
  await ingestApRemoteActivities({
    type: 'Create', id: `${uri(id)}/activity`, actor: person(who), to: [PUBLIC],
    object: {
      type: 'Note', id: uri(id), attributedTo: person(who), content: `<p>${id}</p>`, to: [PUBLIC],
      published: new Date(Date.now() - hoursAgo * HOUR).toISOString(),
      ...(inReplyTo ? { inReplyTo } : {}),
    },
  })
}

integration('what was missed comes from across the time away, not from its last hour', async () => {
  const [row] = await db.insert(users).values({
    name, email: `${name}@example.com`, webId: `${pod!.url.origin}/${name}`, providerEndpoint: pod!.url.origin,
    podToken: encryptToken('pod-token'), role: 'user', atprotoDid: did,
  }).returning()
  userId = row!.id
  await db.insert(atRecords).values(followed.map(who => ({
    authorDid: did, collection: 'canonical.follow', rkey: who, atUri: followUri(who), operation: 'create', isActive: true,
    record: { subject: person(who) }, createdAt: new Date(), ingestedAt: new Date(), sourceRelay: 'test',
  })))

  // Ada, awake when the reader is, wrote thirty posts in the last hour and a half.
  for (let index = 0; index < 30; index++) await post('ada', `ada-${index}`, 0.05 + index * 0.05)
  // Bob and Cat wrote while the reader slept.
  await post('bob', 'bob-5h', 5)
  await post('bob', 'bob-9h', 9)
  await post('cat', 'cat-11h', 11)
  // Not missed: an answer to someone, a stranger's post, and one from before the reader left.
  await post('cat', 'cat-reply', 7, uri('bob-9h'))
  await post('dan', 'dan-3h', 3)
  await post('cat', 'cat-13h', 13)

  const token = await (await app.handle(new Request(`http://localhost/token?id=${userId}`))).text()
  const headers = { authorization: `Bearer ${token}` }
  const read = (query: string) => app.handle(new Request(`http://localhost/at/feed?${query}`, { headers }))
  const away = (hours: number) => encodeURIComponent(new Date(Date.now() - hours * HOUR).toISOString())
  const ids = (items: any[]) => items.map(item => item.objectUri)

  // Newest first, the feed's first page is Ada alone.
  const plain = await (await read('mode=following&limit=6&cursor=start')).json() as any
  expect(ids(plain.items)).toEqual([0, 1, 2, 3, 4, 5].map(index => uri(`ada-${index}`)))

  // Away for twelve hours: each two hours give a post in turn, nobody more than two.
  const response = await read(`mode=following&limit=6&cursor=start&away=${away(12)}`)
  expect(response.status).toBe(200)
  const page = await response.json() as any
  expect(ids(page.items)).toEqual([uri('ada-0'), uri('ada-1'), uri('bob-5h'), uri('bob-9h'), uri('cat-11h')])
  expect(page.nextCursor).toBeNull()
  expect(page.hasMore).toBe(false)
  // The same posts as anywhere else in a feed.
  expect(page.items[2]).toMatchObject({ objectUri: uri('bob-5h'), source: 'activitypods', authorWebId: person('bob') })

  // Without a cursor it is a plain list, and a smaller page still reaches back.
  const list = await (await read(`mode=following&limit=3&away=${away(12)}`)).json() as any
  expect(ids(list)).toEqual([uri('ada-0'), uri('bob-5h'), uri('bob-9h')])

  // Away longer than a day reaches a day back: the post of thirteen hours ago is in it.
  const long = await (await read(`mode=following&limit=10&cursor=start&away=${away(24 * 9)}`)).json() as any
  expect(ids(long.items)).toContain(uri('cat-13h'))

  // Away a short while, or at a time that can't be read: nothing, and no error.
  for (const when of [away(0.5), away(-2), 'not-a-time-at-all']) {
    expect(await (await read(`mode=following&limit=6&cursor=start&away=${when}`)).json()).toEqual({ items: [], nextCursor: null, hasMore: false })
  }
  expect(await (await read(`mode=following&limit=6&away=${away(0.5)}`)).json()).toEqual([])

  // It belongs to Following alone, and has one page.
  for (const query of ['limit=6', 'mode=foryou', 'mode=following&hashtag=%23jazz', `mode=following&authorUri=${encodeURIComponent(person('ada'))}`, 'mode=following&offset=6', `mode=following&since=${away(3)}`, `mode=following&cursor=${encodeURIComponent(plain.nextCursor)}`]) {
    expect((await read(`${query}&away=${away(12)}`)).status).toBe(400)
  }
}, 60_000)
