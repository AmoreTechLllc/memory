import type User from "../decorater/User"
import type { JWTPayloadSpec } from "@elysiajs/jwt"

export interface TokenObject {
  user: string
  sessionVersion: number
  jti: string
  exp: number
}

// Version 3 added expiry and a session id; older tokens never expired, so they are no longer accepted.
export const SESSION_TOKEN_VERSION = 3

const DEFAULT_SESSION_TTL_DAYS = 30

// How long a session token is valid, from SESSION_TTL_DAYS (default 30 days).
export function sessionTtlSeconds(env: Record<string, string | undefined> = process.env): number {
  const days = Number(env.SESSION_TTL_DAYS)
  return Math.round((Number.isFinite(days) && days > 0 ? days : DEFAULT_SESSION_TTL_DAYS) * 24 * 60 * 60)
}

// Session token from `Authorization: Bearer <token>`, falling back to the legacy `auth` header.
export function sessionTokenFromHeaders(headers: Record<string, string | undefined>): string {
  const authorization = headers.authorization
  if (typeof authorization === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim())
    if (match?.[1]) return match[1].trim()
  }

  return typeof headers.auth === 'string' ? headers.auth.trim() : ''
}

// A verified payload of the current token version. Expiry itself is checked by jwt.verify.
export function isCurrentSessionToken(value: unknown): value is TokenObject {
  if (!value || typeof value !== 'object') return false
  const payload = value as Record<string, unknown>
  return payload.sessionVersion === SESSION_TOKEN_VERSION
    && typeof payload.user === 'string'
    && typeof payload.jti === 'string' && payload.jti.length > 0
    && typeof payload.exp === 'number'
}

// Claims for a new session token. Signing adds exp (see setup.ts); expiresAtOf reads it back.
export function getTokenObject(user: User): Record<string, string | number> & JWTPayloadSpec {
  const sessionUser = {
    userId: user.userId,
    userName: user.userName,
    endpoint: user.endpoint,
    webId: user.getWebId(),
    atprotoDid: user.atprotoDid,
    atprotoHandle: user.atprotoHandle,
  }

  return {
    user: JSON.stringify(sessionUser),
    sessionVersion: SESSION_TOKEN_VERSION,
    jti: crypto.randomUUID(),
  }
}

// When a signed session token expires, as an ISO date.
export function expiresAtOf(token: string): string {
  const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()) as { exp?: unknown }
  if (typeof payload.exp !== 'number') throw new Error('Session token has no expiry')
  return new Date(payload.exp * 1000).toISOString()
}
