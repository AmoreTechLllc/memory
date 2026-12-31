import { afterAll, beforeEach, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import reportsPlugin, { listReports, sendReport } from './reports'

const BOB = 'https://mastodon.example/users/bob'
const report = {
  id: '01j', category: 'spam', comment: null, status: 'open', createdAt: '2026-12-31T00:00:00.000Z', closedAt: null,
  subject: { kind: 'post', uri: `${BOB}/1`, account: { uri: BOB, did: null, handle: null } },
  to: [{ kind: 'moderators' }, { kind: 'server', host: 'mastodon.example', state: 'sending' }],
}
const seen: { method: string; path: string; auth: string | null; body: any }[] = []
let answer: { status: number; body: unknown }
const pod = Bun.serve({
  port: 0,
  async fetch(request): Promise<Response> {
    const url = new URL(request.url)
    seen.push({ method: request.method, path: url.pathname + url.search, auth: request.headers.get('authorization'), body: request.method === 'POST' ? await request.json() : null })
    return Response.json(answer.body, { status: answer.status })
  },
})
afterAll(() => pod.stop(true))
beforeEach(() => { seen.length = 0; answer = { status: 200, body: { data: report, duplicate: false } } })

const user = { endpoint: `${pod.url.origin}/`, token: 'pod-token' }
const send = async (body: object, who: object = user) => {
  const set: any = {}
  const result: any = await sendReport({ user: who, body, set, headers: {} })
  return { status: set.status ?? 200, result }
}
const post = { kind: 'post', uri: `${BOB}/1`, account: BOB, category: 'spam' }

test('the report routes are part of the signed-in API and need an account', async () => {
  const source = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
  expect(source.slice(source.indexOf('const protectedRoutes'), source.indexOf('const apiRoutes'))).toContain('.use(reportsPlugin)')
  expect((await reportsPlugin.handle(new Request('http://localhost/reports'))).status).toBe(401)
  expect((await reportsPlugin.handle(new Request('http://localhost/reports', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(post) }))).status).toBe(401)
  expect(seen).toEqual([])
})

test('a report goes to the Pod with the owner\'s token, and says where it went', async () => {
  const { status, result } = await send({ ...post, comment: '  Look  ' })
  expect(status).toBe(200)
  expect(seen).toEqual([{
    method: 'POST', path: '/api/dashboard/apps/moderation/reports', auth: 'Bearer pod-token',
    body: { data: { subject: { kind: 'post', uri: `${BOB}/1`, account: BOB }, category: 'spam', comment: 'Look', forward: true, clientContext: { app: 'paper', surface: 'post' } } },
  }])
  expect(result.data).toMatchObject({ id: '01j', to: [{ kind: 'moderators' }, { kind: 'server', host: 'mastodon.example', state: 'sending' }] })
})

test('one kept here says so to the Pod', async () => {
  await send({ kind: 'account', uri: BOB, category: 'hate', forward: false })
  expect(seen[0]!.body.data).toMatchObject({ subject: { kind: 'account', uri: BOB }, forward: false })
})

test('a whole server is reported by an address on it', async () => {
  answer.body = { data: { ...report, subject: { kind: 'server', uri: null, host: 'mastodon.example', account: {} }, to: [{ kind: 'moderators' }] } }
  const { result } = await send({ kind: 'server', uri: 'https://mastodon.example', category: 'hate' })
  expect(seen[0]!.body.data.subject).toEqual({ kind: 'server', uri: 'https://mastodon.example' })
  expect(result.data.subject).toEqual({ kind: 'server', uri: null, host: 'mastodon.example', account: { uri: null, name: null, handle: null, avatar: null } })
})

test.each(['feed', 'list', 'pack'])('a %s is reported by its address, with who made it', async kind => {
  answer.body = { data: { ...report, subject: { ...report.subject, kind } } }
  const { result } = await send({ kind, uri: `${BOB}/things/1`, account: BOB, category: 'spam' })
  expect(seen[0]!.body.data).toMatchObject({ subject: { kind, uri: `${BOB}/things/1`, account: BOB }, clientContext: { surface: kind } })
  expect(result.data.subject.kind).toBe(kind)
})

test.each([
  [400, 'OWN_ACCOUNT', 400, 'OWN_ACCOUNT'],
  [400, 'VALIDATION_ERROR', 400, 'INVALID_REPORT'],
  [401, null, 401, 'POD_SESSION_EXPIRED'],
  [403, 'APP_CONSENT_REQUIRED', 403, 'APP_RIGHT_MISSING'],
  [404, null, 409, 'REPORTS_UNSUPPORTED'],
  [429, 'RATE_LIMITED', 429, 'TOO_MANY_REPORTS'],
  [500, null, 502, 'POD_UNAVAILABLE'],
  [200, null, 502, 'POD_UNAVAILABLE'],
])('the Pod answering %i %s is %i %s', async (podStatus, type, status, code) => {
  answer = { status: podStatus, body: { type } }
  const got = await send(post)
  expect(got.status).toBe(status)
  expect(got.result.error.code).toBe(code)
})

test('a session with no Pod token sends nothing', async () => {
  expect((await send(post, { endpoint: null, token: null })).status).toBe(502)
  expect(seen).toEqual([])
})

test('the list is the Pod\'s, with only what the app shows', async () => {
  answer = { status: 200, body: { data: [{ ...report, reporter: 'secret' }], cursor: 'next' } }
  const result: any = await listReports({ user, query: { cursor: 'a&b' }, set: {}, headers: {} })
  expect(seen[0]!.path).toBe('/api/dashboard/apps/moderation/reports?limit=50&cursor=a%26b')
  expect(result.data.cursor).toBe('next')
  expect(JSON.stringify(result)).not.toContain('secret')
  expect(result.data.items[0]).toMatchObject({ id: '01j', status: 'open', subject: { kind: 'post', account: { uri: BOB } } })
})
