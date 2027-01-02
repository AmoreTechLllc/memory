import Elysia, { t } from 'elysia'
import { apiError } from '../errors'
import { type ApiLocale, localeFromHeaders, translate } from '../i18n'
import { blockedAmong } from '../services/blockMarks'
import { FIRST_SCREEN, perMinute } from '../services/Explore'
import { MAX_TAGS_TAKEN_IN, takeIn } from '../services/followedHashtags'
import { accountOf, communitiesOf, findSources, isSourceMissing, sourceMembers, takeInCommunities, takeInPeople } from '../services/feedSources'
import { refreshCounts, type ShownPost } from '../services/countsRefresh'
import { feedPicture, withPictures } from '../services/feedPictures'
import { type PodImageRefusal, uploadPodImage } from '../services/podImages'
import { FEED_ORDERS, inOrder, keepOrder, orderCursor, readOrderCursor, type FeedOrder } from '../services/feedOrder'
import { originalsOfCopies } from '../services/bridgedCopies'
import { attachOriginCounts } from '../services/originCounts'
import { becauseOf, type FeedEntry, feedMatch, type FeedMatch, type FeedRules, keptOutBy, type MatchedPost, type Members, staysOut } from '../services/ownFeeds'
import { evidenceIn, findMeanings, meansOther } from '../services/wordMeanings'
import { createOwnFeed, deleteOwnFeed, getOwnFeeds, type OwnFeed, ProviderAccountError, updateOwnFeed } from '../services/ProviderAccount'
import { asPublished, checkChange, NoAtIdentity, PrivatePack, publishFeed, republish, settlePublishing, unpublishFeed, withdrawFeed } from '../services/publishedFeeds'
import {
  compareFeedRowsNewestFirst, decodeFeedCursor, dedupeFeedRows, encodeFeedCursor, extractCurrentUserIds, feedPostsByUri, lookupActorNames, queryFeedCandidates,
} from './atBridge'
import setupPlugin from './setup'
import { signedIn } from './elysiaCompat'

/** Posts looked up at once, of which some stay out or are hidden by the reader's own settings. */
const LOOKED_UP = 100
/** How often a page that isn't full yet is filled up further. */
const MOST_ROUNDS = 4
/** Posts read whole at once for a feed with a word that means one thing, as most can turn out to mean another. */
const READ_AT_ONCE = 60
/** How long the first look at a feed waits for posts that are being taken in. */
const WAIT_MS = 6_000

/** A feed being made asks again with each change. */
const mayReadOwnFeeds = perMinute(90)
/** What is typed to find a list or pack asks other servers. */
const mayFindSources = perMinute(40)
const mayAskMeanings = perMinute(60)

// The provider's answers an app can act on; anything else is the provider being unavailable (502).
const KNOWN: Record<number, { code: string, key: string }> = {
  400: { code: 'INVALID_FEED', key: 'ownFeeds.invalid' },
  401: { code: 'POD_SESSION_EXPIRED', key: 'onboarding.podSessionExpired' },
  403: { code: 'FEEDS_ACCESS_REQUIRED', key: 'savedFeeds.accessRequired' },
  404: { code: 'FEED_NOT_FOUND', key: 'ownFeeds.notFound' },
  409: { code: 'TRY_AGAIN', key: 'ownFeeds.tryAgain' },
  422: { code: 'TOO_MANY_FEEDS', key: 'ownFeeds.tooMany' },
  429: { code: 'RATE_LIMITED', key: 'feeds.rateLimited' },
  503: { code: 'TRY_AGAIN', key: 'ownFeeds.tryAgain' },
}

function failWith(set: any, locale: ApiLocale, error: unknown, label: string) {
  if (error instanceof NoAtIdentity) {
    set.status = 409
    return apiError('NO_ATPROTO_IDENTITY', translate(locale, 'ownFeeds.noIdentity'))
  }
  if (error instanceof PrivatePack) {
    set.status = 409
    return apiError('PRIVATE_PACK', translate(locale, 'ownFeeds.privatePack', { name: error.message }))
  }
  const known = error instanceof ProviderAccountError ? KNOWN[error.status] : undefined
  if (!known) {
    console.error(`[own-feeds] ${label} failed:`, error instanceof ProviderAccountError ? error.type : error instanceof Error ? error.message : error)
    set.status = 502
    return apiError('PROVIDER_UNAVAILABLE', translate(locale, 'onboarding.providerUnavailable'))
  }
  set.status = (error as ProviderAccountError).status
  return apiError(known.code, translate(locale, known.key))
}

/** Names and pictures of the accounts in these feeds' rules, by their address. */
export async function accountsIn(feeds: readonly FeedRules[]) {
  const ids = [...new Set(feeds.flatMap(feed => [...feed.include, ...feed.exclude]).flatMap(entry => entry.type === 'account' ? entry.value : []))]
  if (!ids.length) return {}
  try {
    return Object.fromEntries([...await lookupActorNames(ids)].map(([id, { name, handle, avatar }]) => [id, { name: name ?? null, handle: handle ?? null, avatar: avatar ?? null }]))
  } catch (error) {
    // The handles kept with the entries are shown instead.
    console.warn('[own-feeds] account names unavailable:', error instanceof Error ? error.message : error)
    return {}
  }
}

const answerWith = async (user: any, feed: OwnFeed) => ({ data: { feed: withPictures(user, asPublished(user, feed)), accounts: await accountsIn([feed]) } })

type Post = Awaited<ReturnType<typeof feedPostsByUri>>[number]

/** The newest posts these rules look for after `cursor`, or those with the most reactions; what stays out is still in. */
async function candidates(rules: FeedRules, match: FeedMatch, range: { fetchLimit: number, viewerIds: ReadonlySet<string>, cursor?: string, mostReactedSince?: Date, uris?: string[] }) {
  const { fetchLimit, viewerIds, cursor, mostReactedSince, uris } = range
  const wide = { fetchLimit, viewerIds, chosen: match.chosen, keysetCursor: decodeFeedCursor(cursor), ...(mostReactedSince ? { mostReacted: true, sinceDate: mostReactedSince } : {}), ...(uris ? { uris } : {}) }
  const { communities } = match
  const [byTopic, byPeople] = [match.tags.length > 0 || match.words.length > 0, match.authorIds.length > 0 || communities.length > 0]
  const topic = { anyHashtag: match.tags, anyWords: match.words }
  const people = { followedAuthorIds: match.authorIds, reposts: false }
  // Side by side, so that each uses the indexes made for it. The newest of both together are the feed's newest.
  const found = await Promise.all(rules.together
    // Without one of the two nothing can have both, and never everything the other has.
    ? [byTopic && byPeople ? queryFeedCandidates({ ...wide, ...topic, ...people, communities }) : []]
    : [
        byTopic ? queryFeedCandidates({ ...wide, partOf: match, ...topic }) : [],
        match.authorIds.length ? queryFeedCandidates({ ...wide, partOf: match, ...people }) : [],
        communities.length ? queryFeedCandidates({ ...wide, partOf: match, communities, reposts: false }) : [],
      ])
  return dedupeFeedRows(found.flat())
}

type Candidate = Awaited<ReturnType<typeof candidates>>[number]
const newestOf = async (rules: FeedRules, match: FeedMatch, viewerIds: ReadonlySet<string>, cursor: string | undefined) =>
  (await candidates(rules, match, { fetchLimit: LOOKED_UP, viewerIds, cursor })).sort(compareFeedRowsNewestFirst).slice(0, LOOKED_UP)
const addressOf = (post: Pick<Candidate, 'atUri' | 'objectUri'>) => (post.atUri ?? post.objectUri)!

interface Page { items: (Post & { because?: FeedEntry, out?: FeedEntry })[], leftOut: number, nextCursor: string | null }

/** What keeps a post out of a feed once it is read whole: what stays out, or a word that means something else there than in the feed. */
type OutBy = (post: MatchedPost, communities?: ReadonlySet<string>) => FeedEntry | null

/** Gives the posts as the reader may see them, in the same order, each with what it is there for; null for one that stays out. */
function shownTo(user: any, rules: FeedRules, members: Members, match: FeedMatch, outBy: OutBy) {
  const because = becauseOf(rules.include, members)
  return async (uris: string[]): Promise<{ uri: string, item: Page['items'][number] | null }[]> => {
    const places = await communitiesOf(uris, match.communities)
    // Now with its quote, its link and its pictures' descriptions.
    return (await feedPostsByUri(uris, user, { context: 'feeds', lastKnown: true })).map(post => {
      const uri = addressOf(post)
      if (outBy(post, places.get(uri))) return { uri, item: null }
      const reason = because(post, places.get(uri))
      return { uri, item: reason ? { ...post, because: reason } : post }
    })
  }
}

/** One page of a feed, newest first. */
async function newestPage(user: any, rules: FeedRules, members: Members, match: FeedMatch, outBy: OutBy, picky: boolean, from: string | undefined, limit: number): Promise<Page> {
  const out = staysOut(rules.exclude)
  const show = shownTo(user, rules, members, match, outBy)
  const viewerIds = extractCurrentUserIds(user)
  const page: Page = { items: [], leftOut: 0, nextCursor: from ?? null }
  for (let round = 0; round < MOST_ROUNDS && page.items.length < limit; round++) {
    // As many as the page still has room for, and those left out on the way there. Of a word with other meanings most can go.
    const wanted: string[] = []
    const room = limit - page.items.length
    let last: Candidate | undefined
    const rows = await newestOf(rules, match, viewerIds, page.nextCursor ?? undefined)
    const passed = rows.filter(row => !out(row))
    for (const row of passed.slice(0, picky ? READ_AT_ONCE : room)) wanted.push(addressOf(row))
    const shown = new Map((await show(wanted)).map(({ uri, item }) => [uri, item]))
    const asked = new Set(wanted)
    for (const row of rows) {
      if (page.items.length === limit || (!asked.size && !out(row))) break
      last = row
      const uri = addressOf(row)
      if (out(row)) { page.leftOut++; continue }
      asked.delete(uri)
      const item = shown.get(uri)
      if (item) page.items.push(item)
      else if (item === null) page.leftOut++
    }
    page.nextCursor = last ? encodeFeedCursor(last) : null
    if (!page.nextCursor) break
  }
  return page
}

/** Posts put in order for a feed that isn't by time: its newest, and as many of the last days that people reacted to most. */
const ORDERED = 200
const ORDERED_DAYS = 7
/** Of how many of them the reactions are read again when the feed is opened, those never read first. */
const COUNTED_AGAIN = 100
const someCounts = (shown: readonly ShownPost[]) =>
  refreshCounts([...shown].sort((a, b) => Number(a.readAt !== null) - Number(b.readAt !== null)).slice(0, COUNTED_AGAIN))

/** The posts of the last days that people reacted to most. A copy that Bridgy Fed made gives way to its original where the feed has that too, however few reacted to it there: their counts are added up later. */
async function mostReacted(rules: FeedRules, match: FeedMatch, viewerIds: ReadonlySet<string>) {
  const found = await candidates(rules, match, { fetchLimit: ORDERED, viewerIds, mostReactedSince: new Date(Date.now() - ORDERED_DAYS * 86_400_000) })
  const originals = await originalsOfCopies(found.map(addressOf))
  const uris = [...new Set(originals.values())]
  const there = uris.length ? await candidates(rules, match, { fetchLimit: uris.length * 2, viewerIds, uris }) : []
  const inFeed = new Set(there.map(addressOf))
  return [...there, ...found.filter(row => !inFeed.has(originals.get(addressOf(row)) ?? ''))]
}

/** One page of a feed by reactions. The first puts the feed in order, and those after it read on in that. */
async function orderedPage(user: any, rules: FeedRules, order: Exclude<FeedOrder, 'newest'>, members: Members, match: FeedMatch, outBy: OutBy, picky: boolean, place: ReturnType<typeof readOrderCursor>, limit: number, /** The list made for this answer a moment ago, which this one takes the place of. */ before?: string): Promise<Page & { id: string }> {
  const show = shownTo(user, rules, members, match, outBy)
  const page: Page = { items: [], leftOut: 0, nextCursor: null }
  let { id, uris } = place ?? { id: undefined, uris: undefined }
  if (!id || !uris) {
    const out = staysOut(rules.exclude)
    const viewerIds = extractCurrentUserIds(user)
    const [newest, liked] = await Promise.all([candidates(rules, match, { fetchLimit: ORDERED, viewerIds }), mostReacted(rules, match, viewerIds)])
    const all = dedupeFeedRows([...newest.sort(compareFeedRowsNewestFirst).slice(0, ORDERED), ...liked])
    const fitting = all.filter(row => !out(row))
    page.leftOut = all.length - fitting.length
    uris = inOrder(await attachOriginCounts(fitting, { refresh: someCounts }), order).map(addressOf)
    id = keepOrder(user.userId, order, uris, before)
  }
  let at = place?.from ?? 0
  for (let round = 0; round < MOST_ROUNDS && page.items.length < limit && at < uris.length; round++) {
    const wanted = uris.slice(at, at + (picky ? READ_AT_ONCE : limit - page.items.length))
    const shown = new Map((await show(wanted)).map(({ uri, item }) => [uri, item]))
    for (const uri of wanted) {
      if (page.items.length === limit) break
      at++
      const item = shown.get(uri)
      if (item) page.items.push(item)
      else if (item === null) page.leftOut++
    }
  }
  if (at < uris.length) page.nextCursor = orderCursor(id, at)
  return { ...page, id }
}

/** Posts read at once to find those that stay out for what only shows with the whole post, such as its quote. */
const READ_FOR_OUT = 25

/** What fits a feed and stays out of it, newest first, each with what keeps it out. */
async function leftOutPage(user: any, rules: FeedRules, match: FeedMatch, outBy: OutBy, picky: boolean, from: string | undefined, limit: number): Promise<Page> {
  const viewerIds = extractCurrentUserIds(user)
  const page: Page = { items: [], leftOut: 0, nextCursor: from ?? null }
  if (!rules.exclude.length && !picky) return { ...page, nextCursor: null }
  for (let round = 0; round < MOST_ROUNDS && page.items.length < limit; round++) {
    const rows = await newestOf(rules, match, viewerIds, page.nextCursor ?? undefined)
    let last: Candidate | undefined
    for (let from = 0; from < rows.length && page.items.length < limit; from += READ_FOR_OUT) {
      const some = rows.slice(from, from + READ_FOR_OUT)
      const places = await communitiesOf(some.map(addressOf), match.communities)
      const posts = new Map((await feedPostsByUri(some.map(addressOf), user, { context: 'feeds', lastKnown: true })).map(post => [addressOf(post), post]))
      for (const row of some) {
        if (page.items.length === limit) break
        last = row
        const post = posts.get(addressOf(row))
        const out = post && outBy(post, places.get(addressOf(row)))
        if (out) page.items.push({ ...post, out })
      }
    }
    page.nextCursor = last ? encodeFeedCursor(last) : null
    if (!page.nextCursor) break
  }
  return { ...page, leftOut: page.items.length }
}

export interface FeedRequest extends Partial<FeedRules> { include: FeedEntry[], leftOut?: boolean, cursor?: string, limit?: number }

/**
 * A page of what a feed with these rules has, as `user` may see it; null when the cursor is none of this feed (any more).
 * `others`: for a published feed that someone else made. `maker`: who, as their Pod opens the starter packs in it; one
 * that only they can open is left out. `makerId`: also when their account can't be opened now. `follows`: whom the reader follows. Of limited servers only those people's posts
 * show: the reader didn't choose who is in the feed.
 */
export async function readFeedPosts(user: any, body: FeedRequest, others?: { maker?: any, makerId: number, follows: ReadonlySet<string> }) {
  const maker = others?.maker
  const makerId: number = others?.makerId ?? user.userId
  const order: FeedOrder = body.leftOut ? 'newest' : body.order ?? 'newest'
  // Read once: the order it is in could run out while the rest is looked up.
  const place = body.cursor && order !== 'newest' ? readOrderCursor(body.cursor, user.userId, order) : null
  if (body.cursor && !(order === 'newest' ? decodeFeedCursor(body.cursor) : place)) return null
  const wanted: FeedEntry[] = body.include
  const isSource = ({ type }: FeedEntry) => type === 'list' || type === 'pack' || type === 'community'
  const tooMany = new Set(wanted.filter(isSource).slice(SOURCES_MAX))
  // One the account blocked since it made the feed no longer fills it.
  const blocked = user.userId ? await blockedAmong(user, wanted.flatMap(({ type, value }) => type === 'community' ? accountOf(value) : [])) : new Set<string>()
  const rules: FeedRules = {
    include: wanted.filter(entry => !tooMany.has(entry) && !(entry.type === 'community' && blocked.has(accountOf(entry.value)))),
    exclude: body.exclude ?? [],
    together: body.together === true,
  }
  const sources = rules.include.flatMap(({ type, value }) => type === 'list' || type === 'pack' ? { type, value } : [])
  const members = await sourceMembers(maker ?? user, sources, maker !== undefined)
  const communities = rules.include.flatMap(({ type, value }) => type === 'community' ? value : [])
  const unread = [...sources.filter(({ value }) => !members.get(value)), ...tooMany].map(({ value }) => value)
  const [found, { evidence, pending }] = await Promise.all([feedMatch(rules.include, members), evidenceIn(rules.include, String(makerId))])
  const [keptOut, another] = [keptOutBy(rules.exclude), meansOther(rules, evidence, members)]
  const outBy: OutBy = (post, places) => keptOut(post) ?? another(post, places)
  const picky = evidence.size > 0
  const match: FeedMatch = { ...found, ...(others ? { chosen: others.follows } : {}) }
  const limit = body.limit ?? 20
  // Its newest posts are asked for whenever the feed is opened, and only an empty page waits for them.
  const refreshing = body.cursor ? [] : takeInCommunities(communities)
  const people = rules.include.flatMap(({ type, value }) => type === 'account' ? value : []).concat(sources.filter(({ value }) => !value.startsWith('at://') || !value.includes('/app.bsky.graph.list/')).flatMap(({ value }) => members.get(value) ?? []))
  const lists = sources.flatMap(({ type, value }) => type === 'list' ? value : [])
  const bringing = body.cursor ? false : takeInPeople(lists, people)
  let madeOrder: string | undefined
  const inThatOrder = async (by: Exclude<FeedOrder, 'newest'>): Promise<Page> => {
    const { id, ...page } = await orderedPage(user, rules, by, members, match, outBy, picky, place, limit, madeOrder)
    madeOrder = id
    return page
  }
  const read = () => body.leftOut ? leftOutPage(user, rules, match, outBy, picky, body.cursor, limit)
    : order === 'newest' ? newestPage(user, rules, members, match, outBy, picky, body.cursor, limit)
    : inThatOrder(order)
  let page = await read()
  let arriving = false
  if (!body.cursor && !body.leftOut && page.items.length < limit && (match.tags.length || communities.length || people.length || lists.length)) {
    // Memory has few posts for these yet: the sidecar takes recent ones in from both networks.
    arriving = true
    const taking = Promise.all([
      takeIn(match.tags.slice(0, MAX_TAGS_TAKEN_IN)),
      bringing,
      Promise.resolve(refreshing).then(failed => { unread.push(...failed) }),
    ]).then(() => { arriving = false })
    const started = Date.now()
    while (arriving && page.items.length < Math.min(FIRST_SCREEN, limit) && Date.now() - started < WAIT_MS) {
      await Promise.race([taking, Bun.sleep(1_000)])
      page = await read()
    }
    if (!arriving && page.items.length < limit) page = await read()
  }
  return { ...page, hasMore: page.nextCursor !== null, arriving: arriving || (pending && !body.cursor), unread }
}

const ENTRY = t.Union([
  t.Object({ type: t.Literal('word'), value: t.String({ minLength: 1, maxLength: 200 }) }),
  t.Object({ type: t.Literal('account'), value: t.String({ minLength: 8, maxLength: 2048, pattern: '^(https://|did:)' }), handle: t.Optional(t.String({ maxLength: 320 })) }),
])
const SOURCE_TYPE = t.Union([t.Literal('list'), t.Literal('pack'), t.Literal('community')])
const SOURCE = t.Object({ type: SOURCE_TYPE, value: t.String({ minLength: 8, maxLength: 2048, pattern: '^(https?|at)://' }), name: t.Optional(t.String({ maxLength: 300 })) })
/** A list, starter pack or community only goes in. */
const GOES_IN = t.Union([
  t.Object({ type: t.Literal('word'), value: t.String({ minLength: 1, maxLength: 200 }), about: t.Optional(t.Object({ id: t.String({ pattern: '^Q[1-9][0-9]{0,14}$' }), name: t.String({ minLength: 1, maxLength: 200 }) })) }),
  ...ENTRY.anyOf.slice(1), SOURCE,
])
const INCLUDED = t.Array(GOES_IN, { maxItems: 50 })
const ENTRIES = t.Array(ENTRY, { maxItems: 50 })
/** As many lists, packs and communities as the Pod keeps in one feed. */
const SOURCES_MAX = 10
// The Pod checks the rest, and says what is wrong.
const NAME = t.String({ minLength: 1, maxLength: 200 })
const DESCRIPTION = t.Union([t.String({ maxLength: 2000 }), t.Null()])
/** On the account's own Pod, from POST /feeds/mine/pictures; the Pod checks it. */
const PICTURE = t.Union([t.String({ minLength: 8, maxLength: 2048, pattern: '^https?://' }), t.Null()])
const PICTURE_TYPES = /^image\/(png|jpeg|webp)$/
const ORDER = t.Union(FEED_ORDERS.map(order => t.Literal(order)))
const FEED_ID = t.Object({ id: t.String({ minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9._~-]+$' }) })

const FEED_SHAPE = '{ id, name, description, onHome, avatar, banner, publishedAs, include, exclude, together, order, createdAt, updatedAt }'
const RULES = 'include and exclude are lists of up to 50 entries: { type: "word", value } (a name, word, phrase or hashtag; one entry finds both the word and the #; in include also about: { id, name }, the one thing it means there, from GET /feeds/meanings) or '
  + '{ type: "account", value, handle? } (value: a fediverse actor URI or a DID). include can also have up to 10 { type: "list", value, name? } (a public ATProto list, by its at:// address, or one made in Paper, by the uri GET /lists/mine gives) and { type: "pack", value, name? } (a starter pack of either network): everyone in it, as it is by then, or { type: "community", value, name? } (a fediverse group, by its actor URI, or a community on ATProto, by its at:// address): what people post to it. '
  + 'together: only posts that have one of the words and are by one of the people or in one of the communities; otherwise either is enough. order: "newest", "popular" (most likes, reposts and answers on both networks together) or "mixed" (new and popular). What is excluded always wins.'
const PICTURES = 'avatar and banner are given as the url that POST /feeds/mine/pictures answers, or null for none, and come back as a path on this API that shows the picture until tomorrow.'
const ACCOUNTS = 'accounts: { [address]: { name, handle, avatar } } for the accounts in the rules, as far as they are known.'

/** The feeds an account makes. Their rules are private and kept in its Pod; which posts they have is found here. */
const ownFeedsPlugin = new Elysia({ name: 'ownFeeds' })
  .use(setupPlugin)
  .get('/feeds/mine', async ({ user, set, headers }: any) => {
    set.headers['cache-control'] = 'private, no-store'
    try {
      const own = await getOwnFeeds(user)
      const { max, feeds } = own
      void settlePublishing(user, own).catch(error => console.warn('[own-feeds] publishing not settled:', error instanceof Error ? error.message : error))
      return { data: { max, feeds: feeds.map(feed => withPictures(user, asPublished(user, feed))), accounts: await accountsIn(feeds) } }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'list')
    }
  }, {
    ...signedIn,
    detail: { description: `The private feeds the account made, oldest first: { data: { max, feeds: [${FEED_SHAPE}], accounts } }. ${RULES} onHome: it is a tab on Home. ${ACCOUNTS} max: how many it can have. Errors: 403 FEEDS_ACCESS_REQUIRED, 503 TRY_AGAIN.` },
  })
  .post('/feeds/mine', async ({ user, body, set, headers }: any) => {
    try {
      return await answerWith(user, await createOwnFeed(user, body))
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'create')
    }
  }, {
    ...signedIn,
    body: t.Object({ name: NAME, description: t.Optional(DESCRIPTION), onHome: t.Optional(t.Boolean()), avatar: t.Optional(PICTURE), banner: t.Optional(PICTURE), include: INCLUDED, together: t.Optional(t.Boolean()), order: t.Optional(ORDER), exclude: t.Optional(ENTRIES) }),
    detail: { description: `Makes a private feed: { data: { feed: ${FEED_SHAPE}, accounts } }. ${RULES} ${PICTURES} The name has up to 24 characters, the description up to 300. Errors: 400 INVALID_FEED, 403 FEEDS_ACCESS_REQUIRED, 422 TOO_MANY_FEEDS, 429 RATE_LIMITED, 503 TRY_AGAIN.` },
  })
  .post('/feeds/mine/pictures', async ({ user, request, body, set, headers }: any) => {
    const refuse = ({ status, code, key }: PodImageRefusal) => {
      set.status = status
      return apiError(code, translate(localeFromHeaders(headers), key))
    }
    if (!user?.token || !user?.endpoint || !user?.userName) return refuse({ status: 401, code: 'POD_SESSION_EXPIRED', key: 'onboarding.podSessionExpired' })
    const uploaded = await uploadPodImage({ request, body, user, name: 'feed', types: PICTURE_TYPES })
    return 'code' in uploaded ? refuse(uploaded) : { url: uploaded.url }
  }, {
    ...signedIn,
    detail: { description: 'Puts a picture for a feed into the account\'s Pod: { url }, to send as the feed\'s avatar or banner. Multipart field file; JPEG, PNG or WebP, up to MEMORY_PROFILE_IMAGE_MAX_BYTES (10 MB). Errors: 400 FILE_REQUIRED, 413 TOO_LARGE, 415 UNSUPPORTED_TYPE, 502 POD_UPLOAD_FAILED.' },
  })
  .get('/feeds/pictures/:token', async ({ params, set, headers, request }: any) => {
    const picture = await feedPicture(params.token, request.signal)
    if (picture) return picture
    set.status = 404
    return apiError('FEED_NOT_FOUND', translate(localeFromHeaders(headers), 'ownFeeds.notFound'))
  }, {
    params: t.Object({ token: t.String({ minLength: 90, maxLength: 120 }) }),
    // No sign-in: the link itself, which only Memory can make, stands for the account it was given to.
    detail: { description: 'The picture or banner of a feed the account made, by the link that came with the feed.' },
  })
  .patch('/feeds/mine/:id', async ({ user, params, body, set, headers }: any) => {
    try {
      await checkChange(user, params.id, body.include)
      const feed = await updateOwnFeed(user, params.id, body)
      await republish(user, feed, ['name', 'description', 'avatar'].some(field => body[field] !== undefined))
      return await answerWith(user, feed)
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'change')
    }
  }, {
    ...signedIn,
    params: FEED_ID,
    body: t.Object({ name: t.Optional(NAME), description: t.Optional(DESCRIPTION), onHome: t.Optional(t.Boolean()), avatar: t.Optional(PICTURE), banner: t.Optional(PICTURE), include: t.Optional(INCLUDED), together: t.Optional(t.Boolean()), order: t.Optional(ORDER), exclude: t.Optional(ENTRIES) }),
    detail: { description: 'Changes what is given of a feed the account made; include and exclude are replaced whole. Answers and errors as POST /feeds/mine, 404 FEED_NOT_FOUND, and 409 PRIVATE_PACK for a published feed.' },
  })
  .post('/feeds/mine/:id/publish', async ({ user, params, set, headers }: any) => {
    try {
      return await answerWith(user, await publishFeed(user, params.id))
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'publish')
    }
  }, {
    ...signedIn,
    params: FEED_ID,
    detail: { description: 'Lets everyone find, read and follow a feed the account made, in Paper and in other ATProto apps: { data: { feed, accounts } }, with publishedAs, the at:// address of its record. Its name, description, pictures and what goes in are public from then on; what stays out is not told to others. Later changes are public at once. Can be asked again. Errors: 409 NO_ATPROTO_IDENTITY, 409 PRIVATE_PACK (it has a starter pack that only the account can open), and as PATCH /feeds/mine/:id.' },
  })
  .delete('/feeds/mine/:id/publish', async ({ user, params, set, headers }: any) => {
    try {
      return await answerWith(user, await unpublishFeed(user, params.id))
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'unpublish')
    }
  }, {
    ...signedIn,
    params: FEED_ID,
    detail: { description: 'Only the account sees the feed again; for those who follow it, it is gone. Answers and errors as POST /feeds/mine/:id/publish.' },
  })
  .delete('/feeds/mine/:id', async ({ user, params, set, headers }: any) => {
    try {
      await withdrawFeed(user, params.id)
      await deleteOwnFeed(user, params.id)
      return { data: { deleted: true } }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'delete')
    }
  }, {
    ...signedIn,
    params: FEED_ID,
    detail: { description: 'Deletes a feed the account made. Errors: 403 FEEDS_ACCESS_REQUIRED, 404 FEED_NOT_FOUND, 503 TRY_AGAIN.' },
  })
  .get('/feeds/sources', async ({ user, query, set, headers }: any) => {
    set.headers['cache-control'] = 'private, no-store'
    const locale = localeFromHeaders(headers)
    if (!mayFindSources(user.userId)) {
      set.status = 429
      set.headers['retry-after'] = '60'
      return apiError('RATE_LIMITED', translate(locale, 'feeds.rateLimited'))
    }
    try {
      return { data: await findSources(user, query.type, query.q ?? '') }
    } catch (error) {
      if (isSourceMissing(error)) {
        set.status = 404
        return apiError('NOT_FOUND', translate(locale, 'ownFeeds.sourceNotFound'))
      }
      console.error('[own-feeds] sources failed:', error instanceof Error ? error.message : error)
      set.status = 503
      return apiError('TRY_AGAIN', translate(locale, 'explore.unavailable'))
    }
  }, {
    ...signedIn,
    query: t.Object({ type: SOURCE_TYPE, q: t.Optional(t.String({ maxLength: 2048 })) }),
    detail: {
      description: 'Lists, starter packs or communities of either network that can go into a feed: { data: [{ type, value, name, by, avatar, members }] }. Without q: the account\'s own. '
        + 'q can be a link or at:// address (that one, whichever type it is), an @account (what it made) or words (public lists or starter packs about that, the account\'s own first). Communities: those the account follows, one by !name@server or its page, or by name. '
        + 'by is null for the account\'s own. Errors: 404 NOT_FOUND, 429 RATE_LIMITED, 503 TRY_AGAIN.',
    },
  })
  .get('/feeds/meanings', async ({ user, query, set, headers }: any) => {
    set.headers['cache-control'] = 'private, no-store'
    const locale = localeFromHeaders(headers)
    if (!mayAskMeanings(user.userId)) {
      set.status = 429
      set.headers['retry-after'] = '60'
      return apiError('RATE_LIMITED', translate(locale, 'feeds.rateLimited'))
    }
    try {
      return { data: await findMeanings(query.word, [query.beside ?? []].flat(), locale, String(user.userId)) }
    } catch (error) {
      console.warn('[own-feeds] meanings failed:', error instanceof Error ? error.message : error)
      set.status = 503
      return apiError('TRY_AGAIN', translate(locale, 'explore.unavailable'))
    }
  }, {
    ...signedIn,
    query: t.Object({ word: t.String({ minLength: 1, maxLength: 100 }), beside: t.Optional(t.Union([t.String({ maxLength: 100 }), t.Array(t.String({ maxLength: 100 }), { maxItems: 10 })])) }),
    detail: {
      description: 'What a word of a feed can mean, by Wikidata: { data: [{ id, name, description, linked }] }, up to 6. beside: other words of the same feed, up to 10. linked: it goes with one of those, as Cloud Strife does with Final Fantasy VII; those come first. '
        + 'Given back as about: { id, name } with the word, the feed has only posts that mean it. Empty when there is nothing to choose from. Errors: 429 RATE_LIMITED, 503 TRY_AGAIN.',
    },
  })
  .post('/feeds/mine/posts', async ({ user, body, set, headers }: any) => {
    set.headers['cache-control'] = 'private, no-store'
    if (!mayReadOwnFeeds(user.userId)) {
      set.status = 429
      set.headers['retry-after'] = '60'
      return apiError('RATE_LIMITED', translate(localeFromHeaders(headers), 'feeds.rateLimited'))
    }
    try {
      const page = await readFeedPosts(user, body)
      if (page) return page
      set.status = 400
      return apiError('INVALID_CURSOR', translate(localeFromHeaders(headers), 'feeds.badCursor'))
    } catch (error) {
      console.error('[own-feeds] posts failed:', error instanceof Error ? error.message : error)
      set.status = 503
      return apiError('TRY_AGAIN', translate(localeFromHeaders(headers), 'explore.unavailable'))
    }
  }, {
    ...signedIn,
    body: t.Object({
      include: t.Array(GOES_IN, { minItems: 1, maxItems: 50 }),
      together: t.Optional(t.Boolean()),
      order: t.Optional(ORDER),
      leftOut: t.Optional(t.Boolean()),
      exclude: t.Optional(ENTRIES),
      cursor: t.Optional(t.String({ minLength: 1, maxLength: 512 })),
      limit: t.Optional(t.Integer({ minimum: 1, maximum: 30 })),
    }),
    detail: {
      description: `A page of what a feed with these rules has, in its order, whether it is saved or still being made: { items, nextCursor, hasMore, leftOut, arriving, unread }. ${RULES} `
        + 'Items are public posts of both networks as in GET /at/feed, with the account\'s blocks, mutes, filters and content settings applied; fediverse posts are found by a word only when their author asks to be searchable. '
        + 'because: the entry an item is there for. leftOut: how many posts of the stretch this page covers stay out by the rules, their quotes and what they answer included. '
        + 'With leftOut: true the posts that stay out instead, newest first, each with out: the excluded entry that keeps it out. By reactions, a feed is put in order when its first page is asked for and has an end: its newest posts and the most popular of the last week. Its cursors last half an hour at most, then 400 INVALID_CURSOR: start again at the first page. '
        + 'unread: the addresses of lists, packs and communities that could not be read, or are more than a feed can have, whose posts are missing from this page. '
        + 'arriving, on the first page: more posts are being taken in, or what a word means there is being looked up, so asking again a few seconds later shows more. A page can be empty and have more after it. '
        + 'Errors: 400 INVALID_CURSOR, 429 RATE_LIMITED, 503 TRY_AGAIN.',
    },
  })

export default ownFeedsPlugin
