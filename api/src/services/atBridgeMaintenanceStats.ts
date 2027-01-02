import type { PoolClient } from 'pg'

const MAX_INDEXES_PER_TABLE = 16
const MAX_SPILL_IDENTIFIERS = 10

type SpillRow = {
  queryid: string; entries: number; earliest_entry: string; latest_entry: string; epoch_fingerprint: string | null
  calls: string; blocks_read: string; blocks_written: string
}
type Spill = { stats_reset: string | null; dealloc: string; block_size: number; top: SpillRow[] }

/** Called only inside the existing identity-checked, read-only storage audit. */
export async function readAtBridgeMaintenanceStats(client: PoolClient, oids: string[]) {
  const vacuum = await client.query(`
    WITH options AS (
      SELECT c.oid, c.relname AS name, GREATEST(c.reltuples, 0)::real AS tuples,
        CASE WHEN c.relpages > 0 THEN 1::real - LEAST(c.relallfrozen, c.relpages)::real / c.relpages
             ELSE 1::real END AS unfrozen,
        jsonb_object_agg(k.name, o.option_value) AS configured,
        jsonb_object_agg(k.name, COALESCE(o.option_value, current_setting(k.name, true))) AS effective
      FROM pg_catalog.pg_class c
      CROSS JOIN (VALUES ('autovacuum_enabled'),
        ('autovacuum_vacuum_threshold'), ('autovacuum_vacuum_scale_factor'), ('autovacuum_vacuum_max_threshold'),
        ('autovacuum_vacuum_insert_threshold'), ('autovacuum_vacuum_insert_scale_factor'),
        ('autovacuum_analyze_threshold'), ('autovacuum_analyze_scale_factor')) k(name)
      LEFT JOIN LATERAL pg_catalog.pg_options_to_table(c.reloptions) o ON o.option_name = k.name
      WHERE c.oid = ANY($1::oid[])
      GROUP BY c.oid
    ), settings AS (
      SELECT oid, name, tuples, unfrozen, jsonb_strip_nulls(configured) AS reloptions,
        effective || jsonb_build_object('autovacuum_enabled', COALESCE(effective->>'autovacuum_enabled', 'true'))
          AS effective
      FROM options
    ), estimates AS (
      SELECT *,
        (effective->>'autovacuum_vacuum_max_threshold')::real AS max_vacuum,
        (effective->>'autovacuum_vacuum_threshold')::real +
          (effective->>'autovacuum_vacuum_scale_factor')::real * tuples AS vacuum,
        (effective->>'autovacuum_vacuum_insert_threshold')::real AS insert_base,
        (effective->>'autovacuum_vacuum_insert_scale_factor')::real AS insert_scale,
        (effective->>'autovacuum_analyze_threshold')::real +
          (effective->>'autovacuum_analyze_scale_factor')::real * tuples AS analyze_threshold
      FROM settings
    )
    SELECT oid::text, name, tuples, unfrozen, reloptions, effective,
      CASE WHEN max_vacuum >= 0 THEN LEAST(vacuum, max_vacuum) ELSE vacuum END AS vacuum_estimate,
      CASE WHEN insert_base >= 0 THEN insert_base + insert_scale * tuples * unfrozen END AS insert_vacuum_estimate,
      analyze_threshold AS analyze_estimate,
      current_setting('autovacuum') = 'on' AND current_setting('track_counts') = 'on'
        AND (effective->>'autovacuum_enabled')::boolean AS automatic_maintenance_enabled
    FROM estimates ORDER BY name`, [oids])
  if (vacuum.rows.length !== oids.length || vacuum.rows.some((row, i) => row.oid !== oids[i])) {
    throw new Error('Storage audit maintenance relation identity mismatch')
  }

  const indexes = await client.query(`
    WITH ranked AS (
      SELECT x.indrelid AS parent_oid, x.indexrelid AS oid, x.indisvalid, x.indisready,
        row_number() OVER (PARTITION BY x.indrelid ORDER BY x.indexrelid) AS position,
        count(*) OVER (PARTITION BY x.indrelid) AS index_count
      FROM pg_catalog.pg_index x WHERE x.indrelid = ANY($1::oid[])
    )
    SELECT x.parent_oid::text, x.oid::text, x.indisvalid, x.indisready, x.index_count::int,
      pg_catalog.pg_relation_size(x.oid)::text AS bytes, s.idx_scan::text, s.idx_tup_read::text,
      s.idx_tup_fetch::text, s.last_idx_scan::text
    FROM ranked x LEFT JOIN pg_catalog.pg_stat_user_indexes s
      ON s.indexrelid = x.oid AND s.relid = x.parent_oid
    WHERE x.position <= $2 ORDER BY x.parent_oid, x.oid`, [oids, MAX_INDEXES_PER_TABLE])
  const snapshot = await client.query(`
    SELECT d.oid::text AS database_oid, pg_catalog.pg_postmaster_start_time()::text AS postmaster_started,
      pg_catalog.pg_stat_get_snapshot_timestamp()::text AS captured_at
    FROM pg_catalog.pg_database d WHERE d.datname = current_database()`)
  if (snapshot.rows.length !== 1) throw new Error('Storage audit maintenance snapshot unavailable')
  return { snapshot: snapshot.rows[0], vacuum: vacuum.rows, indexes: indexes.rows,
    maxIndexesPerTable: MAX_INDEXES_PER_TABLE, spill: await readStatementSpill(client) }
}

async function readStatementSpill(client: PoolClient) {
  const unavailable = { available: false as const }
  // Avoid a masked or own-role-only view masquerading as database-wide data.
  // Resolve both function names as actual members of the installed extension.
  const allowed = await client.query<{ schema: string }>(`
    SELECT n.nspname AS schema
    FROM pg_catalog.pg_extension e
    JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
    JOIN pg_catalog.pg_depend d ON d.refobjid = e.oid
      AND d.refclassid = 'pg_catalog.pg_extension'::regclass
      AND d.classid = 'pg_catalog.pg_proc'::regclass AND d.deptype = 'e'
    JOIN pg_catalog.pg_proc p ON p.oid = d.objid AND p.pronamespace = n.oid
    WHERE e.extname = 'pg_stat_statements' AND pg_catalog.pg_has_role('pg_read_all_stats', 'USAGE')
      AND ((p.proname = 'pg_stat_statements' AND p.pronargs = 1 AND p.proargtypes[0] = 'boolean'::regtype)
        OR (p.proname = 'pg_stat_statements_info' AND p.pronargs = 0))
    GROUP BY n.nspname
    HAVING count(*) = 2 AND bool_and(pg_catalog.has_function_privilege(p.oid, 'EXECUTE'))`)
  if (allowed.rows.length !== 1) return unavailable
  const schema = '"' + allowed.rows[0].schema.replaceAll('"', '""') + '"'
  await client.query('SAVEPOINT at_bridge_statement_spill')
  try {
    const result = await client.query<Spill>(`
      WITH ranked AS (
        SELECT queryid::text, count(*)::int AS entries, min(stats_since)::text AS earliest_entry,
          max(stats_since)::text AS latest_entry,
          CASE WHEN count(stats_since) = count(*) THEN
            pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
              string_agg(EXTRACT(EPOCH FROM stats_since)::text, ',' ORDER BY stats_since), 'UTF8'
            )), 'hex') END AS epoch_fingerprint,
          sum(calls) AS calls,
          sum(temp_blks_read) AS blocks_read, sum(temp_blks_written) AS blocks_written
        FROM ${schema}.pg_stat_statements(false) s
        WHERE dbid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database())
          AND queryid IS NOT NULL AND (temp_blks_read > 0 OR temp_blks_written > 0)
        GROUP BY queryid
        ORDER BY blocks_written DESC, blocks_read DESC, queryid LIMIT $1
      )
      SELECT stats_reset::text, dealloc::text, current_setting('block_size')::int AS block_size,
        COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'queryid', r.queryid, 'entries', r.entries, 'earliest_entry', r.earliest_entry,
          'latest_entry', r.latest_entry, 'epoch_fingerprint', r.epoch_fingerprint, 'calls', r.calls::text, 'blocks_read', r.blocks_read::text,
          'blocks_written', r.blocks_written::text
        ) ORDER BY r.blocks_written DESC, r.blocks_read DESC, r.queryid) FROM ranked r), '[]'::jsonb) AS top
      FROM ${schema}.pg_stat_statements_info()`, [MAX_SPILL_IDENTIFIERS])
    await client.query('RELEASE SAVEPOINT at_bridge_statement_spill')
    if (result.rows.length !== 1) return unavailable
    return { available: true as const, ...result.rows[0] }
  } catch (error) {
    // Missing preload/schema/API or privilege can race catalog discovery.
    const code = (error as { code?: string }).code
    if (!code || !['42501', '55000', '42883', '42703', '3F000'].includes(code)) throw error
    await client.query('ROLLBACK TO SAVEPOINT at_bridge_statement_spill')
    await client.query('RELEASE SAVEPOINT at_bridge_statement_spill')
    return unavailable
  }
}
