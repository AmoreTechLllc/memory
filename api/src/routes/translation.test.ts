import { afterAll, beforeEach, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import User from '../decorater/User'
import { ProviderAccountError, removeOwnTranslation, translateTexts, translationStatus } from '../services/ProviderAccount'
import translationPlugin, { failWith } from './translation'

const LIBRE = { id: 'libretranslate', name: 'LibreTranslate', url: 'https://libretranslate.com' }
const DEEPL = { id: 'deepl', name: 'DeepL', url: 'https://www.deepl.com' }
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
  expect(chain).toContain('.use(translationPlugin)')
  const json = { 'content-type': 'application/json' }
  for (const [method, path, body] of [
    ['GET', '/translation'], ['GET', '/translation/languages'], ['DELETE', '/translation/own'],
    ['POST', '/translation', { texts: ['a'], target: 'en' }],
  ] as const) {
    const response = await translationPlugin.handle(new Request(`http://localhost${path}`, { method, headers: json, body: body && JSON.stringify(body) }))
    expect([path, response.status]).toEqual([path, 401])
  }
  expect(seen).toEqual([])
})

test('texts go to the account\'s own Pod with its own session', async () => {
  answer.body = { service: LIBRE, target: 'en', translations: [{ text: 'Hello', source: 'fr' }] }
  const request = { texts: ['Bonjour'], target: 'en', format: 'text' as const }
  expect(await translateTexts(user(), request)).toMatchObject({ translations: [{ text: 'Hello', source: 'fr' }] })
  expect(seen).toEqual([{ method: 'POST', path: '/api/translation', auth: 'Bearer pod-token', body: request }])
})

test('a Pod without translation, or without personal keys, is no error', async () => {
  answer = { status: 404, body: {} }
  expect(await translationStatus(user())).toEqual({ available: false, service: null, providerService: null, own: null, ownServices: [] })
  answer = { status: 200, body: { available: true, service: LIBRE, limits: {} } }
  expect(await translationStatus(user())).toEqual({ available: true, service: LIBRE, providerService: LIBRE, own: null, ownServices: [] })
})

test('a key still on the Pod can be removed there, and none is taken here', async () => {
  answer.body = { available: true, service: DEEPL, providerService: null, own: { service: DEEPL, url: null, free: false, readable: true }, ownServices: [DEEPL] }
  expect(await translationStatus(user())).toMatchObject({ own: { service: DEEPL }, ownServices: [] })
  await removeOwnTranslation(user())
  expect(seen.map(({ method, path }) => [method, path])).toEqual([['GET', '/api/translation'], ['DELETE', '/api/translation/own']])
  const put = await translationPlugin.handle(new Request('http://localhost/translation/own', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{"service":"deepl","key":"k"}' }))
  expect(put.status).toBe(404)
})

test('the Pod\'s reasons are passed on', async () => {
  for (const [status, type] of [[422, 'TRANSLATION_KEY_REFUSED'], [429, 'TRANSLATION_ACCOUNT_LIMIT'], [503, 'TRANSLATION_OFF']] as const) {
    answer = { status, body: { type } }
    const error = await translateTexts(user(), { texts: ['a'], target: 'en' }).catch(e => e)
    expect(error).toBeInstanceOf(ProviderAccountError)
    expect(error).toMatchObject({ status, type })
  }
})

test('the app gets a reason in its language, and is never signed out by a failed translation', () => {
  const reply = (error: unknown) => {
    const set = { status: 200 }
    return { ...failWith(set, 'fr', error, 'test').error, status: set.status }
  }
  expect(reply(new ProviderAccountError(422, 'TRANSLATION_KEY_REFUSED'))).toMatchObject({ status: 422, code: 'TRANSLATION_KEY_REFUSED', message: expect.stringContaining('clé') })
  expect(reply(new ProviderAccountError(401, 'POD_SESSION_EXPIRED'))).toMatchObject({ status: 403, code: 'POD_SESSION_EXPIRED' })
  expect(reply(new ProviderAccountError(502, 'PROVIDER_UNAVAILABLE'))).toMatchObject({ status: 502, code: 'TRANSLATION_FAILED' })
  expect(reply(new Error('secret'))).toMatchObject({ status: 502, code: 'TRANSLATION_FAILED', message: expect.not.stringContaining('secret') })
})
