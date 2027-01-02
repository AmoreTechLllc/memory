/**
 * Everyone that someone with an account here follows, on both networks, for AtBridgeRetentionService to keep their
 * posts longer.
 *
 * Fediverse follows live in each account's Pod. The Pod provider keeps an index of them, which the sidecar hands on
 * (GET /internal/ap/followed-actors) without who follows whom. Bluesky follows are read from each account's repository.
 *
 * `complete` is false when any of it couldn't be read: someone missing from `ids` may then be followed after all.
 */
import { isNotNull } from 'drizzle-orm'
import { db } from '../db/client'
import { users } from '../db/schema'
import { readJsonBodyCapped } from '../utils/readJsonBodyCapped'
import { AtprotoRepoError, didDocumentUrl, pdsFromDidDocument, publicJson } from './AtprotoRepoReader'
import { readRepoFollows, repoFollowsCutOff } from './repoFollowing'

export interface FollowedHere {
  /** Actor addresses and DIDs. */
  ids: string[]
  complete: boolean
  /** Why it isn't complete, for the log. */
  missing: string[]
}

const REQUEST_TIMEOUT_MS = 30_000
const MAX_PAGE_BYTES = 8_000_000
const MAX_PAGES = 1_000
const REPOS_AT_ONCE = 4

const sidecarBaseUrl = () => (process.env.FEDIFY_SIDECAR_URL || process.env.ACTIVITYPODS_SIDECAR_URL || '').replace(/\/+$/, '')
const sidecarToken = () => process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN || process.env.SIDECAR_TOKEN || ''

/** The actors followed from the Pod provider's accounts, and the provider's origin. Throws unless all were read. */
export async function readPodFollowedActors(): Promise<{ origin: string, actors: string[] }> {
  const base = sidecarBaseUrl()
  const token = sidecarToken()
  if (!base || !token) throw new Error('no sidecar is set up')
  const actors: string[] = []
  let after: string | null = null
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const response: Response = await fetch(`${base}/internal/ap/followed-actors${after === null ? '' : `?after=${encodeURIComponent(after)}`}`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw new Error(`the sidecar answered ${response.status}`)
    }
    const body = await readJsonBodyCapped(response, MAX_PAGE_BYTES) as { origin?: unknown, actors?: unknown, next?: unknown } | null
    if (typeof body?.origin !== 'string' || !Array.isArray(body.actors) || !body.actors.every(actor => typeof actor === 'string')
      || (body.next !== null && typeof body.next !== 'string')) throw new Error('the sidecar gave no list of actors')
    actors.push(...body.actors)
    if (body.next === null) return { origin: body.origin, actors }
    if (body.next === after) break
    after = body.next
  }
  throw new Error('the list of actors has no end')
}

/** Whether the account's repository is gone for good or switched off, rather than out of reach for now. */
export async function repoIsGone(did: string, error: unknown, fetchJson = publicJson): Promise<boolean> {
  if (!(error instanceof AtprotoRepoError)) return false
  if (error.code === 'REPO_GONE') return true
  const url = error.code === 'NO_PDS' ? didDocumentUrl(did) : null
  if (!url) return false
  // A document that was read and names no PDS, or a DID that was ended.
  return fetchJson(url).then(doc => (doc as { id?: unknown } | null)?.id === did && !pdsFromDidDocument(doc, did),
    (reason: unknown) => reason instanceof AtprotoRepoError && (reason.status === 404 || reason.status === 410))
}

export interface FollowedHereSources {
  accounts(): Promise<{ webId: string, atprotoDid: string | null }[]>
  pod(): Promise<{ origin: string, actors: string[] }>
  /** Null when the list was cut off. */
  repo(did: string): Promise<string[] | null>
  gone(did: string, error: unknown): Promise<boolean>
}

const SOURCES: FollowedHereSources = {
  accounts: () => db.select({ webId: users.webId, atprotoDid: users.atprotoDid }).from(users).where(isNotNull(users.webId)),
  pod: readPodFollowedActors,
  async repo(did) {
    // By a fresh DID document: the server an account moved away from would say that its repository is gone.
    const follows = await readRepoFollows(did, publicJson, async () => null)
    return repoFollowsCutOff(follows) ? null : [...follows.keys()]
  },
  gone: (did, error) => repoIsGone(did, error),
}

const isUnder = (webId: string, origin: string) => {
  try { return new URL(webId).origin === new URL(origin).origin } catch { return false }
}
const reason = (error: unknown) => error instanceof Error ? error.message : String(error)

export async function readFollowedHere(sources: FollowedHereSources = SOURCES): Promise<FollowedHere> {
  const ids = new Set<string>()
  const missing: string[] = []
  const accounts = await sources.accounts()

  try {
    const { origin, actors } = await sources.pod()
    for (const actor of actors) ids.add(actor)
    const elsewhere = accounts.filter(({ webId }) => !isUnder(webId, origin)).length
    if (elsewhere) missing.push(`fediverse follows of ${elsewhere} accounts whose Pod is with another provider`)
  } catch (error) {
    missing.push(`fediverse follows: ${reason(error)}`)
  }

  const dids = [...new Set(accounts.flatMap(({ atprotoDid }) => atprotoDid ? [atprotoDid] : []))]
  let unread = 0
  let why = ''
  for (let at = 0; at < dids.length; at += REPOS_AT_ONCE) {
    await Promise.all(dids.slice(at, at + REPOS_AT_ONCE).map(async (did) => {
      try {
        const follows = await sources.repo(did)
        if (!follows) throw new Error('more follows than are read')
        for (const id of follows) ids.add(id)
      } catch (error) {
        if (await sources.gone(did, error).catch(() => false)) return
        unread += 1
        why ||= reason(error)
      }
    }))
  }
  if (unread) missing.push(`Bluesky follows of ${unread} of ${dids.length} accounts: ${why}`)
  return { ids: [...ids], complete: missing.length === 0, missing }
}
