import { gt, isNotNull, and, asc } from 'drizzle-orm'
import { db } from '../db/client'
import { users } from '../db/schema'
import { refreshBlockMarks } from '../routes/atBridge'
import { decryptPodTokenForUser } from './PodTokenService'

/**
 * Reads every account's blocks from its Pod again every few minutes. A block made in the Pod's Settings, a Bluesky app
 * or another ActivityPods app is on the Pod at once, but Memory otherwise learns of it only when the blocker next
 * opens Memory, and until then the blocked person would keep seeing them.
 */

const EVERY_MS = 5 * 60_000
const PAGE = 200
const CONCURRENCY = 4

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
          const token = await decryptPodTokenForUser(user)
          if (!token) continue
          await refresh({ endpoint: user.providerEndpoint, token, webId: user.webId, atprotoDid: user.atprotoDid })
          read += 1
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
