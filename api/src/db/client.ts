import { drizzle } from 'drizzle-orm/node-postgres'

/** One screen asks for several things at once, each with a few queries: with the driver's own 10, a few slow ones hold up everybody. */
const connections = Number(process.env.DB_MAX_CONNECTIONS)
const MAX_CONNECTIONS = Number.isInteger(connections) && connections > 0 ? connections : 30
/** How long a query waits for a connection. Then it fails, and the app can ask again, instead of everyone waiting for good. */
const CONNECT_TIMEOUT_MS = 10_000

export const db = drizzle({
  connection: {
    connectionString: process.env.DB_URL || '',
    max: MAX_CONNECTIONS,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    // So that one the network dropped without a word is found out.
    keepAlive: true,
  },
  casing: 'snake_case',
})

// Postgres ends idle connections when it restarts. The pool opens new ones when they are needed, but without someone to
// hear of it, the error would end this whole server.
db.$client.on('error', (error) => {
  console.warn('[db] an idle connection ended:', error.message)
})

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
