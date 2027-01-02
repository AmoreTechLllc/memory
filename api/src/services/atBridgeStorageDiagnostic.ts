import type { Pool } from 'pg'
import { reportAtBridgeStorageStats } from './atBridgeStorageStats'

const REQUEST_WINDOW_MS = 15 * 60 * 1000
type AuditPool = Pick<Pool, 'connect' | 'idleCount' | 'waitingCount'>
type AuditLog = Pick<Console, 'info' | 'warn'>

/**
 * One short-lived, default-OFF operator request, dispatched by the *existing*
 * retention cadence. There is no timer, new pool, persistent marker, or automatic
 * recurrence. In-process attempts (including failures) are consumed before
 * connecting. A deployment restart or another replica within the request window
 * can repeat it; run against one replica and remove the opt-in after capture.
 */
export function createAtBridgeStorageDiagnostic(
  env: NodeJS.ProcessEnv,
  pool: AuditPool,
  log: AuditLog = console,
  now: () => number = Date.now,
): (() => Promise<void>) | undefined {
  if (env.AT_BRIDGE_STORAGE_STATS_ENABLED !== 'true') return undefined
  const warn = () => {
    // Never emit database names, URLs, SQL, errors or stack traces.
    try { log.warn('[AtBridgeStorageStats] Diagnostic unavailable') } catch { /* best effort */ }
  }
  const expectedDatabase = env.AT_BRIDGE_STORAGE_STATS_EXPECTED_DATABASE
  const requestedAt = env.AT_BRIDGE_STORAGE_STATS_REQUEST_AT
  const requestedMs = requestedAt ? Date.parse(requestedAt) : NaN
  if (!expectedDatabase || expectedDatabase !== expectedDatabase.trim() ||
      Buffer.byteLength(expectedDatabase, 'utf8') > 63 ||
      !Number.isFinite(requestedMs) || new Date(requestedMs).toISOString() !== requestedAt) {
    warn()
    return undefined
  }

  const maintenance = env.AT_BRIDGE_STORAGE_STATS_DETAIL === 'maintenance'
  let attempted = false
  return async () => {
    if (attempted) return
    try {
      const current = now()
      if (!Number.isFinite(current) || current < requestedMs || current - requestedMs >= REQUEST_WINDOW_MS) return
      // Do not queue behind application work or open a new connection solely
      // for an audit. The existing pool has its own bounded checkout timeout;
      // its idle count is advisory and can change before checkout.
      if (pool.waitingCount > 0 || pool.idleCount < 1) return
      attempted = true
      const started = performance.now()
      const result = await reportAtBridgeStorageStats(pool, expectedDatabase, maintenance)
      log.info('[AtBridgeStorageStats] Diagnostic', JSON.stringify({
        ...result, elapsedMs: Math.round(performance.now() - started),
      }))
    } catch {
      attempted = true
      warn()
    }
  }
}
