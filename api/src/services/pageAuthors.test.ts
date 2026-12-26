import { describe, expect, it } from 'bun:test'
import { readPageAuthorClaims } from './LinkPreviewService'
import { pageAuthorsFor, readSitePublication, verifyPageAuthors, type PageAuthor, type PageAuthorSources } from './pageAuthors'

const ANA = 'https://social.example/users/ana'
const BEN = 'https://social.example/users/ben'
const DID = 'did:plc:abcdefghijklmnopqrstuvwx'
const PLC = `https://plc.directory/${DID}`
const DOC = `at://${DID}/site.standard.document/3k`
const PUB = `at://${DID}/site.standard.publication/self`
const PAGE = 'https://news.example.com/tides'

const finger = (user: string) => `https://social.example/.well-known/webfinger?resource=${encodeURIComponent(`acct:${user}@social.example`)}`
const self = (href: string) => ({ links: [{ rel: 'self', type: 'application/activity+json', href }] })
const person = (id: string, user: string, extra: object = {}) => ({ id, type: 'Person', preferredUsername: user, name: user.toUpperCase(), attributionDomains: ['example.com'], ...extra })

function sources(docs: Record<string, any>, records: Record<string, any> = {}, handle: string | null = 'ana.example',
  site: { publication?: string, articles?: string[] } = {}): PageAuthorSources {
  return {
    fetchJson: async url => docs[url] ?? null,
    blueskyProfile: async did => handle ? { did, handle, displayName: 'Ana B' } : null,
    record: async (did, collection, rkey) => records[`at://${did}/${collection}/${rkey}`] ?? null,
    async *documents(did) {
      const prefix = `at://${did}/site.standard.document/`
      // One a part, so that later parts are looked through too.
      for (const [uri, value] of Object.entries(records)) if (uri.startsWith(prefix)) yield [{ rkey: uri.slice(prefix.length), value }]
    },
    sitePublication: async () => site.publication ?? null,
    knownArticles: async () => site.articles ?? [],
  }
}
const fedi = (extra: object = {}) => ({ [finger('ana')]: self(ANA), [ANA]: person(ANA, 'ana', extra), [finger('ben')]: self(BEN), [BEN]: person(BEN, 'ben') })
const claims = (creators: string[], document: string | null = null, more: { publication?: string, object?: string } = {}) =>
  ({ creators, document, publication: null, object: null, ...more })

describe('readPageAuthorClaims', () => {
  it('reads every creator once, at most three, and the document link', () => {
    expect(readPageAuthorClaims(`<meta name="fediverse:creator" content="@Ana@social.example"><META content='ana@social.example' property='fediverse:creator'/>
      <meta name="fediverse:creator" content="b@x.example"><meta name="fediverse:creator" content="c@x.example"><meta name="fediverse:creator" content="d@x.example">
      <link rel="alternate site.standard.document" href="${DOC}"><!-- <meta name="fediverse:creator" content="z@x.example"> -->`, PAGE))
      .toEqual(claims(['ana@social.example', 'b@x.example', 'c@x.example'], DOC))
    expect(readPageAuthorClaims('<meta name="author" content="Ana">', PAGE)).toEqual(claims([]))
  })

  it('reads the page\'s own ActivityPub object and publication', () => {
    expect(readPageAuthorClaims(`<link rel="alternate" type="application/rss+xml" href="/feed"><link rel="site.standard.publication" href="${PUB}">
      <link rel="alternate" type="application/activity+json" href="/objects/1">`, PAGE))
      .toEqual(claims([], null, { publication: PUB, object: 'https://news.example.com/objects/1' }))
  })

  it('takes the page\'s address for the object on blogs known to answer with it', () => {
    expect(readPageAuthorClaims('<meta name="generator" content="WriteFreely">', PAGE).object).toBe(PAGE)
    expect(readPageAuthorClaims('<meta name="generator" content="Hugo 0.140">', PAGE).object).toBeNull()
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
    expect(await at({ site: PUB, path: '/tides' }, { [PUB]: { url: 'https://news.example.com' } })).toHaveLength(1)
    expect(await at({ site: PUB, path: '/tides' }, { [PUB]: { url: 'https://elsewhere.example' } })).toEqual([])
    expect(await at({ site: PUB, path: '/tides' })).toEqual([])
  })

  it('are left out when the record names another page or site, or is of another kind', async () => {
    expect(await at({ site: 'https://news.example.com', path: '/other' })).toEqual([])
    expect(await at({ site: 'https://example.com', path: '/tides' })).toEqual([])
    expect(await at({ site: 'https://news.example.com', path: '/?p=1' }, {}, 'https://news.example.com/?p=2')).toEqual([])
    expect(await at({ path: '/tides' })).toEqual([])
    expect(await verifyPageAuthors(claims([], `at://${DID}/app.bsky.feed.post/3k`), PAGE, sources({}, {}))).toEqual([])
  })
})

describe('ActivityPub articles', () => {
  const WRITER = 'https://news.example.com/authors/ana'
  const ARTICLE = 'https://news.example.com/objects/1'
  const article = (extra: object = {}) => ({ id: ARTICLE, type: 'Article', url: PAGE, attributedTo: WRITER, ...extra })
  const writer = (id = WRITER, extra: object = {}) => ({ [id]: person(id, 'ana', { attributionDomains: undefined, ...extra }) })
  const at = (docs: object, object: string | undefined = ARTICLE, articles: string[] = []) =>
    verifyPageAuthors(claims([], null, object ? { object } : {}), PAGE, sources(docs, {}, null, { articles }))

  it('give their author when the article names the page', async () => {
    expect(await at({ [ARTICLE]: article(), ...writer() })).toMatchObject([{ uri: WRITER, name: 'ANA' }])
    expect(await at({ [ARTICLE]: article({ url: [{ type: 'Link', href: `${PAGE}/` }], attributedTo: [{ id: WRITER, type: 'Person' }] }), ...writer() })).toHaveLength(1)
  })

  it('are read again at their id when the page\'s address answers with them', async () => {
    expect(await at({ [PAGE]: article(), [ARTICLE]: article(), ...writer() }, PAGE)).toHaveLength(1)
    expect(await at({ [PAGE]: article(), ...writer() }, PAGE)).toEqual([])
  })

  it('give no author when the article is of another page', async () => {
    expect(await at({ [ARTICLE]: article({ url: 'https://news.example.com/other' }), ...writer() })).toEqual([])
  })

  it('are not a link someone shares', async () => {
    expect(await at({ [ARTICLE]: article({ type: 'Page' }), ...writer() }, '', [ARTICLE])).toEqual([])
    expect(await at({ [PAGE]: article({ id: PAGE, type: 'Page', url: 'https://elsewhere.example/a' }), ...writer() }, PAGE)).toHaveLength(1)
  })

  it('can\'t name an account of another server unless it lists the site', async () => {
    expect(await at({ [ARTICLE]: article({ attributedTo: ANA }), ...writer(ANA) })).toEqual([])
    expect(await at({ [ARTICLE]: article({ attributedTo: ANA }), ...writer(ANA, { attributionDomains: ['example.com'] }) })).toHaveLength(1)
  })

  it('that only Memory knows must be from the page\'s own site', async () => {
    expect(await at({ [ARTICLE]: article(), ...writer() }, '', [ARTICLE])).toHaveLength(1)
    const far = 'https://social.example/objects/1'
    const copy = article({ id: far, attributedTo: ANA })
    expect(await at({ [far]: copy, ...writer(ANA) }, '', [far])).toEqual([])
    expect(await at({ [far]: copy, ...writer(ANA) }, far)).toHaveLength(1)
  })

  it('give way to the tag, which says who wrote a blog\'s article', async () => {
    const found = await verifyPageAuthors(claims(['ben@social.example'], null, { object: ARTICLE }), PAGE, sources({ [ARTICLE]: article(), ...writer(), ...fedi() }))
    expect(found.map(({ uri }) => uri)).toEqual([BEN])
  })
})

describe('Standard.site articles whose page doesn\'t link them', () => {
  const records = (url = 'https://news.example.com', path = '/tides') => ({
    [PUB]: { url },
    [`at://${DID}/site.standard.document/a`]: { site: PUB, path: '/other' },
    [`at://${DID}/site.standard.document/b`]: { site: PUB, path },
  })

  it('are found in the publication the page or its site names', async () => {
    expect(await verifyPageAuthors(claims([], null, { publication: PUB }), PAGE, sources({}, records()))).toMatchObject([{ did: DID }])
    expect(await verifyPageAuthors(claims([]), PAGE, sources({}, records(), 'ana.example', { publication: PUB }))).toMatchObject([{ did: DID }])
  })

  it('are not guessed for another page, or by a publication of another site', async () => {
    expect(await verifyPageAuthors(claims([], null, { publication: PUB }), PAGE, sources({}, records(undefined, '/new')))).toEqual([])
    expect(await verifyPageAuthors(claims([], null, { publication: PUB }), PAGE, sources({}, records('https://elsewhere.example')))).toEqual([])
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

describe('a site\'s publication', () => {
  it('is asked for once by everyone who wants it at the same time', async () => {
    let asked = 0
    const ask = async () => { asked += 1; await Bun.sleep(5); return PUB }
    expect(await Promise.all([1, 2, 3].map(() => readSitePublication('https://once.example', ask)))).toEqual([PUB, PUB, PUB])
    expect(await readSitePublication('https://once.example', ask)).toBe(PUB)
    expect(asked).toBe(1)
  })

  it('is asked for again soon when the site didn\'t answer', async () => {
    const now = Date.now
    try {
      expect(await readSitePublication('https://down.example', async () => { throw new Error('HTTP 503') })).toBeNull()
      expect(await readSitePublication('https://down.example', async () => PUB)).toBeNull()
      Date.now = () => now() + 11 * 60_000
      expect(await readSitePublication('https://down.example', async () => PUB)).toBe(PUB)
    } finally {
      Date.now = now
    }
  })
})

describe('a front page told apart by its query', () => {
  it('isn\'t taken for the front page itself', async () => {
    const front = 'https://news.example.com/'
    const WRITER = `${front}authors/ana`
    const docs = { [front]: { id: front, url: front, attributedTo: WRITER }, [WRITER]: person(WRITER, 'ana') }
    const at = (page: string) => verifyPageAuthors(claims([], null, { object: front }), page, sources(docs, {}, null))
    expect(await at(front)).toHaveLength(1)
    expect(await at(`${front}?p=12`)).toEqual([])
  })
})
