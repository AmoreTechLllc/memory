/**
 * Whether Bridgy Fed keeps a Bluesky account for someone on the fediverse. If so, their reactions to a post that the bridge
 * has on both networks are made on Bluesky too, by that account, and must not be counted a second time.
 *
 * The bridge names those accounts after the person, `<user>.<host>.ap.brid.gy`, and gives out no other handle under that
 * name, so the AppView having one is proof. Someone who gave that account a handle of their own isn't found, nor someone
 * whose server's addresses don't hold their user name.
 *
 * Nothing waits for an answer: whoever isn't known yet is looked up for the next time.
 */
import { BlueskyAppViewClient } from './BlueskyAppViewClient'

const HOUR = 60 * 60_000
const FOUND_MS = 24 * HOUR
const NONE_MS = HOUR
const RETRY_MS = 60_000
const MAX_KNOWN = 20_000
const MAX_WAITING = 1_000
const BATCH = 25

/** The handle the bridge gives someone, from their address (`/users/ada`, `/@ada`); null when it can't give one. Exported for tests. */
export function bridgedHandle(actor: string): string | null {
  if (!URL.canParse(actor)) return null
  const url = new URL(actor)
  if (url.protocol !== 'https:' || url.port || url.search || url.hash || url.username || url.password) return null
  const user = (url.pathname.split('/').filter(Boolean).pop() ?? '').replace(/^@/, '').replace(/[_~]/g, '-')
  const handle = `${user}.${url.hostname}.ap.brid.gy`.toLowerCase()
  return /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i.test(user) && handle.length <= 253 ? handle : null
}

export function createBridgedPeople(findHandles: (handles: string[]) => Promise<ReadonlySet<string>>, now: () => number = Date.now) {
  const known = new Map<string, { bridged: boolean, until: number }>()
  const waiting = new Set<string>()
  let reading: Promise<void> | null = null

  function keep(handle: string, bridged: boolean, forMs: number): void {
    known.delete(handle)
    if (known.size >= MAX_KNOWN) known.delete(known.keys().next().value as string)
    known.set(handle, { bridged, until: now() + forMs })
  }

  async function read(): Promise<void> {
    while (waiting.size) {
      const batch = [...waiting].slice(0, BATCH)
      try {
        const found = await findHandles(batch)
        for (const handle of batch) keep(handle, found.has(handle), found.has(handle) ? FOUND_MS : NONE_MS)
      } catch (error) {
        console.warn('[bridged people] could not be looked up:', error instanceof Error ? error.message : error)
        // What was known stays so meanwhile.
        for (const handle of batch) keep(handle, known.get(handle)?.bridged ?? false, RETRY_MS)
      }
      for (const handle of batch) waiting.delete(handle)
    }
  }

  return {
    /** Those of these people known to have an account of the bridge. */
    withBridgedAccount(actors: readonly string[]): Set<string> {
      const found = new Set<string>()
      for (const actor of new Set(actors)) {
        const handle = bridgedHandle(actor)
        if (!handle) continue
        const answer = known.get(handle)
        if (answer?.bridged) found.add(actor)
        if ((!answer || answer.until <= now()) && waiting.size < MAX_WAITING) waiting.add(handle)
      }
      if (waiting.size) reading ??= read().finally(() => { reading = null })
      return found
    },
    /** Settles when nobody is being looked up. For tests. */
    settled: async () => { await reading },
  }
}

const appView = BlueskyAppViewClient.fromEnv(process.env, console)
export const { withBridgedAccount } = createBridgedPeople(handles => appView.getKnownHandles(handles))
