/**
 * Members of the moderation lists an account subscribes to, as mute or block, so Memory hides their posts the way
 * it hides a single muted or blocked account (Bluesky apps apply mute lists the same way).
 *
 * A subscription is a Pod Settings entry in `blocks` or `mutes` whose subjectProtocol is `atproto-list` (an at://
 * list URI) or `activitypub-list` (a Collection of actors). The Pod reads the members, from its own lists, another
 * Pod's Collection, or Bluesky through the sidecar, at GET /api/dashboard/apps/moderation/lists/members.
 *
 * Lists are public on both protocols, so one read of a list serves every account on the same Pod provider for a few
 * minutes. When a read fails, the last members read stay in force for a while rather than letting the list lapse.
 */

export type ListProtocol = 'atproto-list' | 'activitypub-list'
export type ListSubscription = { list: string; protocol: ListProtocol }

export const LIST_PROTOCOLS: ReadonlySet<string> = new Set(['atproto-list', 'activitypub-list'])
/** At most this many lists are applied per account, the rest are left out (and logged). */
export const MAX_APPLIED_LISTS = 50
const FRESH_MS = 5 * 60_000
const STALE_MS = 24 * 60 * 60_000
const MAX_CACHED_LISTS = 1000
const CONCURRENCY = 4

/** The account's list subscriptions, one per list whatever it is used as, from its blocks and mutes entries. */
export function listSubscriptionsOf(entries: Array<Record<string, unknown>>): ListSubscription[] {
  const seen = new Set<string>()
  const subscriptions: ListSubscription[] = []
  for (const entry of entries) {
    const protocol = typeof entry.subjectProtocol === 'string' ? entry.subjectProtocol.trim() : ''
    const list = typeof entry.subjectCanonicalId === 'string' ? entry.subjectCanonicalId.trim() : ''
    if (!LIST_PROTOCOLS.has(protocol) || !list) continue
    if (protocol === 'atproto-list' ? !list.startsWith('at://') : !/^https:\/\//i.test(list)) continue
    if (seen.has(list)) continue
    seen.add(list)
    subscriptions.push({ list, protocol: protocol as ListProtocol })
  }
  return subscriptions
}

/** Subject keys (actor URIs and DIDs, lower case) from a members answer; anything else is dropped. */
export function memberKeysOf(payload: unknown): string[] {
  const data = payload && typeof payload === 'object' ? (payload as { data?: unknown }).data ?? payload : null
  const members = data && typeof data === 'object' ? (data as { members?: unknown }).members : null
  if (!Array.isArray(members)) return []
  const keys: string[] = []
  for (const member of members) {
    const id = typeof member === 'string'
      ? member
      : member && typeof member === 'object' ? (member as { subjectCanonicalId?: unknown }).subjectCanonicalId : null
    if (typeof id !== 'string') continue
    const key = id.trim().toLowerCase()
    if (key.startsWith('did:') || key.startsWith('https://')) keys.push(key)
  }
  return keys
}

type Entry = { keys: string[]; readAt: number }

/** How long a request waits for lists it has no copy of; later answers are kept for the next request. */
export const FOREGROUND_WAIT_MS = 2500
/** After a failed read, a list is not asked for again for this long (its last copy, if any, stays in force). */
const RETRY_AFTER_MS = 60_000

export class ListMemberCache {
  private entries = new Map<string, Entry>()
  private reading = new Map<string, Promise<string[]>>()
  private failedAt = new Map<string, number>()
  // Bumped when a list is changed here: a read started before that can't write its older answer back.
  private epochs = new Map<string, number>()

  constructor(private readonly now: () => number = Date.now) {}

  /** Whether a copy of the list is kept (fresh or not). */
  has(scope: string, list: string): boolean {
    return this.entries.has(`${scope}\n${list}`)
  }

  /** Drops a list's copy and any read still running, after its members were changed here, so the change applies. */
  forget(scope: string, list: string): void {
    const key = `${scope}\n${list}`
    this.entries.delete(key)
    this.reading.delete(key)
    this.failedAt.delete(key)
    this.epochs.set(key, (this.epochs.get(key) ?? 0) + 1)
  }

  /**
   * The list's member keys. A fresh copy is answered at once; an older copy (under a day) is answered at once
   * while a new read runs behind it; with no copy, the caller waits for the read. A read that failed is not
   * repeated for a minute.
   */
  async members(scope: string, list: string, read: () => Promise<string[]>): Promise<string[]> {
    const key = `${scope}\n${list}`
    const now = this.now()
    const cached = this.entries.get(key)
    if (cached && now - cached.readAt < FRESH_MS) return cached.keys
    const usable = cached && now - cached.readAt < STALE_MS ? cached.keys : null
    const failed = this.failedAt.get(key)
    if (failed !== undefined && now - failed < RETRY_AFTER_MS) {
      if (usable) return usable
      throw new Error('list read failed recently')
    }
    let running = this.reading.get(key)
    if (!running) {
      const epoch = this.epochs.get(key) ?? 0
      const current = () => (this.epochs.get(key) ?? 0) === epoch
      const request: Promise<string[]> = read()
        .then(keys => {
          if (current()) {
            this.failedAt.delete(key)
            this.entries.delete(key)
            this.entries.set(key, { keys, readAt: this.now() })
            while (this.entries.size > MAX_CACHED_LISTS) {
              const oldest = this.entries.keys().next().value
              if (oldest === undefined) break
              this.entries.delete(oldest)
            }
          }
          return keys
        })
        .catch(error => {
          if (current()) this.failedAt.set(key, this.now())
          throw error
        })
        .finally(() => {
          if (this.reading.get(key) === request) this.reading.delete(key)
        })
      this.reading.set(key, request)
      running = request
    }
    if (usable) {
      running.catch(() => { /* The older copy stays in force; the failure is noted above. */ })
      return usable
    }
    return running
  }
}

/**
 * Adds the members of every subscribed list to `into`. A list that can't be read, or isn't read within
 * FOREGROUND_WAIT_MS, is left out of this request (its read goes on and serves the next one) and logged; the
 * account's other lists and single mutes and blocks still apply. Answers whether every list was read.
 */
export async function addSubscribedListMembers(
  into: Set<string>,
  subscriptions: ListSubscription[],
  scope: string,
  readList: (subscription: ListSubscription) => Promise<string[]>,
  cache: ListMemberCache,
  log: Pick<Console, 'warn'> = console,
  waitMs = FOREGROUND_WAIT_MS,
): Promise<boolean> {
  if (subscriptions.length > MAX_APPLIED_LISTS) {
    log.warn('[Moderation lists] Too many subscribed lists, applying the first', { lists: subscriptions.length, applied: MAX_APPLIED_LISTS })
  }
  const applied = subscriptions.slice(0, MAX_APPLIED_LISTS)
  // Only reads over the network wait for a turn (four at a time); a list with a usable copy is applied at once,
  // whatever other lists are doing.
  let running = 0
  const turns: Array<() => void> = []
  const limited = async (subscription: ListSubscription) => {
    if (running >= CONCURRENCY) await new Promise<void>(resolve => turns.push(resolve))
    running += 1
    try {
      return await readList(subscription)
    } finally {
      running -= 1
      turns.shift()?.()
    }
  }
  let open = true
  let left = 0
  let failed = 0
  const each = applied.map(async subscription => {
    try {
      const keys = await cache.members(scope, subscription.list, () => limited(subscription))
      if (!open) return
      for (const key of keys) into.add(key)
    } catch (error) {
      failed += 1
      if (open) log.warn('[Moderation lists] Members unavailable', { protocol: subscription.protocol, error: String(error) })
    }
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const finished = Promise.all(each).then(() => true)
  const deadline = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), waitMs) })
  const allDone = await Promise.race([finished, deadline])
  open = false
  clearTimeout(timer)
  if (!allDone) {
    for (const subscription of applied) if (!cache.has(scope, subscription.list)) left += 1
    log.warn('[Moderation lists] Some lists were still being read, left out of this request', { waiting: left })
  }
  return allDone && failed === 0 && applied.length === subscriptions.length
}
