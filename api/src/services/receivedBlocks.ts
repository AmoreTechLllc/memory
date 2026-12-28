import { createHash } from 'node:crypto'
import { and, eq, isNotNull, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { receivedBlocks } from '../db/atBridgeSchema'
import { users } from '../db/schema'
import { subjectHashOf } from './blockMarks'

/**
 * Blocks that other servers tell us about. A fediverse server (Mastodon and others) and a Pod here send the Block to the
 * person who is blocked, so it arrives in their inbox, also when the blocker doesn't use Memory. It is noted here, and
 * blockersOf (blockMarks.ts) then hides the blocker from them everywhere, like any other block.
 *
 * The blocks of an account that uses Memory come from its own Pod instead, which also knows its lists.
 */

type Activity = Record<string, unknown>

const typesOf = (value: unknown): string[] => {
  const type = value && typeof value === 'object' ? (value as Activity).type ?? (value as Activity)['@type'] : null
  return [type].flat().filter((name): name is string => typeof name === 'string').map(name => name.replace(/^as:/, ''))
}
const uriOf = (value: unknown): string | null => {
  const uri = typeof value === 'string' ? value : value && typeof value === 'object' ? (value as Activity).id ?? (value as Activity)['@id'] : null
  return typeof uri === 'string' && /^https?:\/\/\S+$/i.test(uri.trim()) && uri.length <= 2048 ? uri.trim() : null
}
const sameOrigin = (a: string, b: string) => {
  try {
    return new URL(a).origin === new URL(b).origin
  } catch {
    return false
  }
}
const activityHashOf = (uri: string) => createHash('sha256').update(uri).digest('hex')

const isBlock = (value: unknown) => typesOf(value).includes('Block')
/** A Block or the Undo of one: never shown to the person it is about. */
export const isAboutBlock = (activity: unknown): boolean =>
  isBlock(activity) || (typesOf(activity).includes('Undo') && isBlock((activity as Activity).object))

async function readFromOwnPod(actor: string): Promise<boolean> {
  const [row] = await db.select({ id: users.id }).from(users)
    .where(and(eq(sql`lower(${users.webId})`, actor.toLowerCase()), isNotNull(users.podToken))).limit(1)
  return Boolean(row)
}

/**
 * Notes what an activity from this person's inbox says about who blocks them: a Block, its Undo, or a Follow, which
 * nobody sends while they block. The Pod has checked that the actor sent it.
 */
export async function noteReceivedBlock(webId: string, activity: Activity): Promise<void> {
  const actor = uriOf(activity.actor)
  if (!actor || actor.toLowerCase() === webId.toLowerCase()) return
  const id = uriOf(activity.id ?? activity['@id'])
  if (id && !sameOrigin(id, actor)) return
  const subjectHash = subjectHashOf(webId)
  const blocker = actor.toLowerCase()
  const about = (value: unknown) => uriOf(value)?.toLowerCase() === webId.toLowerCase()
  const theirs = and(eq(receivedBlocks.subjectHash, subjectHash), eq(receivedBlocks.blocker, blocker))
  const types = typesOf(activity)

  if (types.includes('Block')) {
    if (!about(activity.object) || await readFromOwnPod(actor)) return
    // One whose Undo came first stays undone.
    await db.insert(receivedBlocks).values({ subjectHash, activityHash: activityHashOf(id ?? blocker), blocker }).onConflictDoNothing()
  } else if (types.includes('Follow')) {
    if (about(activity.object)) await db.update(receivedBlocks).set({ undone: true }).where(theirs)
  } else if (types.includes('Undo')) {
    const undone = activity.object
    const undoneId = uriOf(undone)
    if (isBlock(undone)) {
      if (!about((undone as Activity).object)) return
      await db.update(receivedBlocks).set({ undone: true }).where(theirs)
      if (undoneId && sameOrigin(undoneId, actor)) {
        await db.insert(receivedBlocks).values({ subjectHash, activityHash: activityHashOf(undoneId), blocker, undone: true }).onConflictDoNothing()
      }
    } else if (undoneId) {
      await db.update(receivedBlocks).set({ undone: true }).where(and(theirs, eq(receivedBlocks.activityHash, activityHashOf(undoneId))))
    }
  }
}
