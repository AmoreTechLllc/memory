// Versioned API paths, with old unversioned paths still served for existing callers.
export const API_PREFIX = '/v1'
export const DOCS_PATH = '/docs'

// Paths served as they are, outside the versioned API.
const UNPREFIXED = ['/health', DOCS_PATH]

// Paths whose shape an outside protocol fixes (Mastodon clients, OAuth, Bluesky XRPC, pod webhooks): no deprecation notice, errors left as they are.
const PROTOCOL_PATHS = ['/api/v1', '/oauth', '/xrpc', '/.well-known', '/activitypods/webhooks', '/ap/webhook', '/at/webhook', '/media/sidecar']

function matches(pathname: string, path: string): boolean {
  return pathname === path || pathname.startsWith(`${path}/`)
}

// True for a protocol path, versioned or not; those keep the response format their protocol defines.
export function isProtocolPath(pathname: string): boolean {
  const path = matches(pathname, API_PREFIX) ? pathname.slice(API_PREFIX.length) : pathname
  return PROTOCOL_PATHS.some(protocolPath => matches(path, protocolPath))
}

function isUnprefixed(pathname: string): boolean {
  if (pathname === API_PREFIX || pathname.startsWith(`${API_PREFIX}/`)) return true
  return UNPREFIXED.some(path => matches(pathname, path))
}

// Serves an unversioned path as its /v1 equivalent; app paths are marked deprecated, protocol paths are not.
export async function withApiPrefix(
  request: Request,
  handle: (request: Request) => Response | Promise<Response>
): Promise<Response> {
  const url = new URL(request.url)
  if (isUnprefixed(url.pathname)) return handle(request)

  url.pathname = `${API_PREFIX}${url.pathname}`
  const response = await handle(new Request(url, request))
  if (isProtocolPath(url.pathname)) return response
  const headers = new Headers(response.headers)
  headers.set('Deprecation', 'true')
  headers.set('Link', `<${url.pathname}>; rel="successor-version"`)
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}
