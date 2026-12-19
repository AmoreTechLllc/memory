/**
 * Solid-OIDC client metadata for Memory.
 *
 * ActivityPods identifies an application by its application URI: the pod
 * provider fetches that URI with the request header
 * `JsonLdContext: https://www.w3.org/ns/solid/oidc-context.jsonld` to read the
 * client document, and the `azp` claim of every token it issues is that URI.
 * App registrations, grants and `/.well-known/app-status` are all keyed on it,
 * so Memory must sign in with `client_id` equal to its application URI.
 */

export const SOLID_OIDC_CONTEXT = 'https://www.w3.org/ns/solid/oidc-context.jsonld'

const LOCAL_FRONTEND_ORIGINS = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:5174',
  'http://127.0.0.1:5174',
]

function trimSlash(value: string): string {
  return value.trim().replace(/\/$/, '')
}

/**
 * Frontend origins allowed as OIDC redirect targets. Local Vite origins are
 * only listed outside production: in production they would let any program on
 * a user's machine complete a sign-in under Memory's client id.
 */
export function getFrontendOrigins(env: NodeJS.ProcessEnv = process.env): string[] {
  const configured = [
    env.FRONTEND_URL || '',
    ...(env.FRONTEND_URLS || '').split(','),
  ]
    .map(trimSlash)
    .filter(value => value.length > 0)

  const local = env.NODE_ENV === 'production' ? [] : LOCAL_FRONTEND_ORIGINS
  return Array.from(new Set([...configured, ...local]))
}

export function isSolidOidcContextRequest(headerValue: string | null | undefined): boolean {
  return typeof headerValue === 'string' && headerValue.trim() === SOLID_OIDC_CONTEXT
}

export function buildOidcClientDocument(clientId: string, env: NodeJS.ProcessEnv = process.env) {
  const origins = getFrontendOrigins(env)
  return {
    '@context': SOLID_OIDC_CONTEXT,
    client_id: clientId,
    client_name: 'Memory',
    redirect_uris: origins.map(origin => `${origin}/auth/callback`),
    post_logout_redirect_uris: origins,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    application_type: 'web',
    token_endpoint_auth_method: 'none',
    scope: 'openid profile webid offline_access',
  }
}
