/**
 * Starter packs (Memory's Collections), kept where the architecture keeps them:
 *  - A person's own packs, the packs they are in and the requests they answer live in their Pod, through the Pod
 *    provider's starter packs API, with their own Pod session (never another account's).
 *  - A pack anyone may view, here or elsewhere, is read by the Pod provider: from the curator's Pod, or from its
 *    origin through the sidecar (never copied), with the viewer's own blocks applied there.
 *  - What to show for the people in a pack (handle, name, avatar) comes from the sidecar, which reads actors from
 *    their own servers and Bluesky accounts from the AppView.
 */
import { HTTPError } from 'ky'
import { podKy as ky } from './podRequest'
import type User from '../decorater/User'
import { providerOrigin } from './ProviderAccount'
import { missingRightIn } from './appRights'
import { blockedAmong } from './blockMarks'

const TIMEOUT_MS = 15_000
/** Opening a pack from elsewhere: its server is read, and everyone in it is checked for blocks, the first time. Below the server's idleTimeout. */
const VIEW_TIMEOUT_MS = 28_000
const PROFILES_TIMEOUT_MS = 10_000
export const MAX_PROFILE_ACCOUNTS = 50
const BASE = '/api/dashboard/starter-packs'

const sidecarBaseUrl = () => (process.env.FEDIFY_SIDECAR_URL || process.env.ACTIVITYPODS_SIDECAR_URL || '').replace(/\/+$/, '')
// Only the sidecar's own token: never another service's secret sent to the sidecar's address.
const sidecarToken = () => process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN || process.env.SIDECAR_TOKEN || ''

/** An answer from the Pod provider that the app passes on: its status, its error type and any field it named. */
export class StarterPacksError extends Error {
  constructor(
    public readonly status: number,
    public readonly type: string,
    public readonly field?: string,
    public readonly retryAfterSec?: number,
  ) {
    super(type)
    this.name = 'StarterPacksError'
  }
}

// Statuses whose meaning the app can show; anything else is the provider being unavailable (502).
const PASSED_ON = new Set([400, 404, 409, 413, 429, 503])

async function asError(error: unknown): Promise<never> {
  // Following a pack's people needs a right of its own: a refusal for that is not an ended sign-in.
  const missing = await missingRightIn(error)
  if (missing) throw missing
  if (error instanceof HTTPError) {
    const status = error.response.status
    const body = await error.response.clone().json().catch(() => null) as
      | { type?: unknown, data?: { field?: unknown, retryAt?: unknown } }
      | null
    const type = typeof body?.type === 'string' && /^[A-Z_]{1,64}$/.test(body.type) ? body.type : 'PROVIDER_ERROR'
    if (status === 401 || status === 403) throw new StarterPacksError(401, 'POD_SESSION_EXPIRED')
    if (PASSED_ON.has(status)) {
      const field = typeof body?.data?.field === 'string' && /^[a-zA-Z]{1,40}$/.test(body.data.field) ? body.data.field : undefined
      const retryAt = typeof body?.data?.retryAt === 'string' ? Date.parse(body.data.retryAt) : Number.NaN
      const retryAfterSec = Number.isFinite(retryAt) ? Math.max(1, Math.ceil((retryAt - Date.now()) / 1000)) : undefined
      throw new StarterPacksError(status, type, field, retryAfterSec)
    }
  }
  throw new StarterPacksError(502, 'PROVIDER_UNAVAILABLE')
}

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete'

/** A call to the signed-in account's own Pod provider (user.endpoint), with the account's own Pod session. */
async function call<T>(user: User, method: Method, path: string, options: { json?: unknown, searchParams?: Record<string, string>, timeout?: number } = {}): Promise<T> {
  if (!user.token) throw new StarterPacksError(401, 'POD_SESSION_MISSING')
  try {
    return await ky(`${providerOrigin(user.endpoint)}${BASE}${path}`, {
      method,
      headers: { Authorization: `Bearer ${user.token}`, Accept: 'application/json' },
      json: options.json,
      searchParams: options.searchParams,
      timeout: options.timeout ?? TIMEOUT_MS,
      // Only reads are retried: a repeated write could add, accept or remove twice.
      retry: method === 'get' ? 1 : 0,
      redirect: 'error',
    }).json<T>()
  } catch (error) {
    return asError(error)
  }
}

const packId = (id: string) => {
  if (!/^[A-Za-z0-9._~-]{1,200}$/.test(id)) throw new StarterPacksError(404, 'NOT_FOUND')
  return encodeURIComponent(id)
}

/** A change to who is in a pack, or to the pack itself: whom it had is not kept past it. */
async function change(user: User, method: Method, path: string, options: { json?: unknown } = {}): Promise<unknown> {
  try {
    return await call<unknown>(user, method, path, options)
  } finally {
    const own = `${user.getWebId()} `
    for (const key of packMembersKept.keys()) if (key.startsWith(own)) packMembersKept.delete(key)
  }
}

export const listMine = (user: User) => call<unknown>(user, 'get', '/')
export const getMine = async (user: User, id: string) => call<unknown>(user, 'get', `/${packId(id)}`)
export const createPack = (user: User, body: Record<string, unknown>) => call<unknown>(user, 'post', '/', { json: body })
export const updatePack = async (user: User, id: string, body: Record<string, unknown>) =>
  change(user, 'patch', `/${packId(id)}`, { json: body })
export const removePack = async (user: User, id: string) => change(user, 'delete', `/${packId(id)}`)
export const addMembers = async (user: User, id: string, actorUris: string[]) =>
  change(user, 'post', `/${packId(id)}/members`, { json: { actorUris } })
export const removeMembers = async (user: User, id: string, actorUris: string[]) =>
  change(user, 'delete', `/${packId(id)}/members`, { json: { actorUris } })
export const featuringMe = (user: User) => call<unknown>(user, 'get', '/featuring-me')
export const listRequests = (user: User) => call<unknown>(user, 'get', '/requests')
export const answerRequest = (user: User, answer: 'accept' | 'decline', packUri: string) =>
  change(user, 'post', `/requests/${answer}`, { json: { packUri } })
/** `undo` is for a Bluesky pack: it takes the account's public opt-out from it away again. */
export const removeMe = (user: User, packUri: string, undo = false) =>
  change(user, 'post', '/remove-me', { json: { packUri, ...(undo ? { undo } : {}) } })
export const getApproval = (user: User) => call<unknown>(user, 'get', '/settings')
export const setApproval = (user: User, body: Record<string, unknown>) => call<unknown>(user, 'put', '/settings', { json: body })
/** Any pack the account may see, here or from its origin, with the account's own blocks applied by the provider. */
export const viewPack = (user: User, uri: string) => call<unknown>(user, 'get', '/view', { searchParams: { uri }, timeout: VIEW_TIMEOUT_MS })

const PACK_MEMBERS_KEPT_MS = 5 * 60_000
interface OpenedPack { curator: string | null, members: string[], /** Only its curator can open it. */ isPrivate: boolean }
const packMembersKept = new Map<string, { at: number, pack: Promise<OpenedPack> }>()

/** For tests. */
export const forgetPacks = () => packMembersKept.clear()

/**
 * The people in a pack the account may see, in its order (actor URIs and DIDs), for its posts. Kept a few minutes,
 * so that scrolling through the posts doesn't read the pack again for every page. Whether a block stands between the
 * account and the curator is asked each time: one made meanwhile closes the pack at once.
 */
export async function packMembers(user: User, uri: string): Promise<string[]> {
  return (await openPack(user, uri)).members
}

export async function openPack(user: User, uri: string): Promise<OpenedPack> {
  const now = Date.now()
  for (const [key, kept] of packMembersKept) if (now - kept.at > PACK_MEMBERS_KEPT_MS) packMembersKept.delete(key)
  const key = `${user.getWebId()} ${uri}`
  let kept = packMembersKept.get(key)
  if (!kept) {
    const pack = viewPack(user, uri).then((answer) => {
      const read = (answer as { data?: { source?: unknown, discoverable?: unknown, curator?: string, members?: { id?: unknown }[] } } | null)?.data
      const listed = Array.isArray(read?.members) ? read.members : []
      return { curator: read?.curator ?? null, members: listed.map(member => member.id).filter((id): id is string => typeof id === 'string'),
        // Only a pack kept here can be private; a provider that doesn't say so yet may mean one.
        isPrivate: read?.source === 'local' && read.discoverable !== true }
    })
    kept = { at: now, pack }
    packMembersKept.set(key, kept)
    pack.catch(() => packMembersKept.delete(key))
  }
  const pack = await kept.pack
  const { curator } = pack
  // Posts of members with a block between them and the account are left out by the feed itself.
  if (curator && (await blockedAmong(user, [curator])).size) throw new StarterPacksError(404, 'NOT_FOUND')
  return pack
}

export interface PackPerson {
  protocol: 'ap' | 'at'
  id: string
  handle: string | null
  displayName: string | null
  avatarUrl: string | null
  summary: string | null
}

export class ProfilesUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProfilesUnavailableError'
  }
}

function httpsUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password ? url.toString() : null
  } catch {
    return null
  }
}

const text = (value: unknown, max: number) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null)

/** One person from the sidecar, checked again here (another service's output). Exported for tests. */
export function toPackPerson(raw: unknown, asked: Set<string>): PackPerson | null {
  const entry = raw && typeof raw === 'object' ? raw as Record<string, unknown> : null
  const profile = entry?.ok === true && entry.profile && typeof entry.profile === 'object' ? entry.profile as Record<string, unknown> : null
  if (!profile) return null
  const protocol = profile.protocol === 'ap' || profile.protocol === 'at' ? profile.protocol : null
  const id = typeof profile.id === 'string' && asked.has(profile.id) ? profile.id : null
  if (!protocol || !id) return null
  return {
    protocol,
    id,
    handle: text(profile.handle, 300),
    displayName: text(profile.displayName, 200),
    avatarUrl: httpsUrl(profile.avatarUrl),
    summary: text(profile.summary, 300),
  }
}

/** What to show for the people in a pack: one entry per account found, in the order asked (others left out). */
export async function packPeople(ids: string[]): Promise<PackPerson[]> {
  const wanted = [...new Set(ids)].slice(0, MAX_PROFILE_ACCOUNTS)
  if (!wanted.length) return []
  if (!sidecarBaseUrl() || !sidecarToken()) throw new ProfilesUnavailableError('The sidecar address or token is not set')
  let body: { profiles?: unknown }
  try {
    body = await ky.post(`${sidecarBaseUrl()}/internal/discovery/profiles`, {
      headers: { Authorization: `Bearer ${sidecarToken()}` },
      json: { accounts: wanted },
      timeout: PROFILES_TIMEOUT_MS,
      // A read: safe to try once more.
      retry: { limit: 1, methods: ['post'] },
      redirect: 'error',
    }).json()
  } catch {
    throw new ProfilesUnavailableError('The sidecar did not answer')
  }
  const asked = new Set(wanted)
  const people: PackPerson[] = []
  const seen = new Set<string>()
  for (const raw of Array.isArray(body?.profiles) ? body.profiles : []) {
    const person = toPackPerson(raw, asked)
    if (!person || seen.has(person.id)) continue
    seen.add(person.id)
    people.push(person)
  }
  return people
}
