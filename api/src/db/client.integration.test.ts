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
})
