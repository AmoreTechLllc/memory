import { afterAll, expect, test } from 'bun:test'
import { Elysia } from 'elysia'
import { eq, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { users } from '../db/schema'
import User from '../decorater/User'
import { getTokenObject } from '../services/jwt'
import { encryptToken } from '../services/TokenVault'
import atBridgePlugin from './atBridge'
import setupPlugin from './setup'

const integration = test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')
const name = `gone-${crypto.randomUUID().slice(0, 8)}`
const pod = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json({}, { status: 404 }) })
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
let server: ReturnType<typeof Bun.serve> | undefined
afterAll(async () => {
  await server?.stop(true)
  await pod.stop(true)
  if (userId) await db.delete(users).where(eq(users.id, userId))
})

integration('what a feed still looks up is ended when its reader leaves', async () => {
  const [row] = await db.insert(users).values({
    name, email: `${name}@example.com`, webId: `${pod.url.origin}/${name}`, providerEndpoint: pod.url.origin,
    podToken: encryptToken('pod-token'), role: 'user', atprotoDid: `did:plc:${name}`,
  }).returning()
  userId = row!.id
  server = Bun.serve({ port: 0, idleTimeout: 30, fetch: request => app.handle(request) })
  const headers = { Authorization: `Bearer ${await (await fetch(`${server.url}token?id=${userId}`)).text()}` }
  const feed = `${server.url}at/feed?cursor=start&limit=5&mode=chronological`
  const lookups = async () => Number((await db.execute(sql`SELECT COUNT(*) AS n FROM pg_stat_activity
    WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ~ '^\\s*WITH'`)).rows[0]!.n)
  const until = async (count: number) => {
    const end = Date.now() + 3_000
    while (await lookups() !== count && Date.now() < end) await Bun.sleep(20)
    return lookups()
  }

  let stays: Promise<Response> | undefined
  // Held up here, as by a slow plan or a busy database.
  await db.transaction(async (tx) => {
    await tx.execute(sql`LOCK TABLE at_posts IN ACCESS EXCLUSIVE MODE`)
    const leaving = new AbortController()
    const gone = fetch(feed, { headers, signal: leaving.signal }).then(() => 'answered', () => 'left')
    const staying = fetch(feed, { headers })
    expect(await until(2)).toBe(2)
    leaving.abort()
    expect(await gone).toBe('left')
    expect(await until(1)).toBe(1)
    stays = staying
  })
  expect((await stays!).status).toBe(200)
}, 20_000)
