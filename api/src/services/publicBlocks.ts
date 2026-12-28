/**
 * Who blocks a viewer on Bluesky. Memory's own marks (blockMarks.ts) only know of people who use it, but on ATProto a
 * block is a public record, so the network's AppView can say who among the people on a page blocks the viewer, one by one
 * or through a list. The fediverse has no such record.
 *
 * A page waits only a moment. What was last known holds while it is asked for again, also while the AppView fails, for up
 * to a day; someone never read before is taken as not blocking until the answer is there.
 */
import { originalAccountId } from './bridgedCopies'
import { BlueskyAppViewClient } from './BlueskyAppViewClient'

const FRESH_MS = 5 * 60_000
const RETRY_MS = 30_000
const HELD_MS = 24 * 60 * 60_000
const WAIT_MS = 500
/** What the AppView takes at once, and how much one page may ask. */
const BATCH = 30
const MAX_BATCHES = 7
const MAX_KEPT = 100_000

type Read = (viewer: string, others: string[]) => Promise<ReadonlySet<string>>
type Answer = { blocks: boolean; readAt: number; askAgainAt: number }

export function createPublicBlocks(read: Read, { waitMs = WAIT_MS, now = Date.now }: { waitMs?: number; now?: () => number } = {}) {
  const kept = new Map<string, Answer>()
  const running = new Map<string, Promise<void>>()

  const keep = (key: string, answer: Answer) => {
    kept.delete(key)
    if (kept.size >= MAX_KEPT) kept.delete(kept.keys().next().value!)
    kept.set(key, answer)
  }

  async function ask(viewer: string, dids: string[]): Promise<void> {
    try {
      const blockers = await read(viewer, dids)
      for (const did of dids) keep(`${viewer} ${did}`, { blocks: blockers.has(did), readAt: now(), askAgainAt: now() + FRESH_MS })
    } catch {
      // The client has logged it.
      for (const did of dids) {
        const last = kept.get(`${viewer} ${did}`)
        keep(`${viewer} ${did}`, { blocks: last?.blocks ?? false, readAt: last?.readAt ?? now(), askAgainAt: now() + RETRY_MS })
      }
    }
  }

  /** Those of these accounts that block the viewer: by DID, or by the address of the fediverse copy of one. Never throws. */
  return async function publiclyBlockedBy(viewer: string | null | undefined, accounts: Iterable<string>): Promise<Set<string>> {
    if (!viewer?.startsWith('did:')) return new Set()
    const ids = [...new Set(accounts)].map(id => [id, originalAccountId(id)] as const).filter(([, did]) => did.startsWith('did:') && did !== viewer)
    const keyOf = (did: string) => `${viewer} ${did}`
    const due = [...new Set(ids.map(([, did]) => did))].filter(did => (kept.get(keyOf(did))?.askAgainAt ?? 0) <= now())
    // Someone another page is asking about already is waited for, not asked for twice.
    const waits = new Set(due.flatMap(did => running.get(keyOf(did)) ?? []))
    const fresh = due.filter(did => !running.has(keyOf(did))).slice(0, BATCH * MAX_BATCHES)
    for (let start = 0; start < fresh.length; start += BATCH) {
      const batch = fresh.slice(start, start + BATCH)
      const asked = ask(viewer, batch).finally(() => { for (const did of batch) running.delete(keyOf(did)) })
      for (const did of batch) running.set(keyOf(did), asked)
      waits.add(asked)
    }
    if (waits.size) {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([Promise.all(waits), new Promise((resolve) => { timer = setTimeout(resolve, waitMs) })])
      clearTimeout(timer)
    }
    return new Set(ids.filter(([, did]) => {
      const answer = kept.get(keyOf(did))
      return answer?.blocks && now() - answer.readAt < HELD_MS
    }).map(([id]) => id))
  }
}

const appView = BlueskyAppViewClient.fromEnv(process.env, console)
export const publiclyBlockedBy = createPublicBlocks((viewer, others) => appView.getBlockersAmong(viewer, others))
