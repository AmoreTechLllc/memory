import { drizzle } from 'drizzle-orm/node-postgres'
import { Client } from 'pg'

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

/** How long the database may take to hear that a query isn't wanted any more. */
const CANCEL_MS = 2_000
/** How soon it is looked at again whether work nobody wants has begun another query. */
const CANCEL_AGAIN_MS = 50

type Running = { activeQuery?: unknown }

/** Asks the database to end what this connection is running, on a connection of its own, as the protocol has it. */
function cancelRunning(client: Running): Promise<void> {
  if (!client.activeQuery) return Promise.resolve()
  return new Promise((resolve) => {
    const asking = new Client({ connectionString: process.env.DB_URL || '' }) as unknown as {
      connection: { on: (event: string, listener: () => void) => void, stream: { destroy: () => void } }
      cancel: (client: unknown, query: unknown) => void
    }
    const done = () => {
      clearTimeout(late)
      asking.connection.stream.destroy()
      resolve()
    }
    const late = setTimeout(done, CANCEL_MS)
    // The database closes the connection once it has passed the word on.
    for (const event of ['end', 'error']) asking.connection.on(event, done)
    asking.cancel(client, client.activeQuery)
  })
}

/**
 * Runs queries for one reader alone, and ends them once `signal` says that the reader has gone: otherwise a slow one goes
 * on for nobody, up to the limit above, and keeps a connection that others wait for. Never for an answer that is kept or
 * that somebody else waits for too. `run` holds one connection, so its queries go one after another: for several at once,
 * call this for each. Without a signal it is the same as using `db`.
 */
export async function whileWanted<T>(signal: AbortSignal | undefined, run: (on: Pick<typeof db, 'execute'>) => Promise<T>): Promise<T> {
  if (!signal) return run(db)
  signal.throwIfAborted()
  const client = await db.$client.connect()
  // While a connection is taken out of the pool, the pool doesn't listen for its end, and an error nobody hears of
  // would end this whole server.
  let broken: Error | undefined
  const onError = (error: Error) => { broken = error }
  client.on('error', onError)
  let over = false
  let ending: Promise<void> | undefined
  const end = () => {
    ending = (async () => {
      // It may be between two queries just now.
      for (; !over; await new Promise(resolve => setTimeout(resolve, CANCEL_AGAIN_MS))) await cancelRunning(client as unknown as Running)
    })()
  }
  try {
    signal.throwIfAborted()
    signal.addEventListener('abort', end, { once: true })
    return await run(drizzle({ client, casing: 'snake_case' }))
  } catch (error) {
    throw signal.aborted ? signal.reason : error
  } finally {
    over = true
    signal.removeEventListener('abort', end)
    // Given back only now, so that the word to end never meets the next one's query.
    await ending
    client.off('error', onError)
    client.release(broken)
  }
}
