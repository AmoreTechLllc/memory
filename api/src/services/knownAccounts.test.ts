import { expect, test } from 'bun:test'
import type { Entity } from './entities'
import { type NamedAccounts, plainName, readKnown, signalsOf, whoIs } from './knownAccounts'
import type { SiteSources } from './pageSite'

const DID = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa'
const OTHER = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb'
const verification = { verifiedStatus: 'valid' }
const mira = { did: DID, handle: 'mira.social.example', displayName: 'Mira Solé', description: 'Founder: The Distributed AI Research Institute (https://institute.example)', verification }
const named: NamedAccounts = { item: 'Q1', kind: 'person', names: { en: 'Mira Sole' }, site: 'https://university.example/~mira/', bluesky: [], mastodon: [], tieSites: ['https://institute.example/'] }

const sources = (found: Record<string, unknown>[], more: Partial<SiteSources> = {}): SiteSources => ({
  fetchJson: async () => null, blueskyProfile: async actor => found.find(({ did, handle }) => did === actor || handle === actor) ?? null,
  packs: async () => [], profiles: async () => [], listed: async () => [], search: async () => found, ...more,
})

test('an account Wikidata doesn\'t list is found by name when it is verified and shares a fact', async () => {
  expect(await readKnown(named, sources([mira]))).toMatchObject({ account: { did: DID }, signals: ['verified', 'organization'] })
  // The name alone, or a fact without the check, is no proof: anyone can write both.
  expect(await readKnown(named, sources([{ ...mira, description: 'Runner' }]))).toBeNull()
  expect(await readKnown(named, sources([{ ...mira, verification: undefined }]))).toBeNull()
  expect(await readKnown(named, sources([{ ...mira, displayName: 'Jon Bell' }]))).toBeNull()
  expect(await readKnown(named, sources([{ ...mira, labels: [{ val: 'impersonation' }] }]))).toBeNull()
  // Two that fit: nothing says which.
  expect(await readKnown(named, sources([mira, { ...mira, did: OTHER, handle: 'other.example' }]))).toBeNull()
  expect(await readKnown(named, sources([mira], { search: async () => { throw new Error('down') } }))).toBeNull()
})

test('facts can be the organisation\'s name or handle, their article, or what their first paragraph names', () => {
  const plain = { ...named, tieSites: [] }
  const says = (description: string, more: Partial<NamedAccounts> = {}) => signalsOf({ ...plain, ...more }, { ...mira, description })
  expect(says('Writes for @news.example.', { tieSites: ['https://news.example/'] })).toEqual([])
  expect(says('Writes for @news.example', { tieSites: ['https://news.example/'] })).toEqual(['verified', 'organization'])
  expect(says('At the Example Institute', { tieNames: ['Example Institute'] })).toEqual(['verified', 'organization'])
  expect(says('At work', { tieNames: ['Work'] })).toEqual([])
  expect(says('See https://en.wikipedia.org/wiki/Mira', { articles: { en: 'https://en.wikipedia.org/wiki/Mira' } })).toEqual(['verified', 'article'])
  const intros = { en: 'Mira Sole is a scientist who founded the Distributed Artificial Intelligence Research Institute (DAIR).' }
  expect(says('Founder: The Distributed AI Research Institute', { intros })).toEqual(['verified', 'description'])
  // Two politicians called the same share these.
  expect(says('United States National Party', { intros: { en: 'Mira Sole is a United States National Party member.' } })).toEqual([])
  // A shared host says nothing about who writes there.
  expect(says('https://medium.com', { tieSites: ['https://medium.com/'] })).toEqual([])
})

test('a fediverse account Wikidata lists can link to their organisation instead of their own site', async () => {
  const uri = 'https://social.example/users/mira'
  const actor = { id: uri, type: 'Person', preferredUsername: 'mira', name: 'Mira Sole', inbox: `${uri}/inbox`, attachment: [{ type: 'PropertyValue', name: 'Work', value: '<a href="https://institute.example">x</a>' }] }
  const fediverse = (shown: Record<string, unknown>) => sources([], {
    fetchJson: async url => url.includes('webfinger') ? { subject: 'acct:mira@social.example', links: [{ rel: 'self', type: 'application/activity+json', href: uri }] } : url === uri ? shown : null,
  })
  const listed = { ...named, mastodon: ['mira@social.example'] }
  expect(await readKnown(listed, fediverse(actor))).toMatchObject({ account: { uri } })
  expect(await readKnown(listed, fediverse({ ...actor, name: 'Example Institute' , preferredUsername: 'institute' }))).toBeNull()
  expect(await readKnown({ ...listed, tieSites: [] }, fediverse(actor))).toBeNull()
})

test('who a verified account is comes from Wikidata\'s names, then from articles that say the name', async () => {
  const entity = { ...named, item: 'Q1' } as unknown as Entity
  const namesake = { ...entity, item: 'Q2', tieSites: [] } as Entity
  const asked: string[] = []
  const from = (items: string[], found: string[], entities: Entity[]) => ({
    called: async (name: string) => { asked.push(name); return items }, find: async () => found,
    describe: async (wanted: string[]) => entities.filter(({ item }) => wanted.includes(item)),
  })
  expect(await whoIs({ ...mira, displayName: 'Dr. Mira Solé ✨ (she/her)' }, from(['Q1', 'Q2'], [], [entity, namesake]))).toEqual({ item: 'Q1', signals: ['verified', 'organization'] })
  expect(asked).toEqual(['Mira Solé'])
  expect(await whoIs(mira, from([], ['Q1'], [entity]))).toMatchObject({ item: 'Q1' })
  expect(await whoIs(mira, from(['Q1', 'Q3'], [], [entity, { ...entity, item: 'Q3' }]))).toBeNull()
  expect(await whoIs(mira, from(['Q1'], [], [{ ...entity, kind: 'work' }]))).toBeNull()
  asked.length = 0
  expect(await whoIs({ ...mira, verification: undefined }, from(['Q1'], [], [entity]))).toBeNull()
  expect(asked).toEqual([])
})

test('a shown name loses what is around it', () => {
  expect(plainName(':verified: Mira Solé, PhD')).toBe('Mira Solé')
  expect(plainName('Prof. Jean-Luc O\'Neil 🇫🇷 | author')).toBe('Jean-Luc O\'Neil')
  expect(plainName('✨')).toBe('')
})
