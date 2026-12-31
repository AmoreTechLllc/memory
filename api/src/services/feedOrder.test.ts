import { expect, test } from 'bun:test'
import { inOrder, keepOrder, orderCursor, reactionsTo, readOrderCursor } from './feedOrder'

const NOW = Date.parse('2026-12-31T12:00:00Z')
const post = (name: string, hoursAgo: number, likeCount: number, more: object = {}) =>
  ({ name, createdAt: new Date(NOW - hoursAgo * 3_600_000), replyParentUri: null, likeCount, ...more })
const names = (order: 'popular' | 'mixed', ...posts: ReturnType<typeof post>[]) => inOrder(posts, order, NOW).map(({ name }) => name)

test('popular goes by reactions alone, and mixed lets a new post pass an old popular one', () => {
  const [old, today, fresh] = [post('old', 72, 100), post('today', 6, 40), post('fresh', 0, 1)]
  expect(names('popular', fresh, today, old)).toEqual(['old', 'today', 'fresh'])
  expect(names('mixed', old, fresh, today)).toEqual(['today', 'fresh', 'old'])
  expect(names('popular', post('older', 5, 0), post('newer', 1, 0))).toEqual(['newer', 'older'])
})

test('a post dated in the future gains nothing by it', () => {
  expect(names('mixed', post('future', -500, 0), post('now', 0, 1))).toEqual(['now', 'future'])
})

test('an answer doesn\'t count its whole thread as its own', () => {
  expect(reactionsTo(post('a', 1, 2, { repostCount: 3, threadReplyCount: 4 }))).toBe(9)
  expect(reactionsTo(post('a', 1, 2, { replyParentUri: 'https://x.example/1', threadReplyCount: 400 }))).toBe(2)
})

test('later pages read on in the same order, for its reader only and for a while', () => {
  const id = keepOrder(7, ['a', 'b'], NOW)
  expect(readOrderCursor(orderCursor(id, 1), 7, NOW)).toEqual({ id, from: 1, uris: ['a', 'b'] })
  expect(readOrderCursor(orderCursor(id, 1), 8, NOW)!.uris).toBeNull()
  expect(readOrderCursor(orderCursor(id, 1), 7, NOW + 3_600_000)!.uris).toBeNull()
  for (const cursor of ['nonsense', 'o.x.1', orderCursor(id, -1)]) expect(readOrderCursor(cursor, 7, NOW)).toBeNull()
})
