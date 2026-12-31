import Elysia, { t } from 'elysia'
import { apiError } from '../errors'
import { type ApiLocale, localeFromHeaders, translate } from '../i18n'
import { blockedAmong } from '../services/blockMarks'
import { FIRST_SCREEN, perMinute } from '../services/Explore'
import { MAX_TAGS_TAKEN_IN, takeIn } from '../services/followedHashtags'
import { communitiesOf, findSources, isSourceMissing, sourceMembers, takeInCommunities } from '../services/feedSources'
import { becauseOf, type FeedEntry, feedMatch, type FeedMatch, type FeedRules, type Members, staysOut } from '../services/ownFeeds'
import { createOwnFeed, deleteOwnFeed, getOwnFeeds, type OwnFeed, ProviderAccountError, updateOwnFeed } from '../services/ProviderAccount'
import {
  compareFeedRowsNewestFirst, decodeFeedCursor, dedupeFeedRows, encodeFeedCursor, extractCurrentUserIds, feedPostsByUri, lookupActorNames, queryFeedCandidates,
} from './atBridge'
import setupPlugin from './setup'
import { signedIn } from './elysiaCompat'

/** Posts looked up at once, of which some stay out or are hidden by the reader's own settings. */
const LOOKED_UP = 100
/** How often a page that isn't full yet is filled up further. */
const MOST_ROUNDS = 4
/** How long the first look at a feed waits for posts that are being taken in. */
const WAIT_MS = 6_000

/** A feed being made asks again with each change. */
const mayReadOwnFeeds = perMinute(90)
/** What is typed to find a list or pack asks other servers. */
const mayFindSources = perMinute(40)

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
async function accountsIn(feeds: readonly FeedRules[]) {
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

const withAccounts = async (feed: OwnFeed) => ({ data: { feed, accounts: await accountsIn([feed]) } })

type Post = Awaited<ReturnType<typeof feedPostsByUri>>[number]

/** One page of a feed, newest first: as the reader may see it, without what stays out. */
async function pageOf(user: any, rules: FeedRules, members: Members, match: FeedMatch, from: string | undefined, limit: number) {
  const out = staysOut(rules.exclude)
  const because = becauseOf(rules.include, members)
  const viewerIds = extractCurrentUserIds(user)
  const items: (Post & { because?: FeedEntry })[] = []
  let leftOut = 0
  let nextCursor = from
  for (let round = 0; round < MOST_ROUNDS && items.length < limit; round++) {
    const wide = { fetchLimit: LOOKED_UP, viewerIds, keysetCursor: decodeFeedCursor(nextCursor) }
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
          communities.length ? queryFeedCandidates({ ...wide, communities, reposts: false }) : [],
        ])
    const rows = dedupeFeedRows(found.flat()).sort(compareFeedRowsNewestFirst).slice(0, LOOKED_UP)
    // As many as the page still has room for, and those left out on the way there.
    const wanted: string[] = []
    let last: typeof rows[number] | undefined
    for (const row of rows) {
      if (wanted.length === limit - items.length) break
      last = row
      if (out(row)) leftOut++
      else wanted.push((row.atUri ?? row.objectUri)!)
    }
    nextCursor = last ? encodeFeedCursor(last) ?? undefined : undefined
    const places = await communitiesOf(wanted, communities)
    for (const post of await feedPostsByUri(wanted, user, { context: 'feeds', lastKnown: true })) {
      // Now with its quote, its link and its pictures' descriptions.
      if (out(post)) { leftOut++; continue }
      const reason = because(post, places.get((post.atUri ?? post.objectUri)!))
      items.push(reason ? { ...post, because: reason } : post)
    }
    if (!nextCursor) break
  }
  return { items, leftOut, nextCursor: nextCursor ?? null }
}

const ENTRY = t.Union([
  t.Object({ type: t.Literal('word'), value: t.String({ minLength: 1, maxLength: 200 }) }),
  t.Object({ type: t.Literal('account'), value: t.String({ minLength: 8, maxLength: 2048, pattern: '^(https://|did:)' }), handle: t.Optional(t.String({ maxLength: 320 })) }),
])
const SOURCE_TYPE = t.Union([t.Literal('list'), t.Literal('pack'), t.Literal('community')])
const SOURCE = t.Object({ type: SOURCE_TYPE, value: t.String({ minLength: 8, maxLength: 2048, pattern: '^(https|at)://' }), name: t.Optional(t.String({ maxLength: 300 })) })
/** A list, starter pack or community only goes in. */
const GOES_IN = t.Union([...ENTRY.anyOf, SOURCE])
const INCLUDED = t.Array(GOES_IN, { maxItems: 50 })
const ENTRIES = t.Array(ENTRY, { maxItems: 50 })
/** As many lists, packs and communities as the Pod keeps in one feed. */
const SOURCES_MAX = 10
// The Pod checks the rest, and says what is wrong.
const NAME = t.String({ minLength: 1, maxLength: 200 })
const DESCRIPTION = t.Union([t.String({ maxLength: 2000 }), t.Null()])
const FEED_ID = t.Object({ id: t.String({ minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9._~-]+$' }) })

const FEED_SHAPE = '{ id, name, description, onHome, include, exclude, together, createdAt, updatedAt }'
const RULES = 'include and exclude are lists of up to 50 entries: { type: "word", value } (a name, word, phrase or hashtag; one entry finds both the word and the #) or '
  + '{ type: "account", value, handle? } (value: a fediverse actor URI or a DID). include can also have up to 10 { type: "list", value, name? } (a public ATProto list, by its at:// address) and { type: "pack", value, name? } (a starter pack of either network): everyone in it, as it is by then, or { type: "community", value, name? } (a fediverse group, by its actor URI): what people post to it. '
  + 'together: only posts that have one of the words and are by one of the people or in one of the communities; otherwise either is enough. What is excluded always wins.'
const ACCOUNTS = 'accounts: { [address]: { name, handle, avatar } } for the accounts in the rules, as far as they are known.'

/** The feeds an account makes. Their rules are private and kept in its Pod; which posts they have is found here. */
const ownFeedsPlugin = new Elysia({ name: 'ownFeeds' })
  .use(setupPlugin)
  .get('/feeds/mine', async ({ user, set, headers }: any) => {
    set.headers['cache-control'] = 'private, no-store'
    try {
      const { max, feeds } = await getOwnFeeds(user)
      return { data: { max, feeds, accounts: await accountsIn(feeds) } }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'list')
    }
  }, {
    ...signedIn,
    detail: { description: `The private feeds the account made, oldest first: { data: { max, feeds: [${FEED_SHAPE}], accounts } }. ${RULES} onHome: it is a tab on Home. ${ACCOUNTS} max: how many it can have. Errors: 403 FEEDS_ACCESS_REQUIRED, 503 TRY_AGAIN.` },
  })
  .post('/feeds/mine', async ({ user, body, set, headers }: any) => {
    try {
      return await withAccounts(await createOwnFeed(user, body))
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'create')
    }
  }, {
    ...signedIn,
    body: t.Object({ name: NAME, description: t.Optional(DESCRIPTION), onHome: t.Optional(t.Boolean()), include: INCLUDED, together: t.Optional(t.Boolean()), exclude: t.Optional(ENTRIES) }),
    detail: { description: `Makes a private feed: { data: { feed: ${FEED_SHAPE}, accounts } }. ${RULES} The name has up to 24 characters, the description up to 300. Errors: 400 INVALID_FEED, 403 FEEDS_ACCESS_REQUIRED, 422 TOO_MANY_FEEDS, 429 RATE_LIMITED, 503 TRY_AGAIN.` },
  })
  .patch('/feeds/mine/:id', async ({ user, params, body, set, headers }: any) => {
    try {
      return await withAccounts(await updateOwnFeed(user, params.id, body))
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'change')
    }
  }, {
    ...signedIn,
    params: FEED_ID,
    body: t.Object({ name: t.Optional(NAME), description: t.Optional(DESCRIPTION), onHome: t.Optional(t.Boolean()), include: t.Optional(INCLUDED), together: t.Optional(t.Boolean()), exclude: t.Optional(ENTRIES) }),
    detail: { description: 'Changes what is given of a feed the account made; include and exclude are replaced whole. Answers and errors as POST /feeds/mine, and 404 FEED_NOT_FOUND.' },
  })
  .delete('/feeds/mine/:id', async ({ user, params, set, headers }: any) => {
    try {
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
      description: 'Lists, starter packs or fediverse communities that can go into a feed: { data: [{ type, value, name, by, avatar, members }] }. Without q: the account\'s own. '
        + 'q can be a link or at:// address (that one, whichever type it is), an @account (what it made) or words (starter packs of that name on ATProto; no network can search lists, so only the account\'s own). Communities: those the account follows, one by !name@server or its page, or by name. '
        + 'by is null for the account\'s own. Errors: 404 NOT_FOUND, 429 RATE_LIMITED, 503 TRY_AGAIN.',
    },
  })
  .post('/feeds/mine/posts', async ({ user, body, set, headers }: any) => {
    set.headers['cache-control'] = 'private, no-store'
    if (!mayReadOwnFeeds(user.userId)) {
      set.status = 429
      set.headers['retry-after'] = '60'
      return apiError('RATE_LIMITED', translate(localeFromHeaders(headers), 'feeds.rateLimited'))
    }
    if (body.cursor && !decodeFeedCursor(body.cursor)) {
      set.status = 400
      return apiError('INVALID_CURSOR', translate(localeFromHeaders(headers), 'feeds.badCursor'))
    }
    try {
      const wanted: FeedEntry[] = body.include
      const isSource = ({ type }: FeedEntry) => type === 'list' || type === 'pack' || type === 'community'
      const tooMany = new Set(wanted.filter(isSource).slice(SOURCES_MAX))
      // One the account blocked since it made the feed no longer fills it.
      const blocked = await blockedAmong(user, wanted.flatMap(({ type, value }) => type === 'community' ? value : []))
      const rules: FeedRules = {
        include: wanted.filter(entry => !tooMany.has(entry) && !(entry.type === 'community' && blocked.has(entry.value))),
        exclude: body.exclude ?? [],
        together: body.together === true,
      }
      const sources = rules.include.flatMap(({ type, value }) => type === 'list' || type === 'pack' ? { type, value } : [])
      const members = await sourceMembers(user, sources)
      const communities = rules.include.flatMap(({ type, value }) => type === 'community' ? value : [])
      const unread = [...sources.filter(({ value }) => !members.get(value)), ...tooMany].map(({ value }) => value)
      const match = await feedMatch(rules.include, members)
      const limit = body.limit ?? 20
      // Its newest posts are asked for whenever the feed is opened, and only an empty page waits for them.
      const refreshing = body.cursor ? [] : takeInCommunities(communities)
      const read = () => pageOf(user, rules, members, match, body.cursor, limit)
      let page = await read()
      let arriving = false
      if (!body.cursor && page.items.length < limit && (match.tags.length || communities.length)) {
        // Memory has few posts for these yet: the sidecar takes recent ones in from both networks.
        arriving = true
        const taking = Promise.all([
          takeIn(match.tags.slice(0, MAX_TAGS_TAKEN_IN)),
          Promise.resolve(refreshing).then(failed => { unread.push(...failed) }),
        ]).then(() => { arriving = false })
        const started = Date.now()
        while (arriving && page.items.length < Math.min(FIRST_SCREEN, limit) && Date.now() - started < WAIT_MS) {
          await Promise.race([taking, Bun.sleep(1_000)])
          page = await read()
        }
        if (!arriving && page.items.length < limit) page = await read()
      }
      return { ...page, hasMore: page.nextCursor !== null, arriving, unread }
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
      exclude: t.Optional(ENTRIES),
      cursor: t.Optional(t.String({ minLength: 1, maxLength: 512 })),
      limit: t.Optional(t.Integer({ minimum: 1, maximum: 30 })),
    }),
    detail: {
      description: `A page of what a feed with these rules has, newest first, whether it is saved or still being made: { items, nextCursor, hasMore, leftOut, arriving, unread }. ${RULES} `
        + 'Items are public posts of both networks as in GET /at/feed, with the account\'s blocks, mutes, filters and content settings applied; fediverse posts are found by a word only when their author asks to be searchable. '
        + 'because: the entry an item is there for. leftOut: how many posts of the stretch this page covers stay out by the rules, their quotes and what they answer included. '
        + 'unread: the addresses of lists, packs and communities that could not be read, or are more than a feed can have, whose posts are missing from this page. '
        + 'arriving, on the first page: more posts are being taken in, so asking again a few seconds later shows more. A page can be empty and have more after it. '
        + 'Errors: 400 INVALID_CURSOR, 429 RATE_LIMITED, 503 TRY_AGAIN.',
    },
  })

export default ownFeedsPlugin
