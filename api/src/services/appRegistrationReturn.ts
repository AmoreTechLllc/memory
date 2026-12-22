import crypto from 'node:crypto'
import { getFrontendOrigins } from './oidcClientDocument'
import { getJwtSecret } from './jwtSecret'

/**
 * Sends a user back to the Memory frontend they started from after they approve Memory on their Pod.
 *
 * The Pod returns to Memory's single authorization callback, which carries no query, so the frontend's
 * origin travels in a short-lived cookie on the API's own origin. The cookie is set on a top-level visit to
 * an API address that Memory signed for that frontend and that Pod page, so nobody can make the API send a
 * browser to a frontend Memory doesn't list, or on to a page Memory didn't name.
 */

const RETURN_COOKIE = 'memory_app_return'
const COOKIE_PATH = '/activitypods'
const LINK_LIFETIME_SECONDS = 30 * 60
const MAX_LINK_LENGTH = 4096

function trimSlash(value: string) {
  return value.trim().replace(/\/$/, '')
}

function getApiUrl() {
  return (process.env.API_URL || `http://localhost:${process.env.API_PORT || 8796}`).replace(/\/$/, '')
}

function getSecret() {
  return process.env.ACTIVITYPODS_WEBHOOK_SECRET?.trim() || getJwtSecret()
}

function sign(payload: string) {
  return crypto.createHmac('sha256', getSecret()).update(`app-return:${payload}`).digest('base64url')
}

function sameSignature(a: string, b: string) {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && crypto.timingSafeEqual(new Uint8Array(left), new Uint8Array(right))
}

/** The origin of a frontend Memory lists (FRONTEND_URL or FRONTEND_URLS), or null. */
export function listedFrontendOrigin(value: string | null | undefined): string | null {
  if (typeof value !== 'string' || !value) return null
  let origin: string
  try {
    origin = new URL(value).origin
  } catch {
    return null
  }
  return getFrontendOrigins().map(trimSlash).includes(origin) ? origin : null
}

function isHttpUrl(value: string) {
  try {
    const url = new URL(value)
    const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'
    return url.protocol === 'https:' || (url.protocol === 'http:' && loopback && process.env.NODE_ENV !== 'production')
  } catch {
    return false
  }
}

/**
 * The address a frontend opens to approve Memory on the Pod: an API hop that remembers the frontend and goes
 * on to the Pod's page. Without a listed frontend, the Pod's page itself (the callback then uses FRONTEND_URL).
 */
export function authorizeUrlFor(podAuthorizeUrl: string, frontendOrigin: string | null | undefined, now = Date.now()): string {
  const frontend = listedFrontendOrigin(frontendOrigin)
  if (!frontend || !isHttpUrl(podAuthorizeUrl)) return podAuthorizeUrl
  const payload = Buffer.from(JSON.stringify({
    to: podAuthorizeUrl,
    frontend,
    exp: Math.floor(now / 1000) + LINK_LIFETIME_SECONDS,
  })).toString('base64url')
  const url = new URL(`${getApiUrl()}/activitypods/authorize`)
  url.searchParams.set('state', `${payload}.${sign(payload)}`)
  return url.toString()
}

/** Reads a signed authorize link; null when it is forged, expired or names a frontend Memory no longer lists. */
export function readAuthorizeState(state: string | null | undefined, now = Date.now()): { to: string; frontend: string } | null {
  if (typeof state !== 'string' || !state || state.length > MAX_LINK_LENGTH) return null
  const dot = state.lastIndexOf('.')
  if (dot <= 0) return null
  const payload = state.slice(0, dot)
  const signature = state.slice(dot + 1)
  if (!sameSignature(signature, sign(payload))) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  const value = parsed as { to?: unknown; frontend?: unknown; exp?: unknown }
  if (typeof value.to !== 'string' || typeof value.frontend !== 'string' || typeof value.exp !== 'number') return null
  if (value.exp * 1000 < now) return null
  if (!isHttpUrl(value.to)) return null
  const frontend = listedFrontendOrigin(value.frontend)
  if (!frontend) return null
  return { to: value.to, frontend }
}

function secureCookie() {
  return getApiUrl().startsWith('https://')
}

/** The Set-Cookie header that remembers the frontend until the Pod sends the user back. */
export function returnCookieHeader(frontend: string) {
  return [
    `${RETURN_COOKIE}=${encodeURIComponent(frontend)}`,
    `Path=${COOKIE_PATH}`,
    `Max-Age=${LINK_LIFETIME_SECONDS}`,
    'HttpOnly',
    'SameSite=Lax',
    ...(secureCookie() ? ['Secure'] : []),
  ].join('; ')
}

/** The Set-Cookie header that forgets it once used. */
export function clearReturnCookieHeader() {
  return [
    `${RETURN_COOKIE}=`,
    `Path=${COOKIE_PATH}`,
    'Max-Age=0',
    'HttpOnly',
    'SameSite=Lax',
    ...(secureCookie() ? ['Secure'] : []),
  ].join('; ')
}

/** The remembered frontend from a Cookie header, when Memory still lists it. */
export function returnFrontendFromCookies(cookieHeader: string | null | undefined): string | null {
  if (typeof cookieHeader !== 'string' || !cookieHeader) return null
  for (const part of cookieHeader.split(';')) {
    const [name, ...rest] = part.trim().split('=')
    if (name !== RETURN_COOKIE) continue
    try {
      return listedFrontendOrigin(decodeURIComponent(rest.join('=')))
    } catch {
      return null
    }
  }
  return null
}
