import Elysia from 'elysia'
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { users } from '../db/schema'
import setupPlugin from './setup'
import User from '../decorater/User'
import { expiresAtOf, getTokenObject } from '../services/jwt'
import { syncAtprotoIdentity } from '../services/WebIdProfileService'
import { localeFromHeaders, translate } from '../i18n'
import { decryptPodTokenForUser, toPublicUser } from '../services/PodTokenService'
import { encryptToken } from '../services/TokenVault'
import { askTokenEndpoint, newDpopKey, storePodSignIn } from '../services/podSession'
import { getMemoryAppUri } from '../services/ActivityPodsNotifications'
import { isViablePodProvider } from '../types/enums'

/**
 * How long (in ms) to wait for the ATProto identity link before issuing the
 * session token without it.  The link will be retried on the next sign-in.
 * Kept short so authentication latency stays acceptable.
 */
const ATPROTO_LINK_DEADLINE_MS = 1_500
/** The code exchange, the one call a sign-in can't do without. */
const TOKEN_TIMEOUT_MS = 15_000
const SERVER_SIDE_PROVIDER_HOST_FALLBACK = 'host.docker.internal'

const oidcAuthPlugin = new Elysia({ prefix: '/oidc-auth' })
  .use(setupPlugin)
  .post('/callback', async ({ body, jwt, set, headers }) => {
    const locale = localeFromHeaders(headers)
    const fail = (status: number, key: string) => {
      set.status = status
      return translate(locale, key)
    }

    const payload = body as Record<string, unknown>

    // -----------------------------------------------------------------------
    // Phase 1 — OIDC Prepare
    // When `code` is absent the client is initiating the flow.  We fetch the
    // provider's OIDC discovery document and construct the authorization URL
    // using the Memory app's stable client_id (its Solid OIDC client document).
    // -----------------------------------------------------------------------
    if (typeof payload.code !== 'string') {
      const providerEndpoint = String(payload.providerEndpoint || '')
      const redirectUri = String(payload.redirectUri || '')
      const state = String(payload.state || '')
      const codeChallenge = String(payload.codeChallenge || '')

      if (!providerEndpoint || !redirectUri || !state || !codeChallenge) {
        return fail(400, 'oidc.missingPrepareParams')
      }
      if (!isViablePodProvider(providerEndpoint)) {
        return fail(422, 'oidc.unsupportedProvider')
      }

      try {
          const { metadata } = await fetchOidcDiscovery(providerEndpoint)

        // ActivityPods identifies an app by its application URI: the provider reads the
        // client document from that URI and keys app registrations, grants and
        // app-status on the token's azp, which is this client_id.
        const clientId = getMemoryAppUri()

        const authorizationUrl = new URL(metadata.authorization_endpoint)
        authorizationUrl.searchParams.set('client_id', clientId)
        authorizationUrl.searchParams.set('redirect_uri', redirectUri)
        authorizationUrl.searchParams.set('response_type', 'code')
        authorizationUrl.searchParams.set('scope', 'openid profile webid offline_access')
        authorizationUrl.searchParams.set('code_challenge', codeChallenge)
        authorizationUrl.searchParams.set('code_challenge_method', 'S256')
        authorizationUrl.searchParams.set('state', state)
        // ActivityPods opens its own sign-up form (not the login form) for this authorization request
        // when it carries is_signup=true, so a new account is made on the Pod provider's page.
        // prompt=login makes the provider show that form even when the browser is already signed in
        // there; otherwise the remembered session would answer for an existing account.
        // prompt=consent keeps offline_access in the request (OpenID Connect Core, 11), so the Pod gives the
        // refresh token that renews this sign-in. The Pod answers both on its one page: "Continue" there is the consent.
        const signup = payload.signup === true
        if (signup) authorizationUrl.searchParams.set('is_signup', 'true')
        authorizationUrl.searchParams.set('prompt', signup ? 'login consent' : 'consent')

        return {
          authorizationUrl: authorizationUrl.toString(),
          clientId
        }
      } catch (e) {
        console.error('Error while preparing OIDC login: ', e)
        return fail(500, 'oidc.unableToPrepare')
      }
    }

    // -----------------------------------------------------------------------
    // Phase 2 — OIDC Callback (authorization code exchange)
    // -----------------------------------------------------------------------
    const providerEndpoint = String(payload.providerEndpoint || '')
    const redirectUri = String(payload.redirectUri || '')
    const clientId = String(payload.clientId || '')
    const code = String(payload.code || '')
    const codeVerifier = String(payload.codeVerifier || '')

    if (!providerEndpoint || !redirectUri || !clientId || !code || !codeVerifier) {
      return fail(400, 'oidc.missingCallbackParams')
    }
    if (!isViablePodProvider(providerEndpoint)) {
      return fail(422, 'oidc.unsupportedProvider')
    }

    try {
      const { metadata, resolvedProviderEndpoint } = await fetchOidcDiscovery(providerEndpoint)

      // The Pod ties the sign-in to this key (RFC 9449), which stays on this server.
      const tokenEndpoint = rewriteUrlOrigin(metadata.token_endpoint, resolvedProviderEndpoint)
      const dpopKey = newDpopKey()
      const { status, body: tokens } = await askTokenEndpoint(tokenEndpoint, dpopKey, {
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: codeVerifier
      }, TOKEN_TIMEOUT_MS)
      if (status !== 200) throw new Error(`The token endpoint answered ${status}: ${String(tokens?.error ?? 'no reason given')}`)

      // ActivityPods authenticates app requests with the ID token (Solid-OIDC):
      // its solid-oidc service verifies that JWT and reads webid and azp from it.
      // The access token is opaque to the Pod, so it is never used as the Pod token.
      const podToken = tokens?.id_token
      if (typeof podToken !== 'string') {
        return fail(400, 'oidc.unusableAccessToken')
      }

      const claims = decodeJwtPayload(podToken)
      const webId = claims.webid || claims.sub

      if (!webId || !isWebIdOnProvider(webId, resolvedProviderEndpoint, providerEndpoint)) {
        return fail(400, 'oidc.unusableAccessToken')
      }

      // Upsert the local user record keyed on WebID, and keep the Pod token
      // server-side (encrypted) so protected handlers can act on the user's Pod.
      const encryptedPodToken = encryptToken(podToken)
      let dbUser = await db.transaction(async tx => {
        let [row] = await tx
          .update(users)
          .set({ podToken: encryptedPodToken })
          .where(eq(users.webId, webId))
          .returning()
        if (!row) {
          [row] = await tx
            .insert(users)
            .values({
              name: getNameFromWebId(webId),
              email: `${Buffer.from(webId).toString('base64url')}@memory.local`,
              webId,
              providerEndpoint,
              podToken: encryptedPodToken
            })
            .returning()
        }
        await storePodSignIn(tx, row.id, {
          refreshToken: typeof tokens?.refresh_token === 'string' ? tokens.refresh_token : null,
          dpopKey,
          clientId,
          tokenEndpoint,
        })
        return row
      })
      // Noted with its key, for the requests below that carry it.
      await decryptPodTokenForUser(dbUser)

      // -----------------------------------------------------------------------
      // ATProto identity linking
      //
      // Attempt to link the user's ATProto DID/handle by fetching their WebID
      // profile and reading the schema:sameAs / alsoKnownAs triples written by
      // the mastopod federation sidecar.
      //
      // We race against ATPROTO_LINK_DEADLINE_MS so sign-in latency stays
      // acceptable.  If the deadline is exceeded the token is issued without
      // ATProto data; the identity will be linked on the next sign-in.
      // Authentication MUST succeed regardless of whether linking succeeds.
      // -----------------------------------------------------------------------
      const syncPromise = syncAtprotoIdentity(dbUser, webId, podToken)
      const deadline = new Promise<null>((resolve) =>
        setTimeout(() => resolve(null), ATPROTO_LINK_DEADLINE_MS)
      )
      const synced = await Promise.race([syncPromise, deadline])
      if (synced) {
        dbUser = synced
      }

      // Pod-native write credentials stay server-side. Protected handlers
      // hydrate them from the encrypted users.pod_token column when needed.
      const tokenObject = getTokenObject(new User(dbUser))
      const token = await jwt.sign(tokenObject)

      // Same session shape as /signin, so every frontend knows when the session ends.
      return {
        token,
        expiresAt: expiresAtOf(token),
        user: toPublicUser(dbUser)
      }
    } catch (e) {
      console.error('Error while completing OIDC login: ', e)
      return fail(500, 'oidc.unableToComplete')
    }
  })

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function decodeJwtPayload(token: string): Record<string, string> {
  const [, payload] = token.split('.')
  if (!payload) throw new Error('Invalid JWT payload')
  const normalized = payload.replace(/-/g, '+').replace(/_/g, '/')
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=')
  return JSON.parse(Buffer.from(padded, 'base64').toString('utf8')) as Record<string, string>
}

/**
 * A WebID returned by a provider must live on that provider, so a token from
 * one allowed provider can never sign someone in as another provider's user.
 */
function isWebIdOnProvider(webId: string, ...providerEndpoints: string[]): boolean {
  try {
    const webIdOrigin = new URL(webId).origin
    return providerEndpoints.some(endpoint => new URL(endpoint).origin === webIdOrigin)
  } catch {
    return false
  }
}

function getNameFromWebId(webId: string): string {
  try {
    const url = new URL(webId)
    const segment = url.pathname.split('/').filter(Boolean).at(-1)
    return segment || url.hostname
  } catch {
    return webId
  }
}

async function fetchOidcDiscovery(providerEndpoint: string): Promise<{
  metadata: Record<string, string>
  resolvedProviderEndpoint: string
}> {
  const candidateEndpoints = [providerEndpoint]

  try {
    const parsed = new URL(providerEndpoint)
    if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') {
      parsed.hostname = SERVER_SIDE_PROVIDER_HOST_FALLBACK
      candidateEndpoints.push(parsed.toString().replace(/\/$/, ''))
    }
  } catch {
    // Fall through to the original endpoint only.
  }

  let lastError: unknown
  for (const endpoint of candidateEndpoints) {
    try {
      const response = await fetch(`${endpoint.replace(/\/$/, '')}/.well-known/openid-configuration`)
      if (!response.ok) {
        throw new Error(await response.text())
      }

      return {
        metadata: (await response.json()) as Record<string, string>,
        resolvedProviderEndpoint: endpoint.replace(/\/$/, '')
      }
    } catch (error) {
      lastError = error
    }
  }

  throw lastError instanceof Error ? lastError : new Error('Unable to fetch OIDC discovery document')
}

function rewriteUrlOrigin(url: string, newOrigin: string) {
  try {
    const parsed = new URL(url)
    const replacement = new URL(newOrigin)
    parsed.protocol = replacement.protocol
    parsed.hostname = replacement.hostname
    parsed.port = replacement.port
    return parsed.toString()
  } catch {
    return url
  }
}

export default oidcAuthPlugin
