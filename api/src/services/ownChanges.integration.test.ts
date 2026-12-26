import { afterAll, expect, test } from 'bun:test'
import { stream } from '@durable-streams/client'
import { Elysia } from 'elysia'
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { bookmarks, users } from '../db/schema'
import User from '../decorater/User'
import bookmarksPlugin from '../routes/bookmarks'
import setupPlugin from '../routes/setup'
import streamsPlugin from '../routes/streams'
import { getTokenObject } from './jwt'
import { expectOwnChange, handleNotingOwnChange } from './ownChanges'
import { signInFromHeaders } from './session'
import { encryptToken } from './TokenVault'

// Needs the database and a Durable Streams server (streams/ in this repository); see newPostsStream.test.ts.
const integration = test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true' || !process.env.DURABLE_STREAMS_TEST_URL)
const name = `own-changes-${crypto.randomUUID().slice(0, 8)}`

// Nested, as src/index.ts has them.
const routes = new Elysia({ aot: false })
  .use(setupPlugin)
  .onBeforeHandle(async (context: any) => {
    await signInFromHeaders(context.headers, context.jwt, context.user)
    expectOwnChange(context)
  })
  .use(bookmarksPlugin)
  .use(streamsPlugin)
const app = new Elysia({ aot: false })
  .use(setupPlugin)
  .get('/token', ({ jwt, query }: any) => {
    const user = new User()
    user.userId = Number(query.id)
    user.userName = name
    user.webId = `http://127.0.0.1:9/${name}`
    return jwt.sign(getTokenObject(user))
  })
  .use(new Elysia({ aot: false, prefix: '/v1' }).use(routes))

let userId = 0
let server: ReturnType<typeof Bun.serve> | undefined
const abort = new AbortController()
afterAll(async () => {
  abort.abort()
  await server?.stop(true)
  delete process.env.DURABLE_STREAMS_URL
  delete process.env.DURABLE_STREAMS_TOKEN
  if (!userId) return
  await db.delete(bookmarks).where(eq(bookmarks.userId, userId))
  await db.delete(users).where(eq(users.id, userId))
})

integration('a bookmark made on one device is heard on the account\'s other one; a refused one is not', async () => {
  process.env.DURABLE_STREAMS_URL = `${process.env.DURABLE_STREAMS_TEST_URL}/${name}`
  process.env.DURABLE_STREAMS_TOKEN = process.env.DURABLE_STREAMS_TEST_TOKEN
  const [row] = await db.insert(users).values({
    name, email: `${name}@example.com`, webId: `http://127.0.0.1:9/${name}`, providerEndpoint: 'http://127.0.0.1:9',
    podToken: encryptToken('pod-token'), role: 'user',
  }).returning()
  userId = row!.id
  server = Bun.serve({ port: 0, idleTimeout: 30, fetch: request => handleNotingOwnChange(request, asked => app.handle(asked)) })
  const token = await (await fetch(`${server.url}token?id=${userId}`)).text()
  const headers = { Authorization: `Bearer ${token}` }
  const heard: unknown[] = []
  const reading = await stream({ url: `${server.url}v1/streams/account`, headers, offset: 'now', live: 'sse', json: true, signal: abort.signal, warnOnHttp: false })
  reading.subscribeJson(async (batch) => { heard.push(...batch.items) })
  await Bun.sleep(300)

  const save = (body: unknown, as: Record<string, string> = headers) => fetch(`${server!.url}v1/bookmarks`, { method: 'POST', headers: { ...as, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  expect((await save({ source: 'atproto' })).status).toBe(400)
  expect((await save({ source: 'atproto', atUri: 'at://did:plc:ada/app.bsky.feed.post/1' }, {})).status).toBe(401)
  await Bun.sleep(300)
  expect(heard).toEqual([])
  expect((await save({ source: 'atproto', atUri: 'at://did:plc:ada/app.bsky.feed.post/1' })).status).toBe(200)
  for (const started = Date.now(); !heard.length && Date.now() - started < 5_000;) await Bun.sleep(50)
  expect(heard).toEqual([{ changed: 'bookmarks' }])
}, 20_000)
