import { afterAll, expect, test } from 'bun:test'
import { Elysia } from 'elysia'
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { users } from '../db/schema'
import User from '../decorater/User'
import { getTokenObject } from '../services/jwt'
import adminPlugin from './admin'
import setupPlugin from './setup'

const enabled = process.env.MEMORY_REPOST_DB_TEST === 'true'
const integration = test.skipIf(!enabled)
const run = crypto.randomUUID().slice(0, 8)

const app = new Elysia({ aot: false })
  .use(setupPlugin)
  .get('/token', ({ jwt, query }: any) => {
    const user = new User()
    user.userId = Number(query.id)
    user.userName = `admin-${run}`
    user.webId = `https://pod.example/admin-${run}`
    return jwt.sign(getTokenObject(user))
  })
  .use(adminPlugin)

afterAll(async () => {
  if (enabled) await db.delete(users).where(eq(users.name, `admin-${run}`))
})

integration('the overview answers admins with real counts and refuses everyone else', async () => {
  const [row] = await db.insert(users).values({
    name: `admin-${run}`, email: `admin-${run}@example.com`, webId: `https://pod.example/admin-${run}`,
    providerEndpoint: 'https://pod.example', role: 'admin',
  }).returning()
  const token = await (await app.handle(new Request(`http://localhost/token?id=${row.id}`))).text()
  const overview = () => app.handle(new Request('http://localhost/admin/overview', { headers: { authorization: `Bearer ${token}` } }))

  const response = await overview()
  expect(response.status).toBe(200)
  const body = await response.json() as any
  expect(body.accounts.total).toBeGreaterThanOrEqual(1)
  // Both protocols are reported the same way, side by side.
  expect(Object.keys(body.activitypub).sort()).toEqual(['actors', 'posts'])
  expect(Object.keys(body.atproto).sort()).toEqual(['identities', 'posts', 'records'])
  expect(['ok', 'degraded', 'unreachable', 'not_configured']).toContain(body.sidecar.status)

  // A demotion applies to the very next request, with the same session.
  await db.update(users).set({ role: 'user' }).where(eq(users.id, row.id))
  expect((await overview()).status).toBe(403)

  expect((await app.handle(new Request('http://localhost/admin/overview'))).status).toBe(401)
})
