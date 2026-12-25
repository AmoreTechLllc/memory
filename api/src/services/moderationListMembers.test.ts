import { describe, expect, it } from 'bun:test'
import { addSubscribedListMembers, ListMemberCache, listReadOf, listSubscriptionsOf, type ListRead, MAX_APPLIED_LISTS, memberKeysOf } from './moderationListMembers'

const quiet = { warn: () => {} }
const whole = (...keys: string[]): ListRead => ({ keys, complete: true })
const part = (...keys: string[]): ListRead => ({ keys, complete: false })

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
      return whole('https://p/users/a')
    }, new ListMemberCache(), quiet)
    expect([...into].sort()).toEqual(['did:plc:single', 'https://p/users/a'])
  })

  it('applies at most the first lists', async () => {
    const subs = Array.from({ length: MAX_APPLIED_LISTS + 5 }, (_, i) => ({ list: `at://l/${i}`, protocol: 'atproto-list' as const }))
    let reads = 0
    await addSubscribedListMembers(new Set(), subs, 's', async () => { reads += 1; return whole() }, new ListMemberCache(), quiet)
    expect(reads).toBe(MAX_APPLIED_LISTS)
  })

  it('serves a fresh copy, shares a running read, answers an older copy at once while refreshing, and backs off after a failure', async () => {
    let now = 0
    const cache = new ListMemberCache(() => now)
    let reads = 0
    const read = async () => { reads += 1; return whole(`did:plc:${reads}`) }
    const [a, b] = await Promise.all([cache.members('s', 'l', read), cache.members('s', 'l', read)])
    expect(a).toMatchObject(whole('did:plc:1')); expect(b).toMatchObject(whole('did:plc:1')); expect(reads).toBe(1)
    now = 60_000
    expect(await cache.members('s', 'l', read)).toMatchObject(whole('did:plc:1')); expect(reads).toBe(1)
    now = 10 * 60_000
    // Older than fresh: the older copy is answered and a read starts behind it.
    expect(await cache.members('s', 'l', read)).toMatchObject(whole('did:plc:1')); expect(reads).toBe(2)
    await Promise.resolve(); await Promise.resolve()
    expect(await cache.members('s', 'l', read)).toMatchObject(whole('did:plc:2'))
    // A failure with no usable copy throws, and isn't retried for a minute.
    now = 25 * 60 * 60_000
    let failures = 0
    const failing = async () => { failures += 1; throw new Error('down') }
    await expect(cache.members('s', 'l', failing)).rejects.toThrow('down')
    await expect(cache.members('s', 'l', failing)).rejects.toThrow()
    expect(failures).toBe(1)
    now += 61_000
    expect(await cache.members('s', 'l', read)).toMatchObject(whole(`did:plc:${reads}`))
  })

  it('a change here drops the copy and any read still running, which then writes nothing back', async () => {
    const cache = new ListMemberCache(() => 0)
    let release: (read: ListRead) => void = () => {}
    const slow = cache.members('s', 'l', () => new Promise<ListRead>(resolve => { release = resolve }))
    cache.forget('s', 'l')
    release(whole('did:plc:old'))
    await slow
    expect(await cache.members('s', 'l', async () => whole('did:plc:new'))).toMatchObject(whole('did:plc:new'))
  })

  it('does not hold a request up past the wait for lists it has no copy of, and keeps the late answer', async () => {
    const cache = new ListMemberCache()
    const into = new Set<string>()
    let release: (read: ListRead) => void = () => {}
    const started = Date.now()
    await addSubscribedListMembers(into, [
      { list: 'https://p/fast', protocol: 'activitypub-list' },
      { list: 'https://p/slow', protocol: 'activitypub-list' },
    ], 's', ({ list }) => list.endsWith('fast')
      ? Promise.resolve(whole('https://p/users/a'))
      : new Promise<ListRead>(resolve => { release = resolve }), cache, quiet, 50)
    expect(Date.now() - started).toBeLessThan(1000)
    expect([...into]).toEqual(['https://p/users/a'])
    release(whole('https://p/users/b'))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(into.has('https://p/users/b')).toBe(false)
    expect(await cache.members('s', 'https://p/slow', async () => whole())).toMatchObject(whole('https://p/users/b'))
  })
  it('applies lists it has copies of even while four other lists are slow to read', async () => {
    const cache = new ListMemberCache()
    await cache.members('s', 'https://p/cached', async () => whole('https://p/users/c'))
    const into = new Set<string>()
    const slow = Array.from({ length: 4 }, (_, i) => ({ list: `https://p/slow${i}`, protocol: 'activitypub-list' as const }))
    await addSubscribedListMembers(into, [...slow, { list: 'https://p/cached', protocol: 'activitypub-list' }], 's',
      ({ list }) => list.includes('slow') ? new Promise<ListRead>(() => {}) : Promise.resolve(whole()), cache, quiet, 50)
    expect([...into]).toEqual(['https://p/users/c'])
  })

  it('reads a list that came only in part again within seconds, and takes nobody off it meanwhile', async () => {
    let now = 0
    const cache = new ListMemberCache(() => now)
    expect(listReadOf({ data: { members: ['did:plc:a'], complete: false } })).toEqual(part('did:plc:a'))
    expect(listReadOf({ data: { members: ['did:plc:a'] } })).toEqual(whole('did:plc:a'))
    const subs = [{ list: 'at://l/1', protocol: 'atproto-list' as const }]
    const apply = async (read: ListRead) => {
      const into = new Set<string>()
      const all = await addSubscribedListMembers(into, subs, 's', async () => read, cache, quiet)
      return { all, into: [...into].sort() }
    }
    // Not all of the list is known: who is on it is blocked, and nobody may be unmarked for not being on it.
    expect(await apply(part('did:plc:a'))).toEqual({ all: false, into: ['did:plc:a'] })
    now = 6_000
    await apply(part('did:plc:b'))
    await Promise.resolve(); await Promise.resolve()
    expect(await apply(whole())).toEqual({ all: false, into: ['did:plc:a', 'did:plc:b'] })
    now = 12_000
    await apply(whole('did:plc:b'))
    await Promise.resolve(); await Promise.resolve()
    expect(await apply(whole())).toEqual({ all: true, into: ['did:plc:b'] })
  })

  it('an expired copy stays in force while the list is read again', async () => {
    const cache = new ListMemberCache(() => 0)
    await cache.members('s', 'l', async () => whole('did:plc:a'))
    cache.expire('s', 'l')
    expect(await cache.members('s', 'l', async () => whole('did:plc:b'))).toMatchObject(whole('did:plc:a'))
    await Promise.resolve(); await Promise.resolve()
    expect(await cache.members('s', 'l', async () => whole())).toMatchObject(whole('did:plc:b'))
  })
})
