import { and, eq } from 'drizzle-orm'
import User from '../decorater/User'
import { db } from '../db/client'
import { podSessions, users } from '../db/schema'
import type { SelectUsers } from '../types'
import { effectiveRole, type Role } from './roles'
import { rememberPodSession } from './podSession'
import {
  decryptToken,
  encryptToken,
  shouldReencryptSecret,
} from './TokenVault'

export type PublicUser = Omit<SelectUsers, 'podToken' | 'role'> & { role: Role }

// What the browser may see of an account: no Pod token, and the role it actually has
// (MEMORY_ADMIN_WEBIDS included), for showing or hiding admin screens. The server
// still checks the role itself on every admin request.
export function toPublicUser(user: SelectUsers): PublicUser {
  const { podToken: _podToken, ...publicUser } = user
  return { ...publicUser, role: effectiveRole(user) }
}

async function opportunisticallyReencryptPodToken(userId: number, storedToken: string, plainToken: string) {
  if (!shouldReencryptSecret(storedToken)) return

  try {
    await db
      .update(users)
      .set({ podToken: encryptToken(plainToken) })
      // Only the token as read: a sign-in or a renewal may have put a new one in its place.
      .where(and(eq(users.id, userId), eq(users.podToken, storedToken)))
  } catch (error) {
    console.warn('[PodTokenService] Unable to re-encrypt legacy Pod token', {
      userId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

export async function decryptPodTokenForUser(user: SelectUsers): Promise<string | null> {
  const [row] = user.podToken
    ? await db.select().from(podSessions).where(eq(podSessions.userId, user.id)).limit(1)
    : []
  return readPodToken(user, row)
}

/** The account's Pod token, noted with what renews it, so requests that carry it can be signed and renewed. */
async function readPodToken(user: SelectUsers, session: typeof podSessions.$inferSelect | null | undefined): Promise<string | null> {
  const token = decryptToken(user.podToken)
  if (!token || !user.podToken) return token
  await opportunisticallyReencryptPodToken(user.id, user.podToken, token)
  rememberPodSession(user, token, session)
  return token
}

export async function hydrateUserPodToken(user: User): Promise<void> {
  if (!user.userId) {
    user.token = ''
    return
  }

  const [found] = await db
    .select({ dbUser: users, session: podSessions })
    .from(users)
    .leftJoin(podSessions, eq(podSessions.userId, users.id))
    .where(eq(users.id, user.userId))
    .limit(1)

  if (!found) {
    user.token = ''
    return
  }
  const { dbUser, session } = found

  user.userName = dbUser.name
  user.endpoint = dbUser.providerEndpoint
  user.webId = dbUser.webId
  user.atprotoDid = dbUser.atprotoDid ?? null
  user.atprotoHandle = dbUser.atprotoHandle ?? null
  user.token = (await readPodToken(dbUser, session)) ?? ''
}
