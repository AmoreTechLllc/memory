import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { DiscoveryUnavailableError } from './Discovery'
import { maySearch, otherCoverage, popularPosts, popularTags, readerLanguages, searchPeople, suggestedPeople, toTrend, trending, trendingLinks, tagsToList } from './Explore'

const asked: { path: string, auth: string | null, body: any }[] = []
let answer: (path: string, body: any) => Response = () => Response.json({})
const sidecar = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname
    const body = await request.json()
    asked.push({ path, auth: request.headers.get('authorization'), body })
    return answer(path, body)
  },
})
const before = { url: process.env.FEDIFY_SIDECAR_URL, token: process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN }
beforeEach(() => {
  asked.length = 0
  process.env.FEDIFY_SIDECAR_URL = sidecar.url.origin
  process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN = 'sidecar-token'
})
afterAll(() => {
  sidecar.stop(true)
  for (const [key, value] of [['FEDIFY_SIDECAR_URL', before.url], ['MEMORY_DISCOVERY_SIDECAR_TOKEN', before.token]] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

const ap = (name: string) => ({ protocol: 'ap', actorUri: `https://a.example/users/${name}`, handle: `@${name}@a.example`, displayName: name })
const at = (id: string) => ({ protocol: 'at', did: `did:plc:${id}`, handle: `${id}.bsky.social` })
const nobody = { hidden: new Set<string>(), followed: new Set<string>() }

describe('people on the Explore page', () => {
  test('come from both networks with follow state, without blocked accounts, and only the words are sent', async () => {
    answer = () => Response.json({ accounts: [ap('Ann'), ap('Blocked'), at('solo'), at('muted'), ap('Ann')], partial: true })
    const found = await searchPeople('an', {
      hidden: new Set(['https://a.example/users/blocked', 'did:plc:muted']), followed: new Set(['did:plc:solo']),
    })
    expect(found.partial).toBe(true)
    expect(found.people.map(({ id, protocol, following }) => ({ id, protocol, following }))).toEqual([
      { id: 'https://a.example/users/Ann', protocol: 'ap', following: false },
      { id: 'did:plc:solo', protocol: 'at', following: true },
    ])
    expect(asked).toEqual([{ path: '/internal/discovery/search-people', auth: 'Bearer sidecar-token', body: { q: 'an', limit: 25 } }])
  })

  test('suggestions leave out people already followed, and fall back to popular accounts', async () => {
    answer = (_path, body) => Response.json({ accounts: body.popularOnly ? [at('popular')] : [ap('Ann')] })
    const followsAnn = { ...nobody, followed: new Set(['https://a.example/users/Ann']) }
    expect((await suggestedPeople(['art'], 10, nobody)).map(person => person.id)).toEqual(['https://a.example/users/Ann'])
    expect((await suggestedPeople(['art'], 10, followsAnn)).map(person => person.id)).toEqual(['did:plc:popular'])
    expect((await suggestedPeople([], 10, nobody)).map(person => person.id)).toEqual(['did:plc:popular'])
  })

  test('a sidecar that refuses is unavailable, not an empty answer', async () => {
    answer = () => Response.json({}, { status: 401 })
    await expect(searchPeople('ann', nobody)).rejects.toBeInstanceOf(DiscoveryUnavailableError)
    await expect(trending(10)).rejects.toBeInstanceOf(DiscoveryUnavailableError)
  })
})

test('trends keep their source and drop what has no name', () => {
  expect(toTrend({ name: '#leonids', tag: 'leonids', people: 12, posts: 40, networks: ['ap', 'at', 'x'], source: 'relays', category: 'science' }))
    .toEqual({ name: '#leonids', tag: 'leonids', people: 12, posts: 40, networks: ['ap', 'at'], source: 'relays', category: 'science' })
  expect(toTrend({ name: 'Meteor shower', tag: null, people: null, posts: -1, networks: ['at'], source: 'bluesky', category: 'astrology' }))
    .toEqual({ name: 'Meteor shower', tag: null, people: null, posts: null, networks: ['at'], source: 'bluesky', category: null })
  expect(toTrend({ name: '  ' })).toBeNull()
  expect(toTrend({ name: '#dawn', tag: 'dawn', pace: 'new' })?.pace).toBe('new')
  expect(toTrend({ name: '#dawn', tag: 'dawn', pace: 'fast' })).not.toHaveProperty('pace')
})

test('trending and popular hashtags are asked for apart, with languages and nothing else about the reader', async () => {
  answer = path => Response.json({ trends: [{ name: path.endsWith('trending') ? '#rising' : '#busy', source: 'relays' }] })
  const all = async (tags: string[]) => new Map(tags.map(tag => [tag, 9]))
  expect((await trending(5, undefined, ['de'], all)).map(trend => trend.name)).toEqual(['#rising'])
  expect((await popularTags(5, 'arts', ['de'], all)).map(trend => trend.name)).toEqual(['#busy'])
  expect(asked.map(({ path, body }) => [path, body])).toEqual([
    ['/internal/discovery/trending', { limit: 25, languages: ['de'] }],
    ['/internal/discovery/popular-tags', { limit: 25, category: 'arts', languages: ['de'] }],
  ])
})

test('only trends that open to posts are listed, each once, and posts are asked for the others', async () => {
  answer = () => Response.json({ trends: [
    { name: '#empty', tag: 'empty' }, { name: 'Meteor shower', tag: null }, { name: '#meteorshower', tag: 'meteorshower' }, { name: '#tides', tag: 'tides' }, { name: '#late', tag: 'late' },
  ] })
  const listed = await trending(2, undefined, [], async () => new Map([['meteorshower', 9], ['tides', 5], ['late', 5]]))
  expect(listed.map(({ name, tag }) => [name, tag])).toEqual([['Meteor shower', 'meteorshower'], ['#tides', 'tides']])
  for (let wait = 0; wait < 50 && asked.length < 2; wait++) await Bun.sleep(10)
  expect(asked[1]).toMatchObject({ path: '/internal/discovery/tag-posts', body: { tags: ['empty'] } })
})

test('hashtags that fill a screen are listed, and the nearest to it only when there are few of those', () => {
  const full = ['a', 'b', 'c', 'd', 'e'].map(tag => [tag, 5] as const)
  expect([...tagsToList(['thin', 'a', 'b', 'c', 'd', 'e'], new Map([['thin', 4], ...full]))]).toEqual(['a', 'b', 'c', 'd', 'e'])
  expect([...tagsToList(['one', 'none', 'two', 'a', 'b', 'c', 'four'], new Map([['one', 1], ['two', 2], ['four', 4], ...full.slice(0, 3)]))].sort())
    .toEqual(['a', 'b', 'c', 'four', 'two'])
})

test('languages come from what the browser asks for', () => {
  expect(readerLanguages('de;q=0.5, en-GB,en;q=0.9, *;q=0.1, fr;q=0, nonsense!!')).toEqual(['en', 'de'])
  expect(readerLanguages(undefined)).toEqual([])
})

test('popular posts are kept only with an address, once, and the category is passed on', async () => {
  const uri = 'at://did:plc:a/app.bsky.feed.post/1'
  answer = () => Response.json({ posts: [
    { uri, category: 'music', networks: ['at'] }, { uri, category: 'music', networks: ['at'] }, { uri: 'javascript:alert(1)' }, { category: 'music' }, null,
  ] })
  expect(await popularPosts('music', ['en'])).toEqual([{ uri, category: 'music', networks: ['at'] }])
  expect(asked.at(-1)).toMatchObject({ path: '/internal/discovery/popular-posts', body: { limit: 50, category: 'music', languages: ['en'] } })
  // Across the day it is the sidecar's other list, asked for the same way.
  expect(await popularPosts('music', ['en'], true)).toEqual([{ uri, category: 'music', networks: ['at'] }])
  expect(asked.at(-1)).toMatchObject({ path: '/internal/discovery/popular-posts-day', body: { limit: 50, category: 'music', languages: ['en'] } })
})

test('one account may search 40 times a minute', () => {
  const results = Array.from({ length: 41 }, () => maySearch(1, 1000))
  expect(results.filter(Boolean)).toHaveLength(40)
  expect(maySearch(2, 1000)).toBe(true)
  expect(maySearch(1, 61_000)).toBe(true)
})

describe('trending links', () => {
  test('are asked for by language and category, and only whole public ones are passed on', async () => {
    const link = { url: 'https://news.example.com/tides', title: ' Tides ', description: '', image: 'https://files.example.com/k.jpg', people: 35, category: 'science', networks: ['ap'], langs: ['en'] }
    answer = () => Response.json({ links: [
      link, { ...link, url: 'http://127.0.0.1/x' }, { ...link, url: 'javascript:alert(1)' }, { ...link, people: 0 }, null,
      { ...link, url: 'https://news.example.com/two', image: 'http://127.0.0.1/k.jpg', category: 'nonsense' },
    ] })
    expect(await trendingLinks(10, 'science', ['en'])).toEqual([
      { url: link.url, title: 'Tides', description: null, image: link.image, people: 35, networks: ['ap'], category: 'science', coverage: [], names: [] },
      { url: 'https://news.example.com/two', title: 'Tides', description: null, image: null, people: 35, networks: ['ap'], category: null, coverage: [], names: [] },
    ])
    expect(asked).toMatchObject([
      { path: '/internal/discovery/trending-links', auth: 'Bearer sidecar-token', body: { languages: ['en'], category: 'science' } },
      { path: '/internal/discovery/same-story', body: { pages: [{ url: link.url, title: 'Tides' }, { url: 'https://news.example.com/two', title: 'Tides' }] } },
    ])
    expect(await trendingLinks(1)).toHaveLength(1)
  })

  test('counted on ATProto alone get their words from the page, and are left out when it gives none', async () => {
    const link = (name: string) => ({ url: `https://news.example.com/${name}`, title: null, description: '', image: null, people: 20, networks: ['at'] })
    answer = () => Response.json({ links: [link('named'), link('bare'), link('down')] })
    const read = async (url: string) => {
      if (url.endsWith('down')) throw new Error('HTTP 503')
      return { url, title: url.endsWith('named') ? 'Tides' : 'news.example.com', domain: 'news.example.com', image: 'https://files.example.com/k.jpg' }
    }
    expect(await trendingLinks(10, undefined, [], read)).toEqual([
      { url: 'https://news.example.com/named', title: 'Tides', description: null, image: 'https://files.example.com/k.jpg', people: 20, networks: ['at'], category: null, coverage: [], names: [] },
    ])
  })

  test('about one event are one entry, also seen from each of its pages', async () => {
    const link = (name: string, people: number) => ({ url: `https://${name}.example.com/quake`, title: `Quake ${name}`, description: '', image: null, people, networks: ['ap'] })
    let stories: unknown = [[0, 2], [1, 9], 'none', [2, 3]]
    answer = path => (path.endsWith('same-story') ? Response.json({ stories, complete: true }) : Response.json({ links: [link('one', 40), link('two', 30), link('three', 20), link('four', 10)] }))
    const links = await trendingLinks(10)
    expect(links.map(({ url, coverage }) => [url, coverage.map(other => other.url)])).toEqual([
      ['https://one.example.com/quake', ['https://three.example.com/quake']], ['https://two.example.com/quake', []], ['https://four.example.com/quake', []],
    ])
    expect(await otherCoverage('https://www.three.example.com/quake/?utm_source=x', async () => links)).toEqual([
      { url: 'https://one.example.com/quake', title: 'Quake one', description: null, image: null, people: 40 },
    ])
    expect(await otherCoverage('https://two.example.com/quake')).toEqual([])
    stories = null
    expect(await trendingLinks(10)).toHaveLength(4)
    answer = path => (path.endsWith('same-story') ? new Response(null, { status: 503 }) : Response.json({ links: [link('one', 40), link('two', 30)] }))
    expect(await trendingLinks(10)).toHaveLength(2)
  })
})
