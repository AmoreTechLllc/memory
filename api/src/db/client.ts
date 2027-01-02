import { drizzle } from 'drizzle-orm/node-postgres'

export const db = drizzle({ connection: process.env.DB_URL || '', casing: 'snake_case' })

// Each is set per connection, which also works through a connection pooler.
const SETTINGS = [
  // Postgres compiles queries it expects to be large before running them. The feed's take milliseconds to run and
  // seconds to compile.
  'SET jit = off',
  // Everyone shares a few connections, so a query that hangs is ended instead of holding one for good. A transaction
  // can still set its own limit with SET LOCAL.
  "SET statement_timeout = '30s'",
  // A query whose server process is gone (a restart or a deploy) ends too, instead of running on for nobody.
  "SET client_connection_check_interval = '5s'",
]

db.$client.on('connect', (client) => {
  for (const setting of SETTINGS) {
    client.query(setting).catch((error: unknown) => {
      console.warn(`[db] could not run "${setting}":`, error instanceof Error ? error.message : error)
    })
  }
})
