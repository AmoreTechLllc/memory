/**
 * Who made a page, as accounts: the byline under a link card.
 *
 * A page names its authors in its own markup, on either network:
 *  - fediverse: `<meta name="fediverse:creator" content="@user@host">`, as Mastodon reads it, one tag per author;
 *  - ATmosphere: `<link rel="site.standard.document" href="at://did/site.standard.document/rkey">`, the page's record
 *    in its author's own repository (standard.site).
 *
 * Anyone can write someone else's name in a page, so an account is only given when it says the same from its side:
 * its actor lists the page's site in `attributionDomains`, or its record names this very page. A claim that isn't
 * confirmed gives nothing, not even the name in it.
 */
import type User from '../decorater/User'
import { actorImageUrl } from '../utils/actorImages'
import { readJsonBodyCapped } from '../utils/readJsonBodyCapped'
import { secureFetch } from '../utils/secureFetch'
import { isPublicHttpUrl } from '../utils/urlGuards'
import { coversSite } from '../profileAuthorAttribution'
import {
  ACTOR_ACCEPT, FEDI_HANDLE, fediHandle, isDid, linkedActor, linkedDid, SOURCES, webfinger,
  type ProfileSources, type Relationships,
} from './AccountProfiles'
import { parseAtRecordUri } from './atprotoRecords'
import { resolvePds } from './AtprotoRepoReader'

export const MAX_PAGE_AUTHORS = 3
const DOCUMENT = 'site.standard.document'
const PUBLICATION = 'site.standard.publication'
/** A document record can hold the article's whole text. */
const MAX_RECORD_BYTES = 1_000_000

type Json = Record<string, unknown>

/** What a page's markup claims, before anything is checked. */
export interface PageAuthorClaims {
  creators: string[]
  document: string | null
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
}

export const PAGE_AUTHOR_SOURCES: PageAuthorSources = {
  ...SOURCES,
  record: async (did, collection, rkey) => {
    try {
      const pds = await resolvePds(did)
      const { response } = await secureFetch(
        `${pds}/xrpc/com.atproto.repo.getRecord?${new URLSearchParams({ repo: did, collection, rkey })}`,
        { headers: { Accept: 'application/json' }, timeoutMs: 5_000 },
      )
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined)
        return null
      }
      const value = (await readJsonBodyCapped(response, MAX_RECORD_BYTES))?.value
      return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : null
    } catch {
      return null
    }
  },
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)

async function fediverseAuthor(handle: string, host: string, sources: PageAuthorSources): Promise<PageAuthor | null> {
  const parts = FEDI_HANDLE.exec(handle)
  const uri = parts && await webfinger(parts[1], parts[2], sources)
  if (!uri || !isPublicHttpUrl(uri)) return null
  const actor = await sources.fetchJson(uri, ACTOR_ACCEPT)
  if (!actor || str(actor.id) !== uri || !coversSite(actor, host)) return null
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

const trimmedPath = (path: string) => path.replace(/\/+$/, '')

/** Whether a document record is this page's: its site is the page's, and so is its path when it has one. */
function isRecordOf(page: URL, site: string, path: string | null): boolean {
  let base: URL
  try {
    base = new URL(site)
  } catch {
    return false
  }
  if ((base.protocol !== 'https:' && base.protocol !== 'http:') || base.host !== page.host) return false
  const root = trimmedPath(base.pathname)
  const here = trimmedPath(page.pathname)
  if (!path) return here === root || here.startsWith(`${root}/`)
  let named: URL
  try {
    named = new URL(`${base.origin}${root}/${path.replace(/^\/+/, '')}`)
  } catch {
    return false
  }
  // Pages told apart only by their query (`/?p=12`) name it in the path; on any other page it is a tracking tag.
  if (named.search && named.search !== page.search) return false
  return trimmedPath(named.pathname) === here
}

async function atmosphereAuthor(uri: string, page: URL, sources: PageAuthorSources): Promise<PageAuthor | null> {
  const document = parseAtRecordUri(uri)
  if (!document || document.collection !== DOCUMENT || !isDid(document.did)) return null
  const value = await sources.record(document.did, DOCUMENT, document.rkey)
  let site = str(value?.site)
  if (!value || !site) return null
  if (site.startsWith('at://')) {
    const publication = parseAtRecordUri(site)
    if (!publication || publication.collection !== PUBLICATION || !isDid(publication.did)) return null
    site = str((await sources.record(publication.did, PUBLICATION, publication.rkey))?.url)
  }
  if (!site || !isRecordOf(page, site, str(value.path))) return null

  const [view, linked] = await Promise.all([
    sources.blueskyProfile(document.did),
    linkedActor(document.did, sources),
  ])
  if (linked) return fromActor(linked.uri, linked.actor, document.did)
  const handle = str(view?.handle)
  if (!view || !handle || str(view.did) !== document.did) return null
  return {
    uri: null,
    did: document.did,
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
  const [writer, ...creators] = await Promise.all([
    claims.document ? atmosphereAuthor(claims.document, page, sources).catch(() => null) : null,
    ...claims.creators.slice(0, MAX_PAGE_AUTHORS).map(handle => fediverseAuthor(handle, page.hostname, sources).catch(() => null)),
  ])
  const authors: PageAuthor[] = []
  for (const author of creators) if (author && !authors.some(known => samePerson(known, author))) authors.push(author)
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
  return Promise.all(authors.map(async author => {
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
