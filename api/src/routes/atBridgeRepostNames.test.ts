import { describe, expect, test } from 'bun:test'
import { isAddressOnlyName } from './atBridge'

describe('isAddressOnlyName', () => {
  test('an address stands in for a missing name', () => {
    expect(isAddressOnlyName('https://flipboard.social/users/damon_', 'https://flipboard.social/users/damon_')).toBe(true)
    expect(isAddressOnlyName('did:plc:abc', 'did:plc:abc')).toBe(true)
    expect(isAddressOnlyName('', 'did:plc:abc')).toBe(true)
  })

  test('a handle or a display name is kept', () => {
    expect(isAddressOnlyName('damon_', 'https://flipboard.social/users/damon_')).toBe(false)
    expect(isAddressOnlyName('alice.bsky.social', 'did:plc:abc')).toBe(false)
  })
})
