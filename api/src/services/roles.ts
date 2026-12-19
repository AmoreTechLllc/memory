import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { users } from '../db/schema'

export const ROLES = ['user', 'moderator', 'admin'] as const
export type Role = typeof ROLES[number]

const RANK: Record<Role, number> = { user: 0, moderator: 1, admin: 2 }

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value)
}

// WebIDs listed in MEMORY_ADMIN_WEBIDS (comma or whitespace separated) are always admins,
// so a new install can have its first admin without touching the database.
export function adminWebIds(env: Record<string, string | undefined> = process.env): Set<string> {
  return new Set((env.MEMORY_ADMIN_WEBIDS ?? '').split(/[\s,]+/).map(value => value.trim()).filter(Boolean))
}

// The role an account has: the stored one, raised to admin for a listed WebID.
// Anything unknown counts as 'user', so a bad value never grants access.
export function effectiveRole(
  account: { webId: string, role?: string | null },
  admins: Set<string> = adminWebIds(),
): Role {
  if (admins.has(account.webId)) return 'admin'
  return isRole(account.role) ? account.role : 'user'
}

export function hasRole(actual: Role, required: Role): boolean {
  return RANK[actual] >= RANK[required]
}

// Reads the role fresh from the database, so a demotion takes effect on the next request.
export async function currentRole(userId: number): Promise<Role> {
  if (!userId) return 'user'
  const [row] = await db.select({ webId: users.webId, role: users.role }).from(users)
    .where(eq(users.id, userId)).limit(1)
  return row ? effectiveRole(row) : 'user'
}
