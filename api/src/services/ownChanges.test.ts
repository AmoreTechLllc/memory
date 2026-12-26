import { expect, test } from 'bun:test'
import { changedBy } from './ownChanges'

test('names what a request changed for the account\'s other apps', () => {
  expect(changedBy('POST', '/v1/at/moderation/author')).toBe('settings')
  expect(changedBy('PATCH', '/v1/at/moderation/labels')).toBe('settings')
  expect(changedBy('DELETE', '/v1/at/moderation/filters')).toBe('settings')
  expect(changedBy('POST', '/v1/accounts/unfollow')).toBe('settings')
  expect(changedBy('POST', '/v1/follows')).toBe('settings')
  expect(changedBy('POST', '/v1/hashtags/follows')).toBe('settings')
  expect(changedBy('PUT', '/v1/chat/e2ee/vault', { item: { kind: 'filters' } })).toBe('settings')
  expect(changedBy('DELETE', '/v1/bookmarks')).toBe('bookmarks')
})

test('and leaves out reads and what nobody keeps a copy of', () => {
  expect(changedBy('GET', '/v1/at/moderation/labels')).toBeNull()
  expect(changedBy('POST', '/v1/follows/resolve')).toBeNull()
  expect(changedBy('PUT', '/v1/chat/e2ee/vault', { item: { kind: 'history' } })).toBeNull()
  expect(changedBy('PUT', '/v1/chat/e2ee/vault', null)).toBeNull()
  expect(changedBy('POST', '/v1/at/likes')).toBeNull()
})
