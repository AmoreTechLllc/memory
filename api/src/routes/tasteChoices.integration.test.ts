import { afterAll, beforeEach, expect, spyOn, test } from 'bun:test'
import { Elysia } from 'elysia'
import { eq, inArray } from 'drizzle-orm'
import { readFileSync } from 'node:fs'
import { db } from '../db/client'
import { users } from '../db/schema'
import { apRemotePosts } from '../db/atBridgeSchema'
import User from '../decorater/User'
import { ingestApRemoteActivities } from '../services/ApRemoteIngestionService'
import { getTokenObject } from '../services/jwt'
import { encryptToken } from '../services/TokenVault'
import setupPlugin from './setup'
import tasteChoicesPlugin from './tasteChoices'

const enabled = process.env.MEMORY_REPOST_DB_TEST === 'true'
const integration = test.skipIf(!enabled)
const run = crypto.randomUUID().slice(0, 8)
const name = `taste-${run}`
const here = `https://a.example/${run}/here`
const gone = `https://a.example/${run}/gone`
const bluesky = `at://did:plc:${run}cat/app.bsky.feed.post/1`

type Choice = { post: string, event: string, reason: string | null, at: string }
let kept: Choice[] = []
let answer: { status: number, type: string } | null = null
let owner = name
const calls: { method: string, auth: string | null, data: any }[] = []
// A stand-in Pod: its choices, and nothing hidden.
const pod = enabled ? Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request) {
    const { pathname, origin } = new URL(request.url)
    if (pathname.startsWith('/api/dashboard/apps/moderation/')) return Response.json({ data: [] })
    if (pathname !== '/api/dashboard/feeds/choices') return Response.json({}, { status: 404 })
    const data = request.method === 'GET' ? null : (await request.json() as any).data
    calls.push({ method: request.method, auth: request.headers.get('authorization'), data })
    if (answer) return Response.json({ type: answer.type }, { status: answer.status })
    if (request.method === 'POST') kept = [{ ...data, at: new Date().toISOString() }, ...kept.filter(({ post }) => post !== data.post)]
    if (request.method === 'DELETE') kept = data.all ? [] : kept.filter(({ post }) => post !== data.post)
    return Response.json({ data: { canonicalAccountId: `${origin}/${owner}`, version: 'v1', max: 500, days: 90, choices: [...kept, { junk: true }] } })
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
  .use(tasteChoicesPlugin)

let token = ''
let userId = 0
async function signIn() {
  if (token) return
  const [row] = await db.insert(users).values({
    name, email: `${name}@example.test`, password: '', webId: `${pod!.url.origin}/${name}`, providerEndpoint: pod!.url.origin, podToken: encryptToken('pod-token'),
  } as any).returning({ id: users.id })
  userId = row!.id
  token = await (await app.handle(new Request(`http://localhost/token?id=${userId}`))).text()
}
async function ask(method: string, body?: unknown, query = '') {
  await signIn()
  const response = await app.handle(new Request(`http://localhost/feeds/choices${query}`, {
    method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined,
  }))
  return { status: response.status, body: await response.json() as any }
}

beforeEach(() => { kept = []; answer = null; owner = name; calls.length = 0 })
afterAll(async () => {
  pod?.stop(true)
  if (!enabled) return
  await db.delete(apRemotePosts).where(inArray(apRemotePosts.objectUri, [here]))
  if (userId) await db.delete(users).where(eq(users.id, userId))
})

test('the routes are part of the signed-in API and need an account', async () => {
  const source = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
  expect(source.slice(source.indexOf('const protectedRoutes'), source.indexOf('const apiRoutes'))).toContain('.use(tasteChoicesPlugin)')
  for (const [method, body] of [['GET'], ['POST', { post: here, event: 'more' }], ['DELETE', { all: true }]] as const) {
    const response = await tasteChoicesPlugin.handle(new Request('http://localhost/feeds/choices', {
      method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body),
    }))
    expect(response.status).toBe(401)
  }
})

integration('choices are kept on the Pod with the account\'s own session, and can be taken back', async () => {
  expect(await ask('POST', { post: bluesky, event: 'more' })).toEqual({ status: 200, body: { data: { total: 1 } } })
  expect(await ask('POST', { post: here, event: 'less', reason: 'topic' })).toEqual({ status: 200, body: { data: { total: 2 } } })
  expect(calls.map(({ data, auth }) => [auth, data])).toEqual([
    ['Bearer pod-token', { post: bluesky, event: 'more', reason: null }],
    ['Bearer pod-token', { post: here, event: 'less', reason: 'topic' }],
  ])
  expect((await ask('DELETE', { post: bluesky })).body).toEqual({ data: { total: 1 } })
  expect((await ask('DELETE', { all: true })).body).toEqual({ data: { total: 0 } })
  expect(kept).toEqual([])
})

integration('the list shows each choice, with its post where there still is one', async () => {
  await ingestApRemoteActivities([{
    type: 'Create', id: `${here}/activity`, actor: `https://a.example/${run}/ada`, to: ['https://www.w3.org/ns/activitystreams#Public'],
    object: { type: 'Note', id: here, attributedTo: `https://a.example/${run}/ada`, content: '<p>On bicycles</p>', to: ['https://www.w3.org/ns/activitystreams#Public'], published: new Date().toISOString() },
  }] as any)
  kept = [gone, here].map(post => ({ post, event: 'less', reason: null, at: new Date().toISOString() }))
  const { status, body } = await ask('GET')
  expect(status).toBe(200)
  expect(body.data.choices.map(({ post }: Choice) => post)).toEqual([gone, here])
  expect(JSON.stringify(body.data.posts)).toContain('On bicycles')
  expect(body.data.posts).toHaveLength(1)
  expect(body.data).toMatchObject({ total: 2, max: 500, days: 90, nextOffset: null })
})

integration('the list comes in pages', async () => {
  kept = Array.from({ length: 35 }, (_, n) => ({ post: `${gone}/${n}`, event: 'more', reason: null, at: new Date().toISOString() }))
  const first = (await ask('GET')).body.data
  expect([first.choices.length, first.nextOffset, first.total]).toEqual([30, 30, 35])
  const second = (await ask('GET', undefined, '?offset=30')).body.data
  expect([second.choices.length, second.nextOffset]).toEqual([5, null])
})

integration('what is not a choice never reaches the Pod', async () => {
  for (const body of [
    { post: 'javascript:alert(1)', event: 'more' }, { post: here, event: 'maybe' }, { post: here, event: 'less', reason: 'mood' },
    { post: 'at://did:plc:cat/app.bsky.feed.generator/cats', event: 'more' },
  ]) expect((await ask('POST', body)).status).toBeGreaterThanOrEqual(400)
  expect((await ask('DELETE', {})).status).toBe(400)
  expect(calls).toEqual([])
})

integration('the Pod\'s refusals are told apart, and no log names a post', async () => {
  const log = spyOn(console, 'error').mockImplementation(() => undefined)
  for (const [status, type, seen, code] of [
    [403, 'APP_CONSENT_REQUIRED', 403, 'CHOICES_ACCESS_REQUIRED'], [503, 'TASTE_CHOICES_UNREADABLE', 503, 'TRY_AGAIN'], [404, 'NOT_FOUND', 502, 'PROVIDER_UNAVAILABLE'],
  ] as const) {
    answer = { status, type }
    const { status: got, body } = await ask('POST', { post: here, event: 'less' })
    expect([got, body.error.code]).toEqual([seen, code])
  }
  answer = null
  // A list that is someone else's is refused.
  owner = 'somebody-else'
  expect((await ask('GET')).status).toBe(502)
  expect(JSON.stringify(log.mock.calls)).not.toContain(run)
  log.mockRestore()
})

// Last: it uses up what the account may do in a minute.
integration('one account can\'t flood the Pod, by saving, taking back or listing', async () => {
  const until429 = async (method: string, body?: unknown) => {
    for (let n = 0; n < 61; n += 1) {
      const { status, body: said } = await ask(method, body)
      if (status === 429) return said.error.code
    }
    return null
  }
  expect(await until429('DELETE', { post: gone })).toBe('RATE_LIMITED')
  expect((await ask('POST', { post: here, event: 'more' })).status).toBe(429)
  expect(await until429('GET')).toBe('RATE_LIMITED')
  const before = calls.length
  await ask('DELETE', { all: true })
  expect(calls).toHaveLength(before)
})

integration('what For You is ordered by has the choices whose posts are there, without asking anyone who made them', async () => {
  kept = [{ post: gone, event: 'less', reason: null, at: new Date().toISOString() }, { post: here, event: 'more', reason: 'topic', at: new Date().toISOString() }]
  const { status, body } = await ask('GET', undefined, '/taste')
  expect(status).toBe(200)
  expect(body.data).toMatchObject({ days: 90, interests: [], choices: [{ post: here, event: 'more', reason: 'topic', author: `https://a.example/${run}/ada`, about: [] }] })
  // No sidecar here: what it would say is missing, and the rest is answered.
  expect(body.data).toMatchObject({ complete: false, choices: [{ numbers: null }] })
})

integration('what posts on screen are about is told without a word of the choices, and only for public ones that are there', async () => {
  const before = calls.length
  const { status, body } = await ask('POST', { posts: [here, here, gone] }, '/../taste')
  expect(status).toBe(200)
  // No sidecar here, so their meaning stays unknown.
  expect(body.data).toEqual({ complete: false, posts: [{ post: here, numbers: null, about: [] }] })
  expect(calls).toHaveLength(before)
  const none = await ask('POST', { posts: [] }, '/../taste')
  expect([400, 422]).toContain(none.status)
})
