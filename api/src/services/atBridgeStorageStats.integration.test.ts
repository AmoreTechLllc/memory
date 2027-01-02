import { expect, test } from 'bun:test'
import { Pool } from 'pg'
import { reportAtBridgeStorageStats } from './atBridgeStorageStats'

const enabled = process.env.MEMORY_STORAGE_STATS_PROOF === 'true'

test.skipIf(!enabled)('PostgreSQL 18 storage audit binds Memory identity and preserves synthetic consent and retention rows', async () => {
  // This proof may commit synthetic fixture rows. Refuse any connection other
  // than the disposable local PG18 workflow database; no staging credentials.
  const uri = new URL(process.env.DB_URL || '')
  if (uri.protocol !== 'postgres:' || !['localhost', '127.0.0.1'].includes(uri.hostname) ||
      uri.pathname !== '/memory' || uri.port !== '5432') throw new Error('Not the disposable proof database')
  const pool = new Pool({ connectionString: uri.href, max: 2, connectionTimeoutMillis: 3000 })
  const other = new URL(uri)
  other.pathname = '/postgres'
  const wrongSchema = new Pool({ connectionString: other.href, max: 1, connectionTimeoutMillis: 3000 })
  const id = crypto.randomUUID()
  const apUri = 'https://fixture.invalid/tombstone/' + id
  const atUri = 'at://did:plc:fixture/app.bsky.feed.post/' + id
  const recordUri = 'at://did:plc:fixture/app.bsky.feed.like/' + id
  async function snapshot() {
    const a = await pool.query('SELECT to_jsonb(t) AS row FROM public.ap_remote_posts t WHERE object_uri = $1', [apUri])
    const b = await pool.query('SELECT to_jsonb(t) AS row FROM public.at_posts t WHERE at_uri = $1', [atUri])
    const c = await pool.query('SELECT to_jsonb(t) AS row FROM public.at_records t WHERE at_uri = $1', [recordUri])
    return [a.rows, b.rows, c.rows]
  }
  let seededAp = false, seededPost = false, seededRecord = false
  try {
    const version = await pool.query("SELECT current_setting('server_version_num')::int AS version")
    expect(version.rows[0].version).toBeGreaterThanOrEqual(180000)
    expect(version.rows[0].version).toBeLessThan(190000)
    await pool.query(`
      INSERT INTO public.ap_remote_posts (object_uri, author_web_id, author_name, content, created_at, ingested_at, deleted_at, is_public)
      VALUES ($1, 'https://fixture.invalid/author', 'fixture', '', TIMESTAMPTZ '2000-01-01', TIMESTAMPTZ '2000-01-01', TIMESTAMPTZ '2000-01-02', false)`, [apUri])
    seededAp = true
    await pool.query(`
      INSERT INTO public.at_posts (at_uri, author_did, rkey, content, ingested_at, is_public)
      VALUES ($1, 'did:plc:fixture', $2, 'synthetic', TIMESTAMPTZ '2000-01-01', false)`, [atUri, id])
    seededPost = true
    await pool.query(`
      INSERT INTO public.at_records (at_uri, author_did, rkey, collection, record, ingested_at, is_active)
      VALUES ($1, 'did:plc:fixture', $2, 'app.bsky.feed.like', '{"fixture":true}'::jsonb, TIMESTAMPTZ '2000-01-01', false)`, [recordUri, id])
    seededRecord = true
    const before = await snapshot()
    expect(before.map(rows => rows.length)).toEqual([1, 1, 1])
    await expect(reportAtBridgeStorageStats(pool, 'different-database')).rejects.toThrow('database identity mismatch')
    // Exercise database identity match but missing fixed relations in the
    // actual separate default database, not a mock or temp-schema disguise.
    await expect(reportAtBridgeStorageStats(wrongSchema, 'postgres')).rejects.toThrow('Memory relation identity mismatch')
    const result = await reportAtBridgeStorageStats(pool, 'memory')
    expect(result.databaseConfirmed).toBe(true)
    expect(result.tables.map(t => t.name)).toEqual(['ap_remote_posts', 'at_posts', 'at_records'])
    expect(new Set(result.tables.map(t => t.oid)).size).toBe(3)
    expect(result.compression.map(c => c.name + '.' + c.column)).toEqual([
      'ap_remote_posts.attachments', 'ap_remote_posts.content',
      'at_posts.content', 'at_posts.embeds', 'at_posts.facets', 'at_records.record',
    ])
    expect(['pglz', 'lz4']).toContain(result.stats.default_toast_compression)
    for (const row of result.tables) {
      // The dedicated, idle fixture has stable relations and no concurrent
      // inserts in this phase. A live busy database is not an atomic size snapshot.
      expect(BigInt(row.table_bytes) + BigInt(row.index_bytes)).toBe(BigInt(row.total_bytes))
      expect(BigInt(row.toast_bytes) <= BigInt(row.table_bytes)).toBe(true)
      expect(BigInt(row.index_bytes) > 0n).toBe(true)
      for (const value of [row.estimated_live, row.estimated_dead, row.inserted, row.updated, row.deleted, row.hot_updated])
        expect(BigInt(value) >= 0n).toBe(true)
    }
    expect(await snapshot()).toEqual(before)
    const check = await pool.query("SELECT current_setting('transaction_read_only') AS read_only")
    expect(check.rows[0].read_only).toBe('off')
    console.info('[AtBridgeStorageStats] PG18 disposable proof qualified', JSON.stringify({
      relations: result.tables.map(({ name, table_bytes, index_bytes, toast_bytes, total_bytes }) =>
        ({ name, table_bytes, index_bytes, toast_bytes, total_bytes })),
      defaultCompression: result.stats.default_toast_compression,
      wrongDatabaseRejected: true, wrongSchemaRejected: true, seededRowsPreserved: true,
    }))
  } finally {
    if (seededRecord) await pool.query('DELETE FROM public.at_records WHERE at_uri = $1', [recordUri])
    if (seededPost) await pool.query('DELETE FROM public.at_posts WHERE at_uri = $1', [atUri])
    if (seededAp) await pool.query('DELETE FROM public.ap_remote_posts WHERE object_uri = $1', [apUri])
    await Promise.all([pool.end(), wrongSchema.end()])
  }
}, 20_000)
