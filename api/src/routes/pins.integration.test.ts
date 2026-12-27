import { afterAll, beforeAll, expect, test } from 'bun:test'
import { Elysia } from 'elysia'
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { users } from '../db/schema'
import User from '../decorater/User'
import { getTokenObject } from '../services/jwt'
import { encryptToken } from '../services/TokenVault'
import postsRoutes from './posts'
import profilePlugin from './profile'
import setupPlugin from './setup'

const enabled = process.env.MEMORY_REPOST_DB_TEST === 'true'
const integration = test.skipIf(!enabled)
const name = `pins-${crypto.randomUUID().slice(0, 8)}`

// A stand-in Pod: the `featured` collection, its limit of two pins, and the featured hashtags.
let pinned: string[] | null = null
let featured: string[] = []
let refused = false
const outbox: any[] = []
const pod = enabled ? Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request) {
    const { pathname, origin } = new URL(request.url)
    if (pathname === `/${name}/featured`) return pinned ? Response.json({ type: 'OrderedCollection', orderedItems: pinned.map(id => ({ id, type: 'Note' })) }) : Response.json({}, { status: 404 })
    if (pathname === `/${name}/outbox`) {
      const activity = await request.json() as any
      outbox.push(activity)
      if (activity.type === 'Add') {
        if ((pinned ?? []).length >= 2) return Response.json({ type: 'PIN_LIMIT_REACHED' }, { status: 422 })
        pinned = [activity.object, ...pinned ?? []]
      } else pinned = (pinned ?? []).filter(uri => uri !== activity.object)
      return new Response(null, { status: 201 })
    }
    if (pathname === '/api/dashboard/hashtags/featured') {
      if (refused) return Response.json({ type: 'APP_CONSENT_REQUIRED' }, { status: 403 })
      if (request.method === 'PUT') featured = (await request.json() as any).data.hashtags
      return Response.json({ data: { canonicalAccountId: `${origin}/${name}`, hashtags: featured.map(tag => ({ tag: tag.toLowerCase(), name: tag })) } })
    }
    if (pathname.startsWith(`/${name}/data/`)) return Response.json({ id: request.url, type: 'Note', to: 'as:Public' })
    return Response.json({}, { status: 404 })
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
  .use(postsRoutes)
  .use(profilePlugin)

let userId = 0
let token = ''
const webId = () => `${pod!.url.origin}/${name}`
const post = (id: number) => `${webId()}/data/${id}`

beforeAll(async () => {
  if (!enabled) return
  const [row] = await db.insert(users).values({
    name, email: `${name}@example.com`, webId: webId(), providerEndpoint: pod!.url.origin,
    podToken: encryptToken('pod-token'), role: 'user',
  }).returning()
  userId = row!.id
  token = await (await app.handle(new Request(`http://memory.test/token?id=${userId}`))).text()
})
afterAll(async () => {
  pod?.stop(true)
  if (userId) await db.delete(users).where(eq(users.id, userId))
})

const send = async (method: string, path: string, body?: unknown) => {
  const response = await app.handle(new Request(`http://memory.test${path}`, {
    method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  }))
  const text = await response.text()
  let json: any = null
  try { json = JSON.parse(text) } catch { json = text }
  return { status: response.status, body: json }
}

integration('pinning tells the Pod once, and says when the limit is reached', async () => {
  expect((await send('POST', '/posts/pin', { uri: post(1), pinned: true })).body).toEqual({ pinned: [post(1)] })
  expect((await send('POST', '/posts/pin', { uri: post(1), pinned: true })).body).toEqual({ pinned: [post(1)] })
  expect(outbox).toHaveLength(1)
  expect((await send('POST', '/posts/pin', { uri: post(2), pinned: true })).body.pinned).toHaveLength(2)
  expect(await send('POST', '/posts/pin', { uri: post(3), pinned: true })).toMatchObject({ status: 422, body: expect.stringContaining('Unpin one first') })
  expect((await send('POST', '/posts/pin', { uri: post(1), pinned: false })).body).toEqual({ pinned: [post(2)] })
  expect(outbox.at(-1)).toMatchObject({ type: 'Remove', object: post(1), target: `${webId()}/featured` })
})

integration('only the account\'s own Pod posts can be pinned', async () => {
  const before = outbox.length
  expect((await send('POST', '/posts/pin', { uri: 'https://elsewhere.example/1', pinned: true })).status).toBe(403)
  expect((await send('POST', '/posts/pin', { uri: 'at://did:plc:other/app.bsky.feed.post/1', pinned: true })).status).toBe(403)
  expect(outbox).toHaveLength(before)
})

integration('featured hashtags are kept on the Pod, in order and as spelled', async () => {
  expect((await send('PUT', '/profile/featured-hashtags', { hashtags: ['StreetPhoto', 'film'] })).body).toEqual({ data: { hashtags: ['StreetPhoto', 'film'] } })
  expect((await send('GET', '/profile/featured-hashtags')).body.data.hashtags).toEqual(['StreetPhoto', 'film'])
  expect(await send('PUT', '/profile/featured-hashtags', { hashtags: ['two words'] })).toMatchObject({ status: 400 })
  refused = true
  expect(await send('GET', '/profile/featured-hashtags')).toMatchObject({ status: 403, body: { error: { code: 'HASHTAGS_ACCESS_REQUIRED' } } })
  refused = false
})
