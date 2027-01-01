import { afterAll, beforeEach, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import moderationStrikesPlugin, { appealStrike, listStrikes } from './moderationStrikes'

const strike = {
  id: '01j', kind: 'post', target: { atUri: 'at://did:plc:bob/app.bsky.feed.post/1' }, reasonType: 'spam', reason: 'Same link ten times',
  createdAt: '2026-12-30T00:00:00.000Z', snapshot: { type: 'Note', text: 'Buy now' }, status: 'active', appealOpen: true, appealUntil: '2027-01-19T00:00:00.000Z',
}
const seen: { method: string; path: string; auth: string | null; body: any }[] = []
let answer: { status: number; body: unknown }
const pod = Bun.serve({
  port: 0,
  async fetch(request): Promise<Response> {
    const url = new URL(request.url)
    seen.push({ method: request.method, path: url.pathname, auth: request.headers.get('authorization'), body: request.method === 'POST' ? await request.json() : null })
    return Response.json(answer.body, { status: answer.status })
  },
})
afterAll(() => pod.stop(true))
beforeEach(() => { seen.length = 0; answer = { status: 200, body: { strikes: [strike] } } })

const user = { endpoint: `${pod.url.origin}/`, token: 'pod-token' }
const appeal = async (text = ' It was a mistake ', id = '01j') => {
  const set: any = {}
  const result: any = await appealStrike({ user, params: { id }, body: { text }, set, headers: {} })
  return { status: set.status ?? 200, result }
}

test('the routes are part of the signed-in API and need an account', async () => {
  const source = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
  expect(source.slice(source.indexOf('const protectedRoutes'), source.indexOf('const apiRoutes'))).toContain('.use(moderationStrikesPlugin)')
  expect((await moderationStrikesPlugin.handle(new Request('http://localhost/moderation/strikes'))).status).toBe(401)
  expect((await moderationStrikesPlugin.handle(new Request('http://localhost/moderation/strikes/01j/appeal', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"text":"x"}' }))).status).toBe(401)
  expect(seen).toEqual([])
})

test('the list is the Pod\'s, without what only moderators see', async () => {
  answer.body = { strikes: [{ ...strike, appliedBy: 'moderator-name', authorWebId: 'x' }, { nonsense: true }] }
  const result: any = await listStrikes({ user, set: {}, headers: {} })
  expect(seen).toEqual([{ method: 'GET', path: '/api/dashboard/moderation/strikes', auth: 'Bearer pod-token', body: null }])
  expect(JSON.stringify(result)).not.toContain('moderator-name')
  expect(result.data.items).toEqual([{
    id: '01j', kind: 'post', uri: 'at://did:plc:bob/app.bsky.feed.post/1', said: 'Buy now', category: 'spam', reason: 'Same link ten times',
    status: 'active', createdAt: strike.createdAt, liftedAt: null, appeal: null, appealUntil: strike.appealUntil,
  }])
})

test('an appeal goes to the Pod in the account\'s words, and answers the decision as it is now', async () => {
  answer.body = { strike: { ...strike, appealOpen: false, appeal: { at: '2027-01-01T00:00:00.000Z' } } }
  const { status, result } = await appeal(undefined, '../01j')
  expect(status).toBe(200)
  expect(seen[0]).toMatchObject({ method: 'POST', path: '/api/dashboard/moderation/strikes/..%2F01j/appeal', body: { text: 'It was a mistake' } })
  expect(result.data).toMatchObject({ appeal: { decision: null }, appealUntil: null })
})

test('an appeal of only spaces is not sent', async () => {
  expect((await appeal('   ')).result.error.code).toBe('INVALID_APPEAL')
  expect(seen).toEqual([])
})

test.each([
  [409, 'ALREADY_APPEALED', 409, 'ALREADY_APPEALED'],
  [400, 'APPEAL_CLOSED', 409, 'APPEAL_CLOSED'],
  [400, 'NOT_ACTIVE', 409, 'NOT_ACTIVE'],
  [401, null, 401, 'POD_SESSION_EXPIRED'],
  [403, 'APP_CONSENT_REQUIRED', 403, 'APP_RIGHT_MISSING'],
  [404, 'NOT_FOUND', 404, 'NOT_FOUND'],
  [500, null, 502, 'POD_UNAVAILABLE'],
  [200, null, 502, 'POD_UNAVAILABLE'],
])('the Pod answering %i %s is %i %s', async (podStatus, type, status, code) => {
  answer = { status: podStatus, body: { type } }
  const got = await appeal()
  expect(got.status).toBe(status)
  expect(got.result.error.code).toBe(code)
})
