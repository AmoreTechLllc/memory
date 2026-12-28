import { expect, test } from 'bun:test'
import { conversationOrder } from './linkConversation'
import { type NamedAccounts, readKnown } from './knownAccounts'
import { pageSite, peopleOfSite, readSite, siteHost, type SiteSources } from './pageSite'

const readNamedAccount = async (named: NamedAccounts, from: SiteSources) => (await readKnown(named, from))?.account ?? null
const DID = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa'
const OTHER = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb'
const pack = (did: string, name: string) => ({ uri: `at://${did}/app.bsky.graph.starterpack/1`, record: { name, description: 'Our newsroom' } })
const sources = (view: Record<string, unknown> | null, more: Partial<SiteSources> = {}): SiteSources => ({
  fetchJson: async () => null,
  blueskyProfile: async () => view,
  packs: async () => [pack(DID, 'Journalists'), pack(OTHER, 'Not theirs'), pack(DID, ' ')],
  profiles: async () => [],
  listed: async () => [],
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

const listing = (accounts: { bluesky?: string[], mastodon?: string[] }) => async () => [{ item: 'Q1', host: 'news.example', kinds: ['Q11032'], bluesky: [], mastodon: [], ...accounts }]
const views = (all: Record<string, Record<string, unknown>>) => async (actor: string) => Object.entries(all).find(([handle, view]) => actor === handle || actor === view.did)?.[1] ?? null
const ACTOR = 'https://social.example/users/news'
const fediverse = (actor: Record<string, unknown>) => async (url: string) => {
  if (url.startsWith('https://social.example/.well-known/webfinger')) return { links: [{ rel: 'self', type: 'application/activity+json', href: ACTOR }] }
  return url === ACTOR ? { id: ACTOR, preferredUsername: 'news', name: 'The Example', ...actor } : null
}

test('an account Wikidata names is the site\'s only when its profile links to the front page', async () => {
  const read = (view: Record<string, unknown>) => readSite('news.example', sources(null, {
    listed: listing({ bluesky: ['thenews.bsky.social'] }),
    blueskyProfile: views({ 'thenews.bsky.social': { did: DID, handle: 'thenews.bsky.social', ...view } }),
  }))
  for (const view of [{ website: 'https://www.news.example/' }, { links: [{ url: 'https://news.example' }] }, { description: 'All the news. news.example.' }]) {
    expect((await read(view))?.account).toMatchObject({ did: DID, handle: '@thenews.bsky.social' })
  }
  for (const view of [
    {}, { website: 'https://news.example/shows/tonight' }, { website: 'https://news.example.evil.example' }, { description: 'Reporter @news.example, me@news.example' },
    { website: 'https://news.example', labels: [{ val: 'impersonation' }] },
  ]) expect(await read(view)).toBeNull()
})

test('two accounts that both link to the site give none, and the domain\'s own account needs no list', async () => {
  const two = views({ 'a.example': { did: DID, handle: 'a.example', website: 'https://news.example' }, 'b.example': { did: OTHER, handle: 'b.example', website: 'https://news.example' } })
  expect(await readSite('news.example', sources(null, { listed: listing({ bluesky: ['a.example', 'b.example'] }), blueskyProfile: two }))).toBeNull()
  expect((await readSite('news.example', sources(paper, { listed: async () => { throw new Error('down') } })))?.did).toBe(DID)
  // More than are looked at: the rest could hold a second one.
  const one = views({ 'a.example': { did: DID, handle: 'a.example', website: 'https://news.example' } })
  const listed = (count: number) => listing({ bluesky: ['a.example', ...Array.from({ length: count - 1 }, (_, i) => `x${i}.example`)] })
  expect((await readSite('news.example', sources(null, { listed: listed(5), blueskyProfile: one })))?.did).toBe(DID)
  expect(await readSite('news.example', sources(null, { listed: listed(6), blueskyProfile: one }))).toBeNull()
})

test('a fediverse account stands beside the one on Bluesky, or alone', async () => {
  const actor = { attachment: [{ type: 'PropertyValue', name: 'Web', value: '<a href="https://news.example/" rel="me">news.example</a>' }] }
  const more = { listed: listing({ mastodon: ['news@social.example'] }), fetchJson: fediverse(actor) }
  const both = (await readSite('news.example', sources(paper, more)))!
  expect(both.account.other).toMatchObject({ uri: ACTOR, handle: '@news@social.example' })
  expect([...await peopleOfSite(both, [ACTOR, DID], sources(paper))].sort()).toEqual([DID, ACTOR].sort())
  expect(await readSite('news.example', sources(null, more))).toMatchObject({ did: null, account: { uri: ACTOR }, packs: [] })
  expect(await readSite('news.example', sources(null, { ...more, fetchJson: fediverse({ summary: '<p>I read news.example/today</p>' }) }))).toBeNull()
})

test('someone\'s account from Wikidata needs a proof of its own', async () => {
  const ana = { did: DID, handle: 'ana.social.example', displayName: 'Ana', description: 'Singer. https://ana.example' }
  const named = { item: 'Q1', site: 'https://www.ana.example/', bluesky: ['ana.social.example'], mastodon: [] }
  const viaHandle = (view: Record<string, unknown>) => sources(view, { blueskyProfile: async actor => (actor === 'ana.example' ? null : view) })
  expect(await readNamedAccount(named, viaHandle(ana))).toMatchObject({ did: DID, name: 'Ana' })
  expect(await readNamedAccount(named, viaHandle({ ...ana, description: 'Fan of ana.example.evil.example' }))).toBeNull()
  expect(await readNamedAccount({ ...named, site: null }, viaHandle(ana))).toBeNull()
  const verified = { ...ana, description: '', verification: { verifiedStatus: 'valid' } }
  expect(await readNamedAccount({ ...named, site: null }, viaHandle(verified))).toMatchObject({ did: DID })
  expect(await readNamedAccount({ ...named, site: null }, viaHandle({ ...verified, verification: { verifiedStatus: 'invalid' } }))).toBeNull()
  expect(await readNamedAccount({ ...named, site: null }, viaHandle({ ...verified, labels: [{ val: 'impersonation' }] }))).toBeNull()
})

test('a person\'s account has their name: not their employer\'s, nor another checked account', async () => {
  const institute = { did: OTHER, handle: 'institute.example', displayName: 'The Example Institute' }
  const mira = { did: DID, handle: 'mira.social.example', displayName: 'Dr. Mira Solé ✨', description: 'Founder: institute.example', verification: { verifiedStatus: 'valid' } }
  const named = { item: 'Q1', kind: 'person', names: { en: 'Mira Sole' }, site: 'https://institute.example/', bluesky: ['mira.social.example'], mastodon: [] }
  const from = (view: Record<string, unknown>) => sources(null, { blueskyProfile: views({ 'institute.example': institute, 'mira.social.example': view }) })
  expect(await readNamedAccount(named, from(mira))).toMatchObject({ did: DID })
  expect(await readNamedAccount({ ...named, bluesky: [] }, from(mira))).toBeNull()
  // Wikidata was changed to list someone else, whom Bluesky did check.
  for (const displayName of ['Jon Bell', 'Mira', '']) expect(await readNamedAccount(named, from({ ...mira, handle: 'x.example', displayName }))).toBeNull()
  expect(await readNamedAccount(named, from({ ...mira, handle: 'mirasole.example', displayName: '✨' }))).toMatchObject({ did: DID })
  // An organisation's site is its own.
  expect(await readNamedAccount({ ...named, kind: 'organization', names: { en: 'EI' }, bluesky: [] }, from(mira))).toMatchObject({ did: OTHER })
})
