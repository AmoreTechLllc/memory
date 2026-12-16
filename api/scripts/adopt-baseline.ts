// Marks drizzle/0000_baseline.sql as applied on a database that already has the current schema,
// so `drizzle:migrate` runs only migrations added after the baseline. See migrations-archive/README.md.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Client } from 'pg'

const root = join(import.meta.dir, '..')
const journal = JSON.parse(readFileSync(join(root, 'drizzle/meta/_journal.json'), 'utf8'))
const baseline = journal.entries[0] as { tag: string; when: number }
const baselineSql = readFileSync(join(root, 'drizzle', `${baseline.tag}.sql`), 'utf8')
const hash = createHash('sha256').update(baselineSql).digest('hex')
const expected = [...baselineSql.matchAll(/CREATE (?:TABLE|VIEW) (?:"public"\.)?"([a-z_0-9]+)"/g)].map(match => match[1])

const url = process.env.DB_URL
if (!url) throw new Error('DB_URL is required')

const client = new Client({ connectionString: url })
await client.connect()
try {
  const { rows: existing } = await client.query<{ name: string }>(
    `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public'`
  )
  const present = new Set(existing.map(row => row.name))
  if (present.size === 0) {
    console.log('Empty database: run `bun run drizzle:migrate` instead.')
    process.exit(1)
  }
  const missing = expected.filter(name => !present.has(name))
  if (missing.length > 0) {
    console.error(`Not at the baseline schema; missing: ${missing.join(', ')}`)
    console.error('Run `bun run drizzle:push` to bring this database up to date, then run this again.')
    process.exit(1)
  }

  await client.query('BEGIN')
  await client.query('CREATE SCHEMA IF NOT EXISTS "drizzle"')
  await client.query(
    'CREATE TABLE IF NOT EXISTS "drizzle"."__drizzle_migrations" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)'
  )
  const { rowCount } = await client.query('SELECT 1 FROM "drizzle"."__drizzle_migrations" WHERE hash = $1', [hash])
  if (rowCount) {
    await client.query('ROLLBACK')
    console.log(`${baseline.tag} is already recorded as applied.`)
  } else {
    await client.query('INSERT INTO "drizzle"."__drizzle_migrations" (hash, created_at) VALUES ($1, $2)', [hash, baseline.when])
    await client.query('COMMIT')
    console.log(`Recorded ${baseline.tag} as applied.`)
  }
} catch (error) {
  await client.query('ROLLBACK').catch(() => {})
  throw error
} finally {
  await client.end()
}
