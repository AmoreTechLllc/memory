import { afterEach, expect, test } from 'bun:test'
import type User from '../decorater/User'
import { altTextModel, writeAltText } from './altTextWriter'

const fetchBefore = globalThis.fetch
afterEach(() => { globalThis.fetch = fetchBefore })

const user = { endpoint: 'https://pod.example/', token: 'pod-token' } as User
const model = { name: 'A model', url: 'https://models.example/a', own: true }
const asked: { url: string, method: string, auth: string | null, body: unknown }[] = []
function podAnswers(body: unknown, status = 200) {
  asked.length = 0
  globalThis.fetch = (async (input: Request | string, init?: RequestInit) => {
    const request = new Request(input, init)
    asked.push({ url: request.url, method: request.method, auth: request.headers.get('authorization'), body: request.method === 'POST' ? await request.json() : null })
    return Response.json(body, { status })
  }) as typeof fetch
}
const picture = { kind: 'picture' as const, pictures: ['abcd'], language: 'pt-BR' }

test('asks the account’s own Pod, and gives its words', async () => {
  podAnswers({ text: ' A red boat on a lake. ', language: 'pt-BR', model })
  expect(await writeAltText(user, picture)).toBe('A red boat on a lake.')
  expect(asked).toEqual([{ url: 'https://pod.example/api/alt-text', method: 'POST', auth: 'Bearer pod-token', body: picture }])
})

test('says who would write it, and nobody where the Pod can’t', async () => {
  podAnswers({ available: true, model })
  expect(await altTextModel(user)).toEqual(model)
  podAnswers({ available: false, model: null })
  expect(await altTextModel(user)).toBeNull()
  podAnswers({ available: true, model: { name: 'A model', url: 'javascript:alert(1)' } })
  expect(await altTextModel(user)).toBeNull()
  podAnswers({}, 404)
  expect(await altTextModel(user)).toBeNull()
})

test('tells apart why there is none', async () => {
  for (const [status, body, reason] of [
    [503, { data: { reason: 'busy' } }, 'busy'], [503, { data: { reason: 'off' } }, 'off'], [503, {}, 'unavailable'],
    [429, {}, 'too-often'], [404, {}, 'unavailable'], [200, { text: ' ' }, 'unavailable'],
  ] as const) {
    podAnswers(body, status)
    expect(writeAltText(user, picture)).rejects.toMatchObject({ reason })
  }
  podAnswers({ data: { missingRight: 'apods:PostOutbox' } }, 403)
  expect(writeAltText(user, picture)).rejects.toMatchObject({ right: 'apods:PostOutbox' })
})
