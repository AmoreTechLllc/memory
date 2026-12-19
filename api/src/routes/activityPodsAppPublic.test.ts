import { beforeAll, describe, expect, it } from 'bun:test'
import { ACCESS_NEEDS_VERSION } from '../services/accessNeeds'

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

  it('asks for the special rights and access needs Memory uses to post', async () => {
    const app = await (await plugin.handle(new Request(`${API_URL}/activitypods/app`))).json() as Record<string, unknown>
    const groupUri = String(app['interop:hasAccessNeedGroup'])
    expect(groupUri).toBe(`${API_URL}/activitypods/access-needs/required/${ACCESS_NEEDS_VERSION}`)
    const response = await plugin.handle(new Request(groupUri))
    const group = await response.json() as Record<string, unknown>
    expect(group['@id']).toBe(groupUri)

    expect(group['apods:hasSpecialRights']).toEqual(['apods:ReadInbox', 'apods:ReadOutbox', 'apods:PostOutbox'])
    const needs = group['interop:hasAccessNeed'] as string[]
    const noteUri = `${API_URL}/activitypods/access-need/${ACCESS_NEEDS_VERSION}/notes`
    expect(needs).toContain(noteUri)

    const noteResponse = await plugin.handle(new Request(noteUri))
    const note = await noteResponse.json() as Record<string, unknown>
    expect(note['@type']).toBe('interop:AccessNeed')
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

