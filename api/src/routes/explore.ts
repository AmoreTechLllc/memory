import Elysia, { t } from 'elysia'
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { onboardingPreferences } from '../db/schema'
import { apiError } from '../errors'
import { localeFromHeaders, translate } from '../i18n'
import { tagsForInterests } from '../interests'
import { CATEGORIES, keptLinks, keptPopularPosts, keptPopularTags, keptTrending, MAX_LINKS, MAX_POPULAR, MAX_TRENDS, mayOpenLink, maySearch, otherCoverage, readerLanguages, searchPeople, suggestedPeople, type Viewer } from '../services/Explore'
import { noteCredits } from '../services/authorArticles'
import { conversationOrder, postsAbout, someMissing } from '../services/linkConversation'
import { fetchLinkPreview } from '../services/LinkPreviewService'
import { pageAuthorsFor } from '../services/pageAuthors'
import { lookAhead, lookForAccountsBehind, namedAccount } from '../services/knownAccounts'
import { takeInAuthorPosts } from '../services/Discovery'
import { accountIds, pageSite, peopleOfSite, siteIds } from '../services/pageSite'
import { ENTITY_ID, entityPage, KEEP_PAGES_DAYS, trendNews } from '../services/entities'
import { sentFollowRequest } from '../services/AccountProfiles'
import { isPublicHttpUrl } from '../utils/urlGuards'
import { highlightsFor, MAX_HIGHLIGHTS } from '../services/Highlights'
import { readerTopics } from '../services/readerTopics'
import { MarkedAccounts, withoutBlocked } from '../services/blockMarks'
import { getTasteChoices } from '../services/ProviderAccount'
import { withCopiesOf } from '../services/bridgedCopies'
import { postsOfUnwanted, searchedPeople, withoutLabelled } from '../services/recommended'
import { hiddenRepostersOrNone } from '../services/hiddenReposts'
import { feedPostsByUri, lookupActorNames, queryFeedCandidates, resolveFollowedAuthorIds, resolveHiddenSubjects } from './atBridge'
import setupPlugin from './setup'
import { signedIn } from './elysiaCompat'

const MAX_SUGGESTED = 20
/** Some of them may be left out for the reader. */
const MAX_LOOKED_AT = 30
/** How many of the people a search finds are looked up before anyone opens them. */
const LOOKED_AHEAD = 3
/** How long someone's page waits for their account; the app asks for it again when it comes later. */
const ACCOUNT_PATIENCE_MS = 1_000
const RELATIONSHIPS = { followed: (user: any) => resolveFollowedAuthorIds(user), requested: sentFollowRequest }
/** The handle too: a bridged account's names the server it is from. */
const idsOfPerson = ({ actorUri, did, handle }: { actorUri: string | null, did: string | null, handle: string | null }) => [actorUri, did, handle]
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

/** How long suggestions wait for what the account wants less of. */
const TASTE_WAIT_MS = 1_500
const MAX_UNWANTED = 100

/** The people the account asked for less of ("Less like this", because of the person), lower case. Never throws: nobody when its Pod doesn't say in time. */
async function unwantedPeople(user: any): Promise<Set<string>> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<Set<string>>((resolve) => { timer = setTimeout(() => resolve(new Set()), TASTE_WAIT_MS) })
  const read = async () => {
    const uris = postsOfUnwanted((await getTasteChoices(user)).choices).slice(0, MAX_UNWANTED)
    const dids = uris.flatMap(uri => /^at:\/\/(did:[^/]+)\//.exec(uri)?.[1] ?? [])
    const posts = uris.filter(uri => !uri.startsWith('at://'))
    const rows = posts.length ? await queryFeedCandidates({ fetchLimit: posts.length * 2, uris: posts }) : []
    return new Set([...withCopiesOf([...dids, ...rows.map(row => row.authorWebId)])].map(id => id.toLowerCase()))
  }
  // Without what it is about: what a person wants less of is nobody's business.
  const known = read().catch((error) => {
    console.warn('[explore] taste choices unavailable:', error instanceof Error ? error.name : 'unknown')
    return new Set<string>()
  })
  return Promise.race([known, late]).finally(() => clearTimeout(timer))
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
      const { people, partial } = await searchPeople(q, viewerOf(user))
      // Whoever is opened next is most likely among the first: who they are is looked up, and their posts are taken in.
      const first = people.slice(0, LOOKED_AHEAD)
      lookAhead(first.flatMap(({ did }) => did ?? []))
      for (const { actorUri, did } of first) if (actorUri || did) void takeInAuthorPosts(actorUri ? { actorUri } : { did: did! })
      return { data: await searchedPeople(user, q, await withoutBlocked(user, people, idsOfPerson)), partial }
    } catch (error) {
      return unavailable(set, headers, error, 'people search')
    }
  }, {
    ...signedIn,
    query: t.Object({ q: t.String({ minLength: 1, maxLength: 100 }) }),
    detail: {
      description: 'People by name, handle or full address on the fediverse and Bluesky\'s network, without those the account '
        + 'blocks or mutes, or who block it, and without those its labelers\' labels hide (unless q is their whole handle or DID); one behind a warning comes without picture: { data: [{ id, protocol, actorUri, did, handle, name, avatarUrl, note, following }], partial }. '
        + 'Follow one with POST /accounts/follow { id }. partial is true when a source did not answer in time. '
        + 'Errors: 400 QUERY_TOO_SHORT, 429 RATE_LIMITED, 503 TRY_AGAIN.',
    },
  })
  .get('/explore/trending', async ({ query, headers, set }: any) => {
    try {
      return { data: await keptTrending(query.limit ?? 10, query.category, readerLanguages(headers['accept-language'])) }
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
      return { data: await keptPopularTags(query.limit ?? 10, query.category, readerLanguages(headers['accept-language'])) }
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
      const popular = new Map((await keptPopularPosts(query.category, readerLanguages(headers['accept-language']), query.across === 'day')).map(post => [post.uri, post]))
      const items = (await feedPostsByUri([...popular.keys()], user, { publicFeed: true })).slice(0, query.limit ?? 20)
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
    query: t.Object({ limit: t.Optional(t.Numeric({ minimum: 1, maximum: MAX_POPULAR })), category: categoryQuery, across: t.Optional(t.Literal('day')) }),
    detail: {
      description: 'Posts popular now on the fediverse and ATProto, by likes, reposts, replies and quotes against age, best first, one per '
        + 'author, those in the languages of Accept-Language before others: { data: [{ item, category, networks }] }. '
        + 'item is a post as in GET /at/feed, with the account\'s blocks, mutes, filters and content settings applied. networks has both '
        + 'when the post is bridged. With across=day the order is not of this hour: each four hours of the last day take turns, each giving the post '
        + 'most people reached, so what was liked while the reader slept, on another continent above all, stands beside what is liked now. '
        + 'Errors: 503 TRY_AGAIN.',
    },
  })
  .get('/explore/highlights', async ({ user, query, headers, set }: any) => {
    try {
      const [followed, topics, hiddenReposters, hidden] = await Promise.all([
        resolveFollowedAuthorIds(user).catch((error) => {
          console.warn('[explore] follows unavailable:', error)
          return new Set<string>()
        }),
        readerTopics(user),
        hiddenRepostersOrNone(user),
        resolveHiddenSubjects(user).then(known => known ?? new Set<string>(), (error) => {
          console.warn('[explore] blocks unavailable:', error)
          return null
        }),
      ])
      const highlights = await highlightsFor({
        followed, hidden, hiddenReposters, topics, languages: readerLanguages(headers['accept-language']), limit: query.limit ?? 10,
        posts: uris => feedPostsByUri(uris, user, { context: 'home', publicFeed: true }),
      })
      const reposters = [...new Set(highlights.flatMap(({ repostedBy }) => repostedBy))]
      const names = await lookupActorNames(reposters, reposters).catch((error) => {
        console.warn('[explore] reposters could not be named:', error instanceof Error ? error.message : error)
        return new Map() as Awaited<ReturnType<typeof lookupActorNames>>
      })
      return {
        data: await Promise.all(highlights.map(async highlight => ({
          ...highlight,
          // One that has no name to show is left out: an address says little on a slide.
          repostedBy: highlight.repostedBy.flatMap((id) => {
            const name = names.get(id)?.name || names.get(id)?.handle
            return name ? [{ id, name, avatar: names.get(id)?.avatar ?? null }] : []
          }),
          authors: await pageAuthorsFor(highlight.authors, user, { followed: async () => followed }),
        }))),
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
        + '{ data: [{ kind: video | link | podcast, url, title, description, image, site, article, authors, authorName, show, audio, durationSeconds, people, followed, repostedBy, topic, captions, source, item }] }. '
        + 'Videos also count for more when people the account follows reposted them (repostedBy: [{ id, name, avatar }]; the post itself is always its author\'s own) or when they are about '
        + 'a hashtag it follows or features or an interest it chose (topic, without the #), by hashtags, words, descriptions and the page. captions are the languages of a video\'s captions, null when not known. '
        + 'authors are the accounts that made the page, as in GET /link-preview (requested is not looked up here); who shares it is in item. '
        + 'Podcasts also come from podcast platforms on both networks (Castopod, Funkwhale, PeerTube, TrueFans, VoxPort): popular episodes and new ones of popular shows. Those have a '
        + 'source, { platform, publishedAt, account: { id, handle } | null }, and item is null when no post shares them. '
        + 'item is a post that shares it, as in GET /at/feed, with the account\'s blocks, mutes, filters and content settings applied (word filters of episodes without a post are the app\'s to apply); nothing that needs a warning is listed. '
        + 'A video a post carries has no url, title or site of its own. audio is an episode\'s sound file, when its page gives one. Renewed every 5 minutes. Errors: 503 TRY_AGAIN.',
    },
  })
  .get('/explore/links', async ({ query, headers, set }: any) => {
    try {
      const links = await keptLinks(query.limit ?? 10, query.category, readerLanguages(headers['accept-language']))
      for (const { url, coverage } of links) for (const page of [url, ...coverage.map(other => other.url)]) void noteCredits(page)
      lookForAccountsBehind()
      return { data: links }
    } catch (error) {
      return unavailable(set, headers, error, 'trending links')
    }
  }, {
    ...signedIn,
    query: t.Object({ limit: t.Optional(t.Numeric({ minimum: 1, maximum: MAX_LINKS })), category: categoryQuery }),
    detail: {
      description: 'Web pages many people on the fediverse and ATProto shared in the last day, best first, those in the languages of Accept-Language '
        + 'before others: { data: [{ url, title, description, image, people, networks, category, coverage, names }] }. names has the people, places and other things a title names, as far as it is sure who is meant: [{ id, start, length, name, description, kind, picture }], start and length in UTF-16 units; GET /explore/entity opens one. Pages of several sites about one event come as one entry, the others in its coverage: [{ url, title, description, image, people }]. people is the largest count of one fediverse server plus the count on ATProto. '
        + 'GET /link-preview says who made a page. Errors: 503 TRY_AGAIN.',
    },
  })
  .get('/explore/link', async ({ user, query, headers, set }: any) => {
    if (!isPublicHttpUrl(query.url)) {
      set.status = 400
      return apiError('NOT_A_PAGE', translate(localeFromHeaders(headers), 'explore.notAPage'))
    }
    if (!mayOpenLink(user.userId)) {
      set.status = 429
      set.headers['retry-after'] = '60'
      return apiError('RATE_LIMITED', translate(localeFromHeaders(headers), 'explore.rateLimited'))
    }
    try {
      const uris = await postsAbout(query.url)
      const [items, waiting, viewer, page, found, coverage] = await Promise.all([
        feedPostsByUri(uris, user, { publicFeed: true }),
        someMissing(uris),
        viewerOf(user).catch(() => null),
        uris.length ? fetchLinkPreview(query.url).catch(() => null) : null,
        pageSite(query.url),
        otherCoverage(query.url),
      ])
      // Without the reader's blocks, a site they may have blocked isn't shown.
      const [site = null] = found && viewer && !siteIds(found).some(id => viewer.hidden.has(id.toLowerCase())) ? await withoutBlocked(user, [found], siteIds) : []
      const [people, [account]] = await Promise.all([
        site ? peopleOfSite(site, items.map(item => item.authorWebId)) : new Set<string>(),
        site ? pageAuthorsFor([site.account], user, RELATIONSHIPS) : [],
      ])
      if (items.length) void noteCredits(query.url)
      return { data: { posts: conversationOrder(items, viewer?.followed ?? new Set(), page?.title ?? null, people), waiting, site: site && account ? { account, packs: site.packs } : null, coverage } }
    } catch (error) {
      return unavailable(set, headers, error, 'link conversation')
    }
  }, {
    ...signedIn,
    query: t.Object({ url: t.String({ minLength: 8, maxLength: 4096 }) }),
    detail: {
      description: 'Public posts on the fediverse and ATProto that link to a page, trending or not: { data: { posts: [{ item, followed, fromSite }], waiting, site, coverage } }. '
        + 'First those by people the account follows, then those by the site and its people (fromSite), then those that say something about the page, then bare links; one per author. item is a post as in '
        + 'GET /at/feed, with the account\'s blocks, mutes, filters and content settings applied. waiting is true while some posts are still on '
        + 'their way: ask again in a few seconds. site is the page\'s site on ATProto or the fediverse, as its domain or its own profile proves, with its starter packs on ATProto: { account, packs: [{ uri, name, description }] }, account as an author in GET /link-preview; null when there is none. coverage has the pages of other sites about the same event, as in GET /explore/links, while they trend. Errors: 400 NOT_A_PAGE, 429 RATE_LIMITED, 503 TRY_AGAIN.',
    },
  })
  .get('/explore/entity', async ({ user, query, headers, set }: any) => {
    try {
      const found = await entityPage(query.id, readerLanguages(headers['accept-language']))
      if (!found) {
        set.status = 404
        return apiError('NOT_IN_THE_NEWS', translate(localeFromHeaders(headers), 'explore.notInTheNews'))
      }
      const [viewer, confirmed] = await Promise.all([viewerOf(user).catch(() => null), namedAccount(found.entity, undefined, ACCOUNT_PATIENCE_MS)])
      // Without the reader's blocks, an account they may have blocked isn't shown.
      const shown = confirmed && viewer && !accountIds(confirmed).some(id => viewer.hidden.has(id.toLowerCase())) ? await withoutBlocked(user, [confirmed], accountIds) : []
      const [account] = await pageAuthorsFor(shown, user, RELATIONSHIPS)
      return { data: { ...found.page, account: account ?? null, accountPending: confirmed === undefined } }
    } catch (error) {
      return unavailable(set, headers, error, 'entity')
    }
  }, {
    ...signedIn,
    query: t.Object({ id: t.String({ pattern: ENTITY_ID.source }) }),
    detail: {
      description: 'A person, place, organisation, work or event that titles of trending pages name (names in GET /explore/links), by its Wikidata item: '
        + '{ data: { id, name, description, kind, picture, photo: { url, page } | null, intro, wikipedia, stories, others, account, accountPending } }. '
        + `stories are the pages that named it in the last ${KEEP_PAGES_DAYS} days, newest first, as [{ url, title, description, image, people, coverage }]; others are what those name too, as [{ id, name, description, kind, picture }]. `
        + 'photo.page is the picture\'s page on Wikimedia Commons, with its author and licence, and has to be linked where the picture is shown large. intro is the first paragraph of the article at wikipedia, under CC BY-SA 4.0, and has to be shown with that link; null when there is none yet. account, an author as in '
        + 'GET /link-preview, is only given when its own profile or Bluesky\'s verifiers confirm what Wikidata and Wikipedia say; while it is still being looked for it is null and accountPending true, so ask again soon. Posts about it: GET /at/feed?hashtag=&words=. '
        + 'Someone whose account is confirmed has a page without stories too. Errors: 404 NOT_IN_THE_NEWS for any other that no page named lately, 503 TRY_AGAIN.',
    },
  })
  .get('/explore/trend', async ({ query, headers, set }: any) => {
    try {
      return { data: await trendNews(query.name, readerLanguages(headers['accept-language'])) }
    } catch (error) {
      return unavailable(set, headers, error, 'trend')
    }
  }, {
    ...signedIn,
    query: t.Object({ name: t.String({ minLength: 1, maxLength: 120 }) }),
    detail: {
      description: 'What a trend or hashtag is about, from trending pages whose titles say it: { data: { about, stories, others } }. about is the person, place, '
        + 'organisation, work or event of that name, as in GET /explore/entity without stories, others and account; null when no such page names one, or two are called so. '
        + 'stories and others are as there. Both are empty when no page is about it. Errors: 503 TRY_AGAIN.',
    },
  })
  .get('/explore/suggested', async ({ user, headers, set }: any) => {
    try {
      const [[saved], viewer, unwanted] = await Promise.all([
        db.select({ interests: onboardingPreferences.interests }).from(onboardingPreferences)
          .where(eq(onboardingPreferences.userId, user.userId)).limit(1),
        viewerOf(user),
        unwantedPeople(user),
      ])
      const people = await suggestedPeople(tagsForInterests(saved?.interests ?? []), MAX_LOOKED_AT, viewer)
      const wanted = people.filter(person => !idsOfPerson(person).some(id => !!id && unwanted.has(id.toLowerCase())))
      return { data: (await withoutLabelled(user, await withoutBlocked(user, wanted, idsOfPerson), idsOfPerson)).slice(0, MAX_SUGGESTED) }
    } catch (error) {
      return unavailable(set, headers, error, 'suggested people')
    }
  }, {
    ...signedIn,
    detail: {
      description: 'People to follow, from the account\'s saved interests, or popular accounts when it has none: the same '
        + 'entries as GET /explore/people, without those it follows, blocks or mutes, and those its labelers\' labels hide or put behind a warning, and those it asked for less of (POST /feeds/choices, reason person). Where friend suggestions are on, it also has accounts that at least two people it follows '
        + 'follow, with their number in followedByCount. Errors: 503 TRY_AGAIN.',
    },
  })

export default explorePlugin
