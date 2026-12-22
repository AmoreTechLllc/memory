import { describe, expect, test } from 'bun:test'
import cors from '@elysiajs/cors'
import Elysia from 'elysia'
import { corsOriginPolicy, isPublicDocumentRequest } from './corsOrigins'

const env = { CORS_ORIGINS: 'https://paper.example' }

function app() {
  return new Elysia()
    .use(cors({ origin: corsOriginPolicy(env) }))
    .get('/activitypods/app', () => ({ ok: true }))
    .get('/activitypods/access-needs/required/:version', () => ({ ok: true }))
    .get('/activitypods/access-need/:version/:slug', () => ({ ok: true }))
    .get('/oauth/client.json', () => ({ ok: true }))
    .get('/feed', () => ({ ok: true }))
    .post('/activitypods/app', () => ({ ok: true }))
}

async function allowOrigin(path: string, origin: string, method = 'GET') {
  const response = await app().handle(new Request(`http://memory.test${path}`, { method, headers: { Origin: origin } }))
  return response.headers.get('access-control-allow-origin')
}

describe('CORS for the public ActivityPods documents', () => {
  test("a Pod provider's page may read the app, its access-need group and each access need", async () => {
    const pod = 'https://pod.example'
    expect(await allowOrigin('/activitypods/app', pod)).toBe(pod)
    expect(await allowOrigin('/activitypods/access-needs/required/c12263bb1bfc', pod)).toBe(pod)
    expect(await allowOrigin('/activitypods/access-need/c12263bb1bfc/notes', pod)).toBe(pod)
    expect(await allowOrigin('/oauth/client.json', pod)).toBe(pod)
  })

  test('other routes keep the configured origins only', async () => {
    expect(await allowOrigin('/feed', 'https://pod.example')).toBeNull()
    expect(await allowOrigin('/feed', 'https://paper.example')).toBe('https://paper.example')
    expect(await allowOrigin('/activitypods/app', 'https://pod.example', 'POST')).toBeNull()
  })

  test('only the exact document paths match', () => {
    const req = (path: string, method = 'GET') => new Request(`http://memory.test${path}`, { method })
    expect(isPublicDocumentRequest(req('/activitypods/app'))).toBe(true)
    expect(isPublicDocumentRequest(req('/activitypods/app/extra'))).toBe(false)
    expect(isPublicDocumentRequest(req('/activitypods/authorize'))).toBe(false)
    expect(isPublicDocumentRequest(req('/activitypods/authorization-callback'))).toBe(false)
    expect(isPublicDocumentRequest(req('/activitypods/webhooks/inbox/1'))).toBe(false)
    expect(isPublicDocumentRequest(req('/activitypods/access-need/v/../x'))).toBe(false)
    expect(isPublicDocumentRequest(req('/activitypods/app', 'DELETE'))).toBe(false)
  })

  test('without CORS_ORIGINS every origin is still allowed', () => {
    expect(corsOriginPolicy({})).toBe(true)
  })
})
