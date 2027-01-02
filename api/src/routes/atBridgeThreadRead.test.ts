import { expect, test } from 'bun:test'
import { rowsAfterCursor } from './atBridge'

const row = (id: number, ms: number) => ({ id, createdAt: new Date(Date.UTC(2027, 0, 1, 0, 0, 0, ms)) })
const ids = (rows: { id: number }[]) => rows.map(({ id }) => id)
// Newest first, as a thread is read; two of them in the same millisecond.
const rows = [row(9, 40), row(8, 30), row(7, 30), row(3, 10)] as any[]
const cursor = (of: { id: number, createdAt: Date }) => ({ id: of.id, createdAt: of.createdAt.toISOString() }) as any

test('a page starts after the reply the last one ended with', () => {
  expect(ids(rowsAfterCursor(rows, null))).toEqual([9, 8, 7, 3])
  expect(ids(rowsAfterCursor(rows, cursor(rows[1])))).toEqual([7, 3])
  expect(ids(rowsAfterCursor(rows, cursor(rows[3])))).toEqual([])
})

test('and goes on from the same place when that reply is gone', () => {
  expect(ids(rowsAfterCursor(rows, cursor(row(5, 20))))).toEqual([3])
})
