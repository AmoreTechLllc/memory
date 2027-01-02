import { expect, test } from 'bun:test'
import { toApiError } from './errors'

test('a database that is busy or restarting is a reason to ask again, not a fault', () => {
  const busy = (cause: unknown) => toApiError('UNKNOWN', new Error('Failed query: select 1', { cause })).status
  expect(busy(new Error('timeout exceeded when trying to connect'))).toBe(503)
  expect(busy(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }))).toBe(503)
  expect(busy(Object.assign(new Error('the database system is starting up'), { code: '57P03' }))).toBe(503)
  expect(busy(new Error('Connection terminated due to connection timeout'))).toBe(503)
  expect(busy(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }))).toBe(503)
  // As a route passes it on under words of its own.
  expect(toApiError('UNKNOWN', new Error('Failed to fetch unified feed', { cause: new Error('Failed query', { cause: new Error('timeout exceeded when trying to connect') }) })).status).toBe(503)
  // Another server that is away says nothing of the database.
  expect(toApiError('UNKNOWN', Object.assign(new Error('fetch failed'), { code: 'ECONNREFUSED' })).status).toBe(500)
  expect(busy(Object.assign(new Error('duplicate key'), { code: '23505' }))).toBe(500)
  // Nothing of the query or its error is told.
  expect(JSON.stringify(toApiError('UNKNOWN', new Error('secret')).body)).not.toContain('secret')
})
