import { expect, test } from 'bun:test'
import { linkAtprotoIdentityInBackground } from './WebIdProfileService'

// The retry window belongs to one account: a user id seen with another WebID (a test's synthetic
// user, or an id reused after the database was reset) must not hold back this account's link.
test('the link retry window is per account, not per bare user id', () => {
  const now = 1_000_000
  expect(linkAtprotoIdentityInBackground({ userId: 7, webId: 'http://127.0.0.1:9/one', token: 't' }, now)).toBe(true)
  expect(linkAtprotoIdentityInBackground({ userId: 7, webId: 'http://127.0.0.1:9/one', token: 't' }, now + 1)).toBe(false)
  expect(linkAtprotoIdentityInBackground({ userId: 7, webId: 'http://127.0.0.1:9/two', token: 't' }, now + 2)).toBe(true)
  expect(linkAtprotoIdentityInBackground({ userId: 7, webId: 'http://127.0.0.1:9/one', token: 't' }, now + 60_001)).toBe(true)
})
