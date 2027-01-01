/**
 * Who made a page, as accounts: the byline under a link card.
 *
 * A page names its authors in its own markup, on either network:
 *  - fediverse: `<meta name="fediverse:creator" content="@user@host">`, as Mastodon reads it, one tag per author;
 *  - ATmosphere: `<link rel="site.standard.document" href="at://did/site.standard.document/rkey">`, the page's record
 *    in its author's own repository (standard.site).
 *
 * An article often says it itself, without such a tag:
 *  - ActivityPub: the page's own object (`<link rel="alternate" type="application/activity+json">`, the page's address
 *    on blogs that answer with it, or the article as Memory has it) names its author in `attributedTo`;
 *  - Standard.site: the site's publication (`<link rel="site.standard.publication">`, or the site's
 *    `/.well-known/site.standard.publication`) has a document with this page's path.
 *
 * Anyone can write someone else's name in a page, so an account is only given when it says the same from its side:
 * its actor lists the page's site in `attributionDomains`, or its record or article names this very page. A claim that
 * isn't confirmed gives nothing, not even the name in it.
 */
import { and, eq, inArray, isNull } from 'drizzle-orm'
import { db } from '../db/client'
import { apRemotePosts } from '../db/atBridgeSchema'
import type User from '../decorater/User'
import { actorImageUrl } from '../utils/actorImages'
import { readJsonBodyCapped, readTextCapped } from '../utils/readJsonBodyCapped'
import { secureFetch } from '../utils/secureFetch'
import { onBlockedServer } from './serverBlocks'
import { isPublicHttpUrl } from '../utils/urlGuards'
import { coversSite } from '../profileAuthorAttribution'
import {
  ACTOR_ACCEPT, FEDI_HANDLE, fediHandle, isDid, linkedActor, linkedDid, SOURCES, webfinger,
  type ProfileSources, type Relationships,
} from './AccountProfiles'
import { parseAtRecordUri } from './atprotoRecords'
import { resolvePds } from './AtprotoRepoReader'
import { DOCUMENT, isPageOf, isRecordOf, PUBLICATION, publicationRef, sameQuery } from './standardSite'

export const MAX_PAGE_AUTHORS = 3
/** A document record can hold the article's whole text. */
const MAX_RECORD_BYTES = 1_000_000
/** A publication's newest documents are looked through for a page that doesn't name its own. */
const DOCUMENTS_PER_PAGE = 50
const MAX_DOCUMENT_PAGES = 4
const MAX_DOCUMENTS_BYTES = 4_000_000
const PUBLICATION_TTL_MS = 6 * 60 * 60 * 1000
/** A site that didn't answer may just be down. */
const PUBLICATION_RETRY_MS = 10 * 60 * 1000
const MAX_KEPT_SITES = 5_000
const MAX_WELL_KNOWN_BYTES = 4_096
const WELL_KNOWN_TIMEOUT_MS = 2_500
/** For one answer from an account's repository, its body included. */
const REPO_TIMEOUT_MS = 8_000

type Json = Record<string, unknown>

/** What a page's markup claims, before anything is checked. */
export interface PageAuthorClaims {
  creators: string[]
  document: string | null
  /** The page's publication (standard.site), by its at:// address. */
  publication: string | null
  /** The page's own ActivityPub object. */
  object: string | null
}

interface AuthorAccount {
  uri: string | null
  did: string | null
  handle: string
  name: string
  avatarUrl: string | null
  locked: boolean
}

/** One author. `other` is their account on the other network when nothing links the two to each other. */
export interface PageAuthor extends AuthorAccount {
  other?: AuthorAccount
}

export interface PageAuthorView {
  /** The id to open or follow: the actor URI, or the DID for a Bluesky-only account. */
  id: string
  /** Every id the author's posts can carry, to recognise them in the replies. */
  ids: string[]
  handle: string
  name: string
  avatarUrl: string | null
  locked: boolean
  isSelf: boolean
  following: boolean
  requested: boolean
}

export interface PageAuthorSources extends ProfileSources {
  /** A record's value, read from its account's own repository. */
  record(did: string, collection: string, rkey: string): Promise<Json | null>
  /** An account's documents, newest first, a part at a time. */
  documents(did: string): AsyncIterable<{ rkey: string, value: Json }[]>
  /** The at:// address of the publication a site names as its own. */
  sitePublication(origin: string): Promise<string | null>
  /** Articles Memory has that give this page as their web address, by id. */
  knownArticles(page: URL): Promise<string[]>
}

const isJson = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value)

async function repoJson(did: string, method: string, params: Record<string, string>, maxBytes: number): Promise<Json | null> {
  const pds = await resolvePds(did)
  const { response } = await secureFetch(`${pds}/xrpc/${method}?${new URLSearchParams({ repo: did, ...params })}`, {
    headers: { Accept: 'application/json' }, timeoutMs: 5_000, signal: AbortSignal.timeout(REPO_TIMEOUT_MS),
  })
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    return null
  }
  return readJsonBodyCapped(response, maxBytes)
}

const publications = new Map<string, { until: number, uri: Promise<string | null> }>()

/** The publication a site names; throws when the site doesn't answer. */
async function askSitePublication(origin: string): Promise<string | null> {
  const { response } = await secureFetch(`${origin}/.well-known/${PUBLICATION}`, {
    headers: { Accept: 'text/plain' }, timeoutMs: WELL_KNOWN_TIMEOUT_MS, signal: AbortSignal.timeout(WELL_KNOWN_TIMEOUT_MS * 2),
  })
  // Many sites answer any address with a page: only a short text is read.
  if (!response.ok || /html/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel().catch(() => undefined)
    if (response.status === 429 || response.status >= 500) throw new Error(`HTTP ${response.status}`)
    return null
  }
  const text = (await readTextCapped(response, MAX_WELL_KNOWN_BYTES))?.trim() ?? null
  return publicationRef(text) ? text : null
}

/** The same, asked once for everyone who wants it and kept for a while. */
export function readSitePublication(origin: string, ask = askSitePublication): Promise<string | null> {
  const kept = publications.get(origin)
  if (kept && Date.now() < kept.until) return kept.uri
  const entry = { until: Date.now() + PUBLICATION_TTL_MS, uri: Promise.resolve<string | null>(null) }
  entry.uri = ask(origin).catch(() => {
    entry.until = Date.now() + PUBLICATION_RETRY_MS
    return null
  })
  publications.delete(origin)
  if (publications.size >= MAX_KEPT_SITES) publications.delete(publications.keys().next().value as string)
  publications.set(origin, entry)
  return entry.uri
}

export const PAGE_AUTHOR_SOURCES: PageAuthorSources = {
  // Looked up when used: AccountProfiles and this file can be loaded in either order.
  fetchJson: (url, accept) => SOURCES.fetchJson(url, accept),
  blueskyProfile: actor => SOURCES.blueskyProfile(actor),
  record: async (did, collection, rkey) => {
    try {
      const value = (await repoJson(did, 'com.atproto.repo.getRecord', { collection, rkey }, MAX_RECORD_BYTES))?.value
      return isJson(value) ? value : null
    } catch {
      return null
    }
  },
  async *documents(did) {
    const prefix = `at://${did}/${DOCUMENT}/`
    let cursor: string | null = null
    for (let part = 0; part < MAX_DOCUMENT_PAGES; part += 1) {
      const listed: Json | null = await repoJson(did, 'com.atproto.repo.listRecords', {
        collection: DOCUMENT, limit: String(DOCUMENTS_PER_PAGE), ...(cursor ? { cursor } : {}),
      }, MAX_DOCUMENTS_BYTES).catch(() => null)
      const records = Array.isArray(listed?.records) ? listed.records.filter(isJson) : []
      yield records.flatMap(({ uri, value }) =>
        typeof uri === 'string' && uri.startsWith(prefix) && isJson(value) ? [{ rkey: uri.slice(prefix.length), value }] : [])
      cursor = str(listed?.cursor)
      if (!cursor || !records.length) return
    }
  },
  sitePublication: origin => readSitePublication(origin),
  knownArticles: async page => {
    const bare = `${page.origin}${page.pathname.replace(/\/+$/, '')}`
    const rows = await db.select({ id: apRemotePosts.objectUri }).from(apRemotePosts).where(and(
      inArray(apRemotePosts.canonicalUrl, [...new Set([page.href, bare, `${bare}/`])]),
      eq(apRemotePosts.postType, 'article'), eq(apRemotePosts.isPublic, true), isNull(apRemotePosts.deletedAt),
    )).limit(3)
    return rows.map(({ id }) => id)
  },
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)

const fediverseAuthor = (handle: string, host: string, sources: PageAuthorSources) =>
  fediverseAccount(handle, actor => coversSite(actor, host), sources)

/** A fediverse account by its handle, as its own server gives it, when its actor confirms what is claimed of it. */
export async function fediverseAccount(handle: string, confirms: (actor: Json) => boolean, sources: ProfileSources): Promise<PageAuthor | null> {
  const parts = FEDI_HANDLE.exec(handle)
  const uri = parts && await webfinger(parts[1], parts[2], sources)
  if (!uri || !isPublicHttpUrl(uri)) return null
  const actor = await sources.fetchJson(uri, ACTOR_ACCEPT)
  if (!actor || str(actor.id) !== uri || !confirms(actor)) return null
  return fromActor(uri, actor, await linkedDid(actor, uri, sources))
}

function fromActor(uri: string, actor: Json, did: string | null): AuthorAccount {
  return {
    uri,
    did,
    handle: fediHandle(actor, uri),
    name: (str(actor.name) ?? str(actor.preferredUsername) ?? new URL(uri).hostname).slice(0, 200),
    avatarUrl: actorImageUrl(actor.icon),
    locked: actor.manuallyApprovesFollowers === true,
  }
}

const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value])
/** Addresses in an ActivityPub value: a string, a link, an object with an id, or a list of these. */
const addressesOf = (value: unknown): string[] =>
  listOf(value).flatMap(item => str(item) ?? (isJson(item) ? str(item.href) ?? str(item.id) : null) ?? [])

const samePage = (address: string, page: URL): boolean => {
  try {
    const url = new URL(address)
    // One site can answer with and without a closing slash, but a page's query may tell it from another.
    return url.host === page.host && url.pathname.replace(/\/+$/, '') === page.pathname.replace(/\/+$/, '') && sameQuery(url, page)
  } catch {
    return false
  }
}

/** An ActivityPub object as its own server gives it: an address that isn't its id is followed to the id once. */
async function objectAt(address: string, sources: PageAuthorSources): Promise<Json | null> {
  if (!isPublicHttpUrl(address)) return null
  const found = await sources.fetchJson(address, ACTOR_ACCEPT)
  const id = str(found?.id)
  if (!found || !id || id === address) return id ? found : null
  if (!isPublicHttpUrl(id)) return null
  const own = await sources.fetchJson(id, ACTOR_ACCEPT)
  return str(own?.id) === id ? own : null
}

/**
 * The authors an ActivityPub article gives itself. The article must give this page as its own address. Its server
 * speaks for the accounts it has, and its page's site for itself; an account elsewhere must list the site.
 */
async function articleAuthors(address: string, named: boolean, page: URL, sources: PageAuthorSources): Promise<PageAuthor[]> {
  const object = await objectAt(address, sources)
  const id = str(object?.id)
  // A `Page` is a link someone shares (Lemmy and its like): its url can be another person's article, so only its id counts.
  const urls = object && !listOf(object.type).includes('Page') ? addressesOf(object.url) : []
  if (!object || !id || ![id, ...urls].some(url => samePage(url, page))) return []
  const host = new URL(id).host
  const found = await Promise.all(addressesOf(object.attributedTo).slice(0, MAX_PAGE_AUTHORS).map(async (uri): Promise<PageAuthor | null> => {
    if (!isPublicHttpUrl(uri)) return null
    const actor = await sources.fetchJson(uri, ACTOR_ACCEPT)
    if (!actor || str(actor.id) !== uri) return null
    // `named`: the page itself says which object is its own. Otherwise the article must be from the page's site.
    const vouched = new URL(uri).host === host && (named || host === page.host)
    if (!vouched && !coversSite(actor, page.hostname)) return null
    return fromActor(uri, actor, await linkedDid(actor, uri, sources))
  }).map(author => author.catch(() => null)))
  return found.filter((author): author is PageAuthor => author !== null)
}

async function ownArticle(claims: PageAuthorClaims, page: URL, sources: PageAuthorSources): Promise<PageAuthor[]> {
  if (claims.object) {
    const authors = await articleAuthors(claims.object, true, page, sources).catch(() => [])
    if (authors.length) return authors
  }
  for (const id of await sources.knownArticles(page).catch(() => [])) {
    if (id === claims.object) continue
    const authors = await articleAuthors(id, false, page, sources).catch(() => [])
    if (authors.length) return authors
  }
  return []
}

/** The document of a page that doesn't name one, found in the site's publication by its path. */
async function documentOf(claims: PageAuthorClaims, page: URL, sources: PageAuthorSources): Promise<string | null> {
  const uri = claims.publication ?? await sources.sitePublication(page.origin)
  const publication = publicationRef(uri)
  if (!publication || !isDid(publication.did)) return null
  const site = str((await sources.record(publication.did, PUBLICATION, publication.rkey))?.url)
  if (!site || !isPageOf(page, site)) return null
  for await (const documents of sources.documents(publication.did)) {
    const own = documents.find(({ value }) => {
      const path = str(value.path)
      const at = str(value.site)
      return !!path && !!at && isRecordOf(page, at === uri ? site : at, path)
    })
    if (own) return `at://${publication.did}/${DOCUMENT}/${own.rkey}`
  }
  return null
}

async function atmosphereAuthor(uri: string, page: URL, sources: PageAuthorSources): Promise<PageAuthor | null> {
  const document = parseAtRecordUri(uri)
  if (!document || document.collection !== DOCUMENT || !isDid(document.did)) return null
  const value = await sources.record(document.did, DOCUMENT, document.rkey)
  let site = str(value?.site)
  if (!value || !site) return null
  if (site.startsWith('at://')) {
    const publication = publicationRef(site)
    if (!publication || !isDid(publication.did)) return null
    site = str((await sources.record(publication.did, PUBLICATION, publication.rkey))?.url)
  }
  if (!site || !isRecordOf(page, site, str(value.path))) return null
  return accountOfDid(document.did, sources)
}

/** A DID's account: the fediverse one when the two link to each other, else the one on Bluesky. */
export async function accountOfDid(did: string, sources: ProfileSources): Promise<PageAuthor | null> {
  const [view, linked] = await Promise.all([sources.blueskyProfile(did), linkedActor(did, sources)])
  if (linked) return fromActor(linked.uri, linked.actor, did)
  const handle = str(view?.handle)
  if (!view || !handle || str(view.did) !== did) return null
  return {
    uri: null,
    did,
    handle: `@${handle}`,
    name: (str(view.displayName) ?? handle).slice(0, 200),
    avatarUrl: actorImageUrl(view.avatar),
    locked: false,
  }
}

const samePerson = (a: AuthorAccount, b: AuthorAccount) => (!!a.uri && a.uri === b.uri) || (!!a.did && a.did === b.did)

/** The page's authors that confirm it, in the page's order, each person once. */
export async function verifyPageAuthors(
  claims: PageAuthorClaims,
  pageUrl: string,
  sources: PageAuthorSources = PAGE_AUTHOR_SOURCES,
): Promise<PageAuthor[]> {
  const page = new URL(pageUrl)
  const [writer, article, ...creators] = await Promise.all([
    (claims.document ? Promise.resolve(claims.document) : documentOf(claims, page, sources))
      .then(document => document ? atmosphereAuthor(document, page, sources) : null).catch(() => null),
    ownArticle(claims, page, sources),
    ...claims.creators.slice(0, MAX_PAGE_AUTHORS).map(handle => fediverseAuthor(handle, page.hostname, sources).catch(() => null)),
  ])
  const authors: PageAuthor[] = []
  // The tag comes first: a blog's article can be by the blog's own account, and the tag says who wrote it.
  for (const author of creators.some(Boolean) ? creators : article) if (author && !authors.some(known => samePerson(known, author))) authors.push(author)
  if (writer && !authors.some(known => samePerson(known, writer))) {
    // A page has one record, its author's. With a fediverse account named too, both are most likely the one person.
    if (authors.length === 0) authors.push(writer)
    else authors[0] = { ...authors[0], other: writer }
  }
  return authors
}

const idsOf = (account: AuthorAccount) => [account.uri, account.did].filter((id): id is string => !!id)

/** The authors as this reader sees them: the account they follow when an author has two, and where the follow stands. */
export async function pageAuthorsFor(authors: PageAuthor[], user: User, relationships: Relationships): Promise<PageAuthorView[]> {
  const webId = typeof user.getWebId === 'function' ? user.getWebId().replace(/\/$/, '') : null
  // The byline still shows when the reader's follows can't be read.
  const followed = await relationships.followed(user).catch(() => new Set<string>())
  const follows = (account: AuthorAccount) => idsOf(account).some(id => followed.has(id))
  const shownHere = authors.filter(author => ![author, author.other].some(account => account && [...idsOf(account), account.handle].some(onBlockedServer)))
  return Promise.all(shownHere.map(async author => {
    const shown = author.other && !follows(author) && follows(author.other) ? author.other : author
    const isSelf = (!!shown.uri && shown.uri.replace(/\/$/, '') === webId) || (!!shown.did && shown.did === user.atprotoDid)
    const following = !isSelf && follows(shown)
    return {
      id: shown.uri ?? shown.did as string,
      ids: [...new Set([...idsOf(author), ...(author.other ? idsOf(author.other) : [])])],
      handle: shown.handle,
      name: shown.name,
      avatarUrl: shown.avatarUrl,
      locked: shown.locked,
      isSelf,
      following,
      requested: !isSelf && !following && shown.locked && !!shown.uri
        ? await (relationships.requested?.(user, shown.uri) ?? Promise.resolve(false)).catch(() => false)
        : false,
    }
  }))
}
