import { describe, expect, it } from 'bun:test'
import {
  SOLID_OIDC_CONTEXT,
  buildOidcClientDocument,
  getFrontendOrigins,
  isSolidOidcContextRequest,
} from './oidcClientDocument'

const APP_URI = 'https://memory-api.example/activitypods/app'

describe('oidcClientDocument', () => {
  it('uses the given client id and the Solid-OIDC context the Pod requires', () => {
    const document = buildOidcClientDocument(APP_URI, {
      NODE_ENV: 'production',
      FRONTEND_URL: 'https://memory.example/',
    } as NodeJS.ProcessEnv)

    expect(document['@context']).toBe(SOLID_OIDC_CONTEXT)
    expect(document.client_id).toBe(APP_URI)
    expect(document.redirect_uris).toEqual(['https://memory.example/auth/callback'])
    expect(document.post_logout_redirect_uris).toEqual(['https://memory.example'])
    expect(document.token_endpoint_auth_method).toBe('none')
  })

  it('leaves local frontend origins out in production', () => {
    const origins = getFrontendOrigins({
      NODE_ENV: 'production',
      FRONTEND_URL: 'https://memory.example',
      FRONTEND_URLS: 'https://beta.memory.example/, ',
    } as NodeJS.ProcessEnv)

    expect(origins).toEqual(['https://memory.example', 'https://beta.memory.example'])
  })

  it('keeps local frontend origins for development', () => {
    const origins = getFrontendOrigins({ NODE_ENV: 'development' } as NodeJS.ProcessEnv)
    expect(origins).toContain('http://localhost:5173')
  })

  it('recognises only the exact Solid-OIDC context header', () => {
    expect(isSolidOidcContextRequest(SOLID_OIDC_CONTEXT)).toBe(true)
    expect(isSolidOidcContextRequest(` ${SOLID_OIDC_CONTEXT} `)).toBe(true)
    expect(isSolidOidcContextRequest('https://www.w3.org/ns/activitystreams')).toBe(false)
    expect(isSolidOidcContextRequest(undefined)).toBe(false)
  })
})
