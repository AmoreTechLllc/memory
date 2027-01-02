import { expect, test } from 'bun:test'
import { Pool } from 'pg'
import { reportAtBridgeStorageStats } from './atBridgeStorageStats'
import { createAtBridgeStorageDiagnostic } from './atBridgeStorageDiagnostic'

test.skipIf(process.env.MEMORY_STORAGE_STATS_PROOF !== 'true')('PG18 catalog maintenance and statement spill snapshots', async () => {
  const url = new URL(process.env.DB_URL || '')
  const requireSpill = process.env.MEMORY_STORAGE_STATS_REQUIRE_SPILL
  const allowedPorts = requireSpill === 'true' ? ['5432', '55432'] : ['5432']
  if (url.protocol !== 'postgres:' || !['localhost', '127.0.0.1'].includes(url.hostname) ||
      !allowedPorts.includes(url.port) || !['/postgres', '/memory'].includes(url.pathname)) {
    throw new Error('Not a disposable PostgreSQL fixture')
  }
  const suffix = crypto.randomUUID().replaceAll('-', '')
  const database = 'maintenance_' + suffix
  const other = 'spill_' + suffix
  const observer = 'observer_' + suffix
  const admin = new Pool({ connectionString: url.href, max: 1 })
  const pools: Pool[] = []
  const cleanup: string[] = []
  function connect(db: string, role?: string) {
    const target = new URL(url)
    target.pathname = '/' + db
    if (role) {
      target.username = role
      target.password = suffix
    }
    const pool = new Pool({ connectionString: target.href, max: 1 })
    pools.push(pool)
    return pool
  }
  async function createDatabase(name: string) {
    await admin.query('CREATE DATABASE ' + name)
    cleanup.push('DROP DATABASE ' + name)
  }

  try {
    await createDatabase(database)
    await createDatabase(other)
    await admin.query(`CREATE ROLE ${observer} LOGIN PASSWORD '${suffix}'`)
    cleanup.unshift('DROP ROLE ' + observer)
    const owner = connect(database)
    const readOnly = connect(database, observer)
    const external = connect(other)
    const { rows } = await owner.query(`
      SELECT current_setting('server_version_num')::int AS version,
        current_setting('shared_preload_libraries') AS preload`)
    expect(Math.trunc(rows[0].version / 10000)).toBe(18)
    await owner.query(`
      CREATE TABLE public.ap_remote_posts (content text, attachments jsonb)
        WITH (autovacuum_vacuum_threshold=123, autovacuum_vacuum_max_threshold=99,
              autovacuum_vacuum_insert_threshold=-1, autovacuum_enabled=false);
      CREATE TABLE public.at_posts (content text, facets jsonb, embeds jsonb);
      CREATE TABLE public.at_records (record jsonb);
      CREATE TABLE public.control (record jsonb);
      CREATE INDEX ON public.control ((length(record::text)));
    `)
    for (let i = 0; i < 20; i++) await owner.query('CREATE INDEX audit_' + i + ' ON public.ap_remote_posts (content)')
    await expect(reportAtBridgeStorageStats(readOnly, other, true)).rejects.toThrow('identity mismatch')
    const standard = await reportAtBridgeStorageStats(readOnly, database)
    expect(standard).not.toHaveProperty('maintenance')
    const absent = await reportAtBridgeStorageStats(readOnly, database, true)
    const first = absent.maintenance!
    expect(first.spill).toEqual({ available: false })
    expect(await readOnly.query("SELECT has_table_privilege('public.ap_remote_posts', 'SELECT') AS allowed")
      .then(r => r.rows[0].allowed)).toBe(false)
    expect(first.vacuum.map(row => row.oid)).toEqual(absent.tables.map(row => row.oid))
    expect(first.vacuum[0]).toMatchObject({
      reloptions: { autovacuum_vacuum_threshold: '123', autovacuum_vacuum_max_threshold: '99' },
      vacuum_estimate: 99, insert_vacuum_estimate: null, automatic_maintenance_enabled: false,
    })
    expect(first.vacuum[1].effective.autovacuum_vacuum_threshold).toBe('50')
    expect(first.indexes).toHaveLength(16)
    expect(first.indexes.every(row => row.parent_oid === absent.tables[0].oid &&
      row.index_count === 20 && row.idx_scan === '0' && BigInt(row.bytes) > 0n)).toBe(true)
    expect(first.snapshot.captured_at).toBeTruthy()

    const events: string[][] = []
    const logger = { info: (...args: string[]) => events.push(args), warn: (...args: string[]) => events.push(args) }
    const env = { AT_BRIDGE_STORAGE_STATS_DETAIL: 'maintenance',
      AT_BRIDGE_STORAGE_STATS_EXPECTED_DATABASE: database,
      AT_BRIDGE_STORAGE_STATS_REQUEST_AT: new Date().toISOString() }
    expect(createAtBridgeStorageDiagnostic(env, readOnly, logger)).toBeUndefined()
    const dispatch = createAtBridgeStorageDiagnostic({ ...env, AT_BRIDGE_STORAGE_STATS_ENABLED: 'true' }, readOnly, logger)
    expect(dispatch).toBeDefined()
    await dispatch?.()
    await dispatch?.()
    expect(events).toHaveLength(1)
    expect(JSON.parse(events[0][1]).maintenance.spill).toEqual({ available: false })

    const preloaded = String(rows[0].preload).split(',').map(name => name.trim()).includes('pg_stat_statements')
    if (requireSpill !== undefined) expect(preloaded).toBe(requireSpill === 'true')
    if (!preloaded) return
    const schema = '"maintenance proof"'
    await owner.query('CREATE SCHEMA ' + schema)
    await owner.query('CREATE EXTENSION pg_stat_statements WITH SCHEMA ' + schema)
    await owner.query('GRANT USAGE ON SCHEMA ' + schema + ' TO ' + observer)
    expect((await reportAtBridgeStorageStats(readOnly, database, true)).maintenance?.spill).toEqual({ available: false })
    await admin.query('GRANT pg_read_all_stats TO ' + observer)

    const sort = 'SELECT count(*) FROM (SELECT repeat(md5(i::text), 4) FROM generate_series(1, 30000) g(i) ORDER BY 1) s'
    await owner.query("SET work_mem = '64kB'")
    await external.query("SET work_mem = '64kB'")
    await external.query(sort.replace('repeat(md5(i::text), 4)', 'reverse(repeat(md5(i::text), 4))'))
    const externalId = await owner.query(`
      SELECT queryid::text AS id FROM ${schema}.pg_stat_statements(false)
      WHERE dbid = (SELECT oid FROM pg_database WHERE datname = $1) AND temp_blks_written > 0`, [other])
    expect(externalId.rows).toHaveLength(1)

    await owner.query(sort)
    const before = (await reportAtBridgeStorageStats(readOnly, database, true)).maintenance!
    await owner.query(sort)
    const after = (await reportAtBridgeStorageStats(readOnly, database, true)).maintenance!
    expect(before.spill.available).toBe(true)
    expect(after.spill.available).toBe(true)
    if (!before.spill.available || !after.spill.available) throw new Error('Fixture spill statistics unavailable')
    expect(after.spill.stats_reset).toBe(before.spill.stats_reset)
    expect(after.spill.dealloc).toBe(before.spill.dealloc)
    expect(after.snapshot.database_oid).toBe(before.snapshot.database_oid)
    expect(after.snapshot.postmaster_started).toBe(before.snapshot.postmaster_started)
    expect(after.spill.top.every(row => row.queryid !== externalId.rows[0].id)).toBe(true)
    const previous = new Map(before.spill.top.map(row => [row.queryid, row]))
    const observed = after.spill.top.find(row => {
      const prior = previous.get(row.queryid)
      return prior && row.earliest_entry === prior.earliest_entry && row.latest_entry === prior.latest_entry &&
        row.epoch_fingerprint !== null && row.epoch_fingerprint === prior.epoch_fingerprint &&
        BigInt(row.calls) - BigInt(prior.calls) === 1n &&
        BigInt(row.blocks_written) > BigInt(prior.blocks_written)
    })
    expect(observed).toBeDefined()
    expect(Object.keys(observed!).sort()).toEqual(['blocks_read', 'blocks_written', 'calls', 'earliest_entry',
      'entries', 'epoch_fingerprint', 'latest_entry', 'queryid'])
    await readOnly.query("SET work_mem = '64kB'")
    await readOnly.query(sort)
    await readOnly.query('RESET work_mem')
    const withSecondEntry = (await reportAtBridgeStorageStats(readOnly, database, true)).maintenance!.spill
    if (!withSecondEntry.available) throw new Error('Fixture grouped spill statistics unavailable')
    const grouped = withSecondEntry.top.find(row => row.queryid === observed?.queryid)
    expect(grouped?.entries).toBe(2)
    expect(grouped?.epoch_fingerprint).toMatch(/^[a-f0-9]{64}$/)
    await owner.query(
      'SELECT ' + schema + '.pg_stat_statements_reset($1::regrole::oid, $2::oid, $3::bigint)',
      [observer, after.snapshot.database_oid, observed?.queryid],
    )
    await readOnly.query("SET work_mem = '64kB'")
    await readOnly.query(sort)
    await readOnly.query('RESET work_mem')
    const afterEntryReset = (await reportAtBridgeStorageStats(readOnly, database, true)).maintenance!.spill
    if (!afterEntryReset.available) throw new Error('Fixture post-reset spill statistics unavailable')
    expect(afterEntryReset.stats_reset).toBe(withSecondEntry.stats_reset)
    expect(afterEntryReset.dealloc).toBe(withSecondEntry.dealloc)
    const regrouped = afterEntryReset.top.find(row => row.queryid === observed?.queryid)
    expect(regrouped?.entries).toBe(2)
    expect(regrouped?.epoch_fingerprint).toMatch(/^[a-f0-9]{64}$/)
    expect(regrouped?.epoch_fingerprint).not.toBe(grouped?.epoch_fingerprint)

    for (let depth = 1; depth <= 11; depth++) {
      const expression = 'md5('.repeat(depth) + 'i::text' + ')'.repeat(depth)
      await owner.query(sort.replace('md5(i::text)', expression))
    }
    const ranked = (await reportAtBridgeStorageStats(readOnly, database, true)).maintenance!.spill
    if (!ranked.available) throw new Error('Fixture ranked spill statistics unavailable')
    expect(ranked.top).toHaveLength(10)
    expect(ranked.top.every(row => row.queryid !== externalId.rows[0].id)).toBe(true)
    await owner.query('REVOKE EXECUTE ON FUNCTION ' + schema + '.pg_stat_statements(boolean) FROM PUBLIC')
    expect((await reportAtBridgeStorageStats(readOnly, database, true)).maintenance?.spill).toEqual({ available: false })
  } finally {
    await Promise.all(pools.map(pool => pool.end()))
    try { for (const command of cleanup.reverse()) await admin.query(command) }
    finally { await admin.end() }
  }
}, 15_000)
