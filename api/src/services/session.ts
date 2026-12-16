import type User from '../decorater/User'
import { hydrateUserPodToken } from './PodTokenService'
import { isCurrentSessionToken, sessionTokenFromHeaders } from './jwt'

type JwtVerifier = { verify: (token?: string) => Promise<unknown> }

// Loads a verified session token's user into this request's User; false if the token is not a current session.
export async function loadSessionUser(authValue: unknown, user: User): Promise<boolean> {
  if (!isCurrentSessionToken(authValue)) return false
  user.loadUser(JSON.parse(authValue.user))
  await hydrateUserPodToken(user)
  return true
}

// Signs the request's user in from its headers when it carries a valid session token.
export async function signInFromHeaders(
  headers: Record<string, string | undefined>,
  jwt: JwtVerifier,
  user: User
): Promise<boolean> {
  if (user.userId) return true
  const token = sessionTokenFromHeaders(headers)
  if (!token) return false
  return loadSessionUser(await jwt.verify(token), user)
}
