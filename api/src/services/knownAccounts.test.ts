import { expect, test } from 'bun:test'
import type { Entity } from './entities'
import { type NamedAccounts, namedAccount, plainName, postAddresses, readKnown, signalsOf, whoIs } from './knownAccounts'
import type { SiteSources } from './pageSite'
import { forgetLinkChecks } from './profileLinks'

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
  const who = (view: Record<string, unknown>, from: Parameters<typeof whoIs>[1]) => whoIs(view, from, sources([]))
  const entity = { ...named, item: 'Q1' } as unknown as Entity
  const namesake = { ...entity, item: 'Q2', tieSites: [] } as Entity
  const asked: string[] = []
  const from = (items: string[], found: string[], entities: Entity[]) => ({
    called: async (name: string) => { asked.push(name); return items }, find: async () => found,
    describe: async (wanted: string[]) => entities.filter(({ item }) => wanted.includes(item)),
  })
  expect(await who({ ...mira, displayName: 'Dr. Mira Solé ✨ (she/her)' }, from(['Q1', 'Q2'], [], [entity, namesake]))).toEqual({ item: 'Q1', signals: ['verified', 'organization'] })
  expect(asked).toEqual(['Mira Solé'])
  expect(await who(mira, from([], ['Q1'], [entity]))).toMatchObject({ item: 'Q1' })
  expect(await who(mira, from(['Q1', 'Q3'], [], [entity, { ...entity, item: 'Q3' }]))).toBeNull()
  expect(await who(mira, from(['Q1'], [], [{ ...entity, kind: 'work' }]))).toBeNull()
  asked.length = 0
  expect(await who({ ...mira, verification: undefined }, from(['Q1'], [], [entity]))).toBeNull()
  expect(asked).toEqual([])
})

test('a shown name loses what is around it', () => {
  expect(plainName(':verified: Mira Solé, PhD')).toBe('Mira Solé')
  expect(plainName('Prof. Jean-Luc O\'Neil 🇫🇷 | author')).toBe('Jean-Luc O\'Neil')
  expect(plainName('✨')).toBe('')
  expect(plainName('🇺🇦 "Mira Solé" ✨')).toBe('Mira Solé')
})

const PDS = 'https://pds.example'
/** Servers that answer describeServer, and the DID document that names theirs. */
const servers = (domains: Record<string, string[]>, more: Record<string, unknown> = {}) => async (url: string) => {
  const { origin, pathname } = new URL(url)
  if (url === `https://plc.directory/${DID}`) return { id: DID, service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: PDS }] }
  if (pathname.endsWith('describeServer')) return domains[origin] ? { availableUserDomains: domains[origin] } : null
  return (more[url] as Record<string, unknown> | undefined) ?? null
}
const unverified = { ...mira, verification: undefined, description: 'Reporter' }

test('a handle under their employer\'s domain is proof without a check, unless anyone can get one there', async () => {
  const reporter = { ...unverified, handle: 'mira.news.example' }
  const employed = { ...named, tieSites: ['https://www.news.example/'] }
  const known = (view: Record<string, unknown>, domains: Record<string, string[]>, who = employed) => readKnown(who, sources([view], { fetchJson: servers(domains) }))
  expect(await known(reporter, { [PDS]: ['.pds.example'] })).toMatchObject({ account: { did: DID }, signals: ['domain'] })
  // Their server gives these handles to anyone, or the employer's site does, or their server doesn't say.
  expect(await known(reporter, { [PDS]: ['.news.example'] })).toBeNull()
  expect(await known(reporter, { [PDS]: ['.pds.example'], 'https://news.example': ['.news.example'] })).toBeNull()
  expect(await known(reporter, {})).toBeNull()
  // Someone else there, another domain that ends alike, and a well-known giver of handles.
  expect(await known({ ...reporter, displayName: 'Jon Bell', handle: 'jon.news.example' }, { [PDS]: [] })).toBeNull()
  expect(await known({ ...reporter, handle: 'mira.fakenews.example' }, { [PDS]: [] })).toBeNull()
  expect(await known({ ...reporter, handle: 'mirasole.blacksky.app' }, { [PDS]: [] }, { ...named, tieSites: ['https://blacksky.app/'] })).toBeNull()
})

test('their own site proves an account when it links back with rel="me", not when the account only links to it', async () => {
  const site = 'https://university.example/~mira/'
  const known = (html: string, view = unverified) => readKnown(named, sources([view], { fetchJson: servers({}), readPage: async url => ({ html, finalUrl: url }) }))
  expect(await known(`<a rel="me" href="https://bsky.app/profile/${DID}">me</a>`)).toMatchObject({ signals: ['back-link'] })
  expect(await known('<p>Hello</p>', { ...unverified, did: OTHER, description: site })).toBeNull()
})

test('their own site leads to accounts nobody lists, when each links to the other with rel="me"', async () => {
  const uri = 'https://social.example/users/mira'
  const page = 'https://social.example/@mira'
  const back = `<a href="${named.site}" rel="me">site</a>`
  const actor = { id: uri, url: page, type: 'Person', preferredUsername: 'mira', name: 'Mira Sole', inbox: `${uri}/inbox`, attachment: [{ type: 'PropertyValue', name: 'Site', value: back }] }
  const known = (html: string, shown: Record<string, unknown> = actor, finalUrl?: string) => readKnown(named, sources([], {
    search: async () => [],
    fetchJson: async url => url.includes('webfinger') ? { subject: 'acct:mira@social.example', links: [{ rel: 'self', type: 'application/activity+json', href: uri }] } : url === uri ? shown : null,
    readPage: async url => ({ html, finalUrl: finalUrl ?? url }),
  }))
  forgetLinkChecks()
  expect(await known(`<link rel="me" href="${page}">`)).toMatchObject({ account: { uri }, signals: ['website', 'back-link'] })
  const refused = async (...given: Parameters<typeof known>) => { forgetLinkChecks(); expect(await known(...given)).toBeNull() }
  // Only a link, only one way, someone else's name, and a site that forwards elsewhere.
  await refused(`<a href="${page}">me</a>`)
  await refused(`<a rel="me" href="${page}">me</a>`, { ...actor, attachment: [] })
  await refused('<p>Hello</p>')
  await refused(`<a rel="me" href="${page}">me</a>`, { ...actor, name: 'Jon Bell', preferredUsername: 'jon' })
  await refused(`<a rel="me" href="${page}">me</a>`, actor, 'https://elsewhere.example/')
  // A Bluesky account nobody verified, that a search doesn't find.
  forgetLinkChecks()
  expect(await readKnown(named, sources([unverified], { search: async () => [], fetchJson: servers({}), readPage: async url => ({ html: `<a rel="me" href="https://bsky.app/profile/${DID}">x</a>`, finalUrl: url }) })))
    .toMatchObject({ account: { did: DID }, signals: ['back-link'] })
})

test('an organisation\'s site that names someone who works there doesn\'t make their account the organisation\'s', async () => {
  const uri = 'https://social.example/users/mira'
  const page = 'https://social.example/@mira'
  const site = 'https://institute.example/'
  const place: NamedAccounts = { item: 'Q9', kind: 'organization', names: { en: 'Example Institute' }, site, bluesky: [], mastodon: [] }
  const actor = { id: uri, url: page, type: 'Person', preferredUsername: 'mira', name: 'Mira Sole', inbox: `${uri}/inbox`, attachment: [{ type: 'PropertyValue', name: 'Work', value: `<a href="${site}" rel="me">work</a>` }] }
  const known = (name: string) => {
    forgetLinkChecks()
    return readKnown(place, sources([], {
      search: async () => [], readPage: async url => ({ html: `<a rel="me" href="${page}">Mira</a>`, finalUrl: url }),
      fetchJson: async url => url.includes('webfinger') ? { subject: 'acct:mira@social.example', links: [{ rel: 'self', type: 'application/activity+json', href: uri }] } : url === uri ? { ...actor, name } : null,
    }))
  }
  expect(await known('Mira Sole')).toBeNull()
  expect(await known('Example Institute')).toMatchObject({ account: { uri } })
})

test('someone with one name whose only account is on the fediverse is looked at', async () => {
  const uri = 'https://social.example/users/mira'
  const actor = { id: uri, type: 'Person', preferredUsername: 'mira', name: 'Mira', inbox: `${uri}/inbox`, summary: '<a href="https://institute.example">work</a>' }
  const single: NamedAccounts = { ...named, item: 'Q77', names: { en: 'Mira' }, site: null, mastodon: ['mira@social.example'] }
  expect(await namedAccount(single, sources([], {
    fetchJson: async url => url.includes('webfinger') ? { subject: 'acct:mira@social.example', links: [{ rel: 'self', type: 'application/activity+json', href: uri }] } : url === uri ? actor : null,
  }))).toMatchObject({ uri })
})

test('a LinkedIn page, or a link in a pinned post, supports a check but never replaces it', async () => {
  const worker = { ...named, profiles: ['linkedin.com/in/mira-sole'] }
  const linkedIn = 'https://uk.linkedin.com/in/Mira-Sole/?trk=x'
  expect(await readKnown(worker, sources([{ ...mira, description: linkedIn }]))).toMatchObject({ signals: ['verified', 'profile'] })
  expect(await readKnown(worker, sources([{ ...unverified, description: linkedIn }]))).toBeNull()
  expect(await readKnown(worker, sources([{ ...mira, description: 'https://linkedin.com/in/mira-sole-2' }]))).toBeNull()
  const pin = `at://${DID}/app.bsky.feed.post/1`
  const post = async (uri: string) => uri === pin ? { text: 'About me', facets: [{ features: [{ uri: linkedIn }] }] } : null
  const quiet = { ...mira, description: 'Hello', pinnedPost: { uri: pin } }
  expect(await readKnown(worker, sources([quiet], { post }))).toMatchObject({ signals: ['verified', 'profile'] })
  expect(await readKnown(worker, sources([{ ...quiet, verification: undefined }], { post }))).toBeNull()
  // Someone else's post says nothing about them.
  expect(await readKnown(worker, sources([{ ...quiet, pinnedPost: { uri: `at://${OTHER}/app.bsky.feed.post/1` } }], { post: async () => ({ facets: [{ features: [{ uri: linkedIn }] }] }) }))).toBeNull()
  expect(postAddresses({ facets: 'x', embed: { external: { uri: 'https://a.example/' } } })).toEqual(['https://a.example/'])
})

test('the confirmed account on one network leads to the one on the other when both link to each other', async () => {
  const uri = 'https://social.example/users/mira'
  const actor = { id: uri, type: 'Person', preferredUsername: 'mira', name: 'Mira Sole', inbox: `${uri}/inbox`, summary: `<a href="https://bsky.app/profile/${mira.handle}">Bluesky</a>` }
  const both = (shown: Record<string, unknown>, who = named, more: Record<string, unknown> = {}) => readKnown(who, sources([{ ...mira, description: `${mira.description} https://social.example/@mira` }], {
    fetchJson: async url => url.includes('webfinger') ? { subject: 'acct:mira@social.example', links: [{ rel: 'self', type: 'application/activity+json', href: uri }] } : url === uri ? shown : (more[url] as Record<string, unknown>) ?? null,
  }))
  expect((await both(actor))?.account).toMatchObject({ did: DID, other: { uri } })
  // It doesn't link back: a friend's account, or one that is only named.
  expect((await both({ ...actor, summary: '' }))?.account.other).toBeUndefined()
  // Wikidata names it too.
  expect((await both({ ...actor, summary: '' }, { ...named, mastodon: ['mira@social.example'] }))?.account.other).toMatchObject({ uri })
  expect((await both({ ...actor, name: 'Jon Bell', preferredUsername: 'jon' }))?.account.other).toBeUndefined()
})

test('a listed fediverse account can show who it is in its pinned posts', async () => {
  const uri = 'https://social.example/users/mira'
  const actor = { id: uri, type: 'Person', preferredUsername: 'mira', name: 'Mira Sole', inbox: `${uri}/inbox`, featured: `${uri}/featured` }
  const known = (by: string) => readKnown({ ...named, mastodon: ['mira@social.example'] }, sources([], {
    fetchJson: async url => url.includes('webfinger') ? { subject: 'acct:mira@social.example', links: [{ rel: 'self', type: 'application/activity+json', href: uri }] }
      : url === uri ? actor : url === actor.featured ? { orderedItems: [{ attributedTo: by, content: '<p>I work at <a href="https://institute.example">it</a></p>' }] } : null,
  }))
  expect(await known(uri)).toMatchObject({ account: { uri }, signals: ['listed', 'organization'] })
  expect(await known('https://social.example/users/jon')).toBeNull()
})

test('an address counts only whole, and as a page of its own', () => {
  const says = (description: string, more: Partial<NamedAccounts>, view = {}) => signalsOf({ ...named, tieSites: [], site: null, ...more }, { ...mira, description, ...view })
  // The article of someone else with the name, a mail address, and another page of the same site.
  const articles = { en: 'https://en.wikipedia.org/wiki/Mira_Sole' }
  expect(says('https://en.wikipedia.org/wiki/Mira_Sole_(footballer)', { articles })).toEqual([])
  expect(says('Me: https://en.wikipedia.org/wiki/Mira_Sole.', { articles })).toEqual(['verified', 'article'])
  expect(says('Questions: press@mira.example', { site: 'https://mira.example/' })).toEqual([])
  expect(says('https://social.example/profile.php?id=200', { site: 'https://social.example/profile.php?id=100' })).toEqual([])
  expect(says('https://www.social.example/profile.php?utm_source=x&id=100', { site: 'https://social.example/profile.php?id=100' })).toEqual(['verified', 'website'])
})

test('a broadcaster\'s account is not its show\'s, nor a university\'s its department\'s', async () => {
  const station = { did: DID, handle: 'station.example', displayName: 'Station', description: '', verification }
  const show: NamedAccounts = { item: 'Q2', kind: 'work', names: { en: 'The Long Show' }, site: 'https://station.example/', bluesky: [], mastodon: [] }
  expect(await readKnown(show, sources([station]))).toBeNull()
  expect(await readKnown({ ...show, kind: 'organization', names: { en: 'Station Broadcasting' } }, sources([station]))).toMatchObject({ signals: ['website'] })
  forgetLinkChecks()
  const department: NamedAccounts = { item: 'Q3', kind: 'organization', names: { en: 'Department of Physics' }, site: 'https://station.example/physics/', bluesky: ['station.example'], mastodon: [] }
  const page = (html: string) => sources([{ ...station, verification: undefined }], { readPage: async url => ({ html, finalUrl: url }), search: async () => [] })
  // Its host has the account's handle, but the page doesn't link back.
  const found = await readKnown({ ...department }, page('<p>Physics</p>'))
  expect(found?.signals ?? []).not.toContain('back-link')
})
