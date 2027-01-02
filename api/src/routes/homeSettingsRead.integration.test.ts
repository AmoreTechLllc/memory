import { afterAll, expect, test } from 'bun:test'
import { Elysia } from 'elysia'
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { users } from '../db/schema'
import User from '../decorater/User'
import { getTokenObject } from '../services/jwt'
import { encryptToken } from '../services/TokenVault'
import atBridgePlugin from './atBridge'
import setupPlugin from './setup'

const integration = test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')
const name = `home-${crypto.randomUUID().slice(0, 8)}`
const asked: string[] = []
const pod = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  fetch: async (request) => {
    const { pathname } = new URL(request.url)
    if (!pathname.startsWith('/api/dashboard/apps/moderation/')) return Response.json({}, { status: 404 })
    asked.push(pathname.split('/').at(-1)!)
    await Bun.sleep(150)
    return Response.json({ data: [] })
  },
})
const app = new Elysia({ aot: false })
  .use(setupPlugin)
  .get('/token', ({ jwt, query }: any) => {
    const user = new User()
    user.userId = Number(query.id)
    user.userName = name
    user.endpoint = pod.url.origin
    return jwt.sign(getTokenObject(user))
  })
  .use(atBridgePlugin)

let userId = 0
afterAll(async () => {
  await pod.stop(true)
  if (userId) await db.delete(users).where(eq(users.id, userId))
})

integration('feeds asked for as Home opens read what the viewer hides once, and the next read it anew', async () => {
  const [row] = await db.insert(users).values({
    name, email: `${name}@example.com`, webId: `${pod.url.origin}/${name}`, providerEndpoint: pod.url.origin,
    podToken: encryptToken('pod-token'), role: 'user', atprotoDid: `did:plc:${name}`,
  }).returning()
  userId = row!.id
  const token = await (await app.handle(new Request(`http://memory.test/token?id=${userId}`))).text()
  const feed = (source: string) => app.handle(new Request(`http://memory.test/at/feed?cursor=start&limit=5&mode=chronological&source=${source}`, { headers: { Authorization: `Bearer ${token}` } }))
  const open = await Promise.all(['all', 'atproto', 'activitypods'].map(feed))
  expect(open.map(({ status }) => status)).toEqual([200, 200, 200])
  const times = (list: string) => asked.filter(name => name === list).length
  expect([times('blocks'), times('mutes'), times('filters')]).toEqual([1, 1, 1])
  await feed('all')
  expect(times('blocks')).toBe(2)
}, 20_000)
