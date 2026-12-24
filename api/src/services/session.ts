import { eq, lt } from 'drizzle-orm'
import type User from '../decorater/User'
import { db } from '../db/client'
import { revokedSessions } from '../db/schema'
import { hydrateUserPodToken } from './PodTokenService'
import { linkAtprotoIdentityInBackground } from './WebIdProfileService'
import { chatIdentity } from './ProviderAccount'
import { isCurrentSessionToken, sessionTokenFromHeaders, type TokenObject } from './jwt'

type JwtVerifier = { verify: (token?: string) => Promise<unknown> }

export async function isSessionRevoked(jti: string): Promise<boolean> {
  const [row] = await db.select({ jti: revokedSessions.jti }).from(revokedSessions)
    .where(eq(revokedSessions.jti, jti)).limit(1)
  return !!row
}

// Ends one session: its token stops working at once. Also drops records of tokens that have expired.
export async function revokeSession(session: TokenObject): Promise<void> {
  await db.insert(revokedSessions)
    .values({ jti: session.jti, expiresAt: new Date(session.exp * 1000) })
    .onConflictDoNothing()
  await db.delete(revokedSessions).where(lt(revokedSessions.expiresAt, new Date()))
}

// The verified, unexpired, not-logged-out session in these headers, or null.
export async function sessionFromHeaders(
  headers: Record<string, string | undefined>,
  jwt: JwtVerifier,
): Promise<TokenObject | null> {
  const token = sessionTokenFromHeaders(headers)
  if (!token) return null
  const payload = await jwt.verify(token)
  if (!isCurrentSessionToken(payload)) return null
  if (await isSessionRevoked(payload.jti)) return null
  return payload
}

// Loads a session's user into this request's User.
export async function loadSessionUser(session: TokenObject, user: User): Promise<void> {
  user.loadUser(JSON.parse(session.user))
  await hydrateUserPodToken(user)
  // The DID usually appears after sign-up; keep trying in the background until it is linked.
  linkAtprotoIdentityInBackground(user, undefined, () => chatIdentity(user))
}

// Signs the request's user in from its headers when it carries a valid session token.
export async function signInFromHeaders(
  headers: Record<string, string | undefined>,
  jwt: JwtVerifier,
  user: User
): Promise<boolean> {
  if (user.userId) return true
  const session = await sessionFromHeaders(headers, jwt)
  if (!session) return false
  await loadSessionUser(session, user)
  return true
}
