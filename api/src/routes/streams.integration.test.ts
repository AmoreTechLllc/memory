import { afterAll, expect, test } from 'bun:test'
import { stream } from '@durable-streams/client'
import { Elysia } from 'elysia'
import { eq, inArray } from 'drizzle-orm'
import { db } from '../db/client'
import { users } from '../db/schema'
import { apRemotePosts, atRecords } from '../db/atBridgeSchema'
import User from '../decorater/User'
import { ingestApRemoteActivities } from '../services/ApRemoteIngestionService'
import { getTokenObject } from '../services/jwt'
import { encryptToken } from '../services/TokenVault'
import setupPlugin from './setup'
import streamsPlugin from './streams'

// Needs the database and a Durable Streams server (streams/ in this repository); see newPostsStream.test.ts.
const integration = test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true' || !process.env.DURABLE_STREAMS_TEST_URL)
const name = `streams-${crypto.randomUUID().slice(0, 8)}`
const did = `did:plc:${name.slice(8)}viewer`
const ada = `https://a.example/${name}/ada`
const uri = (id: string) => `https://a.example/${name}/${id}`
const follow = `at://${did}/canonical.follow/1`

const app = new Elysia({ aot: false })
  .use(setupPlugin)
  .get('/token', ({ jwt, query }: any) => {
    const user = new User()
    user.userId = Number(query.id)
    user.userName = name
    return jwt.sign(getTokenObject(user))
  })
  .use(streamsPlugin)

let userId = 0
let server: ReturnType<typeof Bun.serve> | undefined
const abort = new AbortController()
afterAll(async () => {
  abort.abort()
  await server?.stop(true)
  delete process.env.DURABLE_STREAMS_URL
  delete process.env.DURABLE_STREAMS_TOKEN
  if (!userId) return
  await db.delete(apRemotePosts).where(inArray(apRemotePosts.objectUri, ['tagged', 'reply', 'private'].map(uri)))
  await db.delete(atRecords).where(eq(atRecords.atUri, follow))
  await db.delete(users).where(eq(users.id, userId))
})

const note = (id: string, extra: Record<string, unknown> = {}) => ({
  type: 'Create', id: `${uri(id)}/activity`, actor: ada, to: ['https://www.w3.org/ns/activitystreams#Public'],
  object: {
    type: 'Note', id: uri(id), attributedTo: ada, content: '<p>Hello</p>', published: new Date().toISOString(),
    to: ['https://www.w3.org/ns/activitystreams#Public'], ...extra,
  },
})

integration('a stored post reaches the timelines it belongs to, and says nothing about itself', async () => {
  process.env.DURABLE_STREAMS_URL = `${process.env.DURABLE_STREAMS_TEST_URL}/${name}`
  process.env.DURABLE_STREAMS_TOKEN = process.env.DURABLE_STREAMS_TEST_TOKEN
  const [row] = await db.insert(users).values({
    name, email: `${name}@example.com`, webId: `http://127.0.0.1:9/${name}`, providerEndpoint: 'http://127.0.0.1:9',
    podToken: encryptToken('pod-token'), role: 'user', atprotoDid: did,
  }).returning()
  userId = row!.id
  // A Bluesky follow record can only name a DID; a follow of a fediverse account is stored as canonical.follow.
  await db.insert(atRecords).values({
    authorDid: did, collection: 'canonical.follow', rkey: '1', atUri: follow, operation: 'create', isActive: true,
    record: { subject: ada }, createdAt: new Date(), ingestedAt: new Date(), sourceRelay: 'test',
  })
  server = Bun.serve({ port: 0, idleTimeout: 30, fetch: request => app.handle(request) })
  const url = `${server.url}streams/new-posts`
  const token = await (await fetch(`${server.url}token?id=${userId}`)).text()
  const headers = { Authorization: `Bearer ${token}` }

  expect((await fetch(`${url}?feed=following&offset=now`)).status).toBe(401)
  expect((await fetch(`${url}?offset=now`, { headers })).status).toBe(400)
  expect((await fetch(`${url}?feed=following&hashtag=tides&offset=now`, { headers })).status).toBe(400)
  const gone = await fetch(`${url}?feed=following&offset=2020010100_-1`, { headers })
  expect([gone.status, (await gone.json() as any).error.code]).toEqual([410, 'STREAM_OFFSET_GONE'])
  const head = await fetch(`${url}`, { method: 'HEAD', headers })
  expect(head.headers.get('stream-next-offset')).toBeTruthy()
  // A browser app has to be let see the protocol's headers.
  const answer = await fetch(`${url}?feed=following&offset=now`, { headers: { ...headers, Origin: 'https://paper.example' } })
  expect(answer.headers.get('access-control-allow-origin')).toBeTruthy()
  expect(answer.headers.get('access-control-expose-headers')).toContain('Stream-Next-Offset')

  const heard = async (params: Record<string, string>) => {
    const news: unknown[] = []
    const reading = await stream({ url, params, headers, offset: 'now', live: 'sse', json: true, signal: abort.signal, warnOnHttp: false })
    reading.subscribeJson(async batch => { news.push(...batch.items) })
    return news
  }
  const following = await heard({ feed: 'following' })
  const bluesky = await heard({ feed: 'bluesky' })
  const tag = await heard({ hashtag: 'Tides' })
  const thread = await heard({ threadUri: uri('tagged') })
  await Bun.sleep(300)

  await ingestApRemoteActivities(note('tagged', { tag: [{ type: 'Hashtag', name: '#tides' }] }))
  // Seen before, so not news.
  await ingestApRemoteActivities(note('tagged'))
  await ingestApRemoteActivities(note('private', { to: ['https://a.example/followers'] }))
  await ingestApRemoteActivities(note('reply', { inReplyTo: uri('tagged') }))
  for (const started = Date.now(); following.length < 2 && Date.now() - started < 5_000;) await Bun.sleep(50)
  await Bun.sleep(700)
  expect(following).toEqual([{ new: true }, { new: true }])
  expect(tag).toEqual([{ new: true }])
  expect(thread).toHaveLength(2)
  expect(bluesky).toHaveLength(0)
}, 20_000)
