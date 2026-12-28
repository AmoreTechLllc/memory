import { describe, expect, test } from 'bun:test'
import { toPackSuggestion, toSuggestion } from './Discovery'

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

describe('pack suggestions from the sidecar', () => {
  test('keeps a collection on its curator\'s own server, and a Bluesky pack in its curator\'s repo', () => {
    expect(toPackSuggestion({
      uri: 'https://pods.example/alice/data/starter-packs/ai', protocol: 'ap', curator: 'https://pods.example/alice',
      name: 'AI  researchers', description: 'People who write about AI', members: 12, joined: null, tags: ['ai', 'BAD TAG'],
      avatar: 'https://cdn.example/a.png', banner: 'javascript:alert(1)',
    })).toEqual({
      uri: 'https://pods.example/alice/data/starter-packs/ai', protocol: 'ap', curator: 'https://pods.example/alice',
      curatorHandle: null, name: 'AI researchers', description: 'People who write about AI', members: 12, joined: null, tags: ['ai'],
      avatar: 'https://cdn.example/a.png', banner: null,
    })
    expect(toPackSuggestion({
      uri: 'at://did:plc:abc/app.bsky.graph.starterpack/3mpack', protocol: 'at', curator: 'did:plc:abc', curatorHandle: 'abc.example', name: 'Birders', joined: 40,
    })).toMatchObject({ protocol: 'at', curator: 'did:plc:abc', curatorHandle: 'abc.example', joined: 40, members: null })
  })

  test('drops packs whose address does not belong to their curator, or that have no name', () => {
    expect(toPackSuggestion({ uri: 'https://elsewhere.example/pack', protocol: 'ap', curator: 'https://pods.example/alice', name: 'x' })).toBeNull()
    expect(toPackSuggestion({ uri: 'at://did:plc:other/app.bsky.graph.starterpack/1', protocol: 'at', curator: 'did:plc:abc', name: 'x' })).toBeNull()
    expect(toPackSuggestion({ uri: 'at://did:plc:abc/app.bsky.feed.post/1', protocol: 'at', curator: 'did:plc:abc', name: 'x' })).toBeNull()
    expect(toPackSuggestion({ uri: 'http://pods.example/alice/pack', protocol: 'ap', curator: 'http://pods.example/alice', name: 'x' })).toBeNull()
    expect(toPackSuggestion({ uri: 'https://pods.example/alice/pack', protocol: 'ap', curator: 'https://pods.example/alice', name: ' ' })).toBeNull()
  })
})
