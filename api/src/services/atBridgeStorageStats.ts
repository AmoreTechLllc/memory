import type { Pool } from 'pg'
import { readAtBridgeMaintenanceStats } from './atBridgeMaintenanceStats'

/**
 * Inactive diagnostic: the caller must supply the already-authorized Memory pool
 * and an independently configured expected database name. No runtime wiring,
 * scheduler, extension, content read, or retention decision belongs here.
 */
const TABLES = ['ap_remote_posts', 'at_posts', 'at_records'] as const

type TableName = (typeof TABLES)[number]
type Counts = {
  name: TableName
  oid: string
  table_bytes: string
  index_bytes: string
  total_bytes: string
  toast_bytes: string
  estimated_live: string
  estimated_dead: string
  inserted: string
  updated: string
  deleted: string
  hot_updated: string
  last_autovacuum: string | null
  last_autoanalyze: string | null
}
type Column = { name: TableName; oid: string; column: string; compression: string }

export async function reportAtBridgeStorageStats(pool: Pick<Pool, 'connect'>, expectedDatabase: string, maintenance = false) {
  if (!expectedDatabase || expectedDatabase.trim() !== expectedDatabase) {
    throw new Error('Storage audit requires an explicit database name')
  }
  const client = await pool.connect()
  let began = false
  let failed = false
  let broken = false
  // pg-pool's idle listener is removed while this client is checked out.
  // Consume connection errors here even between queries; never release a broken
  // connection for reuse and never report a successful observation from it.
  const onError = () => { broken = true }
  const ensureConnected = () => {
    if (broken) throw new Error('Storage audit connection lost')
  }
  client.on('error', onError)
  try {
    await client.query('BEGIN READ ONLY')
    began = true
    ensureConnected()
    await client.query("SET LOCAL statement_timeout = '2s'")
    await client.query("SET LOCAL lock_timeout = '250ms'")
    await client.query("SET LOCAL idle_in_transaction_session_timeout = '5s'")
    await client.query("SET LOCAL search_path = pg_catalog")
    await client.query("SET LOCAL stats_fetch_consistency = 'snapshot'")
    const identity = await client.query<{ database: string; read_only: string }>(
      "SELECT current_database() AS database, current_setting('transaction_read_only') AS read_only")
    if (identity.rows.length !== 1 || identity.rows[0].database !== expectedDatabase ||
        identity.rows[0].read_only !== 'on') throw new Error('Storage audit database identity mismatch')

    // Resolve only the fixed relations, then use their OIDs for catalog reads.
    // A missing relation, view, temporary table, or unexpected schema fails closed.
    const relations = await client.query<{ name: TableName; oid: string }>(`
      SELECT c.relname AS name, c.oid::text
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relpersistence = 'p'
        AND c.relname = ANY($1::text[])
      ORDER BY c.relname`, [TABLES])
    if (relations.rows.length !== TABLES.length ||
        TABLES.some((name, i) => relations.rows[i]?.name !== name) ||
        new Set(relations.rows.map(row => row.oid)).size !== TABLES.length) {
      throw new Error('Storage audit Memory relation identity mismatch')
    }
    const oids = relations.rows.map(row => row.oid)
    const counters = await client.query<Counts>(`
      SELECT c.relname AS name, c.oid::text,
        pg_catalog.pg_table_size(c.oid)::text AS table_bytes,
        pg_catalog.pg_indexes_size(c.oid)::text AS index_bytes,
        pg_catalog.pg_total_relation_size(c.oid)::text AS total_bytes,
        CASE WHEN c.reltoastrelid = 0 THEN '0'
             ELSE pg_catalog.pg_total_relation_size(c.reltoastrelid)::text END AS toast_bytes,
        s.n_live_tup::text AS estimated_live, s.n_dead_tup::text AS estimated_dead,
        s.n_tup_ins::text AS inserted, s.n_tup_upd::text AS updated,
        s.n_tup_del::text AS deleted, s.n_tup_hot_upd::text AS hot_updated,
        s.last_autovacuum::text, s.last_autoanalyze::text
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_stat_user_tables s ON s.relid = c.oid
      WHERE c.oid = ANY($1::oid[]) AND c.relname = ANY($2::text[])
      ORDER BY c.relname`, [oids, TABLES])
    if (counters.rows.length !== TABLES.length ||
        counters.rows.some((row, i) => row.name !== TABLES[i] || row.oid !== oids[i])) {
      throw new Error('Storage audit relation changed during observation')
    }
    // Application-relevant columns only; these are configured methods, not a
    // measurement of how existing individual values were actually compressed.
    const compression = await client.query<Column>(`
      SELECT c.relname AS name, c.oid::text, a.attname AS column,
        CASE a.attcompression WHEN 'p' THEN 'pglz' WHEN 'l' THEN 'lz4'
          WHEN '' THEN 'default' ELSE 'other' END AS compression
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
      WHERE c.oid = ANY($1::oid[]) AND a.attnum > 0 AND NOT a.attisdropped
        AND (
          (c.relname = 'ap_remote_posts' AND a.attname IN ('content', 'attachments')) OR
          (c.relname = 'at_posts' AND a.attname IN ('content', 'facets', 'embeds')) OR
          (c.relname = 'at_records' AND a.attname = 'record')
        )
      ORDER BY c.relname, a.attname`, [oids])
    const expectedColumns = ['ap_remote_posts.attachments', 'ap_remote_posts.content',
      'at_posts.content', 'at_posts.embeds', 'at_posts.facets', 'at_records.record']
    if (compression.rows.length !== expectedColumns.length ||
        compression.rows.some((row, i) => row.name + '.' + row.column !== expectedColumns[i] ||
          row.oid !== oids[TABLES.indexOf(row.name)])) {
      throw new Error('Storage audit Memory compression column identity mismatch')
    }
    const database = await client.query<{
      stats_reset: string | null; temp_bytes: string; temp_files: string; blocks_read: string
      blocks_hit: string; default_toast_compression: string
    }>(`
      SELECT stats_reset::text, temp_bytes::text, temp_files::text,
        blks_read::text AS blocks_read, blks_hit::text AS blocks_hit,
        current_setting('default_toast_compression') AS default_toast_compression
      FROM pg_catalog.pg_stat_database WHERE datname = current_database()`)
    if (database.rows.length !== 1) throw new Error('Storage audit statistics unavailable')
    const details = maintenance ? await readAtBridgeMaintenanceStats(client, oids) : undefined
    // No actual bloat estimate is computed. Counts are statistics estimates,
    // reset / vacuum dates can be absent, sizes can move under concurrent writes,
    // and TOAST is a subset of table_bytes, never an additional total.
    ensureConnected()
    await client.query('COMMIT')
    began = false
    ensureConnected()
    return {
      databaseConfirmed: true as const,
      stats: database.rows[0],
      tables: counters.rows,
      compression: compression.rows,
      ...(details ? { maintenance: details } : {}),
    }
  } catch (error) {
    if (began && !broken) {
      try { await client.query('ROLLBACK') }
      catch { failed = true }
    } else failed = true
    throw error
  } finally {
    // Release installs the pool's own idle listener synchronously. Keep ours
    // attached through cleanup and release so there is no unhandled-error gap.
    try { client.release(failed || broken) }
    finally { client.off('error', onError) }
  }
}
