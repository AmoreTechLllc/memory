import Elysia, { t } from 'elysia'
import { eq, inArray } from 'drizzle-orm'
import { db } from '../db/client'
import { users } from '../db/schema'
import { apiError } from '../errors'
import { localeFromHeaders, translate } from '../i18n'
import { tagsForInterests } from '../interests'
import {
  filterFeeds, type Feed, exploreFeeds, feedInfo, feedPosts, MAX_FEED_CURSOR, MAX_FEED_INFO, MAX_FEED_POSTS, MAX_FEED_TOKEN, MAX_FEED_URI, mayReadFeeds, maySearchFeeds,
  maySendFeedback, openCursor, sealCursor, searchFeeds, sendFeedback, tagsForFeeds, waitForPosts,
} from '../services/Feeds'
import { wantsAdultContent } from '../services/labelPreferences'
import { withoutBlocked } from '../services/blockMarks'
import { withoutLabelled } from '../services/recommended'
import { withOriginalAccounts } from '../services/bridgedCopies'
import { followedHashtags } from '../services/followedHashtags'
import { savedInterests } from '../services/readerTopics'
import { accountOf } from '../services/PodStories'
import { openToOthers } from '../services/feedSources'
import { publishedFeed } from '../services/publishedFeeds'
import { accountsIn, readFeedPosts } from './ownFeeds'
import { feedPostsByUri, readFeedModeration, resolveFollowedAuthorIds, resolveHiddenSubjects } from './atBridge'
import setupPlugin from './setup'
import { signedIn } from './elysiaCompat'

const FEED_URI = t.String({
  minLength: 1,
  maxLength: MAX_FEED_URI,
  pattern: '^at://did:(plc|web):[a-zA-Z0-9._:%-]+/app\\.bsky\\.feed\\.generator/[A-Za-z0-9._:~-]+$',
})
const POST_URI = t.String({
  minLength: 1,
  maxLength: 3072,
  pattern: '^at://did:(plc|web):[a-zA-Z0-9._:%-]+/app\\.bsky\\.feed\\.post/[A-Za-z0-9._:~-]+$',
})
const ANY_URI = t.String({ minLength: 1, maxLength: MAX_FEED_URI })

function unavailable(set: any, headers: any, error: unknown, label: string) {
  console.error(`[feeds] ${label} failed:`, error instanceof Error ? error.message : error)
  set.status = 503
  return apiError('TRY_AGAIN', translate(localeFromHeaders(headers), 'explore.unavailable'))
}

function tooMany(set: any, headers: any) {
  set.status = 429
  set.headers['retry-after'] = '60'
  return apiError('RATE_LIMITED', translate(localeFromHeaders(headers), 'feeds.rateLimited'))
}

/** Those of these authors that the account follows. An account made here may be followed by its web address alone, while its posts in a feed carry its DID. */
async function followedAmong(authors: readonly string[], followed: ReadonlySet<string>): Promise<Set<string>> {
  const known = new Set(authors.filter(id => followed.has(id)))
  const dids = [...new Set(authors)].filter(id => !known.has(id) && id.startsWith('did:'))
  if (!followed.size || !dids.length) return known
  const rows = await db.select({ did: users.atprotoDid, webId: users.webId }).from(users).where(inArray(users.atprotoDid, dids))
  for (const { did, webId } of rows) if (did && followed.has(webId)) known.add(did)
  return known
}

const FEED_SHAPE = '{ uri, protocol, madeWith, name, description, avatarUrl, creator: { did, handle, name, avatarUrl }, service, likes, '
  + 'likesToday, category, video, personal, lastPostAt, takesFeedback }'

const idsOfCreator = ({ creator }: Feed) => [creator.did]

/** The Feeds page: finding custom feeds and reading one. The account's saved feeds are in savedFeeds.ts. */
const feedsPlugin = new Elysia({ name: 'feeds' })
  .use(setupPlugin)
  .get('/feeds/explore', async ({ user, headers, set }: any) => {
    if (!mayReadFeeds(user.userId)) return tooMany(set, headers)
    try {
      // Blocks must be known before anyone's feed is listed; without the follows or interests there is less to suggest.
      const [hidden, followed, interests, followedTags, adult] = await Promise.all([
        resolveHiddenSubjects(user),
        resolveFollowedAuthorIds(user).catch((error) => {
          console.warn('[feeds] follows unavailable:', error)
          return new Set<string>()
        }),
        savedInterests(user.userId),
        followedHashtags(user),
        wantsAdultContent(user),
      ])
      const tags = tagsForFeeds(followedTags, interests.map(id => tagsForInterests([id])))
      return { data: await filterFeeds(await exploreFeeds({ hidden: hidden ?? new Set(), followed, tags, adult }), async feeds => withoutLabelled(user, await withoutBlocked(user, feeds, idsOfCreator), idsOfCreator)) }
    } catch (error) {
      return unavailable(set, headers, error, 'explore')
    }
  }, {
    ...signedIn,
    detail: {
      description: 'Custom feeds to try, without those by accounts the account blocks or mutes, or that its labelers\' labels hide or put behind a warning: { data: { popular, trending, forYou, '
        + 'fromFollows, paper, surf, categories: [{ category, feeds }] } }. forYou is by the account\'s followed hashtags and interests, '
        + `fromFollows is made by people it follows, paper is served by Paper's own architecture, surf is made with Surf (surf.social). A feed is ${FEED_SHAPE}. personal: it only `
        + 'works when it knows who reads. Feeds for adults are only in the lists, in search and in info when the account turned adult content on. The lists are empty where feeds are turned off. Errors: 429 RATE_LIMITED, 503 TRY_AGAIN.',
    },
  })
  .get('/feeds/search', async ({ user, query, headers, set }: any) => {
    const q = query.q.trim()
    if ([...q].length < 2) {
      set.status = 400
      return apiError('QUERY_TOO_SHORT', translate(localeFromHeaders(headers), 'explore.queryTooShort'))
    }
    if (!maySearchFeeds(user.userId)) return tooMany(set, headers)
    try {
      const [hidden, adult] = await Promise.all([resolveHiddenSubjects(user), wantsAdultContent(user)])
      const { feeds, nextCursor } = await searchFeeds(q, query.cursor, hidden ?? new Set(), adult)
      return { data: await withoutLabelled(user, await withoutBlocked(user, feeds, idsOfCreator), idsOfCreator), nextCursor }
    } catch (error) {
      return unavailable(set, headers, error, 'search')
    }
  }, {
    ...signedIn,
    query: t.Object({ q: t.String({ minLength: 1, maxLength: 100 }), cursor: t.Optional(t.String({ minLength: 1, maxLength: 2048 })) }),
    detail: {
      description: 'Custom feeds by name or subject, without those by accounts the account blocks or mutes, or that its labelers\' labels hide or put behind a warning: { data: [feed], nextCursor }, each as in '
        + 'GET /feeds/explore. A page can be empty and still have a nextCursor. Errors: 400 QUERY_TOO_SHORT, 429 RATE_LIMITED, 503 TRY_AGAIN.',
    },
  })
  .get('/feeds/info', async ({ user, query, headers, set }: any) => {
    if (!mayReadFeeds(user.userId)) return tooMany(set, headers)
    try {
      return { data: await feedInfo([query.uri].flat(), await wantsAdultContent(user)) }
    } catch (error) {
      return unavailable(set, headers, error, 'info')
    }
  }, {
    ...signedIn,
    // One uri alone is not made a list of by the framework.
    query: t.Object({ uri: t.Union([ANY_URI, t.Array(ANY_URI, { minItems: 1, maxItems: MAX_FEED_INFO })]) }),
    detail: {
      description: `Up to ${MAX_FEED_INFO} feeds by address (repeat uri), such as the account's saved ones: { data: [feed] }, each as in GET /feeds/explore, in `
        + 'the order asked. Feeds that are not known, and addresses that are not a feed\'s, are left out. Errors: 429 RATE_LIMITED, 503 TRY_AGAIN.',
    },
  })
  .get('/feeds/posts', async ({ user, query, headers, set }: any) => {
    // What one reader is shown, and for a personal feed what it knows of them, is never for a cache that others share.
    set.headers['cache-control'] = 'private, no-store'
    if (!mayReadFeeds(user.userId)) return tooMany(set, headers)
    const { uri } = query
    const personal = query.personal === '1'
    const owner = { userId: user.userId, uri, personal }
    const cursor = query.cursor ? openCursor(query.cursor, owner) : undefined
    if (cursor === null) {
      set.status = 400
      return apiError('INVALID_CURSOR', translate(localeFromHeaders(headers), 'feeds.badCursor'))
    }
    try {
      // Read meanwhile. Without them the page still answers, and says of nobody that they are followed.
      const followsUnavailable = (error: unknown) => {
        console.warn('[feeds] follows unavailable:', error)
        return new Set<string>()
      }
      const follows = resolveFollowedAuthorIds(user).then(withOriginalAccounts).catch(followsUnavailable)
      const own = await publishedFeed(uri)
      if (own) {
        // Made here: its posts on the fediverse too, which the feed's ATProto side can't have.
        const others = own.userId === user.userId ? undefined
          : { maker: await accountOf(own.userId).catch(() => null) ?? undefined, makerId: own.userId, follows: await follows }
        const page = await readFeedPosts(user, { ...own.rules, limit: Math.min(query.limit ?? 20, 30), ...(cursor ? { cursor } : {}) }, others)
        if (!page) {
          set.status = 400
          return apiError('INVALID_CURSOR', translate(localeFromHeaders(headers), 'feeds.badCursor'))
        }
        const followed = await followedAmong(page.items.map(item => item.authorWebId), await follows).catch(followsUnavailable)
        return {
          status: 'ok', items: page.items.map(item => followed.has(item.authorWebId) ? { ...item, viewerFollowsAuthor: true } : item),
          hasMore: page.hasMore, nextCursor: page.nextCursor ? sealCursor(page.nextCursor, owner) : null, arriving: page.arriving ? 1 : 0,
        }
      }
      // What the reader hides is asked for now too, not once the posts are here.
      const moderation = readFeedModeration(user)
      moderation.catch(() => undefined)
      const started = Date.now()
      const page = await feedPosts(uri, { limit: query.limit ?? 20, cursor, ...(personal ? { viewer: user.getWebId() } : {}) })
      const listedAt = Date.now()
      const arriving = await waitForPosts(page.uris)
      const hereAt = Date.now()
      const posts = await feedPostsByUri(page.uris, user, { context: 'feeds', lastKnown: true, counts: page.counts, moderation })
      const followed = await followedAmong(posts.map(item => item.authorWebId), await follows).catch(followsUnavailable)
      const items = posts.map((item) => {
        const feedToken = page.tokens.get(item.atUri ?? '')
        return { ...item, ...(followed.has(item.authorWebId) ? { viewerFollowsAuthor: true } : {}), ...(feedToken ? { feedToken } : {}) }
      })
      const nextCursor = page.cursor ? sealCursor(page.cursor, owner) : null
      // Where the time went, in ms: asking the feed, its posts arriving, and what is shown with them.
      console.log('[feeds] posts ready', JSON.stringify({ listing: listedAt - started, arriving: hereAt - listedAt, details: Date.now() - hereAt, items: items.length }))
      return { status: page.status, items, hasMore: nextCursor !== null, nextCursor, arriving }
    } catch (error) {
      return unavailable(set, headers, error, 'posts')
    }
  }, {
    ...signedIn,
    query: t.Object({
      uri: FEED_URI,
      cursor: t.Optional(t.String({ minLength: 1, maxLength: MAX_FEED_CURSOR })),
      limit: t.Optional(t.Numeric({ minimum: 1, maximum: MAX_FEED_POSTS })),
      personal: t.Optional(t.Literal('1')),
    }),
    detail: {
      description: 'A page of a custom feed in the feed\'s own order: { status, items, hasMore, nextCursor, arriving }. Items are posts as in GET /at/feed, with '
        + 'the account\'s blocks, mutes, filters (those for feeds) and content settings applied, so a page can be empty and have more after it. Their like, repost and reply counts add up Bluesky and the fediverse, each person once. '
        + 'viewerFollowsAuthor: true on posts by people the account follows; it is missing on others, and on all when the follows can\'t be read. '
        + 'feedToken, with personal=1 only: to send back with POST /feeds/feedback on that post. status: ok; sign-in (the feed '
        + 'gives nothing useful without knowing who reads); gone; unavailable. arriving: how many posts of the page are still being taken in, so asking for the same page again '
        + 'shortly shows more; some never come. personal=1 tells the feed\'s operator which account reads: send it only when the person chose that. '
        + 'A nextCursor works only for the same account, feed and personal. Errors: 400 INVALID_CURSOR, 429 RATE_LIMITED, 503 TRY_AGAIN.',
    },
  })
  .get('/feeds/published', async ({ user, query, headers, set }: any) => {
    if (!mayReadFeeds(user.userId)) return tooMany(set, headers)
    try {
      const feed = await publishedFeed(query.uri)
      if (!feed) {
        set.status = 404
        return apiError('FEED_NOT_FOUND', translate(localeFromHeaders(headers), 'ownFeeds.notFound'))
      }
      const { together, order } = feed.rules
      const maker = await accountOf(feed.userId).catch(() => null)
      const include = await openToOthers(maker, feed.rules.include)
      return { data: { banner: feed.banner, include, together: together === true, order: order ?? 'newest', accounts: await accountsIn([{ include, exclude: [] }]) } }
    } catch (error) {
      return unavailable(set, headers, error, 'published')
    }
  }, {
    ...signedIn,
    query: t.Object({ uri: FEED_URI }),
    detail: {
      description: 'What GET /feeds/info can\'t say of a feed made and published here: { data: { banner, include, together, order, accounts } }, as in GET /feeds/mine. '
        + 'What stays out of it is not told. Errors: 404 FEED_NOT_FOUND (any feed made elsewhere), 429 RATE_LIMITED, 503 TRY_AGAIN.',
    },
  })
  .post('/feeds/feedback', async ({ user, body, headers, set }: any) => {
    if (!maySendFeedback(user.userId)) return tooMany(set, headers)
    return { status: await sendFeedback(user.getWebId(), body) }
  }, {
    ...signedIn,
    body: t.Object({
      uri: FEED_URI,
      post: POST_URI,
      event: t.Union([t.Literal('more'), t.Literal('less')]),
      token: t.Optional(t.String({ minLength: 1, maxLength: MAX_FEED_TOKEN })),
    }),
    detail: {
      description: 'Tells a feed to show the account more or less like a post: { uri: the feed, post: the post\'s at:// address, event: more | less, token: the item\'s feedToken if it has one }. '
        + 'The feed\'s operator learns which account it is: offer it only where the person let the feed know them (personal=1) and the feed has takesFeedback. '
        + 'Answers { status }: sent; refused (the feed takes no feedback, or the account has no ATProto identity); unavailable. Errors: 429 RATE_LIMITED.',
    },
  })

export default feedsPlugin
