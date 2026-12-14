// Only bundled public assets may use Cache Storage. This applies equally to
// default /api routes, custom API prefixes and cross-origin providers.
export function isStaticRequest(request: Request, origin: string, assets: ReadonlySet<string>) {
  if (request.method !== 'GET' || request.cache === 'no-store' ||
      request.headers.has('auth') || request.headers.has('authorization') ||
      request.headers.has('range')) return false
  const url = new URL(request.url)
  if (url.origin !== origin || url.search) return false
  return assets.has(url.href) || /^\/assets\/[^/]+\.(?:js|wasm|data)$/.test(url.pathname)
}
