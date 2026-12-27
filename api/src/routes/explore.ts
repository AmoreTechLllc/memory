import Elysia, { t } from 'elysia'
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { onboardingPreferences } from '../db/schema'
import { apiError } from '../errors'
import { localeFromHeaders, translate } from '../i18n'
import { tagsForInterests } from '../interests'
import { CATEGORIES, MAX_LINKS, MAX_POPULAR, MAX_TRENDS, maySearch, popularPosts, popularTags, readerLanguages, searchPeople, suggestedPeople, trending, trendingLinks, type Viewer } from '../services/Explore'
import { highlightsFor, MAX_HIGHLIGHTS } from '../services/Highlights'
import { MarkedAccounts } from '../services/blockMarks'
import { feedPostsByUri, resolveFollowedAuthorIds, resolveHiddenSubjects } from './atBridge'
import setupPlugin from './setup'
import { signedIn } from './elysiaCompat'

const MAX_SUGGESTED = 20
const categoryQuery = t.Optional(t.Union(CATEGORIES.map(category => t.Literal(category))))

/** Blocks must be known before people are listed; without the follows, everyone shows as not followed. */
async function viewerOf(user: any): Promise<Viewer> {
  const [hidden, followed] = await Promise.all([
    resolveHiddenSubjects(user),
    resolveFollowedAuthorIds(user).catch((error) => {
      console.warn('[explore] follows unavailable:', error)
      return new Set<string>()
    }),
  ])
  const own = [typeof user.getWebId === 'function' ? user.getWebId() : null, user.atprotoDid]
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
    .map(id => id.toLowerCase())
  const named = [...(hidden ?? []), ...own]
  return { hidden: hidden instanceof MarkedAccounts ? hidden.with(named) : new Set(named), followed }
}

function unavailable(set: any, headers: any, error: unknown, label: string) {
  console.error(`[explore] ${label} failed:`, error instanceof Error ? error.message : error)
  set.status = 503
  return apiError('TRY_AGAIN', translate(localeFromHeaders(headers), 'explore.unavailable'))
}

/** The Explore page: people search, trending and suggested people, across every network the relays reach. */
const explorePlugin = new Elysia({ name: 'explore' })
  .use(setupPlugin)
  .get('/explore/people', async ({ user, query, headers, set }: any) => {
    const q = query.q.trim()
    if ([...q].length < 2) {
      set.status = 400
      return apiError('QUERY_TOO_SHORT', translate(localeFromHeaders(headers), 'explore.queryTooShort'))
    }
    if (!maySearch(user.userId)) {
      set.status = 429
      set.headers['retry-after'] = '60'
      return apiError('RATE_LIMITED', translate(localeFromHeaders(headers), 'explore.rateLimited'))
    }
    try {
      const { people, partial } = await searchPeople(q, await viewerOf(user))
      return { data: people, partial }
    } catch (error) {
      return unavailable(set, headers, error, 'people search')
    }
  }, {
    ...signedIn,
    query: t.Object({ q: t.String({ minLength: 1, maxLength: 100 }) }),
    detail: {
      description: 'People by name, handle or full address on the fediverse and Bluesky\'s network, without those the account '
        + 'blocks or mutes: { data: [{ id, protocol, actorUri, did, handle, name, avatarUrl, note, following }], partial }. '
        + 'Follow one with POST /accounts/follow { id }. partial is true when a source did not answer in time. '
        + 'Errors: 400 QUERY_TOO_SHORT, 429 RATE_LIMITED, 503 TRY_AGAIN.',
    },
  })
  .get('/explore/trending', async ({ query, headers, set }: any) => {
    try {
      return { data: await trending(query.limit ?? 10, query.category, readerLanguages(headers['accept-language'])) }
    } catch (error) {
      return unavailable(set, headers, error, 'trending')
    }
  }, {
    ...signedIn,
    query: t.Object({ limit: t.Optional(t.Numeric({ minimum: 1, maximum: MAX_TRENDS })), category: categoryQuery }),
    detail: {
      description: 'What clearly rises above its usual level, best first: { data: [{ name, tag, people, posts, networks, source, category }] }, of one '
        + `category when asked (${CATEGORIES.join(', ')}). The fediverse and ATProto are ranked apart and then put together by place, so `
        + 'neither buries the other. source relays: hashtags counted across the networks Paper reads, by different people in the last day. source bluesky: Bluesky\'s own '
        + 'trends, added after them. What is in the languages of Accept-Language, or in none known, '
        + 'comes before the rest. Only what Memory has posts with is listed: open tag with GET /at/feed?hashtag=. Errors: 503 TRY_AGAIN.',
    },
  })
  .get('/explore/popular-tags', async ({ query, headers, set }: any) => {
    try {
      return { data: await popularTags(query.limit ?? 10, query.category, readerLanguages(headers['accept-language'])) }
    } catch (error) {
      return unavailable(set, headers, error, 'popular hashtags')
    }
  }, {
    ...signedIn,
    query: t.Object({ limit: t.Optional(t.Numeric({ minimum: 1, maximum: MAX_TRENDS })), category: categoryQuery }),
    detail: {
      description: 'The hashtags most people use now, rising or not: the same entries and order of languages as GET /explore/trending, '
        + 'which may hold some of them too. Errors: 503 TRY_AGAIN.',
    },
  })
  .get('/explore/popular', async ({ user, query, headers, set }: any) => {
    try {
      const popular = new Map((await popularPosts(query.category, readerLanguages(headers['accept-language']))).map(post => [post.uri, post]))
      const items = (await feedPostsByUri([...popular.keys()], user)).slice(0, query.limit ?? 20)
      return {
        data: items.map((item) => {
          const { category, networks } = popular.get(item.atUri ?? '') ?? popular.get(item.objectUri ?? '') ?? { category: null, networks: [] }
          return { item, category, networks }
        }),
      }
    } catch (error) {
      return unavailable(set, headers, error, 'popular posts')
    }
  }, {
    ...signedIn,
    query: t.Object({ limit: t.Optional(t.Numeric({ minimum: 1, maximum: MAX_POPULAR })), category: categoryQuery }),
    detail: {
      description: 'Posts popular now on the fediverse and ATProto, by likes, reposts, replies and quotes against age, best first, one per '
        + 'author, those in the languages of Accept-Language before others: { data: [{ item, category, networks }] }. '
        + 'item is a post as in GET /at/feed, with the account\'s blocks, mutes, filters and content settings applied. networks has both '
        + 'when the post is bridged. Errors: 503 TRY_AGAIN.',
    },
  })
  .get('/explore/highlights', async ({ user, query, headers, set }: any) => {
    try {
      const [followed, hidden] = await Promise.all([
        resolveFollowedAuthorIds(user).catch((error) => {
          console.warn('[explore] follows unavailable:', error)
          return new Set<string>()
        }),
        resolveHiddenSubjects(user).then(known => known ?? new Set<string>(), (error) => {
          console.warn('[explore] blocks unavailable:', error)
          return null
        }),
      ])
      return {
        data: await highlightsFor({
          followed, hidden, languages: readerLanguages(headers['accept-language']), limit: query.limit ?? 10,
          posts: uris => feedPostsByUri(uris, user, { context: 'home' }),
        }),
      }
    } catch (error) {
      return unavailable(set, headers, error, 'highlights')
    }
  }, {
    ...signedIn,
    query: t.Object({ limit: t.Optional(t.Numeric({ minimum: 1, maximum: MAX_HIGHLIGHTS })) }),
    detail: {
      description: 'What the carousel on Home shows, the kinds in turn: videos, links and podcasts from public posts of the last days '
        + '(podcasts: the last week), by how many people shared them, reactions and age, with those by people the account follows first in weight: '
        + '{ data: [{ kind: video | link | podcast, url, title, description, image, site, article, show, audio, durationSeconds, people, followed, source, item }] }. '
        + 'Podcasts also come from podcast platforms on both networks (Castopod, Funkwhale, PeerTube, TrueFans, VoxPort): popular episodes and new ones of popular shows. Those have a '
        + 'source, { platform, publishedAt, account: { id, handle } | null }, and item is null when no post shares them. '
        + 'item is a post that shares it, as in GET /at/feed, with the account\'s blocks, mutes, filters and content settings applied (word filters of episodes without a post are the app\'s to apply); nothing that needs a warning is listed. '
        + 'A video a post carries has no url, title or site of its own. audio is an episode\'s sound file, when its page gives one. Renewed every 5 minutes. Errors: 503 TRY_AGAIN.',
    },
  })
  .get('/explore/links', async ({ query, headers, set }: any) => {
    try {
      return { data: await trendingLinks(query.limit ?? 10, query.category, readerLanguages(headers['accept-language'])) }
    } catch (error) {
      return unavailable(set, headers, error, 'trending links')
    }
  }, {
    ...signedIn,
    query: t.Object({ limit: t.Optional(t.Numeric({ minimum: 1, maximum: MAX_LINKS })), category: categoryQuery }),
    detail: {
      description: 'Web pages many people on the fediverse shared in the last day, best first, those in the languages of Accept-Language '
        + 'before others: { data: [{ url, title, description, image, people, category }] }. people is the largest count of one server, not a sum. '
        + 'GET /link-preview says who made a page. Errors: 503 TRY_AGAIN.',
    },
  })
  .get('/explore/suggested', async ({ user, headers, set }: any) => {
    try {
      const [[saved], viewer] = await Promise.all([
        db.select({ interests: onboardingPreferences.interests }).from(onboardingPreferences)
          .where(eq(onboardingPreferences.userId, user.userId)).limit(1),
        viewerOf(user),
      ])
      return { data: await suggestedPeople(tagsForInterests(saved?.interests ?? []), MAX_SUGGESTED, viewer) }
    } catch (error) {
      return unavailable(set, headers, error, 'suggested people')
    }
  }, {
    ...signedIn,
    detail: {
      description: 'People to follow, from the account\'s saved interests, or popular accounts when it has none: the same '
        + 'entries as GET /explore/people, without those it follows, blocks or mutes. Where friend suggestions are on, it also has accounts that at least two people it follows '
        + 'follow, with their number in followedByCount. Errors: 503 TRY_AGAIN.',
    },
  })

export default explorePlugin
