import { expect, test } from 'bun:test'
import { publicList, readFriends, topOf, type FriendSources } from './friends'

const ME = { uri: 'https://pod.example/me', did: 'did:plc:me' }
const uri = (name: string) => `https://social.example/${name}`
const listed = (...ids: string[]) => ({ ids, complete: true })
const person = (id: string) => (id.startsWith('did:') ? { uri: null, did: id } : { uri: id, did: null })

const sources = (over: Partial<FriendSources> = {}): FriendSources => ({
  fediverse: async () => ({ following: listed(), followers: listed() }),
  blueskyFollows: async () => ({ ids: [], complete: true }),
  blueskyFollowers: async () => new Set(),
  known: async () => [],
  ...over,
})

test('friends follow each other: following or being followed alone is not enough', async () => {
  const { friends, complete } = await readFriends(ME, null, sources({
    fediverse: async () => ({ following: listed(uri('ada'), uri('bo'), ME.uri), followers: listed(uri('cy'), uri('ada'), ME.uri) }),
    blueskyFollows: async () => ({ ids: ['did:plc:dee', 'did:plc:eli'], complete: true }),
    blueskyFollowers: async (_did, asked) => new Set(asked.filter(did => did === 'did:plc:dee')),
  }))
  expect(friends).toEqual([person(uri('ada')), person('did:plc:dee')])
  expect(complete).toBe(true)
})

test('someone followed on one network who follows back on the other is one friend', async () => {
  const fay = { uri: 'https://pod.example/fay', did: 'did:plc:fay' }
  const known = async (ids: string[]) => (ids.some(id => id === fay.uri || id === fay.did) ? [fay] : [])
  const both = await readFriends(ME, null, sources({
    known,
    fediverse: async () => ({ following: listed(fay.uri), followers: listed() }),
    blueskyFollows: async () => ({ ids: [fay.did], complete: true }),
    blueskyFollowers: async () => new Set([fay.did]),
  }))
  expect(both.friends).toEqual([fay])
})

test('a Bluesky account named by its page or its bridged copy is that account', async () => {
  const { friends } = await readFriends(ME, null, sources({
    fediverse: async () => ({
      following: listed('https://bsky.brid.gy/ap/did:plc:gus'),
      followers: listed('https://bsky.app/profile/did:plc:gus'),
    }),
  }))
  expect(friends).toEqual([person('did:plc:gus')])
})

test('one network failing leaves the friends of the other, marked as not complete', async () => {
  const down = async () => { throw new Error('down') }
  const half = await readFriends(ME, null, sources({
    fediverse: async () => ({ following: listed(uri('ada')), followers: listed(uri('ada')) }),
    blueskyFollows: down,
  }))
  expect(half).toEqual({ friends: [person(uri('ada'))], complete: false })
  const older = await readFriends(ME, null, sources({ blueskyFollows: async () => ({ ids: ['did:plc:dee'], complete: false }), blueskyFollowers: async () => new Set(['did:plc:dee']) }))
  expect(older).toEqual({ friends: [person('did:plc:dee')], complete: false })
  await expect(readFriends(ME, null, sources({ fediverse: down, blueskyFollows: down }))).rejects.toThrow()
  await expect(readFriends({ uri: null, did: 'did:plc:x' }, null, sources({ blueskyFollows: async () => ({ ids: ['did:plc:y'], complete: true }), blueskyFollowers: down }))).rejects.toThrow()
})

test('top friends keep their order, and leave out who is no longer a friend only when that is certain', () => {
  const friends = [person(uri('ada')), person(uri('bo'))]
  const chosen = [uri('bo'), uri('gone'), uri('ada'), uri('bo')]
  expect(topOf(chosen, { friends, complete: true })).toEqual([person(uri('bo')), person(uri('ada'))])
  expect(topOf(chosen, { friends, complete: false })).toEqual([person(uri('bo')), person(uri('gone')), person(uri('ada'))])
  expect(topOf(Array.from({ length: 20 }, (_, i) => uri(`p${i}`)), { friends: [], complete: false })).toHaveLength(16)
})

test('a public list is read page by page from its own server only', async () => {
  const pages: Record<string, Record<string, unknown>> = {
    'https://social.example/f': { totalItems: 3, first: 'https://social.example/f?page=1' },
    'https://social.example/f?page=1': { orderedItems: [uri('ada'), 'http://plain.example/x', { id: uri('bo') }], next: 'https://social.example/f?page=2' },
    'https://social.example/f?page=2': { orderedItems: uri('cy'), next: 'https://elsewhere.example/f?page=3' },
    'https://social.example/hidden': { totalItems: 41 },
    'https://social.example/empty': { totalItems: 0, orderedItems: [] },
    'https://social.example/loop': { first: { orderedItems: [uri('ada')], next: 'https://social.example/loop' } },
  }
  const asked: string[] = []
  const read = (path: string | null) => publicList(path && `https://social.example/${path}`, 'https://social.example', async (url) => {
    asked.push(url)
    return pages[url] ?? null
  })
  expect(await read('f')).toEqual({ ids: [uri('ada'), uri('bo'), uri('cy')], complete: false })
  expect(asked.some(url => url.includes('elsewhere'))).toBe(false)
  expect(await read('hidden')).toEqual({ ids: [], complete: false })
  expect(await read('empty')).toEqual({ ids: [], complete: true })
  expect(await read('missing')).toEqual({ ids: [], complete: false })
  expect((await read('loop')).complete).toBe(false)
  expect(await read(null)).toEqual({ ids: [], complete: true })
})

test('an endless list is not read to its end', async () => {
  let reads = 0
  const { ids, complete } = await publicList('https://social.example/f?page=0', 'https://social.example', async () => ({
    orderedItems: [uri(`p${reads}`)], next: `https://social.example/f?page=${++reads}`,
  }))
  expect(complete).toBe(false)
  expect(ids).toHaveLength(11)
})

test('a page with more accounts than a list may hold is cut', async () => {
  const { ids, complete } = await publicList('https://social.example/f', 'https://social.example', async () => ({
    orderedItems: Array.from({ length: 6_000 }, (_, i) => uri(`p${i}`)),
  }))
  expect(ids).toHaveLength(5_000)
  expect(complete).toBe(false)
})
