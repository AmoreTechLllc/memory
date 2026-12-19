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
const sidecarToken = () =>
  process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN ||
  process.env.SIDECAR_TOKEN ||
  process.env.MEMORY_STORY_SIDECAR_TOKEN ||
  process.env.ACTIVITYPODS_TOKEN ||
  process.env.INTERNAL_API_TOKEN ||
  ''
const TIMEOUT_MS = 8000
const MAX_TAGS = 200
const MAX_TEXT = 500

export type SuggestionReason = 'featured_tag' | 'posts_tag' | 'popular' | 'directory'

export interface FollowSuggestion {
  protocol: 'ap' | 'at'
  /** The ActivityPub actor to follow with POST /follows; null when Memory can't follow this account yet. */
  actorUri: string | null
  did: string | null
  handle: string | null
  name: string | null
  avatarUrl: string | null
  note: string | null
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

function httpsUrl(value: unknown): string | null {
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

function text(value: unknown, max = MAX_TEXT): string | null {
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
    reason,
    tags,
  }
}

/** Accounts to suggest for these interest hashtags, best first, one entry per account. */
export async function suggestAccounts(tags: string[], limit: number): Promise<FollowSuggestion[]> {
  if (!tags.length) return []
  if (!discoveryConfigured()) throw new DiscoveryUnavailableError('The sidecar address or token is not set')
  let body: { accounts?: unknown }
  try {
    body = await ky.post(`${sidecarBaseUrl()}/internal/discovery/suggestions`, {
      headers: { Authorization: `Bearer ${sidecarToken()}` },
      json: { tags: tags.slice(0, MAX_TAGS), limit },
      timeout: TIMEOUT_MS,
      // A read: safe to try once more.
      retry: { limit: 1, methods: ['post'] },
      redirect: 'error',
    }).json()
  } catch (error) {
    throw new DiscoveryUnavailableError('The sidecar did not answer', error)
  }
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
