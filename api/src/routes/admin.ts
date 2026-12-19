import Elysia from 'elysia'
import { gte, isNotNull, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { posts, users } from '../db/schema'
import { apActorCache, apRemotePosts, atIdentities, atPosts, atRecords } from '../db/atBridgeSchema'
import setupPlugin from './setup'

const SIDECAR_BASE_URL = (process.env.FEDIFY_SIDECAR_URL || process.env.ACTIVITYPODS_SIDECAR_URL || '').replace(/\/+$/, '')
const SIDECAR_HEALTH_TIMEOUT_MS = 3000
const ACTIVE_WINDOW_DAYS = 30

type Federation = 'connected' | 'partial' | 'offline' | 'unknown'

export interface SidecarHealth {
  reachable: boolean
  status: 'ok' | 'degraded' | 'unreachable' | 'not_configured'
  federation: Federation
}

// Reads the sidecar's /health: whether it answers, and whether ActivityPub ingress and egress are on.
export function summarizeSidecarHealth(body: unknown): Omit<SidecarHealth, 'reachable'> {
  const data = (body && typeof body === 'object' ? body : {}) as { status?: unknown, capabilities?: unknown }
  const capabilities = Array.isArray(data.capabilities) ? data.capabilities as Array<{ id?: unknown, status?: unknown }> : []
  const enabled = (id: string) => capabilities.some(capability => capability.id === id && capability.status === 'enabled')
  const ingress = enabled('ap.federation.ingress')
  const egress = enabled('ap.federation.egress')
  const federation: Federation = capabilities.length === 0 ? 'unknown'
    : ingress && egress ? 'connected' : ingress || egress ? 'partial' : 'offline'
  return { status: data.status === 'ok' ? 'ok' : 'degraded', federation }
}

async function sidecarHealth(): Promise<SidecarHealth> {
  if (!SIDECAR_BASE_URL) return { reachable: false, status: 'not_configured', federation: 'unknown' }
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
    return { reachable: false, status: 'unreachable', federation: 'unknown' }
  }
}

const count = sql<number>`count(*)::int`

// Server-wide figures for the dashboard's overview. Admins only.
const adminPlugin = new Elysia({ name: 'admin' })
  .use(setupPlugin)
  .get('/admin/overview', async () => {
    const since = new Date(Date.now() - ACTIVE_WINDOW_DAYS * 86_400_000)
    const [
      [accounts], [withDid], [active], [localPosts], [apActorCount], [apPostCount], [atIdentityCount], [atPostCount], [atRecordCount], sidecar,
    ] = await Promise.all([
      db.select({ count }).from(users),
      db.select({ count }).from(users).where(isNotNull(users.atprotoDid)),
      db.select({ count: sql<number>`count(distinct ${posts.authorId})::int` }).from(posts).where(gte(posts.createdAt, since)),
      db.select({ count }).from(posts),
      db.select({ count }).from(apActorCache),
      db.select({ count }).from(apRemotePosts),
      db.select({ count }).from(atIdentities),
      db.select({ count }).from(atPosts),
      db.select({ count }).from(atRecords),
      sidecarHealth(),
    ])
    return {
      generatedAt: new Date().toISOString(),
      // Every account is one identity on both protocols: a WebID and an ATProto DID made together at sign-up.
      // withAtprotoDid counts the accounts whose DID Memory has already picked up from the Pod.
      accounts: {
        total: accounts?.count ?? 0,
        withAtprotoDid: withDid?.count ?? 0,
        activeLast30Days: active?.count ?? 0,
      },
      // Written in Memory, published on both protocols.
      posts: { local: localPosts?.count ?? 0 },
      // What Memory holds from each network, side by side.
      activitypub: { actors: apActorCount?.count ?? 0, posts: apPostCount?.count ?? 0 },
      atproto: { identities: atIdentityCount?.count ?? 0, posts: atPostCount?.count ?? 0, records: atRecordCount?.count ?? 0 },
      sidecar,
    }
  }, {
    requireRole: 'admin',
    detail: { description: 'Server-wide account, post and federation figures for the admin dashboard. Admins only.' },
  })

export default adminPlugin
