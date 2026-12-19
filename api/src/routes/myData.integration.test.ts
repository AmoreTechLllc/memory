import { afterAll, expect, test } from 'bun:test'
import { Elysia } from 'elysia'
import { eq, inArray } from 'drizzle-orm'
import { db } from '../db/client'
import { posts, users } from '../db/schema'
import { atRecords } from '../db/atBridgeSchema'
import User from '../decorater/User'
import { getTokenObject } from '../services/jwt'
import { encryptToken } from '../services/TokenVault'
import myDataPlugin from './myData'
import setupPlugin from './setup'

const enabled = process.env.MEMORY_REPOST_DB_TEST === 'true'
const integration = test.skipIf(!enabled)
const run = crypto.randomUUID().slice(0, 8)
const exported: { auth: string | null, body: string }[] = []

// A stand-in Pod that answers its SPARQL endpoint with Turtle.
const pod = enabled ? Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request) {
    exported.push({ auth: request.headers.get('authorization'), body: await request.text() })
    return new Response('<https://pod.example/s> <https://pod.example/p> "o" .\n', { headers: { 'Content-Type': 'text/turtle' } })
  },
}) : null

const app = new Elysia({ aot: false })
  .use(setupPlugin)
  .get('/token', ({ jwt, query }: any) => {
    const user = new User()
    user.userId = Number(query.id)
    user.userName = query.name
    user.endpoint = pod!.url.origin
    user.atprotoDid = query.did || null
    return jwt.sign(getTokenObject(user))
  })
  .use(myDataPlugin)

const names = [`mine-${run}`, `other-${run}`]
afterAll(async () => {
  pod?.stop(true)
  if (!enabled) return
  const ids = (await db.select({ id: users.id }).from(users).where(inArray(users.name, names))).map(row => row.id)
  if (ids.length) await db.delete(posts).where(inArray(posts.authorId, ids))
  await db.delete(atRecords).where(inArray(atRecords.authorDid, [`did:plc:mine${run}`, `did:plc:other${run}`]))
  await db.delete(users).where(inArray(users.name, names))
})

async function account(name: string, did: string) {
  const [row] = await db.insert(users).values({
    name, email: `${name}@example.com`, webId: `${pod!.url.origin}/${name}`, providerEndpoint: pod!.url.origin,
    atprotoDid: did, podToken: encryptToken(`pod-token-${name}`),
  }).returning()
  const token = await (await app.handle(new Request(`http://localhost/token?id=${row.id}&name=${name}&did=${did}`))).text()
  return { row, token }
}

const get = (path: string, token?: string) => app.handle(new Request(`http://localhost${path}`, {
  headers: token ? { authorization: `Bearer ${token}` } : {},
}))

integration('each account sees only its own posts and ATProto records, a page at a time', async () => {
  const mine = await account(names[0], `did:plc:mine${run}`)
  const other = await account(names[1], `did:plc:other${run}`)
  for (let i = 0; i < 3; i++) {
    await db.insert(posts).values({ content: `mine ${i} ${'x'.repeat(400)}`, isPublic: true, authorId: mine.row.id })
  }
  await db.insert(posts).values({ content: 'not mine', isPublic: true, authorId: other.row.id })
  await db.insert(atRecords).values([
    { authorDid: `did:plc:mine${run}`, collection: 'app.bsky.feed.like', rkey: `a${run}`, atUri: `at://did:plc:mine${run}/app.bsky.feed.like/a${run}`, record: { $type: 'app.bsky.feed.like' } },
    { authorDid: `did:plc:mine${run}`, collection: 'app.bsky.feed.post', rkey: `b${run}`, atUri: `at://did:plc:mine${run}/app.bsky.feed.post/b${run}`, record: { text: 'hi' }, isActive: false },
    { authorDid: `did:plc:other${run}`, collection: 'app.bsky.feed.like', rkey: `c${run}`, atUri: `at://did:plc:other${run}/app.bsky.feed.like/c${run}`, record: {} },
  ])

  const first = await (await get('/me/data/posts?limit=2', mine.token)).json() as any
  expect(first.items).toHaveLength(2)
  expect(first.items.every((item: any) => item.contentPreview.startsWith('mine'))).toBe(true)
  expect(first.items[0].contentPreview.length).toBeLessThanOrEqual(280)
  expect(first.items[0]).not.toHaveProperty('content')
  expect(first.items[0].mediaCount).toBe(0)
  const second = await (await get(`/me/data/posts?limit=2&before=${first.nextBefore}`, mine.token)).json() as any
  expect(second.items).toHaveLength(1)
  expect(second.nextBefore).toBeNull()

  const records = await (await get('/me/data/at-records', mine.token)).json() as any
  expect(records.items.map((item: any) => item.collection)).toEqual(['app.bsky.feed.like'])

  expect((await get('/me/data/posts')).status).toBe(401)
})

integration('the export streams your own Pod as Turtle, using your stored Pod token', async () => {
  const [row] = await db.select().from(users).where(eq(users.name, names[0]))
  const token = await (await app.handle(new Request(`http://localhost/token?id=${row.id}&name=${names[0]}`))).text()
  const response = await get('/me/data/export', token)
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toContain('text/turtle')
  expect(response.headers.get('content-disposition')).toContain(`${names[0]}-pod-export.ttl`)
  expect(await response.text()).toContain('<https://pod.example/s>')
  expect(exported.at(-1)?.auth).toBe(`Bearer pod-token-${names[0]}`)
  expect(exported.at(-1)?.body).toContain('CONSTRUCT')
})
