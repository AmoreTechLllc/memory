import { describe, expect, it } from 'bun:test'
import { addSubscribedListMembers, ListMemberCache, listSubscriptionsOf, MAX_APPLIED_LISTS, memberKeysOf } from './moderationListMembers'

const quiet = { warn: () => {} }

describe('subscribed moderation lists', () => {
  it('reads list subscriptions from blocks and mutes, once per list, and only well-formed ones', () => {
    expect(listSubscriptionsOf([
      { subjectProtocol: 'atproto-list', subjectCanonicalId: 'at://did:plc:a/app.bsky.graph.list/1' },
      { subjectProtocol: 'activitypub-list', subjectCanonicalId: 'https://pod.example/lists/2' },
      { subjectProtocol: 'atproto-list', subjectCanonicalId: 'at://did:plc:a/app.bsky.graph.list/1' },
      { subjectProtocol: 'atproto-list', subjectCanonicalId: 'https://not-at.example' },
      { subjectProtocol: 'activitypub-list', subjectCanonicalId: 'http://insecure.example/list' },
      { subjectProtocol: 'activitypub', subjectCanonicalId: 'https://pod.example/users/x' },
    ])).toEqual([
      { list: 'at://did:plc:a/app.bsky.graph.list/1', protocol: 'atproto-list' },
      { list: 'https://pod.example/lists/2', protocol: 'activitypub-list' },
    ])
  })

  it('keeps only actor URIs and DIDs from a members answer, lower case', () => {
    expect(memberKeysOf({ data: { members: [
      { subjectCanonicalId: 'DID:plc:ABC' },
      { subjectCanonicalId: 'https://Pod.example/users/x' },
      'did:web:y.example',
      { subjectCanonicalId: 'javascript:alert(1)' },
      { other: 1 },
    ] } })).toEqual(['did:plc:abc', 'https://pod.example/users/x', 'did:web:y.example'])
    expect(memberKeysOf(null)).toEqual([])
  })

  it('hides members of every list, and a failing list leaves the others in force', async () => {
    const into = new Set<string>(['did:plc:single'])
    await addSubscribedListMembers(into, [
      { list: 'at://l/1', protocol: 'atproto-list' },
      { list: 'https://p/2', protocol: 'activitypub-list' },
    ], 'https://pod.example', async ({ list }) => {
      if (list === 'at://l/1') throw new Error('down')
      return ['https://p/users/a']
    }, new ListMemberCache(), quiet)
    expect([...into].sort()).toEqual(['did:plc:single', 'https://p/users/a'])
  })

  it('applies at most the first lists', async () => {
    const subs = Array.from({ length: MAX_APPLIED_LISTS + 5 }, (_, i) => ({ list: `at://l/${i}`, protocol: 'atproto-list' as const }))
    let reads = 0
    await addSubscribedListMembers(new Set(), subs, 's', async () => { reads += 1; return [] }, new ListMemberCache(), quiet)
    expect(reads).toBe(MAX_APPLIED_LISTS)
  })

  it('serves a fresh copy, shares a running read, keeps a recent copy on failure, and forgets on change', async () => {
    let now = 0
    const cache = new ListMemberCache(() => now)
    let reads = 0
    const read = async () => { reads += 1; return ['did:plc:a'] }
    const [a, b] = await Promise.all([cache.members('s', 'l', read), cache.members('s', 'l', read)])
    expect(a).toEqual(['did:plc:a']); expect(b).toEqual(['did:plc:a']); expect(reads).toBe(1)
    now = 60_000
    await cache.members('s', 'l', read); expect(reads).toBe(1)
    now = 10 * 60_000
    expect(await cache.members('s', 'l', async () => { throw new Error('down') })).toEqual(['did:plc:a'])
    now = 2 * 60 * 60_000
    await expect(cache.members('s', 'l', async () => { throw new Error('down') })).rejects.toThrow('down')
    await cache.members('s', 'l', read); expect(reads).toBe(2)
    cache.forget('s', 'l')
    await cache.members('s', 'l', read); expect(reads).toBe(3)
  })
})
