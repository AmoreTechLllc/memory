let warned = false

/**
 * Browser origins allowed to call the API, from CORS_ORIGINS (comma-separated, e.g. https://app.example.com).
 * Unset means any origin, which is fine for local development; production logs a warning.
 */
export function corsOrigins(env: Record<string, string | undefined> = process.env): string[] | true {
  const origins = (env.CORS_ORIGINS ?? '')
    .split(',')
    .map(origin => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean)
  if (origins.length > 0) return origins
  if (env.NODE_ENV === 'production' && !warned) {
    warned = true
    console.warn('[cors] CORS_ORIGINS is not set: any website can call this API. Set it to the frontend origin(s).')
  }
  return true
}

/**
 * Memory's public ActivityPods and Solid-OIDC documents. Any user's Pod provider reads them from the
 * browser (its approval page fetches the access-need group and each access need), so every origin may
 * read them. Only GET and HEAD, only these exact paths: nothing here takes a session.
 */
const PUBLIC_DOCUMENT_PATH = /^\/(?:activitypods\/app|activitypods\/access-needs\/required(?:\/[A-Za-z0-9_-]{1,64})?|activitypods\/access-need\/[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_-]{1,64}|oauth\/client\.json)$/

export function isPublicDocumentRequest(request: Request): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD' && request.method !== 'OPTIONS') return false
  let pathname: string
  try {
    pathname = new URL(request.url).pathname
  } catch {
    return false
  }
  return PUBLIC_DOCUMENT_PATH.test(pathname)
}

/** The origin policy for the CORS plugin: the configured origins, plus any origin for the public documents. */
export function corsOriginPolicy(env: Record<string, string | undefined> = process.env): Array<string | ((request: Request) => boolean)> | true {
  const origins = corsOrigins(env)
  if (origins === true) return true
  return [...origins, isPublicDocumentRequest]
}
