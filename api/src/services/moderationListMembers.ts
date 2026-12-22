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
const STALE_MS = 60 * 60_000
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

export class ListMemberCache {
  private entries = new Map<string, Entry>()
  private reading = new Map<string, Promise<string[]>>()

  constructor(private readonly now: () => number = Date.now) {}

  /** Drops a list's copy, after its members were changed here, so the change applies at once. */
  forget(scope: string, list: string): void {
    this.entries.delete(`${scope}\n${list}`)
  }

  /** The list's member keys: a fresh copy, or a read (shared while it runs), or on failure a copy under an hour old. */
  async members(scope: string, list: string, read: () => Promise<string[]>): Promise<string[]> {
    const key = `${scope}\n${list}`
    const cached = this.entries.get(key)
    if (cached && this.now() - cached.readAt < FRESH_MS) return cached.keys
    const running = this.reading.get(key)
    if (running) return running
    const request = read()
      .then(keys => {
        this.entries.delete(key)
        this.entries.set(key, { keys, readAt: this.now() })
        while (this.entries.size > MAX_CACHED_LISTS) {
          const oldest = this.entries.keys().next().value
          if (oldest === undefined) break
          this.entries.delete(oldest)
        }
        return keys
      })
      .catch(error => {
        if (cached && this.now() - cached.readAt < STALE_MS) return cached.keys
        throw error
      })
      .finally(() => this.reading.delete(key))
    this.reading.set(key, request)
    return request
  }
}

/**
 * Adds the members of every subscribed list to `into`. A list that can't be read is left out and logged; the
 * account's other lists and single mutes and blocks still apply.
 */
export async function addSubscribedListMembers(
  into: Set<string>,
  subscriptions: ListSubscription[],
  scope: string,
  readList: (subscription: ListSubscription) => Promise<string[]>,
  cache: ListMemberCache,
  log: Pick<Console, 'warn'> = console,
): Promise<void> {
  if (subscriptions.length > MAX_APPLIED_LISTS) {
    log.warn('[Moderation lists] Too many subscribed lists, applying the first', { lists: subscriptions.length, applied: MAX_APPLIED_LISTS })
  }
  const queue = subscriptions.slice(0, MAX_APPLIED_LISTS)
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const subscription = next
      try {
        for (const key of await cache.members(scope, subscription.list, () => readList(subscription))) into.add(key)
      } catch (error) {
        log.warn('[Moderation lists] Members unavailable', { protocol: subscription.protocol, error: String(error) })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker))
}
