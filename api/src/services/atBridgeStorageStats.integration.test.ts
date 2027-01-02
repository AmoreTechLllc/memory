import { expect, test } from 'bun:test'
import { Pool } from 'pg'
import { reportAtBridgeStorageStats } from './atBridgeStorageStats'
import { createAtBridgeStorageDiagnostic } from './atBridgeStorageDiagnostic'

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
    // This is exactly the dispatcher used after the existing retention run.
    // Its disabled/expired paths must not even inspect the pool.
    const events: string[][] = []
    const logger = { info: (...args: string[]) => { events.push(args) }, warn: (...args: string[]) => { events.push(args) } }
    let inspected = 0
    const forbiddenPool = {
      get idleCount() { inspected++; throw new Error('must not inspect pool') },
      get waitingCount() { inspected++; throw new Error('must not inspect pool') },
      connect() { inspected++; throw new Error('must not connect') },
    } as unknown as Parameters<typeof createAtBridgeStorageDiagnostic>[1]
    const requestedMs = Date.now()
    const request = {
      AT_BRIDGE_STORAGE_STATS_ENABLED: 'true',
      AT_BRIDGE_STORAGE_STATS_EXPECTED_DATABASE: 'memory',
      AT_BRIDGE_STORAGE_STATS_REQUEST_AT: new Date(requestedMs).toISOString(),
    }
    expect(createAtBridgeStorageDiagnostic({}, forbiddenPool, logger)).toBeUndefined()
    expect(createAtBridgeStorageDiagnostic({ ...request, AT_BRIDGE_STORAGE_STATS_ENABLED: 'TRUE' }, forbiddenPool, logger)).toBeUndefined()
    await createAtBridgeStorageDiagnostic(request, forbiddenPool, logger, () => requestedMs + 900_000)?.()
    expect(inspected).toBe(0)
    expect(events).toEqual([])
    expect(createAtBridgeStorageDiagnostic({ ...request, AT_BRIDGE_STORAGE_STATS_EXPECTED_DATABASE: '' }, forbiddenPool, logger)).toBeUndefined()
    expect(events.splice(0)).toEqual([['[AtBridgeStorageStats] Diagnostic unavailable']])
    expect(inspected).toBe(0)

    const qualified = createAtBridgeStorageDiagnostic(request, pool, logger)
    expect(qualified).toBeDefined()
    await qualified?.()
    await qualified?.()
    expect(events).toHaveLength(1)
    expect(events[0][0]).toBe('[AtBridgeStorageStats] Diagnostic')
    const payload = JSON.parse(events[0][1])
    expect(payload.databaseConfirmed).toBe(true)
    expect(payload.tables.map((row: { name: string }) => row.name)).toEqual(result.tables.map(row => row.name))
    expect(payload.compression).toEqual(result.compression)
    expect(payload.elapsedMs).toBeGreaterThanOrEqual(0)
    expect(payload).not.toHaveProperty('database')
    events.length = 0

    const wrong = createAtBridgeStorageDiagnostic({
      ...request, AT_BRIDGE_STORAGE_STATS_EXPECTED_DATABASE: 'do-not-log-this-db-name',
    }, pool, logger)
    await wrong?.()
    await wrong?.()
    expect(events.splice(0)).toEqual([['[AtBridgeStorageStats] Diagnostic unavailable']])
    const unavailable = createAtBridgeStorageDiagnostic({
      ...request, AT_BRIDGE_STORAGE_STATS_EXPECTED_DATABASE: 'postgres',
    }, wrongSchema, logger)
    await unavailable?.()
    expect(events.splice(0)).toEqual([['[AtBridgeStorageStats] Diagnostic unavailable']])

    // An actual native relation lock must hit the short lock deadline rather
    // than leaving behind an open transaction; the dispatcher reports only
    // static failure text and consumes the failed request.
    const locker = await pool.connect()
    try {
      await locker.query('BEGIN')
      await locker.query('LOCK TABLE public.at_records IN ACCESS EXCLUSIVE MODE')
      await pool.query('SELECT 1') // ensure a second idle connection exists
      await expect(reportAtBridgeStorageStats(pool, 'memory')).rejects.toMatchObject({ code: '55P03' })
      const locked = createAtBridgeStorageDiagnostic(request, pool, logger)
      const started = performance.now()
      await locked?.()
      const elapsed = performance.now() - started
      expect(elapsed).toBeLessThan(5000)
      await locked?.()
      expect(events.splice(0)).toEqual([['[AtBridgeStorageStats] Diagnostic unavailable']])
      console.info('[AtBridgeStorageStats] PG18 dispatcher lock proof', JSON.stringify({
        elapsedMs: Math.round(elapsed), expiredAndDisabledZeroPoolCalls: true, oneShot: true,
        wrongDatabaseSafeFailure: true, wrongSchemaSafeFailure: true,
      }))
    } finally {
      await locker.query('ROLLBACK')
      locker.release()
    }
    // Crash the *actual* checked-out reporter connection while it is idle
    // between two queries, rather than relying on a query rejection or mock
    // error. The wrapper pauses only after the real BEGIN; it does not consume
    // the client's error event, which must be handled by the reporter itself.
    const victimPool = new Pool({ connectionString: uri.href, max: 1, connectionTimeoutMillis: 3000 })
    const beganReadOnly = Promise.withResolvers<number>()
    const disconnected = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    let releasedBroken = false
    let commitsAfterDisconnect = 0
    const observedPool = {
      async connect() {
        const actual = await victimPool.connect()
        const identity = await actual.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
        actual.once('end', () => disconnected.resolve())
        return new Proxy(actual, {
          get(target, key) {
            const value = Reflect.get(target, key, target)
            if (key === 'query') return (...args: unknown[]) => {
              if (args[0] === 'COMMIT') commitsAfterDisconnect++
              const result = Reflect.apply(value, target, args)
              if (args[0] !== 'BEGIN READ ONLY') return result
              return Promise.resolve(result).then(async reply => {
                beganReadOnly.resolve(identity.rows[0].pid)
                await resume.promise
                return reply
              })
            }
            if (key === 'release') return (failed?: boolean | Error) => {
              releasedBroken = failed === true
              target.release(failed)
            }
            return typeof value === 'function' ? value.bind(target) : value
          },
        })
      },
    } as unknown as Parameters<typeof reportAtBridgeStorageStats>[0]
    const observation = reportAtBridgeStorageStats(observedPool, 'memory')
      .then(() => ({ rejected: false }), () => ({ rejected: true }))
    try {
      const pid = await Promise.race([
        beganReadOnly.promise,
        observation.then(() => { throw new Error('Reporter settled before native disconnect') }),
      ])
      const terminated = await pool.query<{ terminated: boolean }>(
        'SELECT pg_terminate_backend($1, 5000) AS terminated', [pid])
      expect(terminated.rows[0].terminated).toBe(true)
      await Promise.race([
        disconnected.promise,
        Bun.sleep(5000).then(() => { throw new Error('Checked-out client did not disconnect') }),
      ])
      resume.resolve()
      expect(await observation).toEqual({ rejected: true })
      expect(releasedBroken).toBe(true)
      expect(commitsAfterDisconnect).toBe(0)
      const fresh = await victimPool.query<{ pid: number; read_only: string }>(
        "SELECT pg_backend_pid() AS pid, current_setting('transaction_read_only') AS read_only")
      expect(fresh.rows[0].pid).not.toBe(pid)
      expect(fresh.rows[0].read_only).toBe('off')
      console.info('[AtBridgeStorageStats] PG18 checked-out disconnect proof', JSON.stringify({
        terminatedBackend: true, rejectedObservation: true, discardedConnection: true,
        noCommit: true, freshConnectionUsable: true,
      }))
    } finally {
      resume.resolve()
      await observation
      await victimPool.end()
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
