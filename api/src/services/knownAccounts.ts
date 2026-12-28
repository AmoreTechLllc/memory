/**
 * Which accounts on the social web belong to someone or something Wikidata describes, looked at from both sides: the
 * account of someone in the news, and who a verified account is.
 *
 * Every account is someone, known by its own id. Only for a few do independent sources agree on who: those get the
 * Wikidata item beside that id. One sign is never enough, since anyone can edit Wikidata, take a famous name or link to a
 * well known site or to someone else's LinkedIn page:
 *  - an account Wikidata lists also has to be verified on Bluesky, or link to the person's own site or work pages or to
 *    an organisation they belong to;
 *  - one it doesn't list has to be verified on Bluesky and share such a fact with Wikidata or Wikipedia besides the
 *    name, or prove control: its handle is the person's own domain or under their employer's, or their own site links
 *    back to the profile;
 *  - a fediverse account, Paper's among them, can also be one that the person's confirmed Bluesky account and it both
 *    link to, or that the person's own site names with rel="me" while its profile links to that site, as Mastodon checks
 *    links.
 * It always has to have the whole name, and to be the only one that fits. What a pinned post links to counts like a
 * link on the profile.
 *
 * Accounts nobody verified are never looked up, so neither Wikidata nor Wikipedia hears of the people who just use Paper.
 */
import { and, eq, gt, inArray, isNull, lt, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { entities, entityAccounts } from '../db/atBridgeSchema'
import { isViablePodProvider } from '../types/enums'
import { isPublicHttpUrl } from '../utils/urlGuards'
import { ACTOR_ACCEPT, FEDI_HANDLE, isDid, publicProfile } from './AccountProfiles'
import { resolvePds } from './AtprotoRepoReader'
import {
  articlesNow, asOverview, calledNow, describeNow, type Entity, type EntityOverview, peopleWithoutAccounts, timesInNews,
} from './entities'
import { accountOfDid, fediverseAccount, type PageAuthor } from './pageAuthors'
import {
  accountIds, actorAddresses, blueskyAddresses, candidates, hidden, htmlAddresses, inTime, isJson, type Json, only, readSite, SITE_SOURCES, siteHost, type SiteSources, str,
} from './pageSite'
import { identityOf, type ProfileIdentity, profilesNamedOn, verifyLinks } from './profileLinks'
import { frontPageHost } from './siteAccounts'
import { mayAskWikidata } from './wikidata'

/** What Wikidata and Wikipedia give for someone: names, website, ties, and the accounts to look at. */
export interface NamedAccounts {
  item: string
  site: string | null
  bluesky: string[]
  mastodon: string[]
  kind?: string | null
  names?: Record<string, string>
  articles?: Record<string, string>
  intros?: Record<string, string>
  profiles?: string[]
  tieSites?: string[]
  tieNames?: string[]
}

/** Why an account is taken for someone's: what each source says. */
export type Signal = 'verified' | 'listed' | 'domain' | 'back-link' | 'website' | 'profile' | 'organization' | 'article' | 'description' | 'account'
export interface Known { account: PageAuthor, signals: Signal[] }
/** What takes more reading than the profile itself. */
export interface Closer {
  /** Addresses in the pinned posts. */
  pinned?: string[]
  /** Their own site, as Wikidata has it, links back to the profile. */
  linkedBack?: boolean
  /** The handle is on a domain that an organisation of theirs keeps for its own people. */
  onTheirDomain?: boolean
}

/** Bluesky's trusted verifiers, or Bluesky itself, checked who this is. */
export const isVerified = (view: Json): boolean => {
  const verification = isJson(view.verification) ? view.verification : {}
  return verification.verifiedStatus === 'valid' || verification.trustedVerifierStatus === 'valid'
}

const wordsOf = (text: string): string[] => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)

/** Whether an account has someone's whole name, in any language, as its name or in its handle. */
function hasNameOf({ names }: NamedAccounts, name: string, handle: string): boolean {
  const shown = new Set(wordsOf(name))
  const joined = wordsOf(handle).join('')
  return Object.values(names ?? {}).map(wordsOf).some(words => words.length > 0
    && (words.every(word => shown.has(word)) || (words.length > 1 && joined.includes(words.join('')))))
}
/**
 * The website Wikidata gives for someone can be their employer's, and the account it lists can be someone else's. An
 * organisation often has another name on its account, and its own site or a verifier speaks for it.
 */
const mayBe = (named: NamedAccounts, name: string, handle: string) => named.kind !== 'person' || hasNameOf(named, name, handle)

/** Said about so many people that sharing it is no sign. */
const COMMON = new Set('united states america american kingdom british national international university professor world english party member'.split(' '))
const SHARED_WORDS = 3
const capitalised = (text: string) => new Set((text.match(/\p{Lu}[\p{L}\p{M}]{3,}/gu) ?? []).flatMap(wordsOf).filter(word => !COMMON.has(word)))

/** Whether a profile names the same things as the first paragraph about someone, such as the institute they founded. */
function sharesFacts({ names, intros }: NamedAccounts, bio: string): boolean {
  const own = new Set(Object.values(names ?? {}).flatMap(wordsOf))
  const said = capitalised(bio)
  return Object.values(intros ?? {}).some(intro => [...capitalised(intro)].filter(word => said.has(word) && !own.has(word)).length >= SHARED_WORDS)
}

/** The organisations someone belongs to, by the domains only they can speak for. */
const tieHosts = ({ tieSites }: NamedAccounts) => (tieSites ?? []).flatMap(site => (siteHost(site) && frontPageHost(site)) || [])

/** Parts of a query that only say where a visitor came from. */
const TRACKING = /^(?:utm_\w+|fbclid|gclid|igsh|igshid|mc_[ce]id|ref|ref_src|trk)$/i
const queryOf = (host: string, query: URLSearchParams): string => {
  if (host === 'linkedin.com' || host === 'github.com') return ''
  const kept = [...query].filter(([name]) => (host === 'scholar.google.com' ? name === 'user' : !TRACKING.test(name)))
  return kept.length ? `?${kept.map(([name, value]) => `${name}=${value}`).sort().join('&')}` : ''
}

/**
 * One page has one spelling here: without www, the country of a LinkedIn address, a closing slash or a tracking query.
 * A mail address, which has a user before the host, is no page.
 */
function pageKey(address: string): string | null {
  try {
    const url = new URL(address)
    if (url.username) return null
    const host = url.hostname.toLowerCase().replace(/^www\./, '').replace(/^[a-z]{2,3}\.(?=linkedin\.com$)/, '')
    const path = decodeURI(url.pathname).replace(/\/+$/, '')
    return `${host}${host === 'linkedin.com' || host === 'github.com' ? path.toLowerCase() : path}${queryOf(host, url.searchParams)}`
  } catch {
    return null
  }
}

/** Which of someone's own pages these addresses have: their website, or where they show their work. */
function pagesAmong(named: NamedAccounts, addresses: readonly string[]): Signal[] {
  const keys = new Set(addresses.map(pageKey))
  const has = (page: string) => { const key = pageKey(page); return key !== null && keys.has(key) }
  const { site } = named
  // A shared host's front page is nobody's own.
  const own = !!site && (frontPageHost(site) ? siteHost(site) !== null : true) && has(site)
  return [...own ? ['website' as const] : [], ...(named.profiles ?? []).some(page => has(`https://${page}`)) ? ['profile' as const] : []]
}

/** Whether a text has this address, and not only the start of a longer one. */
function hasAddress(text: string, address: string): boolean {
  for (let at = text.indexOf(address); at >= 0; at = text.indexOf(address, at + 1)) {
    if (/^[.,;:!?)\]}"'»]*(?:\s|$)/.test(text.slice(at + address.length))) return true
  }
  return false
}

function namesOrganization(named: NamedAccounts, view: Json, addresses: readonly string[]): boolean {
  const bio = str(view.description)
  const said = ` ${wordsOf(bio).join(' ')} `
  return tieHosts(named).some(host => addresses.some(address => frontPageHost(address) === host) || bio.toLowerCase().split(/[\s(),;|]+/).includes(`@${host}`))
    || (named.tieNames ?? []).map(wordsOf).some(words => words.length > 1 && said.includes(` ${words.join(' ')} `))
}

/** What says that a Bluesky account is this one's; empty when that isn't enough. Exported for tests. */
export function signalsOf(named: NamedAccounts, view: Json, { pinned = [], linkedBack, onTheirDomain }: Closer = {}): Signal[] {
  const did = str(view.did)
  const handle = str(view.handle).toLowerCase()
  if (!isDid(did) || hidden(view)) return []
  const host = named.site && siteHost(named.site) ? frontPageHost(named.site) : null
  const listed = named.bluesky.some(entry => entry === did || entry.toLowerCase() === handle)
  const bio = str(view.description)
  const addresses = [...blueskyAddresses(view), ...pinned]
  const signals: Signal[] = [
    ...isVerified(view) ? ['verified' as const] : [],
    ...listed ? ['listed' as const] : [],
    ...(host && handle === host) || onTheirDomain ? ['domain' as const] : [],
    ...linkedBack ? ['back-link' as const] : [],
    ...pagesAmong(named, addresses),
    ...namesOrganization(named, view, addresses) ? ['organization' as const] : [],
    ...Object.values(named.articles ?? {}).some(address => hasAddress(bio, address) || addresses.includes(address)) ? ['article' as const] : [],
    ...named.kind === 'person' && sharesFacts(named, bio) ? ['description' as const] : [],
  ]
  const has = (...some: Signal[]) => some.some(signal => signals.includes(signal))
  const enough = listed
    ? mayBe(named, str(view.displayName), handle) && has('verified', 'domain', 'back-link', 'website', 'profile', 'organization')
    : hasNameOf(named, str(view.displayName), handle)
      && (has('domain', 'back-link') || (has('verified') && has('website', 'profile', 'organization', 'article', 'description')))
  return enough ? signals : []
}

/** Domains under which anyone can get a handle. Others are asked, but these also have handles whose accounts moved away. */
const HANDLE_GIVERS = new Set(['bsky.social', 'blacksky.app', 'brid.gy', 'eurosky.social', 'northsky.social'])
const JSON_ACCEPT = 'application/json'

/** Whether a handle is under the domain of an organisation of theirs, and that domain isn't one that gives them to anyone. */
async function onOwnDomain(named: NamedAccounts, view: Json, sources: SiteSources): Promise<boolean> {
  const handle = str(view.handle).toLowerCase()
  const host = named.kind === 'person' ? tieHosts(named).find(entry => handle.endsWith(`.${entry}`)) : undefined
  if (!host || [...HANDLE_GIVERS].some(giver => host === giver || host.endsWith(`.${giver}`))) return false
  const fetchJson = (url: string) => sources.fetchJson(url, JSON_ACCEPT)
  const server = await resolvePds(str(view.did), fetchJson, async () => null).catch(() => null)
  const domainsOf = async (origin: string) => {
    const domains = (await fetchJson(`${origin}/xrpc/com.atproto.server.describeServer`).catch(() => null))?.availableUserDomains
    return Array.isArray(domains) ? domains.map(domain => str(domain).toLowerCase().replace(/^\./, '')) : null
  }
  const [theirs, hosts] = await Promise.all([server ? domainsOf(server) : null, domainsOf(`https://${host}`)])
  // Their own server has to say so; most organisations' websites are no such server and don't answer.
  return !!theirs && ![...theirs, ...hosts ?? []].some(domain => domain && (handle.endsWith(`.${domain}`)))
}

/** The addresses a Bluesky post links to. */
export function postAddresses(record: Json): string[] {
  const facets = (Array.isArray(record.facets) ? record.facets : []).flatMap(facet => (isJson(facet) && Array.isArray(facet.features) ? facet.features : []))
  const embed = isJson(record.embed) ? record.embed : {}
  const external = [embed, isJson(embed.media) ? embed.media : {}].map(entry => (isJson(entry.external) ? entry.external.uri : null))
  return [...facets.map(feature => (isJson(feature) ? feature.uri : null)), ...external].map(str).filter(address => /^https?:\/\//i.test(address))
}

async function linksBackTo(named: NamedAccounts, identity: ProfileIdentity, { readPage }: SiteSources): Promise<boolean> {
  if (!named.site || !readPage || !isPublicHttpUrl(named.site)) return false
  // The domain in a handle speaks for its front page only, so here the page itself has to link back.
  const [checked] = await verifyLinks([{ title: '', url: new URL(named.site).href, iconUrl: null, support: false }], { ...identity, domain: null }, readPage)
  return checked?.verified === true
}

/** The signs for a Bluesky account; looks further than its profile only when the name fits and the profile isn't enough. */
async function examine(named: NamedAccounts, view: Json, sources: SiteSources): Promise<Signal[]> {
  const signals = signalsOf(named, view)
  if (signals.length || hidden(view) || !isDid(str(view.did)) || !mayBe(named, str(view.displayName), str(view.handle).toLowerCase())) return signals
  const pin = isJson(view.pinnedPost) ? str(view.pinnedPost.uri) : ''
  const [record, linkedBack, onTheirDomain] = await Promise.all([
    pin.startsWith(`at://${str(view.did)}/`) && sources.post ? sources.post(pin).catch(() => null) : null,
    linksBackTo(named, identityOf(null, view), sources).catch(() => false),
    onOwnDomain(named, view, sources).catch(() => false),
  ])
  return signalsOf(named, view, { pinned: record ? postAddresses(record) : [], linkedBack, onTheirDomain })
}

const MAX_PINNED = 5
/** The addresses in an actor's pinned posts, for those written by them and given in the list itself. */
async function pinnedAddresses(actor: Json, sources: SiteSources): Promise<string[]> {
  const uri = str(actor.id)
  const address = str(actor.featured)
  if (!isPublicHttpUrl(address) || new URL(address).host !== new URL(uri).host) return []
  const collection = await sources.fetchJson(address, ACTOR_ACCEPT).catch(() => null)
  const items = collection?.orderedItems ?? collection?.items
  return (Array.isArray(items) ? items : []).slice(0, MAX_PINNED).flatMap(post => (isJson(post) && post.attributedTo === uri ? htmlAddresses(post.content) : []))
}

/** The fediverse handle a profile's address stands for: https://social.example/@mira, /users/mira, or /mira on a Pod of ours. */
function handleAt(address: string): string[] {
  try {
    const { host, origin, pathname } = new URL(address)
    const user = (/^\/(?:@|users\/)([\w.~-]+)\/?$/.exec(pathname) ?? (isViablePodProvider(origin) ? /^\/([\w.+-]+)\/?$/.exec(pathname) : null))?.[1]
    return user ? [`${user}@${host}`] : []
  } catch { return [] }
}

const MAX_NAMED = 5
/** The accounts someone's own site names as theirs with rel="me"; each still has to be confirmed. */
async function namedOnSite({ site }: NamedAccounts, { readPage }: SiteSources): Promise<{ bluesky: string[], fediverse: string[] }> {
  if (!site || !readPage || !isPublicHttpUrl(site)) return { bluesky: [], fediverse: [] }
  const addresses = await profilesNamedOn(new URL(site).href, readPage).catch(() => [])
  const bluesky = addresses.flatMap(address => /^https:\/\/bsky\.app\/profile\/([\w.:-]+)\/?$/.exec(address)?.[1] ?? [])
  const fediverse = addresses.flatMap(handleAt).map(handle => handle.toLowerCase()).filter(handle => FEDI_HANDLE.test(handle))
  return { bluesky: [...new Set(bluesky)].slice(0, MAX_NAMED), fediverse: [...new Set(fediverse)].slice(0, MAX_NAMED) }
}

/** Handles of fediverse accounts named on a Bluesky profile: @mira@social.example, or https://social.example/@mira. */
function fediverseHandles(view: Json): string[] {
  const written = str(view.description).match(/@?[\w.~-]+@[\w.-]+\.[a-z]{2,}/gi) ?? []
  const linked = blueskyAddresses(view).flatMap(handleAt)
  return [...new Set([...linked, ...written].map(handle => handle.replace(/^@/, '')))].filter(handle => FEDI_HANDLE.test(handle)).slice(0, 3)
}

/** Someone's fediverse account, and why. `view` is their confirmed Bluesky account, when they have one. */
async function fediverseOf(named: NamedAccounts, view: Json | null, onSite: readonly string[], sources: SiteSources): Promise<Known | null> {
  const listed = new Set(candidates(named.mastodon).map(handle => handle.replace(/^@/, '').toLowerCase()))
  const linked = view ? fediverseHandles(view) : []
  const handles = [...new Set([...listed, ...linked.map(handle => handle.toLowerCase()), ...onSite])]
  const hosts = tieHosts(named)
  const found = await Promise.all(handles.map(async (handle): Promise<Known | null> => {
    let actor: Json = {}
    const account = await fediverseAccount(handle, read => { actor = read; return true }, sources).catch(() => null)
    const isListed = listed.has(handle)
    // An organisation's site also names its people, so one only found there or on Bluesky needs the name whoever it is.
    if (!account?.uri || !(isListed ? mayBe : hasNameOf)(named, account.name, account.handle)) return null
    const identity = view ? identityOf(null, view) : null
    const bluesky = new Set((identity?.pages ?? []).map(pageKey))
    const signsIn = (addresses: string[]): Signal[] => {
      const organization = named.kind === 'person' && hosts.some(host => addresses.some(address => frontPageHost(address) === host))
      const ofBluesky = addresses.some(address => bluesky.has(pageKey(address)) || (identity?.domain && frontPageHost(address) === identity.domain))
      return [...pagesAmong(named, addresses), ...organization ? ['organization' as const] : [], ...ofBluesky ? ['account' as const] : []]
    }
    const signs = signsIn(actorAddresses(actor))
    // Their confirmed account names it, and so does Wikidata.
    if (isListed && !signs.includes('account') && linked.some(name => name.toLowerCase() === handle)) signs.push('account')
    if (!signs.length && isListed) signs.push(...signsIn(await pinnedAddresses(actor, sources)))
    if ((!signs.length || onSite.includes(handle)) && await linksBackTo(named, identityOf({ uri: account.uri, actor }, null), sources).catch(() => false)) signs.push('back-link')
    // Not listed by Wikidata: only when it and their confirmed account, or it and their own site, link to each other.
    const mutual = signs.includes('account') || (signs.includes('back-link') && signs.includes('website'))
    return (isListed ? signs.length > 0 : mutual) ? { account, signals: [...isListed ? ['listed' as const] : [], ...signs] } : null
  }))
  return only(found, ({ account }) => account.uri)
}

const isJapanese = (name: string) => /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(name)
/** The name to search accounts by: one word finds too many people. */
const searchName = ({ kind, names }: NamedAccounts): string | null => {
  const name = names?.mul ?? names?.en ?? Object.values(names ?? {})[0] ?? ''
  return (kind === 'person' && (name.includes(' ') || isJapanese(name))) || (kind === 'organization' && name) ? name : null
}

const MAX_NAMESAKES = 5

/** The confirmed account of someone or something, and why; null when there is none, or more than one. Exported for tests. */
export async function readKnown(named: NamedAccounts, sources: SiteSources): Promise<Known | null> {
  const host = named.site && frontPageHost(named.site)
  const own = host && siteHost(named.site!) ? await readSite(host, sources).catch(() => null) : null
  // A show or an event often has its broadcaster's website, so only an organisation may be called something else there.
  if (own && (!named.kind || named.kind === 'organization' || hasNameOf(named, own.account.name, own.account.handle))) return { account: own.account, signals: ['website'] }
  const confirmed = async (views: (Json | null)[]) => only(
    await Promise.all(views.map(async view => { const signals = view ? await examine(named, view, sources) : []; return view && signals.length ? { view, signals } : null })),
    ({ view }) => str(view.did))
  const profiles = (actors: string[]) => Promise.all(actors.map(actor => sources.blueskyProfile(actor).catch(() => null)))
  const byName = async (name: string) => {
    const fitting = (await sources.search!(name).catch(() => [])).filter(view => isDid(str(view.did)) && hasNameOf(named, str(view.displayName), str(view.handle)))
    // What a search gives has no links and no pinned post.
    return profiles(fitting.sort((x, y) => Number(isVerified(y)) - Number(isVerified(x))).slice(0, MAX_NAMESAKES).map(view => str(view.did)))
  }
  const name = searchName(named)
  const onSite = await namedOnSite(named, sources)
  const found = await confirmed(await profiles([...new Set([...candidates(named.bluesky), ...onSite.bluesky])])) ?? (name && sources.search ? await confirmed(await byName(name)) : null)
  const [account, fediverse] = await Promise.all([
    found && accountOfDid(str(found.view.did), sources),
    fediverseOf(named, found?.view ?? null, onSite.fediverse, sources),
  ])
  if (account) return { account: fediverse && !account.uri ? { ...account, other: fediverse.account } : account, signals: found!.signals }
  return fediverse
}

// ---- Kept

const FOUND_DAYS = 30
const CHECK_AGAIN_MS = 24 * 60 * 60_000
const NONE_DAYS = 7
const recent = (days: number) => sql`now() - make_interval(days => ${days})`

/** `unsure`: something didn't answer, so finding nobody only counts for a day. Exported for tests. */
export async function keep(item: string | null, accounts: readonly string[], signals: readonly Signal[], unsure = false): Promise<void> {
  if (!accounts.length) return
  const readAt = !item && unsure ? recent(NONE_DAYS - 1) : sql`now()`
  await db.insert(entityAccounts).values(accounts.map(account => ({ account, item, signals: [...signals], readAt })))
    .onConflictDoUpdate({
      target: entityAccounts.account, set: { item: sql`excluded.item`, signals: sql`excluded.signals`, readAt: sql`excluded.read_at` },
      // Finding nobody from the account's side doesn't undo what was found from the other.
      ...item ? {} : { setWhere: isNull(entityAccounts.item) },
    })
}

/** The same sources, noting whether one of them didn't answer: they give null for that as well as for nothing there. */
function watched(sources: SiteSources): { sources: SiteSources, unsure: () => boolean } {
  let silent = false
  const watch = <A extends unknown[], T>(read: (...given: A) => Promise<T | null>) => async (...given: A): Promise<T | null> => {
    try {
      const answer = await read(...given)
      silent ||= answer === null
      return answer
    } catch (error) {
      silent = true
      throw error
    }
  }
  const { fetchJson, blueskyProfile, post, readPage } = sources
  return {
    sources: { ...sources, fetchJson: watch(fetchJson), blueskyProfile: watch(blueskyProfile), ...post && { post: watch(post) }, ...readPage && { readPage: watch(readPage) } },
    unsure: () => silent,
  }
}

/** Forgets accounts kept as this one's that no longer pass, such as one whose verification was withdrawn. Exported for tests. */
export async function forgetFormer(named: NamedAccounts, current: readonly string[], sources: SiteSources): Promise<void> {
  const rows = await db.select({ account: entityAccounts.account }).from(entityAccounts).where(eq(entityAccounts.item, named.item))
  const former = rows.map(({ account }) => account).filter(account => !current.includes(account))
  if (!former.length) return
  let stands = current.length > 0
  const gone: string[] = []
  for (const did of former.filter(isDid)) {
    const { sources: asked, unsure } = watched(sources)
    const view = await asked.blueskyProfile(did).catch(() => null)
    if (view && (hidden(view) || (!(await examine(named, view, asked)).length && !unsure()))) gone.push(did)
    else stands = true
  }
  // Its fediverse side was found with the Bluesky account, and goes with it.
  if (gone.length || current.length) gone.push(...former.filter(account => !isDid(account) && (current.length > 0 || !stands)))
  if (gone.length) await db.delete(entityAccounts).where(and(eq(entityAccounts.item, named.item), inArray(entityAccounts.account, gone)))
}

const TTL_MS = 6 * 60 * 60 * 1000
const RETRY_MS = 30 * 60 * 1000
const MAX_KEPT = 5_000
const keptNamed = new Map<string, { until: number, account: Promise<PageAuthor | null> }>()

/** The account of someone or something Wikidata describes, asked once for everyone and kept for some hours; undefined while it is still being looked for. */
export function namedAccount(named: NamedAccounts, sources: SiteSources = SITE_SOURCES, patience?: number): Promise<PageAuthor | null | undefined> {
  if (!named.site && !named.bluesky.length && !named.mastodon.length && !searchName(named)) return Promise.resolve(null)
  let entry = keptNamed.get(named.item)
  if (!entry || Date.now() >= entry.until) {
    const fresh = { until: Date.now() + TTL_MS, account: Promise.resolve<PageAuthor | null>(null) }
    const soon = () => { fresh.until = Date.now() + RETRY_MS; return null }
    fresh.account = readKnown(named, sources).then(known => {
      const ids = known ? accountIds(known.account) : []
      void keep(named.item, ids, known?.signals ?? []).then(() => forgetFormer(named, ids, sources))
        .catch(error => console.warn('[known accounts] not kept:', error instanceof Error ? error.message : error))
      return known ? known.account : soon()
    }, soon)
    keptNamed.delete(named.item)
    if (keptNamed.size >= MAX_KEPT) keptNamed.delete(keptNamed.keys().next().value as string)
    keptNamed.set(named.item, fresh)
    entry = fresh
  }
  return inTime<PageAuthor | null | undefined>(entry.account, undefined, patience)
}

const PEOPLE_AT_ONCE = 20
const NEWS_EVERY_MS = 10 * 60_000
/** Someone without an account to find is left for a day, so that the less known get their turn. */
const LOOK_AGAIN_MS = 24 * 60 * 60_000
const lookedFor = new Map<string, number>()
let newsNotBefore = 0

/** Looks for the accounts of those lately in the news, behind the readers. It only asks Bluesky and their own servers. */
export function lookForAccountsBehind(): void {
  if (Date.now() < newsNotBefore) return
  newsNotBefore = Date.now() + NEWS_EVERY_MS
  void (async () => {
    for (const [item, at] of lookedFor) if (Date.now() - at >= LOOK_AGAIN_MS) lookedFor.delete(item)
    const people = await peopleWithoutAccounts(item => lookedFor.has(item) || (keptNamed.get(item)?.until ?? 0) > Date.now(), PEOPLE_AT_ONCE)
    for (const entity of people) {
      lookedFor.set(entity.item, Date.now())
      await namedAccount(entity)
    }
    await db.delete(entityAccounts).where(lt(entityAccounts.readAt, recent(FOUND_DAYS)))
  })().catch(error => console.warn('[known accounts] could not look:', error instanceof Error ? error.message : error))
}

// ---- Who an account is

/** A shown name without what people put around it: "Dr. Mira Solé, PhD ✨ (she/her)". Exported for tests. */
export function plainName(shown: string): string {
  return shown.replace(/[([{（【].*?[)\]}）】]/gu, ' ').replace(/:[a-z0-9_]+:/gi, ' ').replace(/^[^\p{L}\p{N}]+/u, '').replace(/[^\p{L}\p{M}\p{N}\s.'’&-]+.*$/u, ' ')
    .replace(/^\s*(?:dr|prof|rep|sen|gov|mr|mrs|ms|sir)\.?\s+/i, ' ').replace(/\s+/g, ' ').trim().slice(0, 100)
}

interface WhoSources { called(name: string): Promise<string[]>, find(name: string): Promise<string[]>, describe(items: string[]): Promise<Entity[]> }
const WHO_SOURCES: WhoSources = { called: calledNow, find: articlesNow, describe: describeNow }

/** Who a verified account is, by what is called so on Wikidata, else by the articles that say the name. Exported for tests. */
export async function whoIs(view: Json, sources: WhoSources = WHO_SOURCES, site: SiteSources = SITE_SOURCES): Promise<{ item: string, signals: Signal[] } | null> {
  const name = plainName(str(view.displayName))
  if (!isVerified(view) || hidden(view) || [...name].length < 2) return null
  const among = async (items: string[]) => {
    if (!items.length) return null
    const beings = (await sources.describe(items)).filter(({ kind }) => kind === 'person' || kind === 'organization')
    const fitting = await Promise.all(beings.map(async entity => ({ item: entity.item, signals: await examine(entity, view, site) })))
    return only(fitting.map(found => (found.signals.length ? found : null)), ({ item }) => item)
  }
  return await among(await sources.called(name)) ?? await among(await sources.find(name))
}

const MAX_LOOKING = 50
const MAX_AHEAD = 10
/** Not asked again for a while: after a refusal, after something else went wrong, and for an account nobody verified. */
const REFUSED_MS = 30 * 60_000
const FAILED_MS = 2 * 60_000
const UNVERIFIED_MS = 60 * 60_000
const looking = new Map<string, Promise<void>>()
const unverified = new Map<string, number>()
let restUntil = 0

const mayLook = () => mayAskWikidata() && Date.now() >= restUntil

async function findOut(did: string, given?: Json): Promise<void> {
  const view = given ?? await SITE_SOURCES.blueskyProfile(did)
  if (!view) return
  if (!isVerified(view)) {
    if (unverified.size >= MAX_KEPT) unverified.delete(unverified.keys().next().value as string)
    unverified.set(did, Date.now() + UNVERIFIED_MS)
    return
  }
  const started = Date.now()
  const { sources, unsure } = watched(SITE_SOURCES)
  // Someone in the news may have been found from the other side meanwhile, with their account on both networks.
  const [known, account] = await Promise.all([whoIs(view, WHO_SOURCES, sources), accountOfDid(did, SITE_SOURCES)])
  await keep(known?.item ?? null, accountIds(account ?? { did, uri: null } as PageAuthor), known?.signals ?? [], unsure())
  console.info('[known accounts] looked up', { found: known !== null, tookMs: Date.now() - started })
}

/** Finds out who a verified account is and keeps it; asked for the same one again meanwhile, it is the same work. */
function lookUpAccount(did: string, view?: Json): Promise<void> {
  const running = looking.get(did)
  if (running) return running
  if (!mayLook() || looking.size >= MAX_LOOKING || (unverified.get(did) ?? 0) > Date.now()) return Promise.resolve()
  const work = findOut(did, view).catch(error => {
    const reason = error instanceof Error ? error.message : String(error)
    restUntil = Date.now() + (/answered (?:403|429)/.test(reason) ? REFUSED_MS : FAILED_MS)
    console.warn('[known accounts] could not ask who someone is:', reason)
  }).finally(() => { looking.delete(did) })
  looking.set(did, work)
  return work
}

const rowsOf = (ids: readonly string[]) => db.select().from(entityAccounts).where(and(inArray(entityAccounts.account, [...ids]), gt(entityAccounts.readAt, recent(FOUND_DAYS))))
/** Whether this says who it is, or that nobody was found not long ago. */
const stillCounts = ({ item, readAt }: typeof entityAccounts.$inferSelect) => item !== null || readAt.getTime() > Date.now() - NONE_DAYS * 86_400_000

let ahead: Promise<void> = Promise.resolve()
let aheadCount = 0
/**
 * Finds out who the verified ones of these accounts are before anyone opens them, one after the other. `dids` are what a
 * search found first, and Wikidata only hears the names of those Bluesky's verifiers checked. Never throws.
 */
export function lookAhead(dids: readonly string[]): void {
  const open = [...new Set(dids)].filter(did => isDid(did) && !looking.has(did) && !((unverified.get(did) ?? 0) > Date.now()))
  if (!open.length || !mayLook() || aheadCount >= MAX_AHEAD) return
  aheadCount += 1
  ahead = ahead.then(async () => {
    const known = new Set((await rowsOf(open)).filter(stillCounts).map(({ account }) => account))
    const unknown = open.filter(did => !known.has(did))
    if (!unknown.length) return
    for (const view of await SITE_SOURCES.profiles(unknown)) if (isDid(str(view.did))) await lookUpAccount(str(view.did), view)
  }).catch(error => console.warn('[known accounts] could not look ahead:', error instanceof Error ? error.message : error))
    .finally(() => { aheadCount -= 1 })
}

export interface KnownAs extends EntityOverview {
  /** Pages of the last days that named them. */
  stories: number
  signals: string[]
}

/** `pending`: it is still being looked up, so asking again soon gives the answer. */
export interface KnownAnswer { known: KnownAs | null, pending: boolean }

/** How long the first one to open an account's profile waits for who it is; the profile itself doesn't wait. */
const FIRST_LOOK_MS = 8_000

/** Who an account is; a verified one nobody asked about yet is looked up first. */
export async function knownAs(id: string, languages: readonly string[]): Promise<KnownAnswer> {
  const { uri, did } = await publicProfile(id)
  return knownOf(uri, did, languages)
}

/** The same, for an account's ids on both networks. Exported for tests. */
export async function knownOf(uri: string | null, did: string | null, languages: readonly string[], lookUp = lookUpAccount, patience = FIRST_LOOK_MS): Promise<KnownAnswer> {
  const ids = [uri, did].filter((entry): entry is string => !!entry)
  let rows = await rowsOf(ids)
  let pending = false
  if (did && !rows.some(stillCounts)) {
    pending = !await inTime(lookUp(did).then(() => true), false, patience)
    if (!pending) rows = await rowsOf(ids)
  }
  const row = rows.find(({ item }) => item)
  if (!row?.item) return { known: null, pending }
  const [entity, stories] = await Promise.all([describeKept(row.item), timesInNews(row.item)])
  // Looked at again behind the reader from time to time, as a check can be withdrawn.
  if (entity && row.readAt.getTime() < Date.now() - CHECK_AGAIN_MS) void namedAccount(entity)
  return { known: entity && { ...asOverview(entity, languages), stories, signals: row.signals }, pending: false }
}

/** Never asks Wikidata: a reader is waiting. */
async function describeKept(item: string): Promise<Entity | null> {
  const [entity] = await db.select().from(entities).where(eq(entities.item, item)).limit(1)
  return entity?.kind ? entity as Entity : null
}
