import { expect, test } from 'bun:test'
import { conversationOrder } from './linkConversation'
import { pageSite, peopleOfSite, readSite, siteHost, type SiteSources } from './pageSite'

const DID = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa'
const OTHER = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb'
const pack = (did: string, name: string) => ({ uri: `at://${did}/app.bsky.graph.starterpack/1`, record: { name, description: 'Our newsroom' } })
const sources = (view: Record<string, unknown> | null, more: Partial<SiteSources> = {}): SiteSources => ({
  fetchJson: async () => null,
  blueskyProfile: async () => view,
  packs: async () => [pack(DID, 'Journalists'), pack(OTHER, 'Not theirs'), pack(DID, ' ')],
  profiles: async () => [],
  ...more,
})
const paper = { did: DID, handle: 'news.example', displayName: 'The Example' }

test('only a site\'s exact domain counts, and never one that holds other people\'s pages', () => {
  expect(siteHost('https://www.News.example/a')).toBe('news.example')
  expect(siteHost('https://ana.news.example/a')).toBe('ana.news.example')
  expect(siteHost('https://www.youtube.com/watch?v=1')).toBeNull()
  expect(siteHost('https://localhost/')).toBeNull()
})

test('the account whose handle is the domain is the site\'s, with the packs it made itself', async () => {
  const site = await readSite('news.example', sources(paper))
  expect(site?.account).toMatchObject({ did: DID, handle: '@news.example', name: 'The Example' })
  expect(site?.packs).toEqual([{ uri: `at://${DID}/app.bsky.graph.starterpack/1`, name: 'Journalists', description: 'Our newsroom' }])
})

test('an account that doesn\'t prove the domain, or is hidden, is not the site\'s', async () => {
  expect(await readSite('news.example', sources({ ...paper, handle: 'handle.invalid' }))).toBeNull()
  expect(await readSite('news.example', sources({ ...paper, handle: 'news.example.evil.example' }))).toBeNull()
  expect(await readSite('news.example', sources({ ...paper, labels: [{ val: '!takedown' }] }))).toBeNull()
  expect(await readSite('news.example', sources(null))).toBeNull()
})

test('packs that can\'t be read don\'t take the account away, and a site is asked once', async () => {
  let asked = 0
  const failing = sources(paper, { packs: async () => { throw new Error('down') }, blueskyProfile: async () => { asked += 1; return paper } })
  const [one, two] = await Promise.all([pageSite('https://once.example/a', failing), pageSite('https://www.once.example/b', failing)])
  expect([one, two]).toEqual([null, null])
  const before = asked
  await pageSite('https://once.example/c', failing)
  expect(asked).toBe(before)
  expect((await readSite('news.example', failing))?.packs).toEqual([])
})

test('its people are those under its domain or verified by it, not those it only lists', async () => {
  const site = (await readSite('news.example', sources(paper)))!
  const people = ['cccccccccccccccccccccccc', 'dddddddddddddddddddddddd', 'eeeeeeeeeeeeeeeeeeeeeeee', 'ffffffffffffffffffffffff'].map(id => `did:plc:${id}`)
  const views = [
    { did: people[0], handle: 'ana.news.example' },
    { did: people[1], handle: 'ben.example', verification: { verifications: [{ issuer: DID, isValid: true }] } },
    { did: people[2], handle: 'cy.example', verification: { verifications: [{ issuer: OTHER, isValid: true }, { issuer: DID, isValid: false }] } },
    { did: people[3], handle: 'fakenews.example' },
  ]
  const asked: string[][] = []
  const found = await peopleOfSite(site, [DID, ...people, people[0]!, 'https://a.example/users/x'], sources(paper, { profiles: async dids => { asked.push(dids); return views } }))
  expect([...found].sort()).toEqual([DID, people[0]!, people[1]!].sort())
  expect(asked).toEqual([people])
  expect([...await peopleOfSite(site, [DID, people[0]!], sources(paper, { profiles: async () => { throw new Error('down') } }))]).toEqual([DID])
})

test('the site\'s people come after those the reader follows', () => {
  const post = (author: string) => ({ content: 'This is well worth reading today', authorWebId: author, createdAt: '2026-12-26T10:00:00Z', likeCount: author === 'stranger' ? 50 : 0 })
  expect(conversationOrder([post('stranger'), post('reporter'), post('friend')], new Set(['friend']), null, new Set(['reporter']))
    .map(({ item, followed, fromSite }) => [item.authorWebId, followed, fromSite]))
    .toEqual([['friend', true, false], ['reporter', false, true], ['stranger', false, false]])
})
