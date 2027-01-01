/**
 * The servers this provider blocks or limits, as the sidecar holds them (its block lists and its own domain rules).
 *
 * The sidecar and the Pod keep a blocked server's posts from coming in. What came in before the block is still in
 * Memory's own tables, and some reads and lists here don't pass through either, so Memory looks for itself:
 *
 *   suspended   its posts, people and profiles aren't shown, in any list, thread or profile, and it isn't read from
 *   limited     as on Mastodon: shown to those who follow its people or open them, and left out of public feeds
 *
 * Read every minute; the last answer is kept while the sidecar can't be reached. Without the sidecar's address and
 * token nothing is blocked here. Off switch: SERVER_BLOCKS=false.
 */
import { sql, type SQL } from 'drizzle-orm'

export type ServerStanding = 'suspended' | 'limited' | null

type Listed = { domain: string, exact: boolean }
type Blocks = { rejected: Set<string>, suspended: Map<string, Listed>, limited: Map<string, Listed>, allowed: Set<string> }

const sidecarBaseUrl = () => (process.env.FEDIFY_SIDECAR_URL || process.env.ACTIVITYPODS_SIDECAR_URL || '').replace(/\/+$/, '')
const sidecarToken = () => process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN || process.env.SIDECAR_TOKEN || ''
const REFRESH_MS = 60_000
const TIMEOUT_MS = 5_000
const SAID_EVERY_MS = 10 * 60_000
const MAX_KNOWN = 20_000

let blocks: Blocks | null = null
let saidAt = Number.NEGATIVE_INFINITY
const known = new Map<string, ServerStanding>()

const strings = (value: unknown) => (Array.isArray(value) ? value : []).filter((item): item is string => typeof item === 'string' && !!item).map(item => item.toLowerCase())
const listed = (value: unknown) => new Map((Array.isArray(value) ? value : []).flatMap((item): [string, Listed][] => {
  const { domain, exact } = (item ?? {}) as { domain?: unknown, exact?: unknown }
  return typeof domain === 'string' && domain ? [[domain.toLowerCase(), { domain: domain.toLowerCase(), exact: exact === true }]] : []
}))

/** Takes the sidecar's answer (GET /internal/moderation/domain-blocks); null forgets every block. */
export function setServerBlocks(answer: { domains?: unknown, servers?: { rejected?: unknown, suspended?: unknown, limited?: unknown, allowed?: unknown } } | null) {
  known.clear()
  blocks = !answer ? null : answer.servers
    ? { rejected: new Set(strings(answer.servers.rejected)), suspended: listed(answer.servers.suspended), limited: listed(answer.servers.limited), allowed: new Set(strings(answer.servers.allowed)) }
    // A sidecar from before it told them apart.
    : { rejected: new Set(strings(answer.domains)), suspended: new Map(), limited: new Map(), allowed: new Set() }
}

export async function refreshServerBlocks(): Promise<void> {
  if (process.env.SERVER_BLOCKS === 'false') return setServerBlocks(null)
  if (!sidecarBaseUrl() || !sidecarToken()) return
  try {
    const answer = await fetch(`${sidecarBaseUrl()}/internal/moderation/domain-blocks`, {
      headers: { Authorization: `Bearer ${sidecarToken()}` },
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!answer.ok) throw new Error(`the sidecar answered ${answer.status}`)
    const body = await answer.json() as Parameters<typeof setServerBlocks>[0]
    if (!Array.isArray(body?.domains)) throw new Error('the sidecar answered without a list')
    setServerBlocks(body)
  } catch (error) {
    if (Date.now() - saidAt < SAID_EVERY_MS) return
    saidAt = Date.now()
    console.error(`[serverBlocks] the blocked servers could not be read, ${blocks ? 'the last answer stays' : 'none is blocked here'}:`, error instanceof Error ? error.message : error)
  }
}

export function startServerBlocks() {
  void refreshServerBlocks()
  setInterval(() => void refreshServerBlocks(), REFRESH_MS).unref?.()
}

const BRIDGED = /^@?[^.]+\.(.+\..+)\.ap\.brid\.gy$/
const BRIDGED_SITE = /^@?(.+\..+)\.web\.brid\.gy$/

/** The server of an account or post: an https address, @user@host, or the handle of a bridged copy, which names it. */
function hostOf(id: string): string | null {
  const value = id.trim().toLowerCase()
  if (/^https?:\/\//.test(value)) {
    try {
      return new URL(value).hostname.replace(/\.$/, '') || null
    } catch {
      return null
    }
  }
  if (value.startsWith('did:web:')) return value.slice('did:web:'.length).split(':')[0]?.split('%3a')[0] || null
  if (value.startsWith('did:') || value.startsWith('at:')) return null
  const bridged = BRIDGED.exec(value)?.[1] ?? BRIDGED_SITE.exec(value)?.[1]
  return bridged ?? /^@?[^@\s/]+@([^@\s/:]+)(?::\d+)?$/.exec(value)?.[1] ?? null
}

/** How this provider treats the server behind an id; null for any other, and for ids that name no server. */
export function serverStanding(id: string | null | undefined): ServerStanding {
  if (!blocks || !id) return null
  const host = hostOf(id)
  if (!host) return null
  const hit = known.get(host)
  if (hit !== undefined) return hit
  const labels = host.split('.')
  const suffixes = labels.slice(0, -1).map((_, index) => labels.slice(index).join('.'))
  const on = (list: Map<string, Listed>) => suffixes.some(suffix => list.has(suffix) && (suffix === host || !list.get(suffix)!.exact))
  const standing = suffixes.some(suffix => blocks!.rejected.has(suffix)) ? 'suspended'
    // The allow list corrects the block lists, not this provider's own rules.
    : suffixes.some(suffix => blocks!.allowed.has(suffix)) ? null
      : on(blocks.suspended) ? 'suspended' : on(blocks.limited) ? 'limited' : null
  if (known.size >= MAX_KNOWN) known.clear()
  known.set(host, standing)
  return standing
}

/** Whether any server is blocked or limited, as far as is known. */
export const serversAreBlocked = () => blocks !== null

/** Whether nothing of this account or post is shown here. */
export const onBlockedServer = (id: string | null | undefined) => serverStanding(id) === 'suspended'

/** Who and where a stored post is from. */
export interface PostOrigin { authorWebId: string, objectUri?: string | null, source: string, authorName?: string | null }

/** The ids that may name a post's server: its author, its address and, for a Bluesky post, the handle (a bridged copy's names it). */
const idsOf = ({ authorWebId, objectUri, source, authorName }: PostOrigin) => [authorWebId, objectUri, source === 'atproto' ? authorName : null]

/** Whether the post is from a server whose posts nobody here sees. */
export const fromBlockedServer = (post: PostOrigin): boolean => idsOf(post).some(onBlockedServer)

/**
 * Rows without those of blocked servers and, in a feed that isn't of chosen people or posts (`open`, also said for
 * each row), of limited ones.
 */
export function withoutBlockedServers<T extends PostOrigin>(rows: T[], open: boolean | ((row: T) => boolean)): T[] {
  if (!blocks) return rows
  return rows.filter(row => idsOf(row).every((id) => {
    const standing = serverStanding(id)
    return standing === null || (standing === 'limited' && !(typeof open === 'function' ? open(row) : open))
  }))
}

/** Reposts without those by people of the servers withoutBlockedServers leaves out. The handle of a bridged copy names its server. */
export const withoutBlockedReposters = <T extends { authorId: string, authorDisplayName?: string | null }>(reposts: T[], open: boolean): T[] =>
  !blocks ? reposts : reposts.filter(({ authorId, authorDisplayName }) => [authorId, authorDisplayName].every((id) => {
    const standing = serverStanding(id)
    return standing === null || (standing === 'limited' && !open)
  }))

/** Labels taken off a host to look for its parent domains in SQL; anything deeper is left out after the query. */
const PARENT_DOMAINS = 3

/**
 * SQL for whether a host (an SQL text, null for none) is one whose posts withoutBlockedServers leaves out, so that a
 * page isn't filled with posts that don't show; null when there is none.
 */
export function leftOutSql(host: SQL, open: boolean): SQL | null {
  if (!blocks) return null
  const names = [host, ...Array.from({ length: PARENT_DOMAINS }, (_, index) => sql`regexp_replace(${host}, ${`^([^.]+[.]){${index + 1}}`}, '')`)]
  // A list is one parameter: a query has room for 65,535.
  const isIn = (given: SQL[], domains: string[]) => domains.length
    ? sql`(${sql.join(given.map(name => sql`${name} = ANY(${sql.param(domains)}::text[])`), sql` OR `)})`
    : null
  const either = (...parts: (SQL | null)[]) => {
    const said = parts.filter((part): part is SQL => part !== null)
    return said.length ? sql`(${sql.join(said, sql` OR `)})` : null
  }
  const ofLists = [...blocks.suspended.values(), ...(open ? blocks.limited.values() : [])]
  const byList = either(isIn([host], ofLists.filter(({ exact }) => exact).map(({ domain }) => domain)),
    isIn(names, ofLists.filter(({ exact }) => !exact).map(({ domain }) => domain)))
  const allowed = isIn(names, [...blocks.allowed])
  const all = either(isIn(names, [...blocks.rejected]), byList && allowed ? sql`(${byList} AND NOT ${allowed})` : byList)
  return all && sql`COALESCE(${all}, false)`
}

/** SQL for the server that the handle of a bridged copy names, null for any other handle. */
export const bridgedHostSql = (handle: SQL) => sql`CASE WHEN ${handle} LIKE '%.ap.brid.gy' THEN lower(substring(${handle} from '^[^.]+[.](.+)[.]ap[.]brid[.]gy$')) END`
