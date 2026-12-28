/**
 * The links and short facts an account puts on its profile, and whether a link belongs to the account.
 *
 * Read from where they are kept: an ActivityPub actor's `attachment` (Mastodon's PropertyValue, or the Link and Note
 * of FEP-fb2a, which the Pod writes), and Bluesky's `links` (records app.bsky.actor.link), or its older `website`.
 *
 * Verified means checked here, never taken from the account's own server: the page links back to the profile with
 * rel="me", as on Mastodon, or it is the site the account's Bluesky handle is made of, which only its owner can set.
 */
import { decodeHtmlEntities, plainText } from '../utils/plainText'
import { readTextCapped } from '../utils/readJsonBodyCapped'
import { secureFetch } from '../utils/secureFetch'
import { isPublicHttpUrl } from '../utils/urlGuards'

type Json = Record<string, unknown>

export interface ProfileLink {
  title: string
  url: string
  /** The site's icon, when the network gives one (Bluesky does). */
  iconUrl: string | null
  /** A page for giving the person money. */
  support: boolean
}
export interface ProfileFact { label: string, value: string }
export interface ProfileDetails { links: ProfileLink[], facts: ProfileFact[] }

/** Where a page can link back to the account, and the site its Bluesky handle proves. */
export interface ProfileIdentity { pages: string[], domain: string | null }

export interface CheckedLink {
  url: string
  verified: boolean
  /** How it was confirmed. */
  by: 'back-link' | 'handle' | null
  checkedAt: string
}

/** More than any network shows: Mastodon has 4, Bluesky 10. */
export const MAX_LINKS = 12
const MAX_FACTS = 12
const MAX_TITLE = 255
const MAX_PAGE_BYTES = 1024 * 1024
const PAGE_TIMEOUT_MS = 5_000
const CHECKS_AT_ONCE = 4
const VERIFIED_FOR_MS = 24 * 60 * 60_000
/**
 * A link that isn't confirmed is looked at again soon at first: people often save it here before they link back from the
 * other side. Each time it still isn't, the next look is later.
 */
const UNVERIFIED_FOR_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000]
const MAX_CHECKS = 5_000

const SUPPORT_SITES = new Set(['ko-fi.com', 'patreon.com', 'liberapay.com', 'buymeacoffee.com', 'opencollective.com', 'paypal.me'])

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v])
const siteOf = (host: string) => host.toLowerCase().replace(/^www\./, '')

function webUrl(value: unknown): string | null {
  const text = str(value)
  if (!text || text.length > 2048 || !/^https?:\/\//i.test(text) || !isPublicHttpUrl(text)) return null
  const url = new URL(text)
  return url.username || url.password ? null : url.href
}

function isSupport(url: string): boolean {
  const { hostname, pathname } = new URL(url)
  const site = siteOf(hostname)
  return SUPPORT_SITES.has(site) || (site === 'github.com' && /^\/sponsors\/[^/]/.test(pathname))
}

function link(title: string, url: string, iconUrl: string | null = null): ProfileLink {
  return { title: (title || siteOf(new URL(url).hostname)).slice(0, MAX_TITLE), url, iconUrl, support: isSupport(url) }
}

/** The address of a value that is one link and nothing else. A value with more to say stays text. */
function onlyLink(html: string): string | null {
  const anchors = [...html.matchAll(/<a\s([^>]*)>([\s\S]*?)<\/a>/gi)]
  if (anchors.length > 1) return null
  if (!anchors.length) return webUrl(plainText(html, 2_048))
  if (plainText(html.replace(anchors[0][0], ''))) return null
  return webUrl(decodeHtmlEntities(attributesOf(anchors[0][1]).get('href') ?? ''))
}

/**
 * The fields of an ActivityPub actor, in the order the person put them, each once: a server can write a field both ways,
 * as ours does so that Mastodon reads it too.
 */
export function actorDetails(actor: Json): ProfileDetails {
  const details: ProfileDetails = { links: [], facts: [] }
  const add = (title: string, url: string) => {
    if (details.links.length < MAX_LINKS && !details.links.some(known => known.url === url)) details.links.push(link(title, url))
  }
  for (const item of list(actor.attachment)) {
    if (!item || typeof item !== 'object') continue
    const field = item as Json
    const types = list(field.type ?? field['@type']).map(String)
    const title = plainText(str(field.name), MAX_TITLE)
    if (types.includes('Link')) {
      const url = webUrl(field.href ?? field.url)
      if (url) add(title, url)
      continue
    }
    const value = types.some(type => /(^|[:/#])PropertyValue$/.test(type))
      ? str(field.value ?? field['http://schema.org#value'] ?? field['https://schema.org/value'])
      : types.includes('Note') ? str(field.content) : ''
    if (!title || !value) continue
    const url = onlyLink(value)
    if (url) {
      add(title, url)
    } else {
      const text = plainText(value, 500)
      if (text && details.facts.length < MAX_FACTS && !details.facts.some(known => known.label === title && known.value === text)) details.facts.push({ label: title, value: text })
    }
  }
  return details
}

/** The links of a Bluesky profile, as the AppView gives them. */
export function blueskyDetails(view: Json): ProfileDetails {
  const links = list(view.links).flatMap((item) => {
    const entry = item as Json | null
    const url = webUrl(entry?.url)
    return url ? [link(str(entry?.title), url, isPublicHttpUrl(entry?.icon) ? entry!.icon as string : null)] : []
  })
  const website = links.length ? null : webUrl(view.website)
  return { links: website ? [link('', website)] : links.slice(0, MAX_LINKS), facts: [] }
}

/** Someone on both networks has the links of both, each once. */
export function mergeDetails(first: ProfileDetails, second: ProfileDetails): ProfileDetails {
  const seen = new Set(first.links.map(({ url }) => comparable(url)))
  return { links: [...first.links, ...second.links.filter(({ url }) => !seen.has(comparable(url)))].slice(0, MAX_LINKS), facts: first.facts }
}

/**
 * The addresses a page can link back to. An actor names its own page (`url`); one on another host is left out,
 * or an account could claim someone else's page and with it every site that links to it.
 */
export function identityOf(actor: { uri: string, actor: Json } | null, view: Json | null): ProfileIdentity {
  const pages: string[] = []
  if (actor) {
    pages.push(actor.uri)
    const { host } = new URL(actor.uri)
    for (const entry of list(actor.actor.url)) {
      const page = webUrl(typeof entry === 'string' ? entry : (entry as Json | null)?.href)
      if (page && new URL(page).host === host) pages.push(page)
    }
  }
  const did = str(view?.did)
  const handle = str(view?.handle).toLowerCase()
  const named = handle && handle !== 'handle.invalid' ? handle : null
  if (did) pages.push(`https://bsky.app/profile/${did}`)
  if (named) pages.push(`https://bsky.app/profile/${named}`)
  return { pages: [...new Set(pages)], domain: named }
}

/** An address without what doesn't change the page: its fragment and a closing slash. */
function comparable(address: string): string {
  const url = new URL(address)
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}${url.search}`
}

function attributesOf(tag: string): Map<string, string> {
  const found = new Map<string, string>()
  for (const match of tag.matchAll(/([a-z:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi)) {
    const name = match[1].toLowerCase()
    if (!found.has(name)) found.set(name, match[2] ?? match[3] ?? match[4] ?? '')
  }
  return found
}

/** The web addresses a page says are the same person's: its <a> and <link> elements with rel="me". */
export function relMeLinks(html: string, pageUrl: string): string[] {
  const found = new Set<string>()
  // What is in a template isn't a link on the page. The rewriter itself passes over comments, scripts, text areas and
  // attribute values.
  let templates = 0
  new HTMLRewriter()
    .on('template', {
      element(template) {
        templates += 1
        template.onEndTag(() => { templates -= 1 })
      },
    })
    .on('a[rel][href], link[rel][href]', {
      element(link) {
        if (templates || !link.getAttribute('rel')?.toLowerCase().split(/\s+/).includes('me')) return
        try {
          const { href, protocol } = new URL(decodeHtmlEntities(link.getAttribute('href') ?? '').trim(), pageUrl)
          if (/^https?:$/.test(protocol)) found.add(href)
        } catch { /* not an address */ }
      },
    })
    .transform(html)
  return [...found]
}

/** Whether the page has an <a> or <link> with rel="me" to one of these addresses. */
export function linksBack(html: string, pageUrl: string, pages: readonly string[]): boolean {
  const wanted = new Set(pages.map(comparable))
  return relMeLinks(html, pageUrl).some(address => wanted.has(comparable(address)))
}

export type ReadPage = (url: string) => Promise<{ html: string, finalUrl: string } | null>

export const readPage: ReadPage = async (url) => {
  try {
    const { response, finalUrl } = await secureFetch(url, {
      headers: { Accept: 'text/html, application/xhtml+xml' }, timeoutMs: PAGE_TIMEOUT_MS,
      // The time limit above ends with the headers; this one covers the page too.
      signal: AbortSignal.timeout(PAGE_TIMEOUT_MS * 2),
    })
    if (!response.ok || !/html/i.test(response.headers.get('content-type') ?? '')) {
      await response.body?.cancel().catch(() => undefined)
      return null
    }
    const html = await readTextCapped(response, MAX_PAGE_BYTES)
    return html === null ? null : { html, finalUrl }
  } catch {
    return null
  }
}

/** A page over https that didn't forward to another site: one that forwards anywhere must not pass for someone's own. */
async function ownPage(url: string, read: ReadPage): Promise<{ html: string, finalUrl: string } | null> {
  const { protocol, hostname } = new URL(url)
  const page = protocol === 'https:' ? await read(url) : null
  const final = page && new URL(page.finalUrl)
  // Nor may anyone on the way have been able to change it.
  return final && final.protocol === 'https:' && siteOf(final.hostname) === siteOf(hostname) ? page : null
}

/** The profiles someone's own page names as theirs, with rel="me". */
export async function profilesNamedOn(url: string, read: ReadPage = readPage): Promise<string[]> {
  const page = await ownPage(url, read)
  return page ? relMeLinks(page.html, page.finalUrl) : []
}

const checks = new Map<string, { until: number, looks: number, result: Promise<CheckedLink> }>()

async function check(url: string, identity: ProfileIdentity, read: ReadPage): Promise<CheckedLink> {
  const answer = (by: CheckedLink['by']): CheckedLink => ({ url, verified: by !== null, by, checkedAt: new Date().toISOString() })
  const { protocol, hostname } = new URL(url)
  if (protocol !== 'https:') return answer(null)
  if (identity.domain && siteOf(hostname) === identity.domain) return answer('handle')
  if (!identity.pages.length) return answer(null)
  const page = await ownPage(url, read)
  return answer(page && linksBack(page.html, page.finalUrl, identity.pages) ? 'back-link' : null)
}

function checked(url: string, identity: ProfileIdentity, read: ReadPage): Promise<CheckedLink> {
  const key = JSON.stringify([url, identity])
  const known = checks.get(key)
  if (known && known.until > Date.now()) return known.result
  if (checks.size >= MAX_CHECKS) checks.delete(checks.keys().next().value as string)
  // Kept from the start, so people opening the same profile at once share one read of the page.
  const looks = known?.looks ?? 0
  const entry = { until: Date.now() + UNVERIFIED_FOR_MS[Math.min(looks, UNVERIFIED_FOR_MS.length - 1)], looks: looks + 1, result: check(url, identity, read) }
  checks.delete(key)
  checks.set(key, entry)
  void entry.result.then(({ verified }) => { if (verified) Object.assign(entry, { until: Date.now() + VERIFIED_FOR_MS, looks: 0 }) })
  return entry.result
}

export async function verifyLinks(links: readonly ProfileLink[], identity: ProfileIdentity, read: ReadPage = readPage): Promise<CheckedLink[]> {
  const urls = [...new Set(links.map(({ url }) => url))]
  const results: CheckedLink[] = []
  for (let at = 0; at < urls.length; at += CHECKS_AT_ONCE) {
    results.push(...await Promise.all(urls.slice(at, at + CHECKS_AT_ONCE).map(url => checked(url, identity, read))))
  }
  return results
}

export function forgetLinkChecks() {
  checks.clear()
}

export class ProfileLinkInvalid extends Error {}

/** The actor with these links instead of its own; its facts and anything else attached stay as they are. */
export function withLinks(actor: Json, links: ReadonlyArray<{ title: string, url: string }>): Json {
  const attachment = links.map(({ title, url }) => {
    const typed = url.trim()
    const href = webUrl(/^[a-z][a-z0-9+.-]*:/i.test(typed) && !/^[^/]+\.[^/]+:\d/.test(typed) ? typed : `https://${typed}`)
    if (!href || !new URL(href).hostname.includes('.')) throw new ProfileLinkInvalid()
    return { type: 'Link', name: title.trim() || siteOf(new URL(href).hostname), href, rel: ['me'] }
  })
  const others = list(actor.attachment).filter(item => !actorDetails({ attachment: item }).links.length)
  return { ...actor, attachment: [...attachment, ...others] }
}
