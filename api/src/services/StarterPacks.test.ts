import { afterAll, expect, test } from 'bun:test'
import User from '../decorater/User'
import { addMembers, packPeople, removeMembers, StarterPacksError, toPackPerson, updatePack, viewPack } from './StarterPacks'

const calls: { method: string, path: string, query: string, auth: string | null, body: unknown }[] = []

// A stand-in Pod provider: its starter packs API.
const pod = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request) {
    const url = new URL(request.url)
    const body = request.method === 'GET' ? null : await request.json().catch(() => null)
    calls.push({ method: request.method, path: url.pathname, query: url.search, auth: request.headers.get('authorization'), body })
    const json = (value: unknown, status = 200) => Response.json(value, { status })
    if (url.pathname === '/api/dashboard/starter-packs/view') {
      const uri = url.searchParams.get('uri')
      if (uri === 'https://gone.example/c/1') return json({ type: 'NOT_FOUND', code: 404 }, 404)
      if (uri === 'https://slow.example/c/1') return json({ type: 'STARTER_PACK_BLOCK_CHECK', code: 503 }, 503)
      if (uri === 'https://many.example/c/1') {
        return json({ type: 'RATE_LIMITED', code: 429, data: { retryAt: new Date(Date.now() + 30_000).toISOString() } }, 429)
      }
      if (uri === 'https://odd.example/c/1') return json({ type: 'whatever<script>', code: 418 }, 418)
      return json({ data: { uri, members: [{ id: 'did:plc:abcdefghijklmnopqrstuvwx' }] } })
    }
    if (url.pathname.startsWith('/api/dashboard/starter-packs/p1')) {
      if (request.headers.get('authorization') !== 'Bearer pod-token') return json({ type: 'UNAUTHORIZED' }, 401)
      if ((body as any)?.name === '') return json({ type: 'VALIDATION_ERROR', code: 400, data: { field: 'name' } }, 400)
      return json({ data: { ok: true } })
    }
    return json({ type: 'NOT_FOUND' }, 404)
  },
})

const sidecarCalls: { auth: string | null, body: any }[] = []
let sidecarDown = false
const sidecar = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request) {
    const body = await request.json().catch(() => null) as any
    sidecarCalls.push({ auth: request.headers.get('authorization'), body })
    if (sidecarDown) return Response.json({}, { status: 503 })
    return Response.json({ profiles: [
      { ok: true, profile: { protocol: 'at', id: 'did:plc:abcdefghijklmnopqrstuvwx', handle: 'ada.bsky.social', displayName: 'Ada', avatarUrl: 'https://cdn.bsky.app/a.jpg', summary: 'Birds' } },
      { ok: true, profile: { protocol: 'ap', id: 'https://not.asked/users/x', handle: '@x@not.asked' } },
      { ok: true, profile: { protocol: 'ap', id: 'https://m.example/users/b', avatarUrl: 'javascript:alert(1)' } },
      { ok: false, id: 'https://m.example/users/gone', reason: 'gone' },
    ] })
  },
})
process.env.FEDIFY_SIDECAR_URL = sidecar.url.origin
process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN = 'sidecar-token'

afterAll(() => {
  pod.stop(true)
  sidecar.stop(true)
})

const user = () => {
  const u = new User(undefined, 'pod-token')
  u.endpoint = pod.url.origin
  return u
}

const failure = async (promise: Promise<unknown>) => {
  try {
    await promise
  } catch (error) {
    return error as StarterPacksError
  }
  throw new Error('expected a failure')
}

test('a pack view asks the account\'s own provider with its own session', async () => {
  const answer = await viewPack(user(), 'at://did:plc:abcdefghijklmnopqrstuvwx/app.bsky.graph.starterpack/3k')
  expect(answer).toEqual({ data: { uri: 'at://did:plc:abcdefghijklmnopqrstuvwx/app.bsky.graph.starterpack/3k', members: [{ id: 'did:plc:abcdefghijklmnopqrstuvwx' }] } })
  expect(calls.at(-1)).toMatchObject({ method: 'GET', path: '/api/dashboard/starter-packs/view', auth: 'Bearer pod-token' })
})

test('the provider\'s answers are passed on by status and type; anything else is the provider being unavailable', async () => {
  expect(await failure(viewPack(user(), 'https://gone.example/c/1'))).toMatchObject({ status: 404, type: 'NOT_FOUND' })
  expect(await failure(viewPack(user(), 'https://slow.example/c/1'))).toMatchObject({ status: 503, type: 'STARTER_PACK_BLOCK_CHECK' })
  const limited = await failure(viewPack(user(), 'https://many.example/c/1'))
  expect(limited).toMatchObject({ status: 429, type: 'RATE_LIMITED' })
  expect(limited.retryAfterSec).toBeGreaterThan(0)
  expect(await failure(viewPack(user(), 'https://odd.example/c/1'))).toMatchObject({ status: 502, type: 'PROVIDER_UNAVAILABLE' })
  const expired = user()
  expired.token = 'old'
  expect(await failure(updatePack(expired, 'p1', { name: 'X' }))).toMatchObject({ status: 401, type: 'POD_SESSION_EXPIRED' })
  expect(await failure(updatePack(user(), 'p1', { name: '' }))).toMatchObject({ status: 400, field: 'name' })
})

test('pack ids are path segments only, and member changes send the list asked for', async () => {
  expect(await failure(updatePack(user(), '../alice', { name: 'X' }))).toMatchObject({ status: 404 })
  await addMembers(user(), 'p1', ['https://m.example/users/b'])
  expect(calls.at(-1)).toMatchObject({ method: 'POST', path: '/api/dashboard/starter-packs/p1/members', body: { actorUris: ['https://m.example/users/b'] } })
  await removeMembers(user(), 'p1', ['did:plc:abcdefghijklmnopqrstuvwx'])
  expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/api/dashboard/starter-packs/p1/members' })
})

test('people come from the sidecar, checked again: only ids asked for, only https images', async () => {
  const people = await packPeople(['did:plc:abcdefghijklmnopqrstuvwx', 'https://m.example/users/b', 'https://m.example/users/gone'])
  expect(people).toEqual([
    { protocol: 'at', id: 'did:plc:abcdefghijklmnopqrstuvwx', handle: 'ada.bsky.social', displayName: 'Ada', avatarUrl: 'https://cdn.bsky.app/a.jpg', summary: 'Birds' },
    { protocol: 'ap', id: 'https://m.example/users/b', handle: null, displayName: null, avatarUrl: null, summary: null },
  ])
  expect(sidecarCalls.at(-1)).toEqual({ auth: 'Bearer sidecar-token', body: { accounts: ['did:plc:abcdefghijklmnopqrstuvwx', 'https://m.example/users/b', 'https://m.example/users/gone'] } })
  expect(toPackPerson({ ok: true, profile: { protocol: 'xx', id: 'a' } }, new Set(['a']))).toBeNull()
  sidecarDown = true
  await expect(packPeople(['did:plc:abcdefghijklmnopqrstuvwx'])).rejects.toThrow('The sidecar did not answer')
  sidecarDown = false
})
