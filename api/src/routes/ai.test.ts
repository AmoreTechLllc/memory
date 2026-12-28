import { afterAll, beforeEach, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import User from '../decorater/User'
import { ProviderAccountError, aiStatus, checkWithAi, removeOwnAi, setOwnAi } from '../services/ProviderAccount'
import aiPlugin, { failWith } from './ai'

const OPENAI = { id: 'openai', name: 'OpenAI' }
let answer: { status: number, body: unknown }
let seen: { method: string, path: string, auth: string | null, body: unknown }[] = []

const pod = Bun.serve({
  port: 0,
  async fetch(request): Promise<Response> {
    const text = await request.text()
    seen.push({ method: request.method, path: new URL(request.url).pathname, auth: request.headers.get('authorization'), body: text ? JSON.parse(text) : null })
    return Response.json(answer.body, { status: answer.status })
  },
})
afterAll(() => pod.stop(true))
beforeEach(() => {
  seen = []
  answer = { status: 200, body: {} }
})

const user = () => {
  const u = new User(undefined, 'pod-token')
  u.endpoint = pod.url.origin
  return u
}

test('the routes are part of the signed-in API and need an account', async () => {
  const source = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
  const chain = source.slice(source.indexOf('const protectedRoutes'), source.indexOf('const apiRoutes'))
  expect(chain).toContain('.use(aiPlugin)')
  const json = { 'content-type': 'application/json' }
  for (const [method, path, body] of [
    ['GET', '/ai'], ['DELETE', '/ai/own'], ['POST', '/ai/check', { text: 'a' }], ['PUT', '/ai/own', { service: 'openai', key: 'k' }],
  ] as const) {
    const response = await aiPlugin.handle(new Request(`http://localhost${path}`, { method, headers: json, body: body && JSON.stringify(body) }))
    expect([path, response.status]).toEqual([path, 401])
  }
  expect(seen).toEqual([])
})

test('the account\'s own Pod keeps the service and reads the text', async () => {
  answer.body = { own: { service: OPENAI, url: null, model: null, readable: true }, services: [OPENAI], limits: {} }
  expect(await setOwnAi(user(), { service: 'openai', key: 'k' })).toEqual({ own: { service: OPENAI, url: null, model: null, readable: true }, services: [OPENAI] })
  await removeOwnAi(user())
  answer.body = { service: OPENAI, kinds: ['rude'] }
  expect(await checkWithAi(user(), 'hello')).toMatchObject({ kinds: ['rude'] })
  expect(seen).toEqual([
    { method: 'PUT', path: '/api/ai/own', auth: 'Bearer pod-token', body: { service: 'openai', key: 'k' } },
    { method: 'DELETE', path: '/api/ai/own', auth: 'Bearer pod-token', body: null },
    { method: 'POST', path: '/api/ai/check', auth: 'Bearer pod-token', body: { text: 'hello' } },
  ])
})

test('a Pod without personal AI services is no error', async () => {
  answer = { status: 404, body: {} }
  expect(await aiStatus(user())).toEqual({ own: null, services: [] })
})

test('the app gets a reason in its language, and never the key or a sign-out', async () => {
  const reply = (error: unknown) => {
    const set = { status: 200 }
    return { ...failWith(set, 'fr', error, 'test').error, status: set.status }
  }
  answer = { status: 422, body: { type: 'AI_MODEL_NEEDED', data: { models: ['gemma', 7, 'qwen'] } } }
  const needed = await setOwnAi(user(), { service: 'server', url: 'https://ai.example' }).catch(e => e)
  expect(reply(needed)).toMatchObject({ status: 422, code: 'AI_MODEL_NEEDED', details: { models: ['gemma', 'qwen'] } })
  expect(reply(new ProviderAccountError(422, 'AI_KEY_REFUSED'))).toEqual({ status: 422, code: 'AI_KEY_REFUSED', message: expect.stringContaining('clé') })
  expect(reply(new ProviderAccountError(401, 'POD_SESSION_EXPIRED'))).toMatchObject({ status: 403, code: 'POD_SESSION_EXPIRED' })
  expect(reply(new ProviderAccountError(502, 'PROVIDER_UNAVAILABLE'))).toMatchObject({ status: 502, code: 'AI_FAILED' })
  expect(reply(new Error('secret'))).toMatchObject({ status: 502, code: 'AI_FAILED', message: expect.not.stringContaining('secret') })
})
