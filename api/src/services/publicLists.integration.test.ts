import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { db } from '../db/client'
import { publicLists, publicListsRead } from '../db/atBridgeSchema'
import { type Ask, keepOwnLists, readLists, readSome, searchLists } from './publicLists'

const did = (letter: string) => `did:plc:${letter.repeat(24)}`
const list = (creator: string, key: string, name: string, more = {}) =>
  ({ uri: `at://${creator}/app.bsky.graph.list/${key}`, name, purpose: 'app.bsky.graph.defs#curatelist', listItemCount: 9, ...more })
const PAPER = 'https://pods.example/alice'
const paper = (key: string, name: string, copy: string | null = null) =>
  ({ uri: `${PAPER}/data/people-lists/${key}`, creator: PAPER, name, description: null, avatar: null, members: 5, copy })

test('only lists to read that say nothing of keeping people away', () => {
  const names = readLists(did('a'), [
    list(did('a'), '1', 'Game  composers'), list(did('a'), '2', 'Blocklist'), list(did('a'), '3', 'Transphobic people'), list(did('a'), '4', 'Friends', { listItemCount: 2 }),
    list(did('a'), '5', 'Mods', { purpose: 'app.bsky.graph.defs#modlist' }), list(did('b'), '6', 'Not theirs'), list(did('a'), '7', 'Hidden', { labels: [{ val: '!hide' }] }), null,
    list(did('a'), '8', 'Blockchain and trolley fans'),
  ]).map(({ name }) => name)
  expect(names).toEqual(['Game composers', 'Blockchain and trolley fans'])
})

describe.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')('the public lists that can be searched', () => {
  const clear = async () => { await db.delete(publicLists); await db.delete(publicListsRead) }
  beforeEach(clear)
  afterAll(clear)
  let has: Record<string, unknown[]> = {}
  let pages: Record<string, { repos: { did: string }[], cursor?: string }> = {}
  let down = false
  const get: Ask = async (url) => {
    const query = new URL(url).searchParams
    if (url.includes('listReposByCollection')) return pages[query.get('cursor') ?? ''] ?? { repos: [] }
    if (down) throw new Error('HTTP 502')
    const actor = query.get('actor')!
    return has[actor] ? { lists: has[actor] } : null
  }
  const some = () => readSome(get, async () => undefined)
  const found = async (text: string) => (await searchLists(text, 10)).map(({ name }) => name)

  test('are read account by account, to the end, and brought up to date', async () => {
    const [a, b] = [did('a'), did('b')]
    has = { [a]: [list(a, '1', 'Game composers', { listItemCount: 40 }), list(a, '2', 'Painters', { description: 'and game artists' })], [b]: [list(b, '1', 'Games')] }
    pages = { '': { repos: [{ did: a }, { did: 'nonsense' }], cursor: 'next' }, next: { repos: [{ did: b }] } }
    // Of two at the same time one leaves it to the other.
    const slowly = () => readSome(get, () => Bun.sleep(100))
    expect(await Promise.all([slowly(), slowly()])).toContain(null)
    expect(await found('game')).toEqual(['Game composers', 'Painters'])
    expect(await some()).toBe(false)
    // Closest first: the name itself, then names, then descriptions.
    expect(await found('GAME')).toEqual(['Game composers', 'Games', 'Painters'])
    expect(await found('games')).toEqual(['Games'])
    expect(await found('composers gam')).toEqual(['Game composers'])
    for (const odd of ['', '!!', "zz & | ' :*"]) expect(await found(odd)).toEqual([])
    // Not before an hour has gone by; then from where it ended.
    expect(await some()).toBeNull()
    await db.update(publicListsRead).set({ endedAt: new Date(Date.now() - 2 * 3_600_000) })
    has[b] = []
    expect(await some()).toBe(false)
    expect(await found('game')).toEqual(['Game composers', 'Painters'])
    // And all over again after two weeks.
    await db.update(publicListsRead).set({ endedAt: new Date(Date.now() - 2 * 3_600_000), startedAt: new Date(Date.now() - 15 * 86_400_000) })
    delete has[a]
    expect(await some()).toBe(true)
    expect(await found('game')).toEqual([])
  })

  test('a service that is away is not skipped over', async () => {
    pages = { '': { repos: 'cdefghi'.split('').map(letter => ({ did: did(letter) })), cursor: 'next' } }
    down = true
    await expect(some()).rejects.toThrow('502')
    down = false
    expect((await db.select().from(publicListsRead))[0]).toMatchObject({ cursor: null, endedAt: null })
    expect(await some()).toBe(true)
  })

  test('no more are kept than there may be, however many one step reads', async () => {
    const [a, b] = [did('a'), did('b')]
    has = { [a]: ['1', '2', '3'].map(key => list(a, key, `Nier ${key}`)), [b]: [list(b, '1', 'Nier 4')] }
    pages = { '': { repos: [{ did: a }, { did: b }] } }
    process.env.PUBLIC_LISTS_MAX = '2'
    try {
      await some()
      expect((await found('nier')).sort()).toEqual(['Nier 1', 'Nier 2'])
      // One that goes makes room, and those kept are still brought up to date.
      has[a] = [list(a, '2', 'Nier two')]
      await db.update(publicListsRead).set({ endedAt: null, cursor: null })
      await some()
      expect((await found('nier')).sort()).toEqual(['Nier two'])
      await db.update(publicListsRead).set({ endedAt: null, cursor: null })
      await some()
      expect((await found('nier')).sort()).toEqual(['Nier 4', 'Nier two'])
    } finally {
      delete process.env.PUBLIC_LISTS_MAX
    }
  })

  test('one made in Paper is found from its fifth person on, and its copy never instead of it', async () => {
    const copy = `at://${did('a')}/app.bsky.graph.list/1`
    await keepOwnLists(PAPER, [{ ...paper('1', 'Nier fans', copy), members: 4 }])
    expect(await found('nier')).toEqual([])
    await keepOwnLists(PAPER, [paper('1', 'Nier fans', copy)])
    expect(await found('nier')).toEqual(['Nier fans'])
  })

  test('one made in Paper is there at once, without its copy, and gone when it is private', async () => {
    const copy = `at://${did('a')}/app.bsky.graph.list/1`
    has = { [did('a')]: [list(did('a'), '1', 'Nier fans')] }
    pages = { '': { repos: [{ did: did('a') }] } }
    await some()
    await keepOwnLists(PAPER, [paper('1', 'Nier fans', copy), paper('2', 'Nier art')])
    expect((await searchLists('nier', 10)).map(({ uri }) => uri).sort()).toEqual([paper('1', '').uri, paper('2', '').uri])
    await keepOwnLists(PAPER, [], paper('2', '').uri)
    expect(await found('nier')).toEqual(['Nier fans'])
    // Its copy, read before, goes with it.
    expect(await keepOwnLists(PAPER, [])).toEqual([copy])
    expect(await found('nier')).toEqual([])
    // Also when Memory had not heard of the copy, and the maker says where it was.
    await db.update(publicListsRead).set({ endedAt: null, cursor: null })
    await some()
    await keepOwnLists(PAPER, [paper('1', 'Nier fans')])
    expect(await keepOwnLists(PAPER, [], paper('1', '').uri, copy)).toEqual([copy])
    expect(await found('nier')).toEqual([])
  })
})
