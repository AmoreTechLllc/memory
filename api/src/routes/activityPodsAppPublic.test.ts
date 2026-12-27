import { beforeAll, describe, expect, it } from 'bun:test'
import { ACCESS_NEEDS_VERSION } from '../services/accessNeeds'

const API_URL = 'https://memory-api.example'
const FRONTEND_URL = 'https://memory.example'
const PAPER_URL = 'https://paper.example'
const POD_AUTHORIZE = 'https://pod.example/authorize?client_id=https%3A%2F%2Fmemory-api.example%2Factivitypods%2Fapp'
const OIDC_CONTEXT = 'https://www.w3.org/ns/solid/oidc-context.jsonld'

let plugin: { handle: (request: Request) => Promise<Response> }

beforeAll(async () => {
  process.env.API_URL = API_URL
  process.env.FRONTEND_URL = FRONTEND_URL
  process.env.FRONTEND_URLS = PAPER_URL
  process.env.JWT_SECRET = 'test-secret-for-app-registration-return'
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
    // The Pod's Apps page opens client_uri, so it is the frontend and never this JSON document.
    expect(body['oidc:client_uri']).toBe(FRONTEND_URL)
    expect(body['interop:applicationName']).toBe('Memory')
    expect(body['interop:applicationThumbnail']).toBeUndefined()
    expect(body['oidc:initiate_login_uri']).toBeUndefined()
    expect(new URL(callback).origin).toBe(new URL(API_URL).origin)
  })

  it('introduces itself as the deployment names it', async () => {
    const settings = {
      APP_NAME: 'Paper',
      APP_DESCRIPTION: 'Bluesky and the fediverse in one timeline.',
      APP_LOGO_URL: `${PAPER_URL}/favicon.svg`,
      APP_LAUNCH_URL: `${PAPER_URL}/auth/launch`,
    }
    Object.assign(process.env, settings)
    try {
      const body = await (await plugin.handle(new Request(`${API_URL}/activitypods/app`))).json() as Record<string, unknown>
      expect(body['interop:applicationName']).toBe(settings.APP_NAME)
      expect(body['interop:applicationDescription']).toBe(settings.APP_DESCRIPTION)
      expect(body['interop:applicationThumbnail']).toBe(settings.APP_LOGO_URL)
      expect(body['oidc:initiate_login_uri']).toBe(settings.APP_LAUNCH_URL)
      // The Pod keys registrations on the id, so a new name never changes it.
      expect(body.id).toBe(`${API_URL}/activitypods/app`)
    } finally {
      for (const key of Object.keys(settings)) delete process.env[key]
    }
  })

  it('sends the registration callback on to the frontend', async () => {
    const response = await plugin.handle(new Request(`${API_URL}/activitypods/authorization-callback`))

    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe(`${FRONTEND_URL}/auth/callback?register_app=true`)
  })

  it('sends the Pod approval back to the frontend that started it', async () => {
    const { authorizeUrlFor } = await import('../services/appRegistrationReturn')
    const link = authorizeUrlFor(POD_AUTHORIZE, PAPER_URL)
    expect(new URL(link).origin).toBe(API_URL)

    const hop = await plugin.handle(new Request(link))
    expect(hop.status).toBe(302)
    expect(hop.headers.get('location')).toBe(POD_AUTHORIZE)
    const cookie = String(hop.headers.get('set-cookie'))
    expect(cookie).toContain('HttpOnly')
    expect(cookie).toContain('SameSite=Lax')
    expect(cookie).toContain('Secure')
    expect(cookie).toContain('Path=/activitypods')

    const back = await plugin.handle(new Request(`${API_URL}/activitypods/authorization-callback`, {
      headers: { Cookie: cookie.split(';')[0] },
    }))
    expect(back.status).toBe(302)
    expect(back.headers.get('location')).toBe(`${PAPER_URL}/auth/callback?register_app=true`)
    expect(String(back.headers.get('set-cookie'))).toContain('Max-Age=0')
  })

  it('refuses an approval link that was changed, has expired or names an unlisted frontend', async () => {
    const { authorizeUrlFor } = await import('../services/appRegistrationReturn')
    const link = new URL(authorizeUrlFor(POD_AUTHORIZE, PAPER_URL))
    const state = String(link.searchParams.get('state'))
    const [payload, signature] = state.split('.')
    const forged = Buffer.from(JSON.stringify({ to: 'https://evil.example/', frontend: PAPER_URL, exp: 9999999999 })).toString('base64url')
    link.searchParams.set('state', `${forged}.${signature}`)
    expect((await plugin.handle(new Request(link))).status).toBe(400)

    const expired = new URL(authorizeUrlFor(POD_AUTHORIZE, PAPER_URL, Date.now() - 2 * 60 * 60 * 1000))
    expect((await plugin.handle(new Request(expired))).status).toBe(400)

    // An unlisted frontend gets the Pod's own page, and the callback falls back to FRONTEND_URL.
    expect(authorizeUrlFor(POD_AUTHORIZE, 'https://evil.example')).toBe(POD_AUTHORIZE)
    expect(payload.length).toBeGreaterThan(0)
    const back = await plugin.handle(new Request(`${API_URL}/activitypods/authorization-callback`, {
      headers: { Cookie: `memory_app_return=${encodeURIComponent('https://evil.example')}` },
    }))
    expect(back.headers.get('location')).toBe(`${FRONTEND_URL}/auth/callback?register_app=true`)
  })

  it('asks for the special rights and access needs Memory uses to post', async () => {
    const app = await (await plugin.handle(new Request(`${API_URL}/activitypods/app`))).json() as Record<string, unknown>
    const groupUri = String(app['interop:hasAccessNeedGroup'])
    expect(groupUri).toBe(`${API_URL}/activitypods/access-needs/required/${ACCESS_NEEDS_VERSION}`)
    const response = await plugin.handle(new Request(groupUri))
    const group = await response.json() as Record<string, unknown>
    expect(group.id).toBe(groupUri)

    expect(group['apods:hasSpecialRights']).toEqual(['apods:ReadInbox', 'apods:ReadOutbox', 'apods:PostOutbox', 'apods:Follow', 'apods:Interact', 'apods:WriteModeration', 'apods:WriteBlocks', 'apods:WriteMutes', 'apods:UpdateWebId'])
    const needs = group['interop:hasAccessNeed'] as string[]
    const noteUri = `${API_URL}/activitypods/access-need/${ACCESS_NEEDS_VERSION}/notes`
    expect(needs).toContain(noteUri)

    const noteResponse = await plugin.handle(new Request(noteUri))
    const note = await noteResponse.json() as Record<string, unknown>
    expect(note.type).toBe('interop:AccessNeed')
    expect(note['interop:registeredShapeTree']).toBe('https://shapes.activitypods.org/shapetrees/as/Note')
    expect(note['interop:accessMode']).toEqual(['acl:Read', 'acl:Write'])
  })

  it('answers 404 for an access need or group it does not have', async () => {
    const unknownNeed = await plugin.handle(new Request(`${API_URL}/activitypods/access-need/${ACCESS_NEEDS_VERSION}/everything`))
    expect(unknownNeed.status).toBe(404)
    const oldVersion = await plugin.handle(new Request(`${API_URL}/activitypods/access-need/000000000000/notes`))
    expect(oldVersion.status).toBe(404)
    const oldGroup = await plugin.handle(new Request(`${API_URL}/activitypods/access-needs/required/000000000000`))
    expect(oldGroup.status).toBe(404)
  })
})

