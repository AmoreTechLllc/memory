import { beforeAll, describe, expect, it } from 'bun:test'

const API_URL = 'https://memory-api.example'
const FRONTEND_URL = 'https://memory.example'
const OIDC_CONTEXT = 'https://www.w3.org/ns/solid/oidc-context.jsonld'

let plugin: { handle: (request: Request) => Promise<Response> }

beforeAll(async () => {
  process.env.API_URL = API_URL
  process.env.FRONTEND_URL = FRONTEND_URL
  plugin = (await import('./activityPodsAppPublic')).default as any
})

describe('ActivityPods application routes', () => {
  it('serves the Solid-OIDC client document at the application URI when the Pod asks for it', async () => {
    const response = await plugin.handle(new Request(`${API_URL}/activitypods/app`, {
      headers: { Accept: 'application/ld+json', JsonLdContext: OIDC_CONTEXT },
    }))
    const body = await response.json() as Record<string, unknown>

    expect(response.status).toBe(200)
    expect(response.headers.get('vary')).toContain('JsonLdContext')
    expect(body['@context']).toBe(OIDC_CONTEXT)
    expect(body.client_id).toBe(`${API_URL}/activitypods/app`)
    expect(body.redirect_uris).toContain(`${FRONTEND_URL}/auth/callback`)
  })

  it('serves the interop application otherwise, with its callback on the application origin', async () => {
    const response = await plugin.handle(new Request(`${API_URL}/activitypods/app`))
    const body = await response.json() as Record<string, unknown>
    const callback = String(body['interop:hasAuthorizationCallbackEndpoint'])

    expect(body.id).toBe(`${API_URL}/activitypods/app`)
    expect(body['oidc:client_uri']).toBe(`${API_URL}/activitypods/app`)
    expect(new URL(callback).origin).toBe(new URL(API_URL).origin)
  })

  it('sends the registration callback on to the frontend', async () => {
    const response = await plugin.handle(new Request(`${API_URL}/activitypods/authorization-callback`))

    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe(`${FRONTEND_URL}/auth/callback?register_app=true`)
  })
})
