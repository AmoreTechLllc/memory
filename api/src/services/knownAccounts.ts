/**
 * Which accounts on the social web belong to someone or something Wikidata describes, looked at from both sides: the
 * account of someone in the news, and who a verified account is.
 *
 * Every account is someone, known by its own id. Only for a few do independent sources agree on who: those get the
 * Wikidata item beside that id. One sign is never enough, since anyone can edit Wikidata, take a famous name or link to a
 * well known site:
 *  - an account Wikidata lists also has to be verified on Bluesky, or link to the person's own site or that of an
 *    organisation they belong to;
 *  - one it doesn't list has to be verified on Bluesky and share a fact with Wikidata or Wikipedia besides the name.
 * It always has to have the whole name, and to be the only one that fits.
 *
 * Accounts nobody verified are never looked up, so neither Wikidata nor Wikipedia hears of the people who just use Paper.
 */
import { and, eq, gt, inArray, isNull, lt, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { entities, entityAccounts } from '../db/atBridgeSchema'
import { isDid, publicProfile } from './AccountProfiles'
import {
  asOverview, called, describe, type Entity, type EntityOverview, inTurn, peopleWithoutAccounts, readIntrosOf, timesInNews,
} from './entities'
import { accountOfDid, fediverseAccount, type PageAuthor } from './pageAuthors'
import {
  accountIds, actorLinksTo, blueskyLinksTo, candidates, hidden, inTime, isJson, type Json, only, readSite, SITE_SOURCES, siteHost, type SiteSources, str,
} from './pageSite'
import { frontPageHost } from './siteAccounts'
import { mayAskWikidata } from './wikidata'
import { findArticles } from './wikipediaNames'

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
  tieSites?: string[]
  tieNames?: string[]
}

/** Why an account is taken for someone's: what each source says. */
export type Signal = 'verified' | 'listed' | 'website' | 'organization' | 'article' | 'description'
export interface Known { account: PageAuthor, signals: Signal[] }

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

function namesOrganization(named: NamedAccounts, view: Json): boolean {
  const handle = str(view.handle).toLowerCase()
  const bio = str(view.description)
  const said = ` ${wordsOf(bio).join(' ')} `
  return tieHosts(named).some(host => blueskyLinksTo(host, view) || handle.endsWith(`.${host}`) || bio.toLowerCase().split(/[\s(),;|]+/).includes(`@${host}`))
    || (named.tieNames ?? []).map(wordsOf).some(words => words.length > 1 && said.includes(` ${words.join(' ')} `))
}

/** What says that a Bluesky account is this one's; empty when that isn't enough. Exported for tests. */
export function signalsOf(named: NamedAccounts, view: Json): Signal[] {
  const did = str(view.did)
  const handle = str(view.handle).toLowerCase()
  if (!isDid(did) || hidden(view)) return []
  const host = named.site && siteHost(named.site) ? frontPageHost(named.site) : null
  const listed = named.bluesky.some(entry => entry === did || entry.toLowerCase() === handle)
  const bio = str(view.description)
  const signals: Signal[] = [
    ...isVerified(view) ? ['verified' as const] : [],
    ...listed ? ['listed' as const] : [],
    ...host && (handle === host || blueskyLinksTo(host, view)) ? ['website' as const] : [],
    ...namesOrganization(named, view) ? ['organization' as const] : [],
    ...Object.values(named.articles ?? {}).some(address => bio.includes(address)) ? ['article' as const] : [],
    ...named.kind === 'person' && sharesFacts(named, bio) ? ['description' as const] : [],
  ]
  const has = (...some: Signal[]) => some.some(signal => signals.includes(signal))
  const enough = listed
    ? mayBe(named, str(view.displayName), handle) && has('verified', 'website', 'organization')
    : hasNameOf(named, str(view.displayName), handle) && has('verified') && has('website', 'organization', 'article', 'description')
  return enough ? signals : []
}

const isJapanese = (name: string) => /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(name)
/** The name to search accounts by: one word finds too many people. */
const searchName = ({ kind, names }: NamedAccounts): string | null => {
  const name = names?.mul ?? names?.en ?? Object.values(names ?? {})[0] ?? ''
  return (kind === 'person' && (name.includes(' ') || isJapanese(name))) || (kind === 'organization' && name) ? name : null
}

/** The confirmed account of someone or something, and why; null when there is none, or more than one. Exported for tests. */
export async function readKnown(named: NamedAccounts, sources: SiteSources): Promise<Known | null> {
  const host = named.site && frontPageHost(named.site)
  const own = host && siteHost(named.site!) ? await readSite(host, sources).catch(() => null) : null
  if (own && mayBe(named, own.account.name, own.account.handle)) return { account: own.account, signals: ['website'] }
  const hosts = [...host ? [host] : [], ...named.kind === 'person' ? tieHosts(named) : []]
  const [listed, fediverse] = await Promise.all([
    Promise.all(candidates(named.bluesky).map(actor => sources.blueskyProfile(actor).catch(() => null))),
    hosts.length ? Promise.all(candidates(named.mastodon).map(handle => fediverseAccount(handle, actor => hosts.some(site => actorLinksTo(site, actor)), sources).catch(() => null))) : [],
  ])
  const confirmed = (views: (Json | null)[]) =>
    only(views.map(view => (view && signalsOf(named, view).length ? view : null)), view => str(view.did))
  const name = searchName(named)
  const view = confirmed(listed) ?? (name && sources.search ? confirmed(await sources.search(name).catch(() => [])) : null)
  const account = view && await accountOfDid(str(view.did), sources)
  const other = only(fediverse.map(found => (found && mayBe(named, found.name, found.handle) ? found : null)), ({ uri }) => uri)
  if (account) return { account: other && !account.uri ? { ...account, other } : account, signals: signalsOf(named, view) }
  return other && { account: other, signals: ['listed', other && host && hosts.length === 1 ? 'website' : 'organization'] }
}

// ---- Kept

const FOUND_DAYS = 30
const NONE_DAYS = 7
const recent = (days: number) => sql`now() - make_interval(days => ${days})`

/** Exported for tests. */
export async function keep(item: string | null, accounts: readonly string[], signals: readonly Signal[]): Promise<void> {
  if (!accounts.length) return
  await db.insert(entityAccounts).values(accounts.map(account => ({ account, item, signals: [...signals] })))
    .onConflictDoUpdate({
      target: entityAccounts.account, set: { item: sql`excluded.item`, signals: sql`excluded.signals`, readAt: sql`now()` },
      // Finding nobody from the account's side doesn't undo what was found from the other.
      ...item ? {} : { setWhere: isNull(entityAccounts.item) },
    })
}

const TTL_MS = 6 * 60 * 60 * 1000
const RETRY_MS = 30 * 60 * 1000
const MAX_KEPT = 5_000
const keptNamed = new Map<string, { until: number, account: Promise<PageAuthor | null> }>()

/** The account of someone or something Wikidata describes, asked once for everyone and kept for some hours. */
export function namedAccount(named: NamedAccounts, sources: SiteSources = SITE_SOURCES): Promise<PageAuthor | null> {
  if (!named.site && !named.bluesky.length && !searchName(named)) return Promise.resolve(null)
  let entry = keptNamed.get(named.item)
  if (!entry || Date.now() >= entry.until) {
    const fresh = { until: Date.now() + TTL_MS, account: Promise.resolve<PageAuthor | null>(null) }
    const soon = () => { fresh.until = Date.now() + RETRY_MS; return null }
    fresh.account = readKnown(named, sources).then(known => {
      if (!known) return soon()
      void keep(named.item, accountIds(known.account), known.signals).catch(error => console.warn('[known accounts] not kept:', error instanceof Error ? error.message : error))
      return known.account
    }, soon)
    keptNamed.delete(named.item)
    if (keptNamed.size >= MAX_KEPT) keptNamed.delete(keptNamed.keys().next().value as string)
    keptNamed.set(named.item, fresh)
    entry = fresh
  }
  return inTime(entry.account, null)
}

const PEOPLE_AT_ONCE = 20
const NEWS_EVERY_MS = 10 * 60_000
let newsNotBefore = 0

/** Looks for the accounts of those lately in the news, behind the readers. It only asks Bluesky and their own servers. */
export function lookForAccountsBehind(): void {
  if (Date.now() < newsNotBefore) return
  newsNotBefore = Date.now() + NEWS_EVERY_MS
  void (async () => {
    const people = await peopleWithoutAccounts(item => (keptNamed.get(item)?.until ?? 0) > Date.now(), PEOPLE_AT_ONCE)
    for (const entity of people) await namedAccount(entity)
    await db.delete(entityAccounts).where(lt(entityAccounts.readAt, recent(FOUND_DAYS)))
  })().catch(error => console.warn('[known accounts] could not look:', error instanceof Error ? error.message : error))
}

// ---- Who an account is

/** A shown name without what people put around it: "Dr. Mira Solé, PhD ✨ (she/her)". Exported for tests. */
export function plainName(shown: string): string {
  return shown.replace(/[([{（【].*?[)\]}）】]/gu, ' ').replace(/:[a-z0-9_]+:/gi, ' ').replace(/[^\p{L}\p{M}\p{N}\s.'’&-]+.*$/u, ' ')
    .replace(/^\s*(?:dr|prof|rep|sen|gov|mr|mrs|ms|sir)\.?\s+/i, ' ').replace(/\s+/g, ' ').trim().slice(0, 100)
}

interface WhoSources { called(name: string): Promise<string[]>, find(name: string): Promise<string[]>, describe(items: string[]): Promise<Entity[]> }
const WHO_SOURCES: WhoSources = {
  called: name => inTurn(() => called(name)),
  find: name => inTurn(() => findArticles(name)),
  describe: items => inTurn(async () => {
    const found = [...(await describe(items)).values()]
    const unread = found.filter(({ kind, introsReadAt }) => kind === 'person' && !introsReadAt)
    if (!unread.length) return found
    await readIntrosOf(unread)
    return [...(await describe(items)).values()]
  }),
}

/** Who a verified account is, by what is called so on Wikidata, else by the articles that say the name. Exported for tests. */
export async function whoIs(view: Json, sources: WhoSources = WHO_SOURCES): Promise<{ item: string, signals: Signal[] } | null> {
  const name = plainName(str(view.displayName))
  if (!isVerified(view) || hidden(view) || [...name].length < 2) return null
  const among = async (items: string[]) => {
    if (!items.length) return null
    const fitting = (await sources.describe(items)).filter(({ kind }) => kind === 'person' || kind === 'organization')
      .map(entity => ({ item: entity.item, signals: signalsOf(entity, view) })).filter(({ signals }) => signals.length)
    return only(fitting, ({ item }) => item)
  }
  return await among(await sources.called(name)) ?? await among(await sources.find(name))
}

const waiting = new Set<string>()
const MAX_WAITING = 200
const REST_MS = 30 * 60_000
let working = false
let restUntil = 0

function whoIsBehind(did: string): void {
  if (!mayAskWikidata() || Date.now() < restUntil || waiting.size >= MAX_WAITING) return
  waiting.add(did)
  if (working) return
  working = true
  void (async () => {
    try {
      for (const next of waiting) {
        const view = await SITE_SOURCES.blueskyProfile(next)
        if (view && isVerified(view)) {
          const known = await whoIs(view)
          // Someone in the news may have been found from the other side meanwhile, with their account on both networks.
          const ids = accountIds(await accountOfDid(next, SITE_SOURCES) ?? { did: next, uri: null } as PageAuthor)
          await keep(known?.item ?? null, ids, known?.signals ?? [])
        }
        waiting.delete(next)
      }
    } catch (error) {
      restUntil = Date.now() + REST_MS
      waiting.clear()
      console.warn('[known accounts] could not ask who someone is:', error instanceof Error ? error.message : error)
    } finally {
      working = false
    }
  })()
}

export interface KnownAs extends EntityOverview {
  /** Pages of the last days that named them. */
  stories: number
  signals: string[]
}

/** Who an account is, as far as that is known; a verified one nobody asked about yet is looked up behind. */
export async function knownAs(id: string, languages: readonly string[]): Promise<KnownAs | null> {
  const { uri, did } = await publicProfile(id)
  return knownOf(uri, did, languages)
}

/** The same, for an account's ids on both networks. Exported for tests. */
export async function knownOf(uri: string | null, did: string | null, languages: readonly string[]): Promise<KnownAs | null> {
  const ids = [uri, did].filter((entry): entry is string => !!entry)
  const rows = await db.select().from(entityAccounts).where(and(inArray(entityAccounts.account, ids), gt(entityAccounts.readAt, recent(FOUND_DAYS))))
  const row = rows.find(({ item }) => item)
  if (!row?.item) {
    const asked = rows.some(({ readAt }) => readAt.getTime() > Date.now() - NONE_DAYS * 86_400_000)
    if (did && !asked) whoIsBehind(did)
    return null
  }
  const [entity, stories] = await Promise.all([describeKept(row.item), timesInNews(row.item)])
  return entity && { ...asOverview(entity, languages), stories, signals: row.signals }
}

/** Never asks Wikidata: a reader is waiting. */
async function describeKept(item: string): Promise<Entity | null> {
  const [entity] = await db.select().from(entities).where(eq(entities.item, item)).limit(1)
  return entity?.kind ? entity as Entity : null
}
