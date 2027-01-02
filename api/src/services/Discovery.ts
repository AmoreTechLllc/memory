/**
 * Follow suggestions, as the fedify-sidecar's discovery index ranks them.
 *
 * The sidecar already receives the wider fediverse through our relays and ATProto through the firehose, and it
 * keeps the public author index, so it is where an account's consent is known: on ActivityPub only accounts that
 * set Mastodon's indexable flag are suggested, and on both protocols an account with a no-indexing tag such as
 * #NoAI or #NoBots in its bio or pinned posts is never suggested. Memory sends only the hashtags of the interests
 * a person picked, never who they are or whom they follow.
 */
import ky from 'ky'

// Read when used, so a deploy that changes them needs no code change and tests can point them at a stand-in.
const sidecarBaseUrl = () => (process.env.FEDIFY_SIDECAR_URL || process.env.ACTIVITYPODS_SIDECAR_URL || '').replace(/\/+$/, '')
// Only the sidecar's own token: never another service's secret sent to the sidecar's address.
const sidecarToken = () => process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN || process.env.SIDECAR_TOKEN || ''
const TIMEOUT_MS = 8000
const MAX_TAGS = 200
const MAX_TEXT = 500

export type SuggestionReason = 'featured_tag' | 'posts_tag' | 'popular' | 'directory'

export interface FollowSuggestion {
  protocol: 'ap' | 'at'
  /** The ActivityPub actor; null for an account only on Bluesky's network. Follow either id with POST /accounts/follow. */
  actorUri: string | null
  did: string | null
  handle: string | null
  name: string | null
  avatarUrl: string | null
  note: string | null
  /** A group or community, which people post to together. */
  group?: true
  reason: SuggestionReason
  /** The interest hashtags that matched, lower case without #. */
  tags: string[]
}

export class DiscoveryUnavailableError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message)
    this.name = 'DiscoveryUnavailableError'
  }
}

export const discoveryConfigured = () => Boolean(sidecarBaseUrl() && sidecarToken())

/** One question to the sidecar's discovery index: POST /internal/discovery/{path}. `once`: not a read, so never sent twice. */
export async function discoveryRequest<T>(path: string, json: Record<string, unknown>, timeout = TIMEOUT_MS, once = false): Promise<T> {
  if (!discoveryConfigured()) throw new DiscoveryUnavailableError('The sidecar address or token is not set')
  try {
    return await ky.post(`${sidecarBaseUrl()}/internal/discovery/${path}`, {
      headers: { Authorization: `Bearer ${sidecarToken()}` },
      json,
      timeout,
      // A read: safe to try once more.
      retry: { limit: once ? 0 : 1, methods: ['post'] },
      redirect: 'error',
    }).json<T>()
  } catch (error) {
    throw new DiscoveryUnavailableError('The sidecar did not answer', error)
  }
}

/** Has the sidecar take in recent posts with a hashtag (without #) from both networks; how many. 0 when it can't or did lately. */
export async function takeInTagPosts(tag: string): Promise<number> {
  try {
    const { taken } = await discoveryRequest<{ taken?: unknown }>('tag-posts', { tag }, 9000)
    return typeof taken === 'number' && taken > 0 ? taken : 0
  } catch {
    return 0
  }
}

export interface AuthorPostsListing {
  /** Posts on their way to Memory, newest first. */
  uris: string[]
  /** How far back the listed stretch goes, without gaps. */
  through: Date | null
  /** The account has older posts than that. */
  more: boolean
}

/**
 * Has the sidecar list an account's newest posts where the account lives, or with `before` older ones to reach past
 * that time, and take them in. Null when it can't. Nothing about who opened the profile is sent.
 */
export async function takeInAuthorPosts(account: { actorUri: string } | { did: string }, before?: string): Promise<AuthorPostsListing | null> {
  try {
    const answer = await discoveryRequest<Record<string, unknown>>('author-posts', { ...account, ...(before ? { before } : {}) }, 9000)
    if (answer?.read !== true) return null
    const through = typeof answer.through === 'string' ? new Date(answer.through) : null
    return {
      uris: Array.isArray(answer.uris) ? answer.uris.filter((uri): uri is string => typeof uri === 'string') : [],
      through: through && !Number.isNaN(through.getTime()) ? through : null,
      more: answer.more === true,
    }
  } catch {
    return null
  }
}

export function httpsUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password) return null
    url.hash = ''
    return url.toString()
  } catch {
    return null
  }
}

export function text(value: unknown, max = MAX_TEXT): string | null {
  if (typeof value !== 'string') return null
  const clean = value.replace(/\s+/g, ' ').trim()
  return clean ? clean.slice(0, max) : null
}

const REASONS = new Set<SuggestionReason>(['featured_tag', 'posts_tag', 'popular', 'directory'])

/** One account from the sidecar, kept only when it has an identity Memory can show. Exported for tests. */
export function toSuggestion(raw: unknown): FollowSuggestion | null {
  if (!raw || typeof raw !== 'object') return null
  const entry = raw as Record<string, unknown>
  const protocol = entry.protocol === 'at' ? 'at' : entry.protocol === 'ap' ? 'ap' : null
  if (!protocol) return null
  const actorUri = httpsUrl(entry.actorUri)
  const did = typeof entry.did === 'string' && /^did:(plc|web):[a-zA-Z0-9._:%-]{1,2000}$/.test(entry.did) ? entry.did : null
  if (protocol === 'ap' && !actorUri) return null
  if (protocol === 'at' && !did) return null
  const reason = REASONS.has(entry.reason as SuggestionReason) ? entry.reason as SuggestionReason : 'posts_tag'
  const tags = Array.isArray(entry.tags)
    ? [...new Set(entry.tags.filter((tag): tag is string => typeof tag === 'string' && /^[a-z0-9_]{1,100}$/.test(tag)))].slice(0, 10)
    : []
  return {
    protocol,
    actorUri,
    did,
    handle: text(entry.handle, 300),
    name: text(entry.displayName ?? entry.name, 200),
    avatarUrl: httpsUrl(entry.avatarUrl),
    note: text(entry.summary ?? entry.note),
    ...(entry.group === true ? { group: true as const } : {}),
    reason,
    tags,
  }
}

/** Accounts to suggest for these interest hashtags, best first, one entry per account. */
export async function suggestAccounts(tags: string[], limit: number): Promise<FollowSuggestion[]> {
  if (!tags.length) return []
  const body = await discoveryRequest<{ accounts?: unknown }>('suggestions', { tags: tags.slice(0, MAX_TAGS), limit })
  const seen = new Set<string>()
  const accounts: FollowSuggestion[] = []
  for (const raw of Array.isArray(body?.accounts) ? body.accounts : []) {
    const suggestion = toSuggestion(raw)
    if (!suggestion) continue
    const key = suggestion.actorUri ?? suggestion.did!
    if (seen.has(key)) continue
    seen.add(key)
    accounts.push(suggestion)
    if (accounts.length >= limit) break
  }
  return accounts
}

export interface PackSuggestion {
  /** Open it with GET /starter-packs/view?uri=… (read from its origin, with the viewer's blocks applied). */
  uri: string
  protocol: 'ap' | 'at'
  /** The curator's ActivityPub actor or ATProto DID. */
  curator: string
  curatorHandle: string | null
  name: string
  description: string | null
  members: number | null
  /** How many people joined Bluesky through it, where the AppView says. */
  joined: number | null
  /** The interest hashtags that matched, lower case without #. */
  tags: string[]
  avatar: string | null
  banner: string | null
}

const AT_PACK = /^at:\/\/did:(plc|web):[a-zA-Z0-9._:%-]{1,2000}\/app\.bsky\.graph\.starterpack\/[A-Za-z0-9._:~-]{1,512}$/
const DID = /^did:(plc|web):[a-zA-Z0-9._:%-]{1,2000}$/

export function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null
}

/** One pack from the sidecar, kept only when its address and curator are well formed. Exported for tests. */
export function toPackSuggestion(raw: unknown): PackSuggestion | null {
  if (!raw || typeof raw !== 'object') return null
  const entry = raw as Record<string, unknown>
  const protocol = entry.protocol === 'at' ? 'at' : entry.protocol === 'ap' ? 'ap' : null
  if (!protocol) return null
  let uri: string | null
  let curator: string | null
  if (protocol === 'ap') {
    uri = httpsUrl(entry.uri)
    curator = httpsUrl(entry.curator)
    if (!uri || !curator || new URL(uri).origin !== new URL(curator).origin) return null
  } else {
    uri = typeof entry.uri === 'string' && AT_PACK.test(entry.uri) ? entry.uri : null
    curator = typeof entry.curator === 'string' && DID.test(entry.curator) ? entry.curator : null
    if (!uri || !curator || !uri.startsWith(`at://${curator}/`)) return null
  }
  const name = text(entry.name, 200)
  if (!name) return null
  const tags = Array.isArray(entry.tags)
    ? [...new Set(entry.tags.filter((tag): tag is string => typeof tag === 'string' && /^[\p{Ll}\p{Lo}\p{N}_]{1,100}$/u.test(tag)))].slice(0, 10)
    : []
  return {
    uri,
    protocol,
    curator,
    curatorHandle: text(entry.curatorHandle, 300),
    name,
    description: text(entry.description, 1000),
    members: count(entry.members),
    joined: count(entry.joined),
    tags,
    avatar: httpsUrl(entry.avatar),
    banner: httpsUrl(entry.banner),
  }
}

/**
 * Public starter packs and collections about these interest hashtags, best first, from curators who asked to be found.
 * adult: whether packs for adults may be among them (wantsAdultContent).
 */
export async function suggestPacks(tags: string[], limit: number, adult: boolean): Promise<PackSuggestion[]> {
  if (!tags.length) return []
  return packsFrom(await discoveryRequest<{ packs?: unknown }>('pack-suggestions', { tags: tags.slice(0, MAX_TAGS), limit, adult }), limit)
}

/** Public starter packs, starter kits and collections of every network that have all the typed words, best first, and whether packs for adults were left out. */
export async function searchPacks(q: string, limit: number, adult: boolean): Promise<{ packs: PackSuggestion[], adultLeftOut: boolean }> {
  const body = await discoveryRequest<{ packs?: unknown, adultLeftOut?: unknown }>('pack-search', { q, limit, adult })
  return { packs: packsFrom(body, limit), adultLeftOut: body?.adultLeftOut === true }
}

/** Popular starter kits on Loops, which doesn't announce them to other servers. */
export async function popularKits(limit: number): Promise<PackSuggestion[]> {
  return packsFrom(await discoveryRequest<{ packs?: unknown }>('popular-kits', { limit }), limit)
}

function packsFrom(body: { packs?: unknown } | null, limit: number): PackSuggestion[] {
  const seen = new Set<string>()
  const packs: PackSuggestion[] = []
  for (const raw of Array.isArray(body?.packs) ? body.packs : []) {
    const pack = toPackSuggestion(raw)
    if (!pack || seen.has(pack.uri)) continue
    seen.add(pack.uri)
    packs.push(pack)
    if (packs.length >= limit) break
  }
  return packs
}
