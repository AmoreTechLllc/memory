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
  const id = keepOrder(7, 'popular', ['a', 'b'], undefined, NOW)
  const read = (userId = 7, order: 'popular' | 'mixed' = 'popular', now = NOW, cursor = orderCursor(id, 1)) => readOrderCursor(cursor, userId, order, now)
  expect(read()).toEqual({ id, from: 1, uris: ['a', 'b'] })
  expect([read(8), read(7, 'mixed'), read(7, 'popular', NOW + 3_600_000)]).toEqual([null, null, null])
  for (const cursor of ['nonsense', 'o.x.1', orderCursor(id, -1)]) expect(read(7, 'popular', NOW, cursor)).toBeNull()
  // Put in order again while posts come in: still one list.
  expect(keepOrder(7, 'popular', ['c'], id, NOW)).toBe(id)
  expect(read()!.uris).toEqual(['c'])
})
