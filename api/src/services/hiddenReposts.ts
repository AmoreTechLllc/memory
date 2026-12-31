/**
 * "Hide reposts": someone's own posts stay in the account's feeds, what they repost doesn't come in through them. Kept
 * by Memory with the account, so it holds on every device; nobody else is told. Someone on both networks is kept by
 * both addresses, for they repost on either. So is the account the bridge keeps on Bluesky for someone on the fediverse,
 * as "<its DID> <the person's address>": it goes when the person does, also while the bridge can't be asked about it.
 */
import { and, eq, inArray, or, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { hiddenReposts } from '../db/schema'
import type User from '../decorater/User'
import { withCopiesOf } from './bridgedCopies'

type Person = { uri: string | null, did: string | null }

const keysOf = ({ uri, did }: Person) => [uri, did].flatMap(id => (id ? [id.toLowerCase()] : []))

/** Whose reposts the account hides, in lower case, their bridged copies included. */
export async function hiddenReposters(user: Pick<User, 'userId'>): Promise<Set<string>> {
  if (!user.userId) return new Set()
  const rows = await db.select({ id: hiddenReposts.accountId }).from(hiddenReposts).where(eq(hiddenReposts.userId, user.userId))
  return withCopiesOf(rows.map(({ id }) => id.split(' ')[0]!))
}

/** For a feed: one that can't look this up still loads, with every repost. */
export const hiddenRepostersOrNone = (user: Pick<User, 'userId'>): Promise<Set<string>> =>
  hiddenReposters(user).catch((error) => {
    console.warn('[hidden reposts] unavailable:', error instanceof Error ? error.message : error)
    return new Set<string>()
  })

export async function hidesRepostsOf(user: Pick<User, 'userId'>, person: Person): Promise<boolean> {
  const hidden = await hiddenRepostersOrNone(user)
  return keysOf(person).some(key => hidden.has(key))
}

export async function setRepostsHidden(user: Pick<User, 'userId'>, person: Person, hidden: boolean, /** Their account on Bluesky that the bridge keeps. */ copy: string | null = null): Promise<void> {
  const keys = keysOf(person)
  if (!keys.length) return
  const uri = person.uri?.toLowerCase()
  if (hidden) await db.insert(hiddenReposts).values([...keys, ...(copy && uri ? [`${copy.toLowerCase()} ${uri}`] : [])].map(accountId => ({ userId: user.userId, accountId }))).onConflictDoNothing()
  else await db.delete(hiddenReposts).where(and(eq(hiddenReposts.userId, user.userId),
    or(inArray(hiddenReposts.accountId, keys), uri ? sql`split_part(${hiddenReposts.accountId}, ' ', 2) = ${uri}` : undefined)))
}
