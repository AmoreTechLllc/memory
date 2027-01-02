import { db } from './client'

/**
 * For tests without a database: what the queries of whileWanted are answered with, which run on a connection of their
 * own and so never reach a stand-in for `db` itself. Returns what puts the real one back.
 */
export function answerConnectionsWith(rowsFor: (text: string) => unknown[]): () => void {
  const pool = db.$client as unknown as { connect: unknown }
  const original = pool.connect
  pool.connect = async () => ({
    query: async (query: string | { text: string }) => ({ rows: rowsFor(typeof query === 'string' ? query : query.text) }),
    on: () => undefined,
    off: () => undefined,
    release: () => undefined,
  })
  return () => { pool.connect = original }
}
