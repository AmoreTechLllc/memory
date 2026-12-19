import { describe, expect, test } from 'bun:test'
import { HTTPError } from 'ky'
import { expiresAtOf, isCurrentSessionToken, SESSION_TOKEN_VERSION, sessionTtlSeconds } from './services/jwt'
import { corsOrigins } from './services/corsOrigins'
import { invalidJsonResponse, withoutEmptyJsonBody } from './errors'
import { signinFailure, signupFailure } from './routes/auth'
import { linkAtprotoIdentityInBackground } from './services/WebIdProfileService'

const providerError = (status: number, body: unknown) =>
  new HTTPError(
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }),
    new Request('http://pods.example/auth/signup', { method: 'POST' }),
    {} as any,
  )

const tokenWith = (payload: Record<string, unknown>) =>
  `e30.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`

describe('session tokens', () => {
  const valid = { user: '{}', sessionVersion: SESSION_TOKEN_VERSION, jti: 'abc', exp: 1 }

  test('a current token needs the version, a session id and an expiry', () => {
    expect(isCurrentSessionToken(valid)).toBe(true)
    expect(isCurrentSessionToken({ ...valid, sessionVersion: 2 })).toBe(false)
    expect(isCurrentSessionToken({ ...valid, jti: undefined })).toBe(false)
    expect(isCurrentSessionToken({ ...valid, jti: '' })).toBe(false)
    expect(isCurrentSessionToken({ ...valid, exp: undefined })).toBe(false)
    expect(isCurrentSessionToken(false)).toBe(false)
  })

  test('the lifetime defaults to 30 days and follows SESSION_TTL_DAYS', () => {
    expect(sessionTtlSeconds({})).toBe(30 * 86_400)
    expect(sessionTtlSeconds({ SESSION_TTL_DAYS: '7' })).toBe(7 * 86_400)
    expect(sessionTtlSeconds({ SESSION_TTL_DAYS: '0.5' })).toBe(43_200)
    expect(sessionTtlSeconds({ SESSION_TTL_DAYS: 'nope' })).toBe(30 * 86_400)
    expect(sessionTtlSeconds({ SESSION_TTL_DAYS: '-1' })).toBe(30 * 86_400)
  })

  test('expiresAtOf reads exp from a signed token', () => {
    expect(expiresAtOf(tokenWith({ exp: 1_800_000_000 }))).toBe('2027-01-15T08:00:00.000Z')
    expect(() => expiresAtOf(tokenWith({}))).toThrow()
  })
})

describe('sign-up and sign-in failures', () => {
  test('known sign-up errors become client errors with their own code', async () => {
    expect(await signupFailure(providerError(500, { message: 'username.already.exists' })))
      .toEqual({ status: 409, code: 'USERNAME_TAKEN', messageKey: 'auth.usernameTaken' })
    expect(await signupFailure(providerError(500, { message: 'email.already.exists' })))
      .toMatchObject({ status: 409, code: 'EMAIL_TAKEN' })
    expect(await signupFailure(providerError(500, { message: 'email.invalid' })))
      .toMatchObject({ status: 400, code: 'EMAIL_INVALID' })
    expect(await signupFailure(providerError(500, { message: 'username.invalid' })))
      .toMatchObject({ status: 400, code: 'USERNAME_INVALID' })
    expect(await signupFailure(providerError(500, { message: 'password.too-short' })))
      .toMatchObject({ status: 400, code: 'PASSWORD_TOO_SHORT' })
  })

  test('anything else from sign-up is a provider outage, never a raw message', async () => {
    expect(await signupFailure(providerError(500, { message: 'Fuseki is down' })))
      .toMatchObject({ status: 502, code: 'PROVIDER_UNAVAILABLE' })
    expect(await signupFailure(new TypeError('fetch failed')))
      .toMatchObject({ status: 502, code: 'PROVIDER_UNAVAILABLE' })
  })

  test('a 4xx from the provider at sign-in means wrong credentials; anything else an outage', () => {
    expect(signinFailure(providerError(403, {}))).toMatchObject({ status: 401, code: 'INVALID_CREDENTIALS' })
    expect(signinFailure(providerError(404, {}))).toMatchObject({ status: 401, code: 'INVALID_CREDENTIALS' })
    expect(signinFailure(providerError(500, {}))).toMatchObject({ status: 502, code: 'PROVIDER_UNAVAILABLE' })
    expect(signinFailure(new TypeError('fetch failed'))).toMatchObject({ status: 502 })
  })
})

describe('invalidJsonResponse', () => {
  const post = (body: string, type = 'application/json') =>
    new Request('http://localhost/v1/signin', { method: 'POST', headers: { 'content-type': type }, body })

  test('rejects a JSON body that does not parse with a 400 in the standard shape', async () => {
    const response = await invalidJsonResponse(post('{"username":'))
    expect(response?.status).toBe(400)
    expect(await response?.json()).toEqual({ error: { code: 'BAD_REQUEST', message: 'The request body is not valid JSON' } })
  })

  test('leaves valid, empty and non-JSON bodies to the route', async () => {
    expect(await invalidJsonResponse(post('{"a":1}'))).toBeNull()
    expect(await invalidJsonResponse(post(''))).toBeNull()
    expect(await invalidJsonResponse(post('a=1', 'application/x-www-form-urlencoded'))).toBeNull()
    expect(await invalidJsonResponse(new Request('http://localhost/v1/feed'))).toBeNull()
  })

  test('checks JSON variants such as application/activity+json', async () => {
    expect((await invalidJsonResponse(post('{', 'application/activity+json')))?.status).toBe(400)
  })

  test('does not consume the body the route will read', async () => {
    const request = post('{"a":1}')
    await invalidJsonResponse(request)
    expect(await request.json()).toEqual({ a: 1 })
  })
})

describe('corsOrigins', () => {
  test('restricts to CORS_ORIGINS when set', () => {
    expect(corsOrigins({ CORS_ORIGINS: 'https://app.example.com, https://beta.example.com/' }))
      .toEqual(['https://app.example.com', 'https://beta.example.com'])
  })

  test('allows any origin when unset', () => {
    expect(corsOrigins({})).toBe(true)
    expect(corsOrigins({ CORS_ORIGINS: ' , ' })).toBe(true)
  })
})

describe('linkAtprotoIdentityInBackground', () => {
  test('does nothing for users that are linked or cannot be looked up', () => {
    const base = { userId: 9, webId: 'http://pods.example/alice', token: 'pod-token' }
    expect(linkAtprotoIdentityInBackground({ ...base, atprotoDid: 'did:plc:abc' })).toBe(false)
    expect(linkAtprotoIdentityInBackground({ ...base, userId: 0 })).toBe(false)
    expect(linkAtprotoIdentityInBackground({ ...base, webId: '' })).toBe(false)
    expect(linkAtprotoIdentityInBackground({ ...base, token: '' })).toBe(false)
  })
})

describe('withoutEmptyJsonBody', () => {
  const post = (body: string, type = 'application/json') =>
    new Request('http://localhost/v1/activitypods/notifications/bootstrap', {
      method: 'POST',
      headers: { 'content-type': type, authorization: 'Bearer t' },
      body,
    })

  test('drops the JSON content type from a POST with no body, keeping other headers', async () => {
    const request = await withoutEmptyJsonBody(post(''))
    expect(request.headers.get('content-type')).toBeNull()
    expect(request.headers.get('authorization')).toBe('Bearer t')
    expect(request.method).toBe('POST')
    expect(await request.text()).toBe('')
  })

  test('leaves requests with a body, non-JSON requests and GETs as they are', async () => {
    const withBody = post('{"a":1}')
    expect(await withoutEmptyJsonBody(withBody)).toBe(withBody)
    const form = post('', 'application/x-www-form-urlencoded')
    expect(await withoutEmptyJsonBody(form)).toBe(form)
    const get = new Request('http://localhost/v1/feed')
    expect(await withoutEmptyJsonBody(get)).toBe(get)
  })
})
