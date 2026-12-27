import { drizzle } from 'drizzle-orm/node-postgres'

export const db = drizzle({ connection: process.env.DB_URL || '', casing: 'snake_case' })

// Postgres compiles queries it expects to be large before running them. The feed's take milliseconds to run and
// seconds to compile. Set per connection, which also works through a connection pooler.
db.$client.on('connect', (client) => {
  client.query('SET jit = off').catch((error: unknown) => {
    console.warn('[db] jit could not be turned off:', error instanceof Error ? error.message : error)
  })
})
