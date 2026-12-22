import { afterAll, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import User from '../decorater/User'
import { changeSavedFeed, getSavedFeeds, ProviderAccountError } from '../services/ProviderAccount'
import savedFeedsPlugin from './savedFeeds'

const FEED = 'at://did:plc:abcdefghijklmnopqrstuvwx/app.bsky.feed.generator/cats'
let items = [{ id: '1', type: 'timeline', value: 'following', pinned: true }]
const seen: { method: string, auth: string | null, body: unknown }[] = []
let failStatus = 0
let failType = 'NO_ATPROTO_ACCOUNT'

const pod = Bun.serve({
  port: 0,
  async fetch(request): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname !== '/api/dashboard/feeds/saved') return new Response('not found', { status: 404 })
    const body = request.method === 'POST' ? await request.json() : null
    seen.push({ method: request.method, auth: request.headers.get('authorization'), body })
    if (failStatus) return Response.json({ type: failType }, { status: failStatus })
    if (request.method === 'POST') {
      const change = (body as any).data
      items = [...items.filter(item => item.value !== change.value), ...(change.remove ? [] : [{ id: '2', type: change.type, value: change.value, pinned: change.pinned }])]
    }
    return Response.json({ data: { items: [...items, { junk: true }] } })
  },
})

afterAll(() => pod.stop(true))

const user = () => {
  const u = new User(undefined, 'pod-token')
  u.endpoint = pod.url.origin
  return u
}

test('the saved feeds routes are part of the signed-in API and need an account', async () => {
  const source = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
  const chain = source.slice(source.indexOf('const protectedRoutes'), source.indexOf('const apiRoutes'))
  expect(chain).toContain('.use(savedFeedsPlugin)')
  for (const method of ['GET', 'POST']) {
    const response = await savedFeedsPlugin.handle(new Request('http://localhost/feeds/saved', {
      method,
      headers: { 'content-type': 'application/json' },
      body: method === 'POST' ? JSON.stringify({ type: 'feed', value: FEED, pinned: true }) : undefined,
    }))
    expect(response.status).toBe(401)
  }
})

test('pins go to the account\'s own provider with its own session', async () => {
  failStatus = 0
  expect(await getSavedFeeds(user())).toEqual([{ id: '1', type: 'timeline', value: 'following', pinned: true }])
  const after = await changeSavedFeed(user(), { type: 'feed', value: FEED, pinned: true })
  expect(after.map(item => [item.value, item.pinned])).toEqual([['following', true], [FEED, true]])
  expect(seen.at(-1)).toEqual({ method: 'POST', auth: 'Bearer pod-token', body: { data: { type: 'feed', value: FEED, pinned: true } } })
  const removed = await changeSavedFeed(user(), { type: 'feed', value: FEED, remove: true })
  expect(removed.map(item => item.value)).toEqual(['following'])
})

test('the provider\'s answers an app can act on are passed on', async () => {
  failStatus = 409
  const error = await changeSavedFeed(user(), { type: 'feed', value: FEED, pinned: true }).catch(e => e)
  expect(error).toBeInstanceOf(ProviderAccountError)
  expect(error.status).toBe(409)
  failStatus = 0
})

test('a missing Pin feeds approval is a 403 the app can explain, not an ended session', async () => {
  failStatus = 403
  failType = 'APP_CONSENT_REQUIRED'
  const refused = await getSavedFeeds(user()).catch(e => e)
  expect(refused).toMatchObject({ status: 403, type: 'APP_CONSENT_REQUIRED' })
  // Any other refusal is still read as the session having ended.
  failType = 'Forbidden'
  expect(await getSavedFeeds(user()).catch(e => e)).toMatchObject({ status: 401, type: 'POD_SESSION_EXPIRED' })
  failStatus = 0
  failType = 'NO_ATPROTO_ACCOUNT'
})
