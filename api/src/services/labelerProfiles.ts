import { BlueskyAppViewClient, type BlueskyProfileView } from './BlueskyAppViewClient'
import { plainText } from '../utils/plainText'

/** What a labeler's own account says about it, for the list of labelers. Null where the account doesn't say. */
export type LabelerProfile = { name: string | null, handle: string | null, avatar: string | null, description: string | null }

const FRESH_MS = 60 * 60_000
/** An account Bluesky didn't name, or a read that failed, is asked about again after this. */
const RETRY_MS = 5 * 60_000
const WAIT_MS = 2_000
const MAX_KEPT = 1_000

const appView = new BlueskyAppViewClient()

export function profileOf(view: BlueskyProfileView): LabelerProfile {
  const avatar = typeof view.avatar === 'string' && /^https:\/\//i.test(view.avatar) ? view.avatar : null
  return {
    name: plainText(view.displayName ?? null, 100) || null,
    handle: view.handle && view.handle !== 'handle.invalid' ? `@${view.handle}` : null,
    avatar,
    description: plainText(view.description ?? null, 600) || null,
  }
}

/** Profiles of labelers, public and the same for every viewer. Never throws: a labeler without one is left out. */
export function createLabelerProfiles(read: (dids: string[]) => Promise<BlueskyProfileView[]>, now: () => number = Date.now) {
  const kept = new Map<string, { profile: LabelerProfile | null, until: number }>()
  const reading = new Map<string, Promise<void>>()

  return async (dids: readonly string[], waitMs = WAIT_MS): Promise<Map<string, LabelerProfile>> => {
    const asked = [...new Set(dids)]
    const due = asked.filter(did => !reading.has(did) && (kept.get(did)?.until ?? 0) <= now())
    if (due.length > 0) {
      const request = read(due).then(
        views => {
          const found = new Map(views.map(view => [view.did, profileOf(view)]))
          for (const did of due) {
            const profile = found.get(did) ?? null
            kept.delete(did)
            kept.set(did, { profile, until: now() + (profile ? FRESH_MS : RETRY_MS) })
          }
        },
        // What was known before stays while Bluesky can't be reached.
        () => { for (const did of due) kept.set(did, { profile: kept.get(did)?.profile ?? null, until: now() + RETRY_MS }) },
      ).finally(() => {
        for (const did of due) reading.delete(did)
        for (const oldest of kept.keys()) {
          if (kept.size <= MAX_KEPT) break
          kept.delete(oldest)
        }
      })
      for (const did of due) reading.set(did, request)
    }
    // Only labelers nothing is known about are waited for; an old profile is shown while it is read again.
    const waits = asked.flatMap(did => (kept.get(did)?.profile ? [] : reading.get(did) ?? []))
    if (waits.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([Promise.all(waits), new Promise(resolve => { timer = setTimeout(resolve, waitMs) })])
      clearTimeout(timer)
    }
    return new Map(asked.flatMap(did => {
      const profile = kept.get(did)?.profile
      return profile ? [[did, profile] as const] : []
    }))
  }
}

export const labelerProfiles = createLabelerProfiles(dids => appView.getProfiles(dids))

/** The sidecar's answer with each labeler's profile added; whatever else it says stays as it is. */
export async function withLabelerProfiles(body: unknown, profiles: typeof labelerProfiles = labelerProfiles): Promise<unknown> {
  if (!body || typeof body !== 'object') return body
  const { labelers } = body as { labelers?: unknown }
  if (!Array.isArray(labelers)) return body
  const didOf = (entry: unknown) => (entry && typeof entry === 'object' && typeof (entry as { did?: unknown }).did === 'string' ? (entry as { did: string }).did : null)
  const found = await profiles(labelers.flatMap(entry => didOf(entry) ?? []))
  return { ...body, labelers: labelers.map(entry => {
    const profile = found.get(didOf(entry) ?? '')
    return profile ? { ...entry, profile } : entry
  }) }
}

/** A handle as people write it ("@crow.example"), in lower case; null when it can't be one. */
export function handleOf(written: string): string | null {
  const handle = written.trim().replace(/^@/, '').toLowerCase()
  return handle.length <= 253 && /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/.test(handle) ? handle : null
}

/** The labeler with this handle, or why there is none: nobody has the handle, or they run no labeler. Throws when Bluesky fails. */
export async function findLabeler(
  handle: string,
  read: (handle: string) => Promise<BlueskyProfileView | null> = wanted => appView.getAccountByHandle(wanted),
): Promise<{ did: string, profile: LabelerProfile } | 'nobody' | 'no-labeler'> {
  const account = await read(handle)
  if (!account) return 'nobody'
  return account.associated?.labeler === true ? { did: account.did, profile: profileOf(account) } : 'no-labeler'
}
