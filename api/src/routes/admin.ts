import Elysia from 'elysia'
import { isNotNull, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { posts, users } from '../db/schema'
import setupPlugin from './setup'

const SIDECAR_BASE_URL = (process.env.FEDIFY_SIDECAR_URL || process.env.ACTIVITYPODS_SIDECAR_URL || '').replace(/\/+$/, '')
const SIDECAR_HEALTH_TIMEOUT_MS = 3000
const ACTIVE_WINDOW_DAYS = 30

type Federation = 'connected' | 'partial' | 'offline' | 'unknown'

export interface SidecarHealth {
  reachable: boolean
  status: 'ok' | 'degraded' | 'unreachable' | 'not_configured'
  // Each protocol on its own, the same way: both are first class.
  federation: { activitypub: Federation, atproto: Federation }
}

// The sidecar capabilities that carry each protocol (fedify-sidecar provider-capabilities).
const PROTOCOL_CAPABILITIES = {
  activitypub: ['ap.federation.ingress', 'ap.federation.egress'],
  atproto: ['at.xrpc.server', 'at.xrpc.repo'],
} as const

const UNKNOWN = { activitypub: 'unknown', atproto: 'unknown' } as const

// Reads the sidecar's /health: whether it answers, and for each protocol whether its capabilities are on.
export function summarizeSidecarHealth(body: unknown): Omit<SidecarHealth, 'reachable'> {
  const data = (body && typeof body === 'object' ? body : {}) as { status?: unknown, capabilities?: unknown }
  const capabilities = Array.isArray(data.capabilities) ? data.capabilities as Array<{ id?: unknown, status?: unknown }> : []
  const enabled = (id: string) => capabilities.some(capability => capability.id === id && capability.status === 'enabled')
  const state = (ids: readonly string[]): Federation => {
    if (capabilities.length === 0) return 'unknown'
    const on = ids.filter(enabled).length
    return on === ids.length ? 'connected' : on > 0 ? 'partial' : 'offline'
  }
  return {
    status: data.status === 'ok' ? 'ok' : 'degraded',
    federation: { activitypub: state(PROTOCOL_CAPABILITIES.activitypub), atproto: state(PROTOCOL_CAPABILITIES.atproto) },
  }
}

async function sidecarHealth(): Promise<SidecarHealth> {
  if (!SIDECAR_BASE_URL) return { reachable: false, status: 'not_configured', federation: { ...UNKNOWN } }
  try {
    // The sidecar's address comes from server configuration, never from a request.
    const response = await fetch(`${SIDECAR_BASE_URL}/health`, {
      signal: AbortSignal.timeout(SIDECAR_HEALTH_TIMEOUT_MS),
      redirect: 'error',
    })
    const body = await response.json().catch(() => null)
    // A non-2xx answer reads as degraded with unknown federation.
    return { reachable: true, ...summarizeSidecarHealth(response.ok ? body : null) }
  } catch {
    return { reachable: false, status: 'unreachable', federation: { ...UNKNOWN } }
  }
}

const count = sql<number>`count(*)::int`

// Tables that grow with the network. Counting them exactly reads every row, so the overview takes
// Postgres's own estimate (pg_class.reltuples, kept current by autovacuum/ANALYZE): about right and instant.
const ESTIMATED_TABLES = ['posts', 'ap_actor_cache', 'ap_remote_posts', 'at_identities', 'at_posts', 'at_records'] as const
type EstimatedTable = typeof ESTIMATED_TABLES[number]

async function estimatedCounts(): Promise<Record<EstimatedTable, number>> {
  const rows = await db.execute(sql`
    select c.relname as name, greatest(c.reltuples, 0)::bigint as estimate
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = current_schema() and c.relkind in ('r', 'p')
      and c.relname in (${sql.join(ESTIMATED_TABLES.map(name => sql`${name}`), sql`, `)})`)
  const found = new Map<string, number>()
  for (const row of (Array.isArray(rows) ? rows : (rows as any).rows ?? []) as Array<{ name: string, estimate: string | number }>) {
    found.set(row.name, Number(row.estimate) || 0)
  }
  return Object.fromEntries(ESTIMATED_TABLES.map(name => [name, found.get(name) ?? 0])) as Record<EstimatedTable, number>
}

// Server-wide figures for the dashboard's overview. Admins only.
const adminPlugin = new Elysia({ name: 'admin' })
  .use(setupPlugin)
  .get('/admin/overview', async () => {
    const since = new Date(Date.now() - ACTIVE_WINDOW_DAYS * 86_400_000)
    const [[accounts], [withDid], [active], estimates, sidecar] = await Promise.all([
      db.select({ count }).from(users),
      db.select({ count }).from(users).where(isNotNull(users.atprotoDid)),
      // One index probe per account (posts_author_created_at_idx), never a scan of all posts.
      db.select({ count }).from(users).where(sql`exists (select 1 from ${posts} where ${posts.authorId} = ${users.id} and ${posts.createdAt} >= ${since})`),
      estimatedCounts(),
      sidecarHealth(),
    ])
    return {
      generatedAt: new Date().toISOString(),
      // Account figures are exact; post and network figures are Postgres's estimates.
      estimated: ['posts', 'activitypub', 'atproto'],
      // Every account is one identity on both protocols: a WebID and an ATProto DID made together at sign-up.
      // withAtprotoDid counts the accounts whose DID Memory has already picked up from the Pod.
      accounts: {
        total: accounts?.count ?? 0,
        withAtprotoDid: withDid?.count ?? 0,
        activeLast30Days: active?.count ?? 0,
      },
      // Written in Memory, published on both protocols.
      posts: { local: estimates.posts },
      // What Memory holds from each network, side by side.
      activitypub: { actors: estimates.ap_actor_cache, posts: estimates.ap_remote_posts },
      atproto: { identities: estimates.at_identities, posts: estimates.at_posts, records: estimates.at_records },
      sidecar,
    }
  }, {
    requireRole: 'admin',
    detail: { description: 'Server-wide account, post and federation figures for the admin dashboard. Admins only.' },
  })

export default adminPlugin
