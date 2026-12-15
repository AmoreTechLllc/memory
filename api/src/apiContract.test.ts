import { describe, expect, test } from 'bun:test'
import { apiError, toApiError } from './errors'
import { withApiPrefix } from './apiPrefix'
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
