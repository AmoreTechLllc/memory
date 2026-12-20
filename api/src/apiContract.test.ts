import { describe, expect, test } from 'bun:test'
import { apiError, normalizeErrorResponse, toApiError } from './errors'
import { isProtocolPath, withApiPrefix } from './apiPrefix'
import { sessionTokenFromHeaders } from './services/jwt'

describe('sessionTokenFromHeaders', () => {
  test('reads a Bearer token from Authorization', () => {
    expect(sessionTokenFromHeaders({ authorization: 'Bearer abc.def' })).toBe('abc.def')
    expect(sessionTokenFromHeaders({ authorization: 'bearer  abc ' })).toBe('abc')
  })

  test('falls back to the legacy auth header', () => {
    expect(sessionTokenFromHeaders({ auth: ' legacy ' })).toBe('legacy')
    expect(sessionTokenFromHeaders({ authorization: 'Basic xyz', auth: 'legacy' })).toBe('legacy')
  })

  test('prefers Authorization when both are sent', () => {
    expect(sessionTokenFromHeaders({ authorization: 'Bearer new', auth: 'old' })).toBe('new')
  })

  test('returns empty when no token is sent', () => {
    expect(sessionTokenFromHeaders({})).toBe('')
  })
})

describe('toApiError', () => {
  test('maps validation errors to 422 with field details', () => {
    const error = { all: [{ path: '/text', message: 'Expected string', schema: { huge: true } }] }
    expect(toApiError('VALIDATION', error)).toEqual({
      status: 422,
      body: apiError('VALIDATION', 'Request validation failed', [{ path: '/text', message: 'Expected string' }])
    })
  })

  test('maps not found and parse errors', () => {
    expect(toApiError('NOT_FOUND', null).status).toBe(404)
    expect(toApiError('PARSE', null)).toEqual({ status: 400, body: apiError('BAD_REQUEST', 'Request body could not be parsed') })
  })

  test('answers 422, not 500, when Elysia fails while building a validation error', () => {
    const fault = new TypeError("undefined is not an object (evaluating 'error2.schema')")
    fault.stack = `TypeError: undefined is not an object\n    at new ValidationError (/app/dist/index.js:11092:159)`
    expect(toApiError('UNKNOWN', fault)).toEqual({ status: 422, body: apiError('VALIDATION', 'Request validation failed') })
    // Any other TypeError stays a 500.
    expect(toApiError('UNKNOWN', new TypeError('boom')).status).toBe(500)
  })

  test('hides the message of unknown errors', () => {
    const result = toApiError('UNKNOWN', new Error('db password is hunter2'))
    expect(result.status).toBe(500)
    expect(JSON.stringify(result.body)).not.toContain('hunter2')
  })
})

describe('withApiPrefix', () => {
  const echo = (request: Request) => new Response(new URL(request.url).pathname + new URL(request.url).search)

  test('passes versioned, docs and health paths through unchanged', async () => {
    for (const path of ['/v1/posts', '/v1', '/docs', '/docs/json', '/health']) {
      const response = await withApiPrefix(new Request(`http://api${path}`), echo)
      expect(await response.text()).toBe(path)
      expect(response.headers.get('Deprecation')).toBeNull()
    }
  })

  test('serves a legacy path as /v1 and marks it deprecated', async () => {
    const response = await withApiPrefix(new Request('http://api/chat/listConvos?limit=5'), echo)
    expect(await response.text()).toBe('/v1/chat/listConvos?limit=5')
    expect(response.headers.get('Deprecation')).toBe('true')
    expect(response.headers.get('Link')).toBe('</v1/chat/listConvos>; rel="successor-version"')
  })

  test('keeps method, headers and body for legacy requests', async () => {
    const handle = async (request: Request) =>
      Response.json({ method: request.method, auth: request.headers.get('authorization'), body: await request.text() })
    const response = await withApiPrefix(
      new Request('http://api/posts', { method: 'POST', headers: { authorization: 'Bearer t' }, body: '{"a":1}' }),
      handle
    )
    expect(await response.json()).toEqual({ method: 'POST', auth: 'Bearer t', body: '{"a":1}' })
  })

  test('serves protocol paths without a deprecation notice', async () => {
    for (const path of ['/api/v1/accounts/verify_credentials', '/oauth/client.json', '/xrpc/app.bsky.feed.getFeedSkeleton', '/at/webhook/ingress']) {
      const response = await withApiPrefix(new Request(`http://api${path}`), echo)
      expect(await response.text()).toBe(`/v1${path}`)
      expect(response.headers.get('Deprecation')).toBeNull()
    }
  })

  test('does not treat lookalike paths as versioned', async () => {
    const response = await withApiPrefix(new Request('http://api/v10/x'), echo)
    expect(await response.text()).toBe('/v1/v10/x')
  })
})

describe('normalizeErrorResponse', () => {
  const run = async (response: Response) => {
    const out = await normalizeErrorResponse(response)
    return { status: out.status, type: out.headers.get('content-type'), body: await out.json() }
  }

  test('wraps a plain-text error', async () => {
    expect(await run(new Response('That profile was not found', { status: 404 }))).toEqual({
      status: 404,
      type: 'application/json; charset=utf-8',
      body: apiError('NOT_FOUND', 'That profile was not found')
    })
  })

  test('wraps a legacy { error } body and keeps extra fields as details', async () => {
    const legacy = Response.json({ error: 'Already a member', convoId: 'c1' }, { status: 409 })
    expect((await run(legacy)).body).toEqual(apiError('CONFLICT', 'Already a member', { convoId: 'c1' }))
  })

  test('leaves a standard error body unchanged', async () => {
    const standard = apiError('UNAUTHORIZED', 'You must be signed in to do that')
    expect((await run(Response.json(standard, { status: 401 }))).body).toEqual(standard)
  })

  test('gives an empty error a message from its status', async () => {
    expect((await run(new Response(null, { status: 503 }))).body).toEqual(apiError('SERVICE_UNAVAILABLE', 'SERVICE_UNAVAILABLE'))
  })

  test('keeps headers such as Deprecation', async () => {
    const out = await normalizeErrorResponse(new Response('x', { status: 400, headers: { Deprecation: 'true' } }))
    expect(out.headers.get('Deprecation')).toBe('true')
  })

  test('does not touch successes or non-text bodies', async () => {
    const ok = Response.json({ fine: true })
    expect(await normalizeErrorResponse(ok)).toBe(ok)
    const image = new Response(new Uint8Array([1, 2]), { status: 415, headers: { 'content-type': 'image/png' } })
    expect(await normalizeErrorResponse(image)).toBe(image)
  })
})

describe('isProtocolPath', () => {
  test('matches protocol paths with or without /v1', () => {
    for (const path of ['/api/v1/accounts/verify_credentials', '/v1/api/v1/profile', '/xrpc/x', '/v1/at/webhook/ingress']) {
      expect(isProtocolPath(path)).toBe(true)
    }
    for (const path of ['/v1/bookmarks', '/bookmarks', '/v1/at/feed', '/apiary']) expect(isProtocolPath(path)).toBe(false)
  })
})
