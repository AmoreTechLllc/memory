import { expect, test } from 'bun:test'
import { filterFeeds, mayReadFeeds, openCursor, sealCursor, statedCounts, tagsForFeeds, toFeed, waitForPosts } from './Feeds'

const uri = 'at://did:plc:maker/app.bsky.feed.generator/birds'
const raw = { uri, protocol: 'at', name: ' Birds  ', creator: { did: 'did:plc:maker', handle: 'maker.example' }, likes: 7 }

test('a feed from the sidecar is kept only when its address, creator and name are well formed', () => {
  expect(toFeed(raw)).toEqual({
    uri, protocol: 'at', madeWith: null, name: 'Birds', description: null, avatarUrl: null,
    creator: { did: 'did:plc:maker', handle: 'maker.example', name: null, avatarUrl: null },
    service: null, likes: 7, likesToday: null, category: null, video: false, personal: false, lastPostAt: null, takesFeedback: false,
  })
  expect(toFeed({ ...raw, creator: { did: 'did:plc:other' } })).toBeNull()
  expect(toFeed({ ...raw, creator: null })).toBeNull()
  expect(toFeed({ ...raw, name: ' ' })).toBeNull()
  expect(toFeed({ ...raw, uri: 'at://did:plc:maker/app.bsky.graph.list/birds' })).toBeNull()
  expect(toFeed({ ...raw, protocol: 'ap', uri: 'https://a.example/feed' })).toBeNull()
  expect(toFeed(null)).toBeNull()
})

test('what a feed says beyond that is checked field by field', () => {
  expect(toFeed({ ...raw, madeWith: 'paper', avatarUrl: 'https://cdn.example/a.jpg', service: 'API.graze.social', likesToday: 2, category: 'nature', video: true, personal: true, lastPostAt: '2026-12-25T10:00:00Z', takesFeedback: true }))
    .toMatchObject({ madeWith: 'paper', avatarUrl: 'https://cdn.example/a.jpg', service: 'api.graze.social', likesToday: 2, category: 'nature', video: true, personal: true, lastPostAt: '2026-12-25T10:00:00.000Z', takesFeedback: true })
  expect(toFeed({ ...raw, madeWith: 'me', avatarUrl: 'javascript:alert(1)', service: 'a.example/x?y', likes: -3, likesToday: '9', category: 'astrology', video: 1, personal: 'yes', lastPostAt: 'soon', takesFeedback: 1 }))
    .toMatchObject({ madeWith: null, avatarUrl: null, service: null, likes: 0, likesToday: null, category: null, video: false, personal: false, lastPostAt: null, takesFeedback: false })
})

test('followed hashtags and interests take turns, the main hashtag of each interest first', () => {
  expect(tagsForFeeds(['#Tides', 'tides', 'two words', 'हिन्दी'], [['art', 'mastoart'], ['music', 'newmusic']]))
    .toEqual(['tides', 'art', 'music', 'हिन्दी', 'mastoart', 'newmusic'])
  expect(tagsForFeeds(Array.from({ length: 90 }, (_, n) => `t${n}`), [['art']])).toHaveLength(50)
  expect(tagsForFeeds([], [])).toEqual([])
})

test('a cursor opens only for the account, feed and way of reading it was made for', () => {
  const owner = { userId: 1, uri, personal: false }
  const sealed = sealCursor('next::page', owner)
  expect(sealed).toMatch(/^[A-Za-z0-9_-]+$/)
  expect(openCursor(sealed, owner)).toBe('next::page')
  expect(openCursor(sealed, { ...owner, userId: 2 })).toBeNull()
  expect(openCursor(sealed, { ...owner, uri: `${uri}2` })).toBeNull()
  expect(openCursor(sealed, { ...owner, personal: true })).toBeNull()
  expect(openCursor(`${sealed.slice(0, -3)}AAA`, owner)).toBeNull()
  expect(openCursor('next::page', owner)).toBeNull()
})

test('only whole, plausible counts of the posts asked for are taken', () => {
  const [a, b, c] = ['a', 'b', 'toString']
  expect(statedCounts({ [a]: { likes: 3, reposts: 0, replies: 2 }, [b]: { likes: -1, reposts: 1.5, replies: 4 }, other: { likes: 1 } }, [a, b, c])).toEqual(new Map([
    [a, { like: 3, repost: 0, reply: 2 }],
    [b, { like: undefined, repost: undefined, reply: 4 }],
  ]))
  for (const raw of [undefined, null, 'x', [], { [a]: null }, { [a]: 4 }, { [a]: { likes: -1 } }]) expect(statedCounts(raw, [a]).size).toBe(0)
})

test('a page waits for posts on their way, and says how many are still missing', async () => {
  let asked = 0
  expect(await waitForPosts(['a', 'b'], async () => (++asked < 3 ? ['b'] : []))).toBe(0)
  expect(asked).toBe(3)
  const time = async (uris: string[], absent: string[]) => {
    const started = Date.now()
    expect(await waitForPosts(uris, async () => absent)).toBe(absent.length)
    return Date.now() - started
  }
  // A few posts are shown after a moment; with none there is nothing to show yet.
  expect(await time(['a', 'b'], ['b'])).toBeLessThan(1500)
  expect(await time(['a', 'b'], ['a', 'b'])).toBeGreaterThan(2700)
  // With a screenful there, the rest isn't waited for, also when the first post is missing.
  expect(await time(['a', 'b', 'c', 'd', 'e', 'f'], ['a'])).toBeLessThan(200)
  expect(await waitForPosts([], async () => { throw new Error('not asked') })).toBe(0)
})

test('feeds taken out leave every list, and a category left empty goes', async () => {
  const [ada, bo] = ['ada', 'bo'].map(name => ({ uri: `at://did:plc:${name}/app.bsky.feed.generator/1`, creator: { did: `did:plc:${name}` } })) as any[]
  const asked: unknown[] = []
  const found = { popular: [ada, bo], trending: [bo], forYou: [], fromFollows: [ada], paper: [], surf: [bo], categories: [{ category: 'science', feeds: [ada] }, { category: 'music', feeds: [bo, ada] }] } as any
  expect(await filterFeeds(found, async (feeds) => { asked.push(feeds); return feeds.filter(feed => feed !== ada) })).toEqual({
    popular: [bo], trending: [bo], forYou: [], fromFollows: [], paper: [], surf: [bo], categories: [{ category: 'music', feeds: [bo] }],
  } as any)
  expect(asked).toEqual([[ada, bo]])
})

test('an account can read feeds 90 times a minute', () => {
  expect(Array.from({ length: 91 }, () => mayReadFeeds(-1, 1000)).filter(Boolean)).toHaveLength(90)
  expect(mayReadFeeds(-1, 61_000)).toBe(true)
})
