import Elysia, { t } from 'elysia'
import { apiError } from '../errors'
import { type ApiLocale, localeFromHeaders, translate } from '../i18n'
import { changeSavedFeed, getSavedFeeds, ProviderAccountError } from '../services/ProviderAccount'
import setupPlugin from './setup'
import { signedIn } from './elysiaCompat'

// The provider's answers an app can act on; anything else is the provider being unavailable (502).
const KNOWN: Record<number, { code: string, key: string }> = {
  400: { code: 'INVALID_SAVED_FEED', key: 'savedFeeds.invalid' },
  401: { code: 'POD_SESSION_EXPIRED', key: 'onboarding.podSessionExpired' },
  // The account has not approved Memory's Pin feeds permission on the Pod (not an ended session).
  403: { code: 'FEEDS_ACCESS_REQUIRED', key: 'savedFeeds.accessRequired' },
  409: { code: 'NO_ATPROTO_ACCOUNT', key: 'savedFeeds.noAtprotoAccount' },
  503: { code: 'TRY_AGAIN', key: 'savedFeeds.tryAgain' },
}

function failWith(set: any, locale: ApiLocale, error: unknown, label: string) {
  const known = error instanceof ProviderAccountError ? KNOWN[error.status] : undefined
  if (!known) {
    console.error(`[saved-feeds] ${label} failed`, error instanceof ProviderAccountError ? error.type : error)
    set.status = 502
    return apiError('PROVIDER_UNAVAILABLE', translate(locale, 'onboarding.providerUnavailable'))
  }
  set.status = (error as ProviderAccountError).status
  return apiError(known.code, translate(locale, known.key))
}

const TYPE = t.Union([t.Literal('feed'), t.Literal('list'), t.Literal('timeline')])
const VALUE = t.String({ minLength: 1, maxLength: 2048 })

const savedFeedsPlugin = new Elysia({ name: 'savedFeeds' })
  .use(setupPlugin)
  .get('/feeds/saved', async ({ user, set, headers }: any) => {
    try {
      return { data: { items: await getSavedFeeds(user) } }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'list')
    }
  }, {
    ...signedIn,
    detail: { description: 'The account\'s saved and pinned feeds, kept the way Bluesky keeps them (savedFeedsPrefV2), so a Bluesky app signed in to the Pod shows the same list. items: [{ id, type: feed|list|timeline, value, pinned }], in order. An account with no list yet gets Following, pinned.' },
  })
  .post('/feeds/saved', async ({ user, body, set, headers }: any) => {
    try {
      if (body.remove !== true && typeof body.pinned !== 'boolean') {
        set.status = 400
        return apiError('INVALID_SAVED_FEED', translate(localeFromHeaders(headers), 'savedFeeds.invalid'))
      }
      const change = body.remove === true
        ? { type: body.type, value: body.value, remove: true as const }
        : { type: body.type, value: body.value, pinned: body.pinned as boolean }
      return { data: { items: await changeSavedFeed(user, change) } }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'change')
    }
  }, {
    ...signedIn,
    body: t.Object({ type: TYPE, value: VALUE, pinned: t.Optional(t.Boolean()), remove: t.Optional(t.Boolean()) }),
    detail: { description: 'Saves, pins or unpins one feed ({ type, value, pinned }), or removes it ({ type, value, remove: true }). value: an at:// feed generator or list, or "following". Answers the whole list. Errors: 400 INVALID_SAVED_FEED, 409 NO_ATPROTO_ACCOUNT, 503 TRY_AGAIN.' },
  })

export default savedFeedsPlugin
