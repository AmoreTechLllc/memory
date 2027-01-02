/** With a database only (MEMORY_REPOST_DB_TEST=true): the limits every connection gets. */
import { describe, expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'

const suite = process.env.MEMORY_REPOST_DB_TEST === 'true' ? describe : describe.skip

suite('the connection to the database', () => {
  test('ends a query that hangs, and the connection can be used again', async () => {
    const { db } = await import('./client')
    const limits = await db.execute(sql`SELECT current_setting('statement_timeout') AS statement,
      current_setting('client_connection_check_interval') AS gone, current_setting('jit') AS jit`)
    expect(limits.rows[0]).toEqual({ statement: '30s', gone: '5s', jit: 'off' })

    const ended = await db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL statement_timeout = '50ms'`)
      await tx.execute(sql`SELECT pg_sleep(5)`)
    }).then(() => null, (error: { cause?: { code?: string }, code?: string }) => error.cause?.code ?? error.code)
    expect(ended).toBe('57014')

    const after = await db.execute(sql`SELECT current_setting('statement_timeout') AS statement`)
    expect(after.rows[0]).toEqual({ statement: '30s' })
  })

  test('goes on after the database ended its connections', async () => {
    const { db } = await import('./client')
    const { Client } = await import('pg')
    const own = (await db.execute(sql`SELECT pg_backend_pid() AS pid`)).rows[0] as { pid: number }
    const admin = new Client({ connectionString: process.env.DB_URL })
    await admin.connect()
    await admin.query('SELECT pg_terminate_backend($1)', [own.pid])
    await admin.end()
    await Bun.sleep(200)
    const next = (await db.execute(sql`SELECT pg_backend_pid() AS pid`)).rows[0] as { pid: number }
    expect(next.pid).not.toBe(own.pid)
  })

  test('ends the query of a reader who has gone, and nobody else\'s', async () => {
    const { db, whileWanted } = await import('./client')
    const mark = `gone-${crypto.randomUUID()}`
    const running = async () => Number((await db.execute(sql`SELECT COUNT(*) AS n FROM pg_stat_activity
      WHERE state = 'active' AND pid <> pg_backend_pid() AND query LIKE ${`%${mark}%`}`)).rows[0]!.n)
    const slow = (seconds: number) => sql`SELECT pg_sleep(${sql.raw(String(seconds))}), ${sql.raw(`'${mark}'`)}`
    const reader = new AbortController()
    const gone = whileWanted(reader.signal, async (on) => { await on.execute(slow(20)); await on.execute(slow(20)) }).then(() => 'answered', error => error)
    const stays = whileWanted(new AbortController().signal, on => on.execute(slow(1))).then(() => 'answered')
    while (await running() < 2) await Bun.sleep(10)
    const left = Date.now()
    reader.abort(new Error('left'))
    expect(await gone).toMatchObject({ message: 'left' })
    expect(Date.now() - left).toBeLessThan(900)
    expect(await running()).toBe(1)
    expect(await stays).toBe('answered')
    // More than the pool has: each was given back, and none still carries the word to end.
    const all = await Promise.all(Array.from({ length: 60 }, () => whileWanted(new AbortController().signal, on => on.execute(sql`SELECT 1 AS one`))))
    expect(all.every(({ rows }) => rows[0]!.one === 1)).toBe(true)
    await expect(whileWanted(AbortSignal.abort(new Error('left before')), () => Promise.resolve())).rejects.toThrow('left before')
  })

  test('goes on when the database ends the connection a reader\'s query runs on', async () => {
    const { db, whileWanted } = await import('./client')
    const mark = `cut-${crypto.randomUUID()}`
    const asked = whileWanted(new AbortController().signal, on => on.execute(sql`SELECT pg_sleep(20), ${sql.raw(`'${mark}'`)}`)).then(() => 'answered', () => 'failed')
    const cut = () => db.execute(sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
      WHERE state = 'active' AND pid <> pg_backend_pid() AND query LIKE ${`%${mark}%`}`)
    while (!(await cut()).rows.length) await Bun.sleep(10)
    expect(await asked).toBe('failed')
    await Bun.sleep(50)
    const all = await Promise.all(Array.from({ length: 40 }, () => whileWanted(new AbortController().signal, on => on.execute(sql`SELECT 1 AS one`))))
    expect(all).toHaveLength(40)
  })
})
