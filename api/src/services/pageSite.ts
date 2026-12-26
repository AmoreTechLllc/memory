/**
 * The account of the site a page is on, and which people are the site's own, as Bluesky can prove it.
 *
 * A Bluesky handle is a domain its owner controls, so the account whose handle is the page's own domain is the site's:
 * nytimes.com posts as @nytimes.com. Only the exact domain counts (without "www."): on shared hosting, the parent domain
 * belongs to someone else.
 *
 * A person is the site's when their handle is under its domain, or when the site verified them as one of Bluesky's
 * trusted verifiers. Being in one of its starter packs is no proof: those also list people the site only recommends. The
 * packs are offered as what they are.
 */
import { BlueskyAppViewClient } from './BlueskyAppViewClient'
import { isDid, type ProfileSources } from './AccountProfiles'
import { accountOfDid, PAGE_AUTHOR_SOURCES, type PageAuthor } from './pageAuthors'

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
export interface PageSite { host: string, did: string, account: PageAuthor, packs: SitePack[] }

type Json = Record<string, unknown>
export interface SiteSources extends ProfileSources {
  packs(did: string): Promise<Json[]>
  profiles(dids: string[]): Promise<Json[]>
}

const appView = BlueskyAppViewClient.fromEnv()
export const SITE_SOURCES: SiteSources = {
  fetchJson: (url, accept) => PAGE_AUTHOR_SOURCES.fetchJson(url, accept),
  blueskyProfile: actor => PAGE_AUTHOR_SOURCES.blueskyProfile(actor),
  packs: async did => (await appView.getActorCollection('starter-packs', did, { limit: 10 })).items,
  profiles: async dids => await appView.getProfiles(dids) as unknown as Json[],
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

/** Reads the site's account; null when no account proves this domain. Exported for tests. */
export async function readSite(host: string, sources: SiteSources): Promise<PageSite | null> {
  const view = await sources.blueskyProfile(host)
  const did = str(view?.did)
  // The AppView gives a handle only once the domain names the account back.
  if (!view || !isDid(did) || str(view.handle).toLowerCase() !== host || hidden(view)) return null
  const [account, packs] = await Promise.all([accountOfDid(did, sources), sources.packs(did).catch(() => [])])
  if (!account) return null
  return {
    host,
    did,
    account,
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

/** Which of these accounts are the site's own, or its people. */
export async function peopleOfSite(site: PageSite, ids: readonly string[], sources: SiteSources = SITE_SOURCES): Promise<Set<string>> {
  const own = new Set([site.did, site.account.uri].filter((id): id is string => !!id))
  const people = new Set(ids.filter(id => own.has(id)))
  const others = [...new Set(ids)].filter(id => isDid(id) && !own.has(id))
  if (!others.length) return people
  for (const view of await inTime(sources.profiles(others), [])) {
    const verification = isJson(view.verification) ? view.verification : {}
    const verified = (Array.isArray(verification.verifications) ? verification.verifications : [])
      .some(entry => isJson(entry) && entry.issuer === site.did && entry.isValid === true)
    if (verified || str(view.handle).toLowerCase().endsWith(`.${site.host}`)) people.add(str(view.did))
  }
  return people
}
