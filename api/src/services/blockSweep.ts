import { gt, isNotNull, and, asc, inArray, or, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { users } from '../db/schema'
import { refreshBlockMarks } from '../routes/atBridge'
import { decryptPodTokenForUser } from './PodTokenService'

/**
 * Reads every account's blocks from its Pod again every few minutes. A block made in the Pod's Settings, a Bluesky app
 * or another ActivityPods app is on the Pod at once, but Memory otherwise learns of it only when the blocker next
 * opens Memory, and until then the blocked person would keep seeing them. The Pod also says at once whose blocks
 * changed (POST /at/webhook/blocks-changed); this pass is for when that doesn't arrive.
 */

const EVERY_MS = 5 * 60_000
const PAGE = 200
const CONCURRENCY = 4

type SweptUser = typeof users.$inferSelect

/** Notes one account's blocks from its Pod; null without a session. Answers whether its lists were read in full. */
async function refreshUser(user: SweptUser, refresh: typeof refreshBlockMarks, relist = false): Promise<boolean | null> {
  const token = await decryptPodTokenForUser(user)
  if (!token) return null
  return refresh({ endpoint: user.providerEndpoint, token, webId: user.webId, atprotoDid: user.atprotoDid }, undefined, { relist })
}

/**
 * When an account's blocks are read after a change: at once, then again for what the first read could not have seen
 * yet (a list whose copy was old), and on while a long list is still being read.
 */
export const FOLLOW_AT_MS = [0, 6_000, 15_000, 30_000, 60_000]
const SURE_READS = 2
const MAX_FOLLOWED = 2_000
const followed = new Map<string, symbol>()

/** Pods read at the same time, however many accounts a changed list touches. */
const MAX_AT_ONCE = 8
let running = 0
const waiting: Array<() => void> = []
async function inTurn<T>(work: () => Promise<T>): Promise<T> {
  if (running >= MAX_AT_ONCE) await new Promise<void>(resolve => { waiting.push(resolve) })
  else running += 1
  try {
    return await work()
  } finally {
    const next = waiting.shift()
    if (next) next()
    else running -= 1
  }
}

/** Reads these accounts' blocks (by WebID or DID) from their Pods now. Doesn't wait, and never throws. */
export function followBlocks(
  accounts: readonly string[],
  { refresh = refreshBlockMarks, delays = FOLLOW_AT_MS }: { refresh?: typeof refreshBlockMarks; delays?: readonly number[] } = {},
): Promise<void> {
  return Promise.all([...new Set(accounts.map(id => id.trim().toLowerCase()).filter(Boolean))].map(async key => {
    if (!followed.has(key) && followed.size >= MAX_FOLLOWED) return
    // A later change starts over, and ends the reads that an earlier one still had to come.
    const turn = Symbol(key)
    followed.set(key, turn)
    let passed = 0
    try {
      for (const [index, delay] of delays.entries()) {
        await new Promise<void>(resolve => { setTimeout(resolve, delay - passed).unref?.() })
        passed = delay
        if (followed.get(key) !== turn) return
        try {
          const found = await db.select().from(users).where(and(isNotNull(users.podToken), or(
            inArray(sql`lower(${users.webId})`, [key]), inArray(sql`lower(${users.atprotoDid})`, [key]))))
          if (!found.length) return
          const whole = await Promise.all(found.map(user => inTurn(() => refreshUser(user, refresh, index === 0))))
          if (index + 1 >= SURE_READS && whole.every(done => done !== false)) return
        } catch (error) {
          console.warn('[block sweep] changed blocks could not be read yet:', error instanceof Error ? error.message : error)
        }
      }
    } finally {
      if (followed.get(key) === turn) followed.delete(key)
    }
  })).then(() => undefined)
}

/** One pass over the accounts with a Pod session. Answers how many were read and how many could not be. */
export async function sweepBlocks(refresh: typeof refreshBlockMarks = refreshBlockMarks): Promise<{ read: number; failed: number }> {
  let read = 0
  let failed = 0
  for (let after = 0; ;) {
    const page = await db.select().from(users)
      .where(and(gt(users.id, after), isNotNull(users.podToken))).orderBy(asc(users.id)).limit(PAGE)
    if (!page.length) return { read, failed }
    after = page[page.length - 1].id
    const queue = [...page]
    await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
      for (let user = queue.shift(); user; user = queue.shift()) {
        try {
          if (await refreshUser(user, refresh) !== null) read += 1
        } catch {
          // Its session ended or its Pod is away: the blocks noted before stay in force.
          failed += 1
        }
      }
    }))
  }
}

export function startBlockSweep(): Timer {
  let running = false
  const run = async () => {
    if (running) return
    running = true
    try {
      const { read, failed } = await sweepBlocks()
      if (failed) console.info('[block sweep] some accounts could not be read', { read, failed })
    } catch (error) {
      console.warn('[block sweep] failed:', error instanceof Error ? error.message : error)
    } finally {
      running = false
    }
  }
  void run()
  const timer = setInterval(() => { void run() }, EVERY_MS)
  timer.unref?.()
  return timer
}
