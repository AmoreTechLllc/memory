/**
 * The accounts of the site a page is on, and which people are the site's own.
 *
 * A Bluesky handle is a domain its owner controls, so the account whose handle is the page's own domain is the site's:
 * nytimes.com posts as @nytimes.com. Only the exact domain counts (without "www."): on shared hosting, the parent domain
 * belongs to someone else.
 *
 * For other sites, and for their fediverse accounts, Wikidata says which accounts to look at (services/siteAccounts.ts).
 * Anyone can edit it, so one of these is the site's only when its own profile links to the site's front page, and only
 * when no second account does the same.
 *
 * A person is the site's when their handle is under its domain, or when the site verified them as one of Bluesky's
 * trusted verifiers. Being in one of its starter packs is no proof: those also list people the site only recommends. The
 * packs are offered as what they are.
 */
import { BlueskyAppViewClient } from './BlueskyAppViewClient'
import { isDid, type ProfileSources } from './AccountProfiles'
import { accountOfDid, fediverseAccount, PAGE_AUTHOR_SOURCES, type PageAuthor } from './pageAuthors'
import { frontPageHost, MAX_LISTED, siteAccountsOf, type SiteAccount } from './siteAccounts'

const MAX_PACKS = 3
const TTL_MS = 6 * 60 * 60 * 1000
const RETRY_MS = 5 * 60 * 1000
const MAX_KEPT = 5_000
/** The page about a link doesn't wait longer than this for either. */
const PATIENCE_MS = 3_000

/** Sites where anyone's pages are: their own account says nothing about a page there. */
const SHARED_SITES = new Set([
  'youtube.com', 'm.youtube.com', 'youtu.be', 'vimeo.com', 'twitch.tv', 'tiktok.com', 'instagram.com', 'facebook.com', 'm.facebook.com',
  'x.com', 'twitter.com', 'threads.net', 'threads.com', 'linkedin.com', 'pinterest.com', 'reddit.com', 'old.reddit.com', 'bsky.app', 'mastodon.social',
  'medium.com', 'substack.com', 'open.substack.com', 'patreon.com', 'ko-fi.com', 'gofundme.com', 'kickstarter.com', 'eventbrite.com', 'change.org',
  'github.com', 'gitlab.com', 'codeberg.org', 'soundcloud.com', 'bandcamp.com', 'open.spotify.com', 'etsy.com', 'ebay.com', 'amazon.com',
  'docs.google.com', 'drive.google.com', 'forms.gle', 'archive.org', 'web.archive.org', 'archive.ph', 'archive.is', 'bit.ly', 'tinyurl.com', 'linktr.ee',
])
/** Labels with which Bluesky's moderation takes an account out of sight. */
const HIDDEN = new Set(['!hide', '!takedown', '!suspend', 'spam', 'impersonation'])

export interface SitePack { uri: string, name: string, description: string }
/** `did` is null for a site that is only on the fediverse. */
export interface PageSite { host: string, did: string | null, account: PageAuthor, packs: SitePack[] }

type Json = Record<string, unknown>
export interface SiteSources extends ProfileSources {
  packs(did: string): Promise<Json[]>
  profiles(dids: string[]): Promise<Json[]>
  /** The accounts Wikidata gives for a site. */
  listed(host: string): Promise<SiteAccount[]>
}

const appView = BlueskyAppViewClient.fromEnv()
export const SITE_SOURCES: SiteSources = {
  fetchJson: (url, accept) => PAGE_AUTHOR_SOURCES.fetchJson(url, accept),
  blueskyProfile: actor => PAGE_AUTHOR_SOURCES.blueskyProfile(actor),
  packs: async did => (await appView.getActorCollection('starter-packs', did, { limit: 10 })).items,
  profiles: async dids => await appView.getProfiles(dids) as unknown as Json[],
  listed: siteAccountsOf,
}

const isJson = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value)
const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')
const hidden = (view: Json): boolean => (Array.isArray(view.labels) ? view.labels : []).some(label => isJson(label) && HIDDEN.has(str(label.val)))

async function inTime<T>(work: Promise<T>, otherwise: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([work, new Promise<T>(resolve => { timer = setTimeout(() => resolve(otherwise), PATIENCE_MS) })])
  } catch {
    return otherwise
  } finally {
    clearTimeout(timer)
  }
}

/** The site's domain, as a handle would have it; null where pages are other people's. */
export function siteHost(pageUrl: string): string | null {
  const host = new URL(pageUrl).hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '')
  return !host.includes('.') || SHARED_SITES.has(host) ? null : host
}

/** Whether a profile's own text or links have the site's front page. A mention or a mail address is not a link to it. */
function linksTo(host: string, texts: unknown[]): boolean {
  return texts.some(text => typeof text === 'string' && text.slice(0, 20_000).split(/[\s<>"'()|,]+/).some(word => {
    const address = word.replace(/[.;:!?]+$/, '')
    return !address.startsWith('@') && frontPageHost(/^https?:\/\//i.test(address) ? address : `https://${address}`) === host
  }))
}
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : [value])
const blueskyLinksTo = (host: string, view: Json) =>
  linksTo(host, [view.website, view.description, ...listOf(view.links).map(link => isJson(link) ? link.url : null)])
const actorLinksTo = (host: string, actor: Json) =>
  linksTo(host, [actor.summary, ...listOf(actor.attachment).flatMap(field => isJson(field) ? [field.value, field.href] : [])])

/** The one value all of these share; null when there is none, or more than one. */
const only = <T>(values: (T | null)[], idOf: (value: T) => string | null): T | null => {
  const found = values.filter((value): value is T => value !== null)
  return new Set(found.map(idOf)).size === 1 ? found[0]! : null
}

/** The different accounts to look at; none when there are too many to tell that only one is the site's. */
const candidates = (accounts: string[]): string[] => {
  const different = [...new Set(accounts)]
  return different.length > MAX_LISTED ? [] : different
}

/** The DID of the site's Bluesky account: the one named as the domain, else the one listed account that links to it. */
async function blueskyOf(host: string, listed: SiteAccount[], sources: SiteSources): Promise<string | null> {
  const named = await sources.blueskyProfile(host)
  // The AppView gives a handle only once the domain names the account back.
  if (named && isDid(str(named.did)) && str(named.handle).toLowerCase() === host) return hidden(named) ? null : str(named.did)
  const actors = candidates(listed.flatMap(({ bluesky }) => bluesky))
  const views = await Promise.all(actors.map(actor => sources.blueskyProfile(actor).catch(() => null)))
  return only(views.map(view => view && isDid(str(view.did)) && !hidden(view) && blueskyLinksTo(host, view) ? str(view.did) : null), did => did)
}

/** Reads the site's accounts; null when none is confirmed as its own. Exported for tests. */
export async function readSite(host: string, sources: SiteSources): Promise<PageSite | null> {
  // The list only adds to what the domain itself proves.
  const listed = await sources.listed(host).catch(() => [])
  const handles = candidates(listed.flatMap(({ mastodon }) => mastodon))
  const [did, fediverse] = await Promise.all([
    blueskyOf(host, listed, sources),
    Promise.all(handles.map(handle => fediverseAccount(handle, actor => actorLinksTo(host, actor), sources).catch(() => null)))
      .then(accounts => only(accounts, ({ uri }) => uri)),
  ])
  const [account, packs] = await Promise.all([
    did ? accountOfDid(did, sources) : null,
    did ? sources.packs(did).catch(() => []) : [],
  ])
  if (!account) return fediverse && { host, did: null, account: fediverse, packs: [] }
  return {
    host,
    did,
    // An account with a fediverse side of its own already is both.
    account: fediverse && !account.uri ? { ...account, other: fediverse } : account,
    packs: packs.flatMap((pack): SitePack[] => {
      const uri = str(pack.uri)
      const record = isJson(pack.record) ? pack.record : {}
      const name = str(record.name).slice(0, 200)
      return uri.startsWith(`at://${did}/app.bsky.graph.starterpack/`) && name ? [{ uri, name, description: str(record.description).slice(0, 300) }] : []
    }).slice(0, MAX_PACKS),
  }
}

const kept = new Map<string, { until: number, site: Promise<PageSite | null> }>()

/** The account of a page's site, asked once for everyone and kept for some hours. */
export function pageSite(pageUrl: string, sources: SiteSources = SITE_SOURCES): Promise<PageSite | null> {
  const host = siteHost(pageUrl)
  if (!host) return Promise.resolve(null)
  let entry = kept.get(host)
  if (!entry || Date.now() >= entry.until) {
    const fresh = { until: Date.now() + TTL_MS, site: Promise.resolve<PageSite | null>(null) }
    // "None" can also be an answer that didn't come, so it is asked again sooner.
    const soon = () => { fresh.until = Date.now() + RETRY_MS; return null }
    fresh.site = readSite(host, sources).then(site => site ?? soon(), soon)
    kept.delete(host)
    if (kept.size >= MAX_KEPT) kept.delete(kept.keys().next().value as string)
    kept.set(host, fresh)
    entry = fresh
  }
  return inTime(entry.site, null)
}

/** What Wikidata gives for a person, place or organisation: its website and the accounts to look at. */
export interface NamedAccounts { item: string, site: string | null, bluesky: string[], mastodon: string[], kind?: string | null, names?: Record<string, string> }

/** Bluesky's trusted verifiers, or Bluesky itself, checked who this is. */
const isVerified = (view: Json): boolean => {
  const verification = isJson(view.verification) ? view.verification : {}
  return verification.verifiedStatus === 'valid' || verification.trustedVerifierStatus === 'valid'
}

const wordsOf = (text: string): string[] => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)

/**
 * Whether an account can be this person's: it has their whole name, in any language, as its name or in its handle. The
 * website Wikidata gives for someone can be their employer's, and the account it lists can be someone else's.
 */
function hasNameOf({ kind, names }: NamedAccounts, name: string, handle: string): boolean {
  if (kind !== 'person') return true
  const shown = new Set(wordsOf(name))
  const joined = wordsOf(handle).join('')
  return Object.values(names ?? {}).map(wordsOf).some(words => words.length > 0
    && (words.every(word => shown.has(word)) || (words.length > 1 && joined.includes(words.join('')))))
}

/**
 * The account of someone or something Wikidata describes; null when none is confirmed. Anyone can edit Wikidata, so what
 * it lists needs a second proof: the account links to their website or is named as it, or Bluesky's verifiers checked
 * the very account listed. A person's account also has to have their name. Exported for tests.
 */
export async function readNamedAccount(named: NamedAccounts, sources: SiteSources): Promise<PageAuthor | null> {
  const { site, bluesky, mastodon } = named
  const host = site && frontPageHost(site)
  const own = host && siteHost(site) ? await readSite(host, sources).catch(() => null) : null
  if (own && hasNameOf(named, own.account.name, own.account.handle)) return own.account
  const [views, fediverse] = await Promise.all([
    Promise.all(candidates(bluesky).map(actor => sources.blueskyProfile(actor).catch(() => null))),
    host ? Promise.all(candidates(mastodon).map(handle => fediverseAccount(handle, actor => actorLinksTo(host, actor), sources).catch(() => null))) : [],
  ])
  const did = only(views.map(view => view && isDid(str(view.did)) && !hidden(view) && hasNameOf(named, str(view.displayName), str(view.handle)) && (isVerified(view) || (host && blueskyLinksTo(host, view))) ? str(view.did) : null), found => found)
  const account = did ? await accountOfDid(did, sources) : null
  const other = only(fediverse.map(found => found && hasNameOf(named, found.name, found.handle) ? found : null), ({ uri }) => uri)
  return account && other && !account.uri ? { ...account, other } : account ?? other
}

const keptNamed = new Map<string, { until: number, account: Promise<PageAuthor | null> }>()

/** The same, asked once for everyone and kept for some hours. */
export function namedAccount(named: NamedAccounts, sources: SiteSources = SITE_SOURCES): Promise<PageAuthor | null> {
  if (!named.site && !named.bluesky.length) return Promise.resolve(null)
  let entry = keptNamed.get(named.item)
  if (!entry || Date.now() >= entry.until) {
    const fresh = { until: Date.now() + TTL_MS, account: Promise.resolve<PageAuthor | null>(null) }
    const soon = () => { fresh.until = Date.now() + RETRY_MS; return null }
    fresh.account = readNamedAccount(named, sources).then(account => account ?? soon(), soon)
    keptNamed.delete(named.item)
    if (keptNamed.size >= MAX_KEPT) keptNamed.delete(keptNamed.keys().next().value as string)
    keptNamed.set(named.item, fresh)
    entry = fresh
  }
  return inTime(entry.account, null)
}

/** Every id of an account, on both networks. */
export const accountIds = (account: PageAuthor): string[] =>
  [account.uri, account.did, account.other?.uri, account.other?.did].filter((id): id is string => !!id)

/** Every id of the site's own accounts. */
export const siteIds = ({ did, account }: PageSite): string[] =>
  [did, account.uri, account.did, account.other?.uri, account.other?.did].filter((id): id is string => !!id)

/** Which of these accounts are the site's own, or its people. */
export async function peopleOfSite(site: PageSite, ids: readonly string[], sources: SiteSources = SITE_SOURCES): Promise<Set<string>> {
  const own = new Set(siteIds(site))
  const people = new Set(ids.filter(id => own.has(id)))
  const others = [...new Set(ids)].filter(id => isDid(id) && !own.has(id))
  if (!others.length) return people
  for (const view of await inTime(sources.profiles(others), [])) {
    const verification = isJson(view.verification) ? view.verification : {}
    const verified = !!site.did && (Array.isArray(verification.verifications) ? verification.verifications : [])
      .some(entry => isJson(entry) && entry.issuer === site.did && entry.isValid === true)
    if (verified || str(view.handle).toLowerCase().endsWith(`.${site.host}`)) people.add(str(view.did))
  }
  return people
}
