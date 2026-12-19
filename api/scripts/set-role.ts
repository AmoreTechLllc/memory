// Gives an account a role: bun scripts/set-role.ts <username-or-webid> <user|moderator|admin>
import { eq, or } from 'drizzle-orm'
import { db } from '../src/db/client'
import { users } from '../src/db/schema'
import { isRole } from '../src/services/roles'

const [who, role] = process.argv.slice(2)
if (!who || !isRole(role)) {
  console.error('Usage: bun scripts/set-role.ts <username-or-webid> <user|moderator|admin>')
  process.exit(2)
}
// Names aren't unique, so find exactly one account before changing anything.
const matches = await db.select({ id: users.id }).from(users)
  .where(or(eq(users.name, who), eq(users.webId, who))).limit(2)
if (matches.length !== 1) {
  console.error(matches.length ? `More than one account matches ${who}; use the WebID.` : `No account matches ${who}.`)
  process.exit(1)
}
const [row] = await db.update(users).set({ role }).where(eq(users.id, matches[0].id))
  .returning({ name: users.name, webId: users.webId, role: users.role })
console.log(`${row.name} (${row.webId}) is now ${row.role}`)
process.exit(0)
