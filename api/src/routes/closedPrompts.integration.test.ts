import { afterAll, expect, test } from 'bun:test'
import { Elysia } from 'elysia'
import { eq, inArray } from 'drizzle-orm'
import { db } from '../db/client'
import { closedPrompts, users } from '../db/schema'
import User from '../decorater/User'
import { getTokenObject } from '../services/jwt'
import closedPromptsPlugin from './closedPrompts'
import setupPlugin from './setup'

const enabled = process.env.MEMORY_REPOST_DB_TEST === 'true'
const integration = test.skipIf(!enabled)
const run = crypto.randomUUID().slice(0, 8)
const names = [`closes-${run}`, `other-${run}`]

const app = new Elysia({ aot: false })
  .use(setupPlugin)
  .get('/token', ({ jwt, query }: any) => {
    const user = new User()
    user.userId = Number(query.id)
    user.userName = query.name
    user.endpoint = 'https://pod.example'
    return jwt.sign(getTokenObject(user))
  })
  .use(closedPromptsPlugin)

afterAll(async () => {
  if (enabled) await db.delete(users).where(inArray(users.name, names))
})

async function account(name: string) {
  const [row] = await db.insert(users).values({ name, email: `${name}@example.com`, webId: `https://pod.example/${name}`, providerEndpoint: 'https://pod.example' }).returning()
  const token = () => app.handle(new Request(`http://localhost/token?id=${row.id}&name=${name}`)).then(answer => answer.text())
  return { id: row.id, token }
}

const request = (method: string, path: string, token?: string) => app.handle(new Request(`http://localhost${path}`, {
  method, headers: token ? { authorization: `Bearer ${token}` } : {},
}))
const closed = async (token: string) => (await (await request('GET', '/prompts/closed', token)).json() as any).data.closed

integration('a closed prompt stays closed for the account, on every sign-in, and for nobody else', async () => {
  const me = await account(names[0])
  const other = await account(names[1])
  const phone = await me.token()

  expect((await request('GET', '/prompts/closed')).status).toBe(401)
  expect((await request('PUT', '/prompts/closed/presence')).status).toBe(401)
  expect(await closed(phone)).toEqual([])

  expect(await (await request('PUT', '/prompts/closed/presence', phone)).json()).toEqual({ data: { closed: ['presence'] } })
  expect((await request('PUT', '/prompts/closed/presence', phone)).status).toBe(200)
  expect(await closed(await me.token())).toEqual(['presence'])
  expect(await closed(await other.token())).toEqual([])

  expect((await request('PUT', '/prompts/closed/anything', phone)).status).toBeGreaterThanOrEqual(400)
  expect(await closed(phone)).toEqual(['presence'])

  // The account's own rows go with it.
  await db.delete(users).where(eq(users.id, me.id))
  expect(await db.select().from(closedPrompts).where(eq(closedPrompts.userId, me.id))).toEqual([])
})
