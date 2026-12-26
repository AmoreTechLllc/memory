import { describe, expect, it } from 'bun:test'
import { readPageAuthorClaims } from './LinkPreviewService'
import { pageAuthorsFor, verifyPageAuthors, type PageAuthor, type PageAuthorSources } from './pageAuthors'

const ANA = 'https://social.example/users/ana'
const BEN = 'https://social.example/users/ben'
const DID = 'did:plc:abcdefghijklmnopqrstuvwx'
const PLC = `https://plc.directory/${DID}`
const DOC = `at://${DID}/site.standard.document/3k`
const PAGE = 'https://news.example.com/tides'

const finger = (user: string) => `https://social.example/.well-known/webfinger?resource=${encodeURIComponent(`acct:${user}@social.example`)}`
const self = (href: string) => ({ links: [{ rel: 'self', type: 'application/activity+json', href }] })
const person = (id: string, user: string, extra: object = {}) => ({ id, type: 'Person', preferredUsername: user, name: user.toUpperCase(), attributionDomains: ['example.com'], ...extra })

function sources(docs: Record<string, any>, records: Record<string, any> = {}, handle: string | null = 'ana.example'): PageAuthorSources {
  return {
    fetchJson: async url => docs[url] ?? null,
    blueskyProfile: async did => handle ? { did, handle, displayName: 'Ana B' } : null,
    record: async (did, collection, rkey) => records[`at://${did}/${collection}/${rkey}`] ?? null,
  }
}
const fedi = (extra: object = {}) => ({ [finger('ana')]: self(ANA), [ANA]: person(ANA, 'ana', extra), [finger('ben')]: self(BEN), [BEN]: person(BEN, 'ben') })
const claims = (creators: string[], document: string | null = null) => ({ creators, document })

describe('readPageAuthorClaims', () => {
  it('reads every creator once, at most three, and the document link', () => {
    expect(readPageAuthorClaims(`<meta name="fediverse:creator" content="@Ana@social.example"><META content='ana@social.example' property='fediverse:creator'/>
      <meta name="fediverse:creator" content="b@x.example"><meta name="fediverse:creator" content="c@x.example"><meta name="fediverse:creator" content="d@x.example">
      <link rel="alternate site.standard.document" href="${DOC}"><!-- <meta name="fediverse:creator" content="z@x.example"> -->`))
      .toEqual({ creators: ['ana@social.example', 'b@x.example', 'c@x.example'], document: DOC })
    expect(readPageAuthorClaims('<meta name="author" content="Ana">')).toEqual({ creators: [], document: null })
  })
})

describe('fediverse authors', () => {
  it('are given in the page\'s order when they list the site or a parent of it', async () => {
    const found = await verifyPageAuthors(claims(['ben@social.example', 'ana@social.example']), PAGE, sources(fedi()))
    expect(found.map(a => a.handle)).toEqual(['@ben@social.example', '@ana@social.example'])
  })

  it('are left out when they list no site, another one, or one that only ends alike', async () => {
    for (const attributionDomains of [undefined, [], ['other.example'], ['ample.com'], ['www.news.example.com']])
      expect(await verifyPageAuthors(claims(['ana@social.example']), PAGE, sources(fedi({ attributionDomains })))).toEqual([])
  })

  it('are left out when the actor says it is someone else, or nothing answers', async () => {
    expect(await verifyPageAuthors(claims(['ana@social.example']), PAGE, sources(fedi({ id: BEN })))).toEqual([])
    expect(await verifyPageAuthors(claims(['ana@social.example', 'not a handle']), PAGE, sources({}))).toEqual([])
  })
})

describe('ATmosphere authors', () => {
  const at = (value: object, more: object = {}, page = PAGE) => verifyPageAuthors(claims([], DOC), page, sources({}, { [DOC]: value, ...more }))

  it('are given when their record names this page, tracking tags or not', async () => {
    expect(await at({ site: 'https://news.example.com', path: '/tides' })).toMatchObject([{ did: DID, uri: null, handle: '@ana.example', name: 'Ana B' }])
    expect(await at({ site: 'https://news.example.com/', path: 'tides/' }, {}, `${PAGE}?utm_source=x`)).toHaveLength(1)
  })

  it('are given through their publication\'s address', async () => {
    const pub = `at://${DID}/site.standard.publication/self`
    expect(await at({ site: pub, path: '/tides' }, { [pub]: { url: 'https://news.example.com' } })).toHaveLength(1)
    expect(await at({ site: pub, path: '/tides' }, { [pub]: { url: 'https://elsewhere.example' } })).toEqual([])
    expect(await at({ site: pub, path: '/tides' })).toEqual([])
  })

  it('are left out when the record names another page or site, or is of another kind', async () => {
    expect(await at({ site: 'https://news.example.com', path: '/other' })).toEqual([])
    expect(await at({ site: 'https://example.com', path: '/tides' })).toEqual([])
    expect(await at({ site: 'https://news.example.com', path: '/?p=1' }, {}, 'https://news.example.com/?p=2')).toEqual([])
    expect(await at({ path: '/tides' })).toEqual([])
    expect(await verifyPageAuthors(claims([], `at://${DID}/app.bsky.feed.post/3k`), PAGE, sources({}, {}))).toEqual([])
  })
})

describe('an author on both networks', () => {
  const record = { [DOC]: { site: 'https://news.example.com', path: '/tides' } }

  it('is one person when the accounts link each other', async () => {
    const docs = { ...fedi({ alsoKnownAs: [`at://${DID}`] }), [PLC]: { id: DID, alsoKnownAs: [ANA] } }
    const found = await verifyPageAuthors(claims(['ana@social.example'], DOC), PAGE, sources(docs, record))
    expect(found).toMatchObject([{ uri: ANA, did: DID }])
    expect(found[0].other).toBeUndefined()
  })

  it('is shown by the account the reader follows, else the first', async () => {
    const found = await verifyPageAuthors(claims(['ana@social.example'], DOC), PAGE, sources(fedi(), record))
    expect(found).toHaveLength(1)
    const reader = { getWebId: () => 'https://pod.example/me', atprotoDid: null } as any
    const seen = (ids: string[]) => pageAuthorsFor(found, reader, { followed: async () => new Set(ids) })
    expect(await seen([])).toMatchObject([{ id: ANA, ids: [ANA, DID], following: false }])
    expect(await seen([DID])).toMatchObject([{ id: DID, handle: '@ana.example', following: true }])
    expect(await seen([ANA, DID])).toMatchObject([{ id: ANA, following: true }])
  })
})

describe('pageAuthorsFor', () => {
  const author: PageAuthor = { uri: ANA, did: null, handle: '@ana@social.example', name: 'Ana', avatarUrl: null, locked: true }
  const reader = (webId: string) => ({ getWebId: () => webId, atprotoDid: null }) as any

  it('says when a request is waiting, and when the author is the reader', async () => {
    const relationships = { followed: async () => new Set<string>(), requested: async () => true }
    expect(await pageAuthorsFor([author], reader('https://pod.example/me'), relationships)).toMatchObject([{ requested: true, isSelf: false }])
    expect(await pageAuthorsFor([author], reader(ANA), relationships)).toMatchObject([{ requested: false, isSelf: true }])
  })

  it('keeps the byline when follows can\'t be read', async () => {
    expect(await pageAuthorsFor([author], reader('https://pod.example/me'), { followed: async () => { throw new Error('down') } }))
      .toMatchObject([{ name: 'Ana', following: false }])
  })
})
