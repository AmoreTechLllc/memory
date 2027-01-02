import Elysia, { t } from 'elysia'
import { apiError } from '../errors'
import { type ApiLocale, localeFromHeaders, translate } from '../i18n'
import { mayChangeChoices, mayListChoices, mayReadTaste } from '../services/Feeds'
import { getTasteChoices, ProviderAccountError, removeTasteChoice, saveTasteChoice } from '../services/ProviderAccount'
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { onboardingPreferences } from '../db/schema'
import { tasteOfPosts } from '../services/postMeanings'
import { feedPostsByUri, readablePosts } from './atBridge'
import setupPlugin from './setup'
import { signedIn } from './elysiaCompat'

// The provider's answers an app can act on; anything else is the provider being unavailable (502).
const KNOWN: Record<number, { code: string, key: string }> = {
  400: { code: 'INVALID_CHOICE', key: 'tasteChoices.invalid' },
  401: { code: 'POD_SESSION_EXPIRED', key: 'onboarding.podSessionExpired' },
  // The account has not approved Memory's moderation permission, which opens the Pod's preferences (not an ended session).
  403: { code: 'CHOICES_ACCESS_REQUIRED', key: 'tasteChoices.accessRequired' },
  503: { code: 'TRY_AGAIN', key: 'tasteChoices.tryAgain' },
}

function failWith(set: any, locale: ApiLocale, error: unknown, label: string) {
  const known = error instanceof ProviderAccountError ? KNOWN[error.status] : undefined
  if (!known) {
    // Never with the post it was about: what a person wants less of is nobody's business.
    console.error(`[taste-choices] ${label} failed`, error instanceof ProviderAccountError ? error.type : error instanceof Error ? error.name : 'unknown')
    set.status = 502
    return apiError('PROVIDER_UNAVAILABLE', translate(locale, 'onboarding.providerUnavailable'))
  }
  set.status = (error as ProviderAccountError).status
  return apiError(known.code, translate(locale, known.key))
}

function tooMany(set: any, locale: ApiLocale) {
  set.status = 429
  set.headers['retry-after'] = '60'
  return apiError('RATE_LIMITED', translate(locale, 'feeds.rateLimited'))
}

const POST = t.String({
  minLength: 8,
  maxLength: 2048,
  pattern: '^(https?://\\S+|at://did:(plc|web):[a-zA-Z0-9._:%-]+/app\\.bsky\\.feed\\.post/[A-Za-z0-9._:~-]+)$',
})
const PAGE = 30
const TASTE_WAIT_MS = 2000
const ERRORS = 'Errors: 403 CHOICES_ACCESS_REQUIRED, 429 RATE_LIMITED, 503 TRY_AGAIN.'

/** "More like this" and "Less like this". Kept privately in the account's Pod; nothing of them is stored or logged here. */
const tasteChoicesPlugin = new Elysia({ name: 'tasteChoices' })
  .use(setupPlugin)
  .get('/feeds/choices', async ({ user, query, set, headers }: any) => {
    set.headers['cache-control'] = 'private, no-store'
    if (!mayListChoices(user.userId)) return tooMany(set, localeFromHeaders(headers))
    try {
      const { max, days, choices } = await getTasteChoices(user)
      const from = query.offset ?? 0
      const page = choices.slice(from, from + PAGE)
      // Without the posts the choices can still be seen and taken back.
      const posts = await feedPostsByUri(page.map(({ post }) => post), user, { context: 'account', lastKnown: true }).catch((error: unknown) => {
        console.error('[taste-choices] posts failed', error instanceof Error ? error.name : 'unknown')
        return []
      })
      return { data: { max, days, total: choices.length, choices: page, posts, nextOffset: from + PAGE < choices.length ? from + PAGE : null } }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'list')
    }
  }, {
    ...signedIn,
    query: t.Object({ offset: t.Optional(t.Integer({ minimum: 0, maximum: 10_000 })) }),
    detail: {
      description: 'The posts the account wants more or less like, newest first, 30 at a time (offset). Private: kept on its Pod. '
        + '{ data: { total, max, days, choices: [{ post, event: more|less, reason: topic|person|post|null, at }], posts, nextOffset } }. '
        + `posts: those of them that can be shown, as in GET /at/feed; one that was deleted or is hidden is missing there. A choice is gone after \`days\` days. ${ERRORS}`,
    },
  })
  .get('/feeds/choices/taste', async ({ user, set, headers }: any) => {
    set.headers['cache-control'] = 'private, no-store'
    if (!mayReadTaste(user.userId)) return tooMany(set, localeFromHeaders(headers))
    try {
      const [{ days, choices }, [saved]] = await Promise.all([
        getTasteChoices(user),
        db.select({ interests: onboardingPreferences.interests }).from(onboardingPreferences).where(eq(onboardingPreferences.userId, user.userId)).limit(1),
      ])
      const posts = await readablePosts(choices.map(({ post }) => post))
      const known = choices.filter(({ post }) => posts.has(post))
      const { tastes, complete } = await tasteOfPosts(known.map(({ post }) => posts.get(post)!), TASTE_WAIT_MS)
      return {
        data: {
          days,
          complete,
          interests: saved?.interests ?? [],
          choices: known.map((choice, index) => ({ ...choice, author: posts.get(choice.post)!.authorWebId, ...tastes[index]! })),
        },
      }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'taste')
    }
  }, {
    ...signedIn,
    detail: {
      description: 'What the app orders For You by on the phone: { data: { choices: [{ post, event, reason, at, author, numbers, about }], interests, days, complete } }. '
        + 'The account\'s choices whose posts are still there, with their authors, their meaning (numbers) and what they are about, as `taste` in GET /at/feed, '
        + `and the ids of its interests. Not complete while some posts are still being read: ask again in a while. ${ERRORS}`,
    },
  })
  .post('/feeds/taste', async ({ user, body, set, headers }: any) => {
    set.headers['cache-control'] = 'private, no-store'
    if (!mayReadTaste(user.userId)) return tooMany(set, localeFromHeaders(headers))
    try {
      const uris = [...new Set<string>(body.posts)]
      const posts = await readablePosts(uris)
      const known = uris.filter(uri => posts.has(uri))
      const { tastes, complete } = await tasteOfPosts(known.map(uri => posts.get(uri)!), TASTE_WAIT_MS)
      return { data: { complete, posts: known.map((post, index) => ({ post, ...tastes[index]! })) } }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'taste')
    }
  }, {
    ...signedIn,
    body: t.Object({ posts: t.Array(POST, { minItems: 1, maxItems: 50 }) }),
    detail: {
      description: 'What public posts that are on screen are about, for those whose meaning wasn\'t known yet when their page was read: { posts: [address] } → '
        + '{ data: { posts: [{ post, numbers, about }], complete } }. Posts that are gone or not public are left out. The app says nothing of what the person did with them. '
        + `Not complete while some are still being read: ask again in a while. ${ERRORS}`,
    },
  })
  .post('/feeds/choices', async ({ user, body, set, headers }: any) => {
    const locale = localeFromHeaders(headers)
    if (!mayChangeChoices(user.userId)) return tooMany(set, locale)
    try {
      const { choices } = await saveTasteChoice(user, { post: body.post, event: body.event, reason: body.reason ?? null })
      return { data: { total: choices.length } }
    } catch (error) {
      return failWith(set, locale, error, 'save')
    }
  }, {
    ...signedIn,
    body: t.Object({
      post: POST,
      event: t.Union([t.Literal('more'), t.Literal('less')]),
      reason: t.Optional(t.Union([t.Literal('topic'), t.Literal('person'), t.Literal('post'), t.Null()])),
    }),
    detail: {
      description: 'Keeps that the account wants more or less like a post of either network (post: its at:// or https:// address), in place of an earlier choice on it. '
        + `reason: what about it, if the person said: its topic, its author, or only this post. It tells no feed and no author (a custom feed is told with POST /feeds/feedback). Answers { data: { total } }. Errors: 400 INVALID_CHOICE, 429 RATE_LIMITED, 403 CHOICES_ACCESS_REQUIRED, 503 TRY_AGAIN.`,
    },
  })
  .delete('/feeds/choices', async ({ user, body, set, headers }: any) => {
    const locale = localeFromHeaders(headers)
    if (body.all !== true && !body.post) {
      set.status = 400
      return apiError('INVALID_CHOICE', translate(locale, 'tasteChoices.invalid'))
    }
    if (!mayChangeChoices(user.userId)) return tooMany(set, locale)
    try {
      const { choices } = await removeTasteChoice(user, body.all === true ? { all: true } : { post: body.post })
      return { data: { total: choices.length } }
    } catch (error) {
      return failWith(set, locale, error, 'remove')
    }
  }, {
    ...signedIn,
    body: t.Object({ post: t.Optional(POST), all: t.Optional(t.Boolean()) }),
    detail: { description: `Takes back the choice on one post ({ post }), or every choice ({ all: true }). Answers { data: { total } }: how many are left. ${ERRORS}` },
  })

export default tasteChoicesPlugin
