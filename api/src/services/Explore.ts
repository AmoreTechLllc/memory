/**
 * The Explore page's data, from the fedify-sidecar: people search and trending across ActivityPub and ATProto, and
 * accounts to suggest. The sidecar is sent the words, hashtags or language codes only, never who is asking.
 *
 * What only Memory knows is applied here: accounts the viewer blocks or mutes (theirs or by a subscribed list) and
 * the viewer are left out, and each account says whether the viewer follows it.
 */
import { sql } from 'drizzle-orm'
import { db } from '../db/client'
import { normalizeHashtag } from '../utils/hashtags'
import { isPublicHttpUrl } from '../utils/urlGuards'
import { fetchLinkPreview } from './LinkPreviewService'
import { serverStanding } from './serverBlocks'
import { byStory, type Coverage, coverageOf } from './newsStories'
import { asHeadlineNames, type HeadlineName, namesOf, notePages } from './entities'
import { withoutSiteName } from './entityNames'
import { keepAnswers } from './keptAnswers'
import { discoveryRequest, toSuggestion, type FollowSuggestion } from './Discovery'
import { friendsOfFriends, friendSuggestionsEnabled, rankSuggestions, type SharedFollow } from './FriendSuggestions'

export const MAX_PEOPLE = 25
export const MAX_TRENDS = 25
export const MAX_POPULAR = 30
export const MAX_LINKS = 20
/** The sidecar's topic categories (discovery/Categories.ts there), in the order apps list them. */
export const CATEGORIES = [
  'news', 'sports', 'entertainment', 'music', 'gaming', 'tech', 'science', 'arts', 'life', 'nature', 'business', 'social-web',
] as const
export type Category = typeof CATEGORIES[number]
const PER_MINUTE = 40

export interface ExplorePerson extends Omit<FollowSuggestion, 'reason' | 'tags'> {
  /** What to send to POST /accounts/follow and GET /accounts/profile: the actor URI, or the DID. */
  id: string
  following: boolean
  /** On suggestions: how many people the viewer follows follow this account. Left out when none are known. */
  followedByCount?: number
}

export interface ExploreTrend {
  name: string
  /** The hashtag, lower case without #; null for a topic that is not one. */
  tag: string | null
  /** Different people in the last day, as Paper's relays see it; null when the source doesn't say. */
  people: number | null
  posts: number | null
  networks: ('ap' | 'at')[]
  source: 'relays' | 'bluesky'
  category: Category | null
  /** On what rises. new: hardly anyone used it in the week before. hot: many times its usual day. */
  pace?: 'new' | 'hot'
}

export interface Viewer {
  /** The viewer's own ids and those they block or mute, lower case. */
  hidden: ReadonlySet<string>
  followed: ReadonlySet<string>
}

const idsOf = (account: { actorUri: string | null, did: string | null }) =>
  [account.actorUri, account.did].filter((id): id is string => id !== null)

/** Accounts as the viewer may see them, one entry each. Exported for tests. */
export function forViewer(accounts: FollowSuggestion[], viewer: Viewer): ExplorePerson[] {
  const seen = new Set<string>()
  const people: ExplorePerson[] = []
  for (const { reason: _reason, tags: _tags, ...account } of accounts) {
    const ids = idsOf(account)
    if (!ids.length || ids.some(id => seen.has(id) || viewer.hidden.has(id.toLowerCase()))) continue
    ids.forEach(id => seen.add(id))
    people.push({ ...account, id: ids[0]!, following: ids.some(id => viewer.followed.has(id)) })
  }
  return people
}

const networksOf = (value: unknown) => (['ap', 'at'] as const).filter(network => Array.isArray(value) && value.includes(network))
const categoryOf = (value: unknown): Category | null => CATEGORIES.find(category => category === value) ?? null

/** One trend from the sidecar, kept only when it has a name. Exported for tests. */
export function toTrend(raw: unknown): ExploreTrend | null {
  if (!raw || typeof raw !== 'object') return null
  const entry = raw as Record<string, unknown>
  const name = typeof entry.name === 'string' ? entry.name.replace(/\s+/g, ' ').trim().slice(0, 120) : ''
  if (!name) return null
  const number = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null)
  return {
    name,
    tag: typeof entry.tag === 'string' && /^[\p{L}\p{M}\p{N}_]{1,100}$/u.test(entry.tag) ? entry.tag : null,
    people: number(entry.people),
    posts: number(entry.posts),
    networks: networksOf(entry.networks),
    source: entry.source === 'bluesky' ? 'bluesky' : 'relays',
    category: categoryOf(entry.category),
    ...(entry.pace === 'new' || entry.pace === 'hot' ? { pace: entry.pace } : {}),
  }
}

/** The languages a browser asks for, as codes such as "en", most wanted first; what is in them is listed first. Exported for tests. */
export function readerLanguages(acceptLanguage: unknown): string[] {
  if (typeof acceptLanguage !== 'string') return []
  const wanted = acceptLanguage.slice(0, 500).split(',').flatMap((part) => {
    const [range = '', ...parameters] = part.split(';').map(piece => piece.trim())
    const code = /^([a-z]{2,3})(?:-[a-z0-9]{1,8})*$/i.exec(range)?.[1]?.toLowerCase()
    const quality = Number(parameters.find(parameter => /^q=/i.test(parameter))?.slice(2) ?? 1)
    return code && quality > 0 ? [{ code, quality }] : []
  })
  return [...new Set(wanted.sort((a, b) => b.quality - a.quality).map(({ code }) => code))].slice(0, 10)
}

const accountsOf = (body: { accounts?: unknown }) =>
  (Array.isArray(body.accounts) ? body.accounts : []).map(toSuggestion).filter((account): account is FollowSuggestion => account !== null)

/** People matching a name, handle or address on both networks. `partial` is true when a source did not answer in time. */
export async function searchPeople(q: string, viewer: Viewer | Promise<Viewer>): Promise<{ people: ExplorePerson[], partial: boolean }> {
  const [body, known] = await Promise.all([
    discoveryRequest<{ accounts?: unknown, partial?: unknown }>('search-people', { q, limit: MAX_PEOPLE }, 10_000), viewer,
  ])
  return { people: forViewer(accountsOf(body), known), partial: body.partial === true }
}

/** The hashtag that opens a trend: its own, or a topic's name written as one. Exported for tests. */
export function openingTag(trend: Pick<ExploreTrend, 'tag' | 'name'>): string | null {
  return trend.tag ?? normalizeHashtag(trend.name.replace(/^#/, '').replace(/[^\p{L}\p{M}\p{N}_]+/gu, ''))?.slice(1) ?? null
}

/** Posts that fill the first screen of a hashtag's page. */
export const FIRST_SCREEN = 5
/** With fewer hashtags than this that fill it, those with the most posts are listed too. */
const FEWEST_LISTED = 5

/** The hashtags to list, from how many recent posts Memory has with each: those that open to a full screen, or the nearest to it. Exported for tests. */
export function tagsToList(tags: string[], posts: ReadonlyMap<string, number>): Set<string> {
  const count = (tag: string) => posts.get(tag) ?? 0
  const full = tags.filter(tag => count(tag) >= FIRST_SCREEN)
  const others = tags.filter(tag => count(tag) > 0 && count(tag) < FIRST_SCREEN).sort((a, b) => count(b) - count(a))
  return new Set([...full, ...others.slice(0, Math.max(0, FEWEST_LISTED - full.length))])
}

/**
 * Trends that open to posts at once: hashtags are counted across whole networks, of which Memory has a part. The
 * sidecar is asked to take in posts for one that doesn't fill a screen yet, so it can be listed soon after.
 */
async function trends(path: string, limit: number, category: Category | undefined, languages: string[], postsByTag = recentPostsByTag): Promise<ExploreTrend[]> {
  const body = await discoveryRequest<{ trends?: unknown }>(path, { limit: MAX_TRENDS, languages, ...(category ? { category } : {}) }, 8000)
  const all = (Array.isArray(body.trends) ? body.trends : []).map(toTrend)
    .flatMap(trend => (trend ? [{ ...trend, tag: openingTag(trend) }] : []))
  const tags = [...new Set(all.flatMap(({ tag }) => (tag ? [tag] : [])))]
  const posts = await postsByTag(tags)
  const here = tagsToList(tags, posts)
  const missing = tags.filter(tag => (posts.get(tag) ?? 0) < FIRST_SCREEN)
  if (missing.length) {
    void discoveryRequest('tag-posts', { tags: missing }).catch((error) => {
      console.warn('[explore] posts for hashtags could not be asked for:', error instanceof Error ? error.message : error)
    })
  }
  const listed = new Set<string>()
  return all.filter(({ tag }) => tag !== null && here.has(tag) && !listed.has(tag) && Boolean(listed.add(tag))).slice(0, Math.min(limit, MAX_TRENDS))
}

/** How many public posts from the last week Memory has with each of these hashtags (without #); none is left out. */
async function recentPostsByTag(tags: string[]): Promise<Map<string, number>> {
  if (!tags.length) return new Map()
  // Fediverse posts keep their hashtags without the #, the others with it.
  const asked = sql`ARRAY[${sql.join(tags.flatMap(tag => [sql`${tag}`, sql`${`#${tag}`}`]), sql`, `)}]::text[]`
  const from = (table: string) => sql`SELECT ${table} AS place, id, ltrim(unnest(hashtags), '#') AS tag FROM ${sql.identifier(table)}
    WHERE is_public = true AND created_at > now() - interval '7 days' AND hashtags && ${asked}`
  const { rows } = await db.execute(sql`SELECT tag, count(DISTINCT (place, id))::int AS posts
    FROM (${from('at_posts')} UNION ALL ${from('ap_remote_posts')} UNION ALL ${from('posts')}) found
    WHERE tag = ANY(ARRAY[${sql.join(tags.map(tag => sql`${tag}`), sql`, `)}]::text[]) GROUP BY tag`) as unknown as { rows: { tag: string, posts: number }[] }
  return new Map(rows.map(row => [row.tag, Number(row.posts)]))
}

/** What clearly rises above its usual level now. */
export const trending = (limit: number, category?: Category, languages: string[] = [], postsByTag?: typeof recentPostsByTag) =>
  trends('trending', limit, category, languages, postsByTag)

/** The hashtags most people use now, rising or not. */
export const popularTags = (limit: number, category?: Category, languages: string[] = [], postsByTag?: typeof recentPostsByTag) =>
  trends('popular-tags', limit, category, languages, postsByTag)

export interface PopularPost { uri: string, category: Category | null, networks: ('ap' | 'at')[] }

/** One popular post from the sidecar: its address, category and networks. Exported for tests. */
export function toPopularPost(raw: unknown): PopularPost | null {
  const entry = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  if (typeof entry.uri !== 'string' || entry.uri.length > 3072 || !/^(https|at):\/\/\S+$/.test(entry.uri)) return null
  return { uri: entry.uri, category: categoryOf(entry.category), networks: networksOf(entry.networks) }
}

/**
 * Popular posts on both networks, best first. All of them, since some may not be here yet or be hidden for the viewer.
 *
 * Best now means mostly by those awake now: a post loses half its weight every three hours. With `acrossDay` the order
 * is the sidecar's second one, in which each four hours of the last day have as many places as any other, so what the
 * other side of the world liked overnight stands beside this hour's.
 */
export async function popularPosts(category?: Category, languages: string[] = [], acrossDay = false): Promise<PopularPost[]> {
  const body = await discoveryRequest<{ posts?: unknown }>(acrossDay ? 'popular-posts-day' : 'popular-posts', { limit: 50, languages, ...(category ? { category } : {}) }, 10_000)
  const posts = (Array.isArray(body.posts) ? body.posts : []).map(toPopularPost).filter((post): post is PopularPost => post !== null)
  return [...new Map(posts.map(post => [post.uri, post])).values()]
}

export interface TrendingLink {
  url: string
  title: string
  description: string | null
  image: string | null
  /** Different people who shared it in the last day: on the fediverse server that saw most, plus on ATProto. */
  people: number
  networks: ('ap' | 'at')[]
  category: Category | null
  /** Pages of other sites about the same event, taken out of the list for it (newsStories). */
  coverage: Coverage[]
  /** People, places and other things its title names, in its order; start and length count UTF-16 units. */
  names: HeadlineName[]
}

/** One trending page from the sidecar, kept only when it has a public address; pages counted on ATProto alone come without a title. */
function toTrendingLink(raw: unknown): TrendingLink | null {
  const entry = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const text = (value: unknown, most: number) => (typeof value === 'string' ? value.trim().slice(0, most) : '')
  const title = text(entry.title, 300)
  if (!isPublicHttpUrl(entry.url) || entry.url.length > 4096 || typeof entry.people !== 'number' || !(entry.people >= 1)) return null
  return {
    url: entry.url,
    title,
    description: text(entry.description, 1000) || null,
    image: isPublicHttpUrl(entry.image) && entry.image.startsWith('https:') ? entry.image : null,
    people: Math.floor(entry.people),
    networks: networksOf(entry.networks),
    category: categoryOf(entry.category),
    coverage: [],
    names: [],
  }
}

/** How long the list waits for pages to be read. One that takes longer is there for the next reader. */
const PAGE_WAIT_MS = 4_000
/** The same while a reader waits for the list: what the pages lack then is there when it is renewed, soon after. */
const PAGE_WAIT_READER_MS = 800

/** The page's own title, words and picture for a link that came without; null when the page gives no title. */
async function withPage(link: TrendingLink, read: typeof fetchLinkPreview, waitMs: number): Promise<TrendingLink | null> {
  if (link.title) return link
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), waitMs) })
  const page = await Promise.race([read(link.url).catch(() => null), late])
  clearTimeout(timer)
  if (!page || page.title.replace(/^www\./, '') === page.domain.replace(/^www\./, '')) return null
  return {
    // Composed letters, so that the places of names count the same in what is sent.
    ...link, title: page.title.normalize('NFC').slice(0, 300), description: page.description?.slice(0, 1000) || null,
    image: isPublicHttpUrl(page.image) && page.image.startsWith('https:') ? page.image : null,
  }
}

/** Web pages many people share now, best first, those about one event together under the first. Who made one comes with its preview (GET /link-preview). */
export async function trendingLinks(limit: number, category?: Category, languages: string[] = [], read = fetchLinkPreview, pageWaitMs = PAGE_WAIT_MS): Promise<TrendingLink[]> {
  const body = await discoveryRequest<{ links?: unknown }>('trending-links', { limit: MAX_LINKS, languages, ...(category ? { category } : {}) }, 10_000)
  const links = (Array.isArray(body.links) ? body.links : []).slice(0, MAX_LINKS).map(toTrendingLink).filter((link): link is TrendingLink => link !== null && !serverStanding(link.url))
  const pages = (await Promise.all(links.map(link => withPage(link, read, pageWaitMs)))).filter((link): link is TrendingLink => link !== null)
  const named = await namesOf(pages.map(({ title, url }) => withoutSiteName(title, url)))
  void notePages(pages.map((page, place) => ({ ...page, items: named[place]!.map(({ entity }) => entity.item) })))
  const withNames = pages.map((page, place) => ({ ...page, names: asHeadlineNames(named[place]!, languages) }))
  return (await byStory(withNames, named.map(names => names.map(({ entity }) => ({ item: entity.item, country: entity.country }))))).slice(0, limit)
}

const MINUTE = 60_000
const some = (answer: unknown[]) => answer.length > 0
const keptTrends = keepAnswers<ExploreTrend[]>({ freshMs: MINUTE, staleMs: 15 * MINUTE, worthKeeping: some })
const keptPopular = keepAnswers<PopularPost[]>({ freshMs: MINUTE, staleMs: 15 * MINUTE, worthKeeping: some })
const keptPages = keepAnswers<TrendingLink[]>({ freshMs: 5 * MINUTE, firstFreshMs: 10_000, staleMs: 60 * MINUTE, worthKeeping: some })
const keyOf = (languages: string[], ...rest: (string | undefined)[]) => JSON.stringify([...rest.map(part => part ?? ''), ...languages])

/** What everyone who reads these languages gets, kept for a moment (keptAnswers): the same as trending, popularTags, popularPosts and trendingLinks. */
export const keptTrending = async (limit: number, category?: Category, languages: string[] = []) =>
  (await keptTrends(keyOf(languages, 'trending', category), () => trending(MAX_TRENDS, category, languages))).slice(0, limit)
export const keptPopularTags = async (limit: number, category?: Category, languages: string[] = []) =>
  (await keptTrends(keyOf(languages, 'popular', category), () => popularTags(MAX_TRENDS, category, languages))).slice(0, limit)
export const keptPopularPosts = (category?: Category, languages: string[] = [], acrossDay = false) =>
  keptPopular(keyOf(languages, category, acrossDay ? 'day' : undefined), () => popularPosts(category, languages, acrossDay))
export async function keptLinks(limit: number, category?: Category, languages: string[] = []): Promise<TrendingLink[]> {
  const links = await keptPages(keyOf(languages, category), waitedFor =>
    trendingLinks(MAX_LINKS, category, languages, fetchLinkPreview, waitedFor ? PAGE_WAIT_READER_MS : PAGE_WAIT_MS))
  // A server may have been blocked since.
  return links.filter(({ url }) => !serverStanding(url))
    .map(link => ({ ...link, coverage: link.coverage.filter(({ url }) => !serverStanding(url)) }))
    .slice(0, limit)
}

/** Exported for tests. */
export function forgetExplore(): void {
  for (const answers of [keptTrends, keptPopular, keptPages]) answers.forget()
}

const STORIES_WAIT_MS = 3_000

/** What other sites have on the event a page is about, as far as that is trending too. Never throws, and doesn't hold its reader up. */
export async function otherCoverage(url: string, load = () => keptLinks(MAX_LINKS)): Promise<Coverage[]> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<TrendingLink[]>((resolve) => { timer = setTimeout(() => resolve([]), STORIES_WAIT_MS) })
  const links = await Promise.race([load().catch(() => []), late])
  clearTimeout(timer)
  return coverageOf(url, links.filter(link => !serverStanding(link.url)))
}

/**
 * Accounts the viewer doesn't follow yet: for these interest hashtags and, when turned on, those that people the
 * viewer follows follow. Popular accounts when there are none of these.
 */
export async function suggestedPeople(tags: string[], limit: number, viewer: Viewer): Promise<ExplorePerson[]> {
  if (!friendSuggestionsEnabled()) return suggestedByInterest(tags, limit, viewer)
  const [byInterest, shared] = await Promise.allSettled([suggestedAccounts(tags), friendsOfFriends(viewer)])
  if (shared.status === 'fulfilled' && shared.value.length) {
    try {
      return await withFriends(tags, limit, viewer, byInterest.status === 'fulfilled' ? byInterest.value : [], shared.value)
    } catch (error) {
      console.warn('[explore] suggestions could not be ranked:', error instanceof Error ? error.message : error)
    }
  }
  if (byInterest.status === 'rejected') throw byInterest.reason
  return suggestedByInterest(tags, limit, viewer, byInterest.value)
}

async function withFriends(tags: string[], limit: number, viewer: Viewer, accounts: FollowSuggestion[], shared: SharedFollow[]): Promise<ExplorePerson[]> {
  // Left out before ranking, so those the viewer follows or hides don't take places.
  const shown = new Set(forViewer([...accounts, ...shared.map(({ account }) => account)], viewer).filter(person => !person.following).map(({ id }) => id))
  const mayShow = (account: FollowSuggestion) => shown.has(idsOf(account)[0]!)
  const ranked = await rankSuggestions(tags, accounts.filter(mayShow), shared.filter(({ account }) => mayShow(account)), limit)
  const counts = new Map(ranked.map(({ account, followedByCount }) => [idsOf(account)[0]!, followedByCount]))
  // Popular accounts match no interest, so they follow the ranked ones.
  return forViewer([...ranked.map(({ account }) => account), ...accounts], viewer)
    .filter(person => !person.following)
    .slice(0, limit)
    .map(person => (counts.get(person.id) ? { ...person, followedByCount: counts.get(person.id) } : person))
}

const suggestedAccounts = async (tags: string[]) => accountsOf(await discoveryRequest<{ accounts?: unknown }>(
  'suggestions', { tags: tags.slice(0, 200), limit: 30, ...(tags.length ? {} : { popularOnly: true }) }, 8000,
))

async function suggestedByInterest(tags: string[], limit: number, viewer: Viewer, found?: FollowSuggestion[]): Promise<ExplorePerson[]> {
  const pick = (accounts: FollowSuggestion[]) => forViewer(accounts, viewer).filter(person => !person.following)
  const people = pick(found ?? await suggestedAccounts(tags))
  return (people.length || !tags.length ? people : pick(await suggestedAccounts([]))).slice(0, limit)
}

/** Lets each account do something this many times a minute. */
export function perMinute(most: number): (userId: number, now?: number) => boolean {
  const uses = new Map<number, { since: number, count: number }>()
  return (userId, now = Date.now()) => {
    if (uses.size > 10_000) {
      for (const [id, entry] of uses) if (now - entry.since >= 60_000) uses.delete(id)
    }
    const entry = uses.get(userId)
    if (!entry || now - entry.since >= 60_000) {
      uses.set(userId, { since: now, count: 1 })
      return true
    }
    entry.count += 1
    return entry.count <= most
  }
}

/** Whether this account may search again now. Outside indexes limit the whole server, so one account can't use it all. */
export const maySearch = perMinute(PER_MINUTE)
/** The same for opening the conversation about a page. */
export const mayOpenLink = perMinute(PER_MINUTE)
