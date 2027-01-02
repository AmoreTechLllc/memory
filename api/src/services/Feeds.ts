/**
 * Custom feeds (ATProto feed generators): finding them, and reading one, through the fedify-sidecar's discovery.
 *
 * The sidecar is told hashtags, words, feed addresses, whether feeds for adults may be found (wantsAdultContent) and, for "from people you follow", the followed DIDs, never who
 * is asking. The exceptions are `viewer` on feedPosts, sent only when the reader asked for the feed to know them, and
 * sendFeedback, by which they tell the feed something themselves.
 */
import { createCipheriv, createDecipheriv, createSecretKey, hkdfSync, randomBytes } from 'node:crypto'
import { HTTPError } from 'ky'
import { sql } from 'drizzle-orm'
import { db } from '../db/client'
import { normalizeHashtag } from '../utils/hashtags'
import { DiscoveryUnavailableError, count, discoveryConfigured, discoveryRequest, httpsUrl, text } from './Discovery'
import { CATEGORIES, FIRST_SCREEN, perMinute, type Category } from './Explore'
import { getJwtSecret } from './jwtSecret'
import { countOf, type StatedCounts } from './originCounts'

export const MAX_FEED_INFO = 50
export const MAX_FEED_POSTS = 30
/** The longest address the sidecar takes; one longer would have it refuse the others asked with it. */
export const MAX_FEED_URI = 2048
export const MAX_FEED_CURSOR = 4096
export const MAX_FEED_TOKEN = 9000
const MAX_LISTED = 30
const MAX_TAGS = 50
const MAX_PEOPLE = 1000
const FOR_EXPLORE = 12
const PER_SEARCH = 25
/** A feed's own cursor, in bytes. One that is longer could not come back in a web address, so the feed ends there. */
const MAX_SOURCE_CURSOR = 2048

const DID = /^did:(plc|web):[a-zA-Z0-9._:%-]{1,2000}$/
const FEED = /^at:\/\/(did:(?:plc|web):[a-zA-Z0-9._:%-]{1,2000})\/app\.bsky\.feed\.generator\/[A-Za-z0-9._:~-]{1,512}$/
const POST = /^at:\/\/did:(plc|web):[a-zA-Z0-9._:%-]{1,2000}\/app\.bsky\.feed\.post\/[A-Za-z0-9._:~-]{1,512}$/
const HOST = /^(?=.{1,253}$)[a-z0-9-]+(\.[a-z0-9-]+)+$/i

export interface Feed {
  uri: string
  /** ActivityPub has no standard for feeds yet, so only ATProto's are passed on. */
  protocol: 'at'
  /** paper: served by this architecture. */
  madeWith: 'paper' | null
  name: string
  description: string | null
  avatarUrl: string | null
  creator: { did: string, handle: string | null, name: string | null, avatarUrl: string | null }
  /** The host that runs it. */
  service: string | null
  likes: number
  likesToday: number | null
  category: Category | null
  /** Made of videos. */
  video: boolean
  /** Only works when it knows who reads. */
  personal: boolean
  /** The time of its newest post when last checked; null when not checked. */
  lastPostAt: string | null
  /** Its maker says that it takes "more like this" and "less like this". */
  takesFeedback: boolean
}

export interface FeedsToExplore {
  popular: Feed[]
  trending: Feed[]
  forYou: Feed[]
  fromFollows: Feed[]
  paper: Feed[]
  /** Made with Surf (surf.social). */
  surf: Feed[]
  categories: { category: Category, feeds: Feed[] }[]
}

export const isFeedUri = (value: unknown): value is string => typeof value === 'string' && value.length <= MAX_FEED_URI && FEED.test(value)

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])

/** One feed from the sidecar, kept only when its address, creator and name are well formed. Exported for tests. */
export function toFeed(raw: unknown): Feed | null {
  if (!raw || typeof raw !== 'object') return null
  const entry = raw as Record<string, unknown>
  if (entry.protocol !== 'at' || !isFeedUri(entry.uri)) return null
  const creator = (entry.creator && typeof entry.creator === 'object' ? entry.creator : {}) as Record<string, unknown>
  const did = FEED.exec(entry.uri)![1]!
  const name = text(entry.name, 200)
  if (creator.did !== did || !name) return null
  const lastPostAt = typeof entry.lastPostAt === 'string' ? new Date(entry.lastPostAt) : null
  return {
    uri: entry.uri,
    protocol: 'at',
    madeWith: entry.madeWith === 'paper' ? 'paper' : null,
    name,
    description: text(entry.description, 1000),
    avatarUrl: httpsUrl(entry.avatarUrl),
    creator: { did, handle: text(creator.handle, 300), name: text(creator.name, 200), avatarUrl: httpsUrl(creator.avatarUrl) },
    service: typeof entry.service === 'string' && HOST.test(entry.service) ? entry.service.toLowerCase() : null,
    likes: count(entry.likes) ?? 0,
    likesToday: count(entry.likesToday),
    category: CATEGORIES.find(category => category === entry.category) ?? null,
    video: entry.video === true,
    personal: entry.personal === true,
    lastPostAt: lastPostAt && !Number.isNaN(lastPostAt.getTime()) ? lastPostAt.toISOString() : null,
    takesFeedback: entry.takesFeedback === true,
  }
}

/** The well-formed feeds of a list, each once, without those whose creator is hidden. */
function feedsOf(raw: unknown, limit: number, hidden: ReadonlySet<string> = new Set()): Feed[] {
  const feeds = new Map<string, Feed>()
  for (const entry of list(raw)) {
    const feed = toFeed(entry)
    if (feed && !feeds.has(feed.uri) && !hidden.has(feed.creator.did.toLowerCase())) feeds.set(feed.uri, feed)
    if (feeds.size >= limit) break
  }
  return [...feeds.values()]
}

const answered = (error: unknown): number | undefined =>
  (error instanceof DiscoveryUnavailableError && error.cause instanceof HTTPError ? error.cause.response.status : undefined)

/** Whether feeds are turned off on the sidecar, or there is no sidecar: nothing to show, rather than something broken. */
const turnedOff = (error: unknown) => !discoveryConfigured() || answered(error) === 503

/** Asks the sidecar; `off` when feeds are turned off there. Throws when it did not answer. */
async function ask(path: string, json: Record<string, unknown>, timeout: number, off: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  try {
    const answer = await discoveryRequest<unknown>(path, json, timeout)
    return answer && typeof answer === 'object' ? answer as Record<string, unknown> : {}
  } catch (error) {
    if (turnedOff(error)) return off
    throw error
  }
}

/**
 * The hashtags to find feeds by: those the account follows and those of its interests in turn, so that neither takes
 * all the places. Within the interests, the main hashtag of each comes before the others of any.
 */
export function tagsForFeeds(followed: Iterable<string>, interests: readonly (readonly string[])[]): string[] {
  const own = [...followed].flatMap(tag => normalizeHashtag(tag)?.slice(1) ?? [])
  const longest = Math.max(0, ...interests.map(tags => tags.length))
  const picked = Array.from({ length: longest }, (_, place) => interests.flatMap(tags => tags[place] ?? [])).flat()
  const tags = new Set<string>()
  for (let place = 0; place < Math.max(own.length, picked.length); place++) {
    if (own[place]) tags.add(own[place]!)
    if (picked[place]) tags.add(picked[place]!)
  }
  return [...tags].slice(0, MAX_TAGS)
}

export async function exploreFeeds(viewer: { hidden: ReadonlySet<string>, followed: ReadonlySet<string>, tags: string[], adult: boolean }): Promise<FeedsToExplore> {
  const { hidden, followed, tags, adult } = viewer
  // Sorted, so the list says nothing about when each was followed.
  const people = [...followed].filter(id => DID.test(id) && !hidden.has(id.toLowerCase())).slice(0, MAX_PEOPLE).sort()
  const body = await ask('feeds', {
    limit: FOR_EXPLORE,
    adult,
    ...(tags.length ? { tags: tags.slice(0, MAX_TAGS) } : {}),
    ...(people.length ? { people } : {}),
  }, 10_000)
  const feeds = (raw: unknown) => feedsOf(raw, MAX_LISTED, hidden)
  const categories = new Map<Category, Feed[]>()
  for (const raw of list(body.categories)) {
    const entry = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    const category = CATEGORIES.find(known => known === entry.category)
    const found = category && !categories.has(category) ? feeds(entry.feeds) : []
    if (category && found.length) categories.set(category, found)
  }
  return {
    popular: feeds(body.popular),
    trending: feeds(body.trending),
    forYou: feeds(body.forTags),
    fromFollows: feeds(body.byPeople),
    paper: feeds(body.paper),
    surf: feeds(body.surf),
    categories: [...categories].map(([category, found]) => ({ category, feeds: found })),
  }
}

/** The lists without the feeds whose creator `keep` takes out. */
export async function filterFeeds(found: FeedsToExplore, keep: (feeds: Feed[]) => Promise<Feed[]>): Promise<FeedsToExplore> {
  const { categories, ...lists } = found
  const all = new Set((await keep([...new Map([...Object.values(lists).flat(), ...categories.flatMap(({ feeds }) => feeds)]
    .map(feed => [feed.uri, feed])).values()])).map(({ uri }) => uri))
  const kept = (feeds: Feed[]) => feeds.filter(({ uri }) => all.has(uri))
  return {
    popular: kept(lists.popular),
    trending: kept(lists.trending),
    forYou: kept(lists.forYou),
    fromFollows: kept(lists.fromFollows),
    paper: kept(lists.paper),
    surf: kept(lists.surf),
    categories: categories.map(({ category, feeds }) => ({ category, feeds: kept(feeds) })).filter(({ feeds }) => feeds.length > 0),
  }
}

export async function searchFeeds(q: string, cursor: string | undefined, hidden: ReadonlySet<string>, adult: boolean): Promise<{ feeds: Feed[], nextCursor: string | null }> {
  const body = await ask('search-feeds', { q, limit: PER_SEARCH, adult, ...(cursor ? { cursor } : {}) }, 10_000)
  return { feeds: feedsOf(body.feeds, PER_SEARCH, hidden), nextCursor: nextOf(body.cursor, cursor) }
}

/** What is known of these feeds, in the order asked. Unknown ones are left out. */
export async function feedInfo(uris: readonly string[], adult: boolean): Promise<Feed[]> {
  const asked = [...new Set(uris.filter(isFeedUri))].slice(0, MAX_FEED_INFO)
  if (!asked.length) return []
  const body = await ask('feed-info', { uris: asked, adult }, 10_000)
  const found = new Map(feedsOf(body.feeds, MAX_FEED_INFO).map(feed => [feed.uri, feed]))
  return asked.flatMap(uri => found.get(uri) ?? [])
}

/** The cursor for the next page. A feed that answers the cursor it was given would go round for ever, so it ends. */
function nextOf(cursor: unknown, given: string | undefined): string | null {
  if (typeof cursor !== 'string' || !cursor || cursor === given) return null
  return Buffer.byteLength(cursor) <= MAX_SOURCE_CURSOR ? cursor : null
}

/** members: only members of its community can read it, in that community's own app. */
const STATUSES = ['ok', 'sign-in', 'gone', 'members', 'unavailable'] as const
export type FeedStatus = typeof STATUSES[number]

export interface FeedPage {
  status: FeedStatus
  /** The posts' addresses in the feed's order. Those Memory lacks are on their way. */
  uris: string[]
  cursor: string | null
  /** What Bluesky counts for these posts, by address. What the fediverse counts is added where the posts are shown. */
  counts: Map<string, StatedCounts>
  /** What the feed wants back with feedback on a post, by the post's address. Only for a reader the feed knows; never kept or logged. */
  tokens: Map<string, string>
}

/** The well-formed counts the sidecar has for these posts. Exported for tests. */
export function statedCounts(raw: unknown, uris: readonly string[]): Map<string, StatedCounts> {
  const counts = new Map<string, StatedCounts>()
  if (!raw || typeof raw !== 'object') return counts
  for (const uri of uris) {
    const entry = Object.hasOwn(raw, uri) ? (raw as Record<string, unknown>)[uri] : null
    if (!entry || typeof entry !== 'object') continue
    const { likes, reposts, replies } = entry as Record<string, unknown>
    const stated = { like: countOf(likes), repost: countOf(reposts), reply: countOf(replies) }
    // A post with nothing sound stated is left out, so that its counts are read elsewhere.
    if (Object.values(stated).some(value => value !== undefined)) counts.set(uri, stated)
  }
  return counts
}

/** A page of a feed. `viewer` tells the feed's operator who reads: only for a reader who asked for that. */
export async function feedPosts(uri: string, options: { limit: number, cursor?: string, viewer?: string }): Promise<FeedPage> {
  const { limit, cursor, viewer } = options
  const body = await ask('feed-posts', { uri, limit, ...(cursor ? { cursor } : {}), ...(viewer ? { viewer } : {}) }, 12_000).catch((error) => {
    // An address the sidecar refuses is no feed: asking again would not help.
    if (answered(error) === 400) return { status: 'gone' } as Record<string, unknown>
    throw error
  })
  const status = STATUSES.find(known => known === body.status) ?? 'unavailable'
  if (status !== 'ok') return { status, uris: [], cursor: null, counts: new Map(), tokens: new Map() }
  const uris = [...new Set(list(body.uris).filter((post): post is string => typeof post === 'string' && POST.test(post)))].slice(0, limit)
  return { status, uris, cursor: nextOf(body.cursor, cursor), counts: statedCounts(body.counts, uris), tokens: viewer ? tokensOf(body.tokens, uris) : new Map() }
}

function tokensOf(raw: unknown, uris: readonly string[]): Map<string, string> {
  if (!raw || typeof raw !== 'object') return new Map()
  return new Map(uris.flatMap((uri) => {
    const token = Object.hasOwn(raw, uri) ? (raw as Record<string, unknown>)[uri] : null
    return typeof token === 'string' && token && token.length <= MAX_FEED_TOKEN ? [[uri, token] as const] : []
  }))
}

const FEEDBACK_STATUSES = ['sent', 'refused', 'unavailable'] as const
export type FeedbackStatus = typeof FEEDBACK_STATUSES[number]
export interface Feedback { uri: string, post: string, event: 'more' | 'less', token?: string }

/** Tells a feed, as this account, that its reader wants more or less like a post. The feed's operator learns who that is. */
export async function sendFeedback(viewer: string, { uri, post, event, token }: Feedback): Promise<FeedbackStatus> {
  try {
    const body = await discoveryRequest<{ status?: unknown } | null>('feed-feedback', { viewer, uri, post, event, ...(token ? { token } : {}) }, 10_000, true)
    return FEEDBACK_STATUSES.find(known => known === body?.status) ?? 'unavailable'
  } catch (error) {
    if (answered(error) === 400) return 'refused'
    if (!turnedOff(error)) console.warn('[feeds] feedback failed:', answered(error) ?? 'no answer')
    return 'unavailable'
  }
}

/** Which of these posts Memory has not taken in yet. One it has but can't show (deleted, or not public) is not missing. */
async function missingPosts(uris: readonly string[]): Promise<string[]> {
  const asked = sql`ARRAY[${sql.join(uris.map(uri => sql`${uri}`), sql`, `)}]::text[]`
  const { rows } = await db.execute(sql`SELECT uri FROM unnest(${asked}) AS asked(uri)
    WHERE NOT EXISTS (SELECT 1 FROM at_posts WHERE at_uri = uri)
      AND NOT EXISTS (SELECT 1 FROM at_records WHERE at_uri = uri AND is_active = false)`)
  return (rows as { uri: string }[]).map(row => row.uri)
}

/** How long a page waits for its posts: with nothing to show yet, and once it has a few. */
const NOTHING_YET_MS = 2750
const A_FEW_MS = 1000

/**
 * Waits briefly for posts that are being taken in, until a screenful is here, wherever on the page; how many are still
 * missing. The app asks again for those and adds them without moving the reader, so one slow server holds nobody up.
 */
export async function waitForPosts(uris: readonly string[], missing = missingPosts): Promise<number> {
  const started = Date.now()
  for (let left = uris.length; ; await Bun.sleep(150)) {
    if (left) left = new Set(await missing(uris)).size
    const here = uris.length - left
    if (!left || here >= FIRST_SCREEN || Date.now() - started > (here ? A_FEW_MS : NOTHING_YET_MS)) return left
  }
}

let cursorKey: ReturnType<typeof createSecretKey> | null = null
const keyForCursors = () => (cursorKey ??= createSecretKey(new Uint8Array(hkdfSync('sha256', getJwtSecret(), '', 'memory-api:feed-cursor:v1', 32))))

export interface CursorOwner { userId: number, uri: string, personal: boolean }
const boundTo = ({ userId, uri, personal }: CursorOwner) => new TextEncoder().encode(JSON.stringify([userId, uri, personal]))

/** A feed's cursor, sealed: it can't be read, and works only for this account, this feed and this way of reading it. */
export function sealCursor(cursor: string, owner: CursorOwner): string {
  const iv = new Uint8Array(randomBytes(12))
  const cipher = createCipheriv('aes-256-gcm', keyForCursors(), iv)
  cipher.setAAD(boundTo(owner))
  const sealed = [cipher.update(cursor, 'utf8'), cipher.final()].map(part => new Uint8Array(part))
  return Buffer.concat([iv, ...sealed, new Uint8Array(cipher.getAuthTag())]).toString('base64url')
}

/** The feed's own cursor again; null when it was not sealed for this owner. */
export function openCursor(sealed: string, owner: CursorOwner): string | null {
  const bytes = new Uint8Array(Buffer.from(sealed, 'base64url'))
  if (bytes.length <= 28) return null
  try {
    const decipher = createDecipheriv('aes-256-gcm', keyForCursors(), bytes.slice(0, 12), { authTagLength: 16 })
    decipher.setAAD(boundTo(owner))
    decipher.setAuthTag(bytes.slice(-16))
    return decipher.update(bytes.slice(12, -16), undefined, 'utf8') + decipher.final('utf8')
  } catch {
    return null
  }
}

/** Outside servers answer these, so one account can't use up what they allow the whole server. */
export const maySearchFeeds = perMinute(40)
/** A page of a feed asks its operator, and the app asks again for posts still arriving. */
export const mayReadFeeds = perMinute(90)
/** Each goes to a feed's operator in the account's name. */
export const maySendFeedback = perMinute(30)
/** Each choice kept or taken back is written to the account's Pod. */
export const mayChangeChoices = perMinute(60)
/** Each page is read from the account's Pod, and its posts looked up. */
export const mayListChoices = perMinute(60)
/** All of them, with what For You is ordered by. */
export const mayReadTaste = perMinute(20)
