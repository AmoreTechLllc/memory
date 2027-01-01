import { expect, test } from 'bun:test'
import journal from '../../drizzle/meta/_journal.json'

test('each migration is dated after the one before it: an older one is skipped where the newer already ran', () => {
  const dates = journal.entries.map(({ when }) => when)
  expect(dates).toEqual([...dates].sort((a, b) => a - b))
  expect(new Set(dates).size).toBe(dates.length)
})
