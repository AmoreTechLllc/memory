import { buildApiHeaders, getApiBaseUrl } from '@/controller/http'
import type { SignInResponse } from '@/types/api'

const TRANSACTION_STORAGE_KEY = 'memory.oidc.transaction'
const API_BASE_URL = getApiBaseUrl()

export const DEFAULT_PROVIDER_ENDPOINT = import.meta.env.VITE_POD_PROVIDER_BASE_URL || 'http://localhost:3000'

interface OidcMetadata {
  authorizationUrl: string
  clientId: string
}

interface OidcTransaction {
  state: string
  codeVerifier: string
  issuer: string
  providerEndpoint: string
  redirectUri: string
  clientId: string
}

export type OidcCallbackResult = SignInResponse

function decodeJwt(token: string): any {
  try {
    const base64Url = token.split('.')[1]
    const base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/')
    const jsonPayload = decodeURIComponent(
      atob(base64)
        .split('')
        .map(c => '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2))
        .join('')
    )
    return JSON.parse(jsonPayload)
  } catch (e) {
    throw new Error('Failed to decode JWT token: ' + e)
  }
}

export async function beginOidcSignIn(providerEndpoint = DEFAULT_PROVIDER_ENDPOINT) {
  const redirectUri = getRedirectUri()
  const state = randomString()
  const codeVerifier = randomString()
  const codeChallenge = await sha256Base64Url(codeVerifier)

  // OIDC Discovery
  const normalizedProvider = providerEndpoint.replace(/\/$/, '')
  // If providerEndpoint matches the local backend/port, fetch from proxied /social to avoid CORS issues
  const isLocalPod = providerEndpoint.includes('localhost:3000') || providerEndpoint.includes('127.0.0.1:3000')
  const discoveryUrl = isLocalPod
    ? '/social/.well-known/openid-configuration'
    : `${normalizedProvider}/.well-known/openid-configuration`

  const discoveryResponse = await fetch(discoveryUrl)
  if (!discoveryResponse.ok) {
    throw new Error(`Failed to fetch OIDC discovery document from ${discoveryUrl}`)
  }
  const config = await discoveryResponse.json()

  const clientId = `${window.location.origin}/oauth/client.json`

  saveTransaction({
    state,
    codeVerifier,
    issuer: providerEndpoint,
    providerEndpoint,
    redirectUri,
    clientId
  })

  const authUrl = new URL(config.authorization_endpoint)
  authUrl.searchParams.set('response_type', 'code')
  authUrl.searchParams.set('client_id', clientId)
  authUrl.searchParams.set('redirect_uri', redirectUri)
  authUrl.searchParams.set('scope', 'openid profile webid offline_access')
  authUrl.searchParams.set('state', state)
  authUrl.searchParams.set('code_challenge', codeChallenge)
  authUrl.searchParams.set('code_challenge_method', 'S256')

  window.location.assign(authUrl.toString())
}

export async function finishOidcSignIn(search: string): Promise<OidcCallbackResult> {
  const params = new URLSearchParams(search)
  const code = params.get('code')
  const state = params.get('state')
  const error = params.get('error')
  const errorDescription = params.get('error_description')

  if (error) {
    throw new Error(errorDescription || error)
  }

  if (!code || !state) {
    throw new Error('Missing authorization response parameters')
  }

  const transaction = loadTransaction()
  clearTransaction()

  if (!transaction) {
    throw new Error('Missing OIDC transaction state')
  }

  if (transaction.state !== state) {
    throw new Error('Invalid OIDC state')
  }

  // OIDC Discovery to get token endpoint
  const normalizedProvider = transaction.providerEndpoint.replace(/\/$/, '')
  const isLocalPod = transaction.providerEndpoint.includes('localhost:3000') || transaction.providerEndpoint.includes('127.0.0.1:3000')
  const discoveryUrl = isLocalPod
    ? '/social/.well-known/openid-configuration'
    : `${normalizedProvider}/.well-known/openid-configuration`

  const discoveryResponse = await fetch(discoveryUrl)
  if (!discoveryResponse.ok) {
    throw new Error('Failed to fetch OIDC discovery document for token exchange')
  }
  const config = await discoveryResponse.json()

  // Use proxy for token exchange if local
  let tokenEndpoint = config.token_endpoint
  if (isLocalPod) {
    tokenEndpoint = tokenEndpoint.replace(/^(https?:\/\/)?(localhost|127\.0\.0\.1):3000/, '/social')
  }

  const tokenBody = new URLSearchParams()
  tokenBody.set('grant_type', 'authorization_code')
  tokenBody.set('code', code)
  tokenBody.set('redirect_uri', transaction.redirectUri)
  tokenBody.set('client_id', transaction.clientId)
  tokenBody.set('code_verifier', transaction.codeVerifier)

  const tokenResponse = await fetch(tokenEndpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: tokenBody.toString()
  })

  if (!tokenResponse.ok) {
    const errorText = await tokenResponse.text()
    throw new Error(`Token exchange failed: ${errorText}`)
  }

  const tokenData = await tokenResponse.json()

  // Decode ID token to find WebID
  const decodedIdToken = decodeJwt(tokenData.id_token)
  const webId = decodedIdToken.webid || decodedIdToken.sub
  if (!webId) {
    throw new Error('Could not find WebID in ID token claims')
  }

  let name = decodedIdToken.name || ''
  const email = decodedIdToken.email || ''
  let atprotoDid: string | null = null
  let atprotoHandle: string | null = null

  // Fetch the user's WebID profile to resolve metadata if possible
  try {
    const fetchWebIdUrl = isLocalPod
      ? webId.replace(/^(https?:\/\/)?(localhost|127\.0\.0\.1):3000/, '/social')
      : webId

    const profileResponse = await fetch(fetchWebIdUrl, {
      headers: {
        Authorization: `Bearer ${tokenData.access_token}`,
        Accept: 'application/ld+json, application/json'
      }
    })
    if (profileResponse.ok) {
      const profile = await profileResponse.json()
      name = profile.name || profile['vcard:fn'] || profile['foaf:name'] || profile['schema:name'] || name
      atprotoDid = profile.atprotoDid || profile['schema:sameAs'] || profile['alsoKnownAs'] || null
      atprotoHandle = profile.atprotoHandle || profile['foaf:account'] || null
    }
  } catch (profileError) {
    console.warn('Failed to fetch profile metadata from WebID:', profileError)
  }

  return {
    token: tokenData.access_token,
    user: {
      id: 1, // local mock ID or database ID
      name: name || webId.split('/').pop() || 'User',
      webId,
      email,
      providerEndpoint: transaction.providerEndpoint,
      atprotoDid,
      atprotoHandle
    }
  }
}

function getRedirectUri() {
  return new URL('/auth/callback', window.location.origin).toString()
}

function saveTransaction(transaction: OidcTransaction) {
  sessionStorage.setItem(TRANSACTION_STORAGE_KEY, JSON.stringify(transaction))
}

function loadTransaction(): OidcTransaction | null {
  const raw = sessionStorage.getItem(TRANSACTION_STORAGE_KEY)
  if (!raw) {
    return null
  }

  return JSON.parse(raw) as OidcTransaction
}

function clearTransaction() {
  sessionStorage.removeItem(TRANSACTION_STORAGE_KEY)
}

function randomString() {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return base64UrlEncode(bytes)
}

async function sha256Base64Url(input: string) {
  const bytes = new TextEncoder().encode(input)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return base64UrlEncode(new Uint8Array(digest))
}

function base64UrlEncode(bytes: Uint8Array) {
  const binary = Array.from(bytes, byte => String.fromCharCode(byte)).join('')
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}
