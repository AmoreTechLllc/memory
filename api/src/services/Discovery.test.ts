import { describe, expect, test } from 'bun:test'
import { toSuggestion } from './Discovery'

describe('suggestions from the sidecar', () => {
  test('keeps an ActivityPub account with an https actor', () => {
    expect(toSuggestion({ protocol: 'ap', actorUri: 'https://a.example/users/x#main', handle: '@x@a.example', displayName: '  X  ', reason: 'featured_tag', tags: ['art', 'Art', '#bad'] }))
      .toEqual({ protocol: 'ap', actorUri: 'https://a.example/users/x', did: null, handle: '@x@a.example', name: 'X', avatarUrl: null, note: null, reason: 'featured_tag', tags: ['art'] })
  })

  test('keeps an ATProto account by its DID', () => {
    expect(toSuggestion({ protocol: 'at', did: 'did:plc:abc123', handle: 'z.bsky.social', avatarUrl: 'https://cdn.example/a.jpg' }))
      .toMatchObject({ protocol: 'at', actorUri: null, did: 'did:plc:abc123', avatarUrl: 'https://cdn.example/a.jpg', reason: 'posts_tag' })
  })

  test('drops entries with no safe identity', () => {
    expect(toSuggestion({ protocol: 'ap', actorUri: 'http://a.example/users/x' })).toBeNull()
    expect(toSuggestion({ protocol: 'ap', actorUri: 'https://user:pw@a.example/users/x' })).toBeNull()
    expect(toSuggestion({ protocol: 'at', did: 'did:key:z6Mk' })).toBeNull()
    expect(toSuggestion({ protocol: 'xmpp', actorUri: 'https://a.example' })).toBeNull()
    expect(toSuggestion(null)).toBeNull()
  })

  test('drops an avatar that is not https', () => {
    expect(toSuggestion({ protocol: 'ap', actorUri: 'https://a.example/u', avatarUrl: 'javascript:alert(1)' })?.avatarUrl).toBeNull()
  })
})
