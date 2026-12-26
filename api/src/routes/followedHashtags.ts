import Elysia, { t } from 'elysia'
import { apiError } from '../errors'
import { type ApiLocale, localeFromHeaders, translate } from '../i18n'
import { readFollowedHashtags, setHashtagFollowed } from '../services/followedHashtags'
import { ProviderAccountError } from '../services/ProviderAccount'
import { normalizeHashtag } from '../utils/hashtags'
import setupPlugin from './setup'
import { signedIn } from './elysiaCompat'

// The provider's answers an app can act on; anything else is the provider being unavailable (502).
const KNOWN: Record<number, { code: string, key: string }> = {
  400: { code: 'INVALID_HASHTAG', key: 'followedHashtags.invalid' },
  401: { code: 'POD_SESSION_EXPIRED', key: 'onboarding.podSessionExpired' },
  // The account has not approved Memory's moderation permission, which opens the Pod's preferences (not an ended session).
  403: { code: 'HASHTAGS_ACCESS_REQUIRED', key: 'followedHashtags.accessRequired' },
}

function failWith(set: any, locale: ApiLocale, error: unknown, label: string) {
  const known = error instanceof ProviderAccountError ? KNOWN[error.status] : undefined
  if (!known) {
    console.error(`[followed-hashtags] ${label} failed`, error instanceof ProviderAccountError ? error.type : error)
    set.status = 502
    return apiError('PROVIDER_UNAVAILABLE', translate(locale, 'onboarding.providerUnavailable'))
  }
  set.status = (error as ProviderAccountError).status
  return apiError(known.code, translate(locale, known.key))
}

const followedHashtagsPlugin = new Elysia({ name: 'followedHashtags' })
  .use(setupPlugin)
  .get('/hashtags/follows', async ({ user, set, headers }: any) => {
    try {
      return { data: { hashtags: await readFollowedHashtags(user) } }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'list')
    }
  }, {
    ...signedIn,
    detail: { description: 'The hashtags the account follows, kept on its Pod: lower case, without the #. Posts with them are in GET /at/feed?mode=foryou. Errors: 403 HASHTAGS_ACCESS_REQUIRED.' },
  })
  .post('/hashtags/follows', async ({ user, body, set, headers }: any) => {
    const locale = localeFromHeaders(headers)
    const tag = normalizeHashtag(body.tag)?.slice(1)
    if (!tag) {
      set.status = 400
      return apiError('INVALID_HASHTAG', translate(locale, 'followedHashtags.invalid'))
    }
    try {
      return { data: { hashtags: await setHashtagFollowed(user, tag, body.follow) } }
    } catch (error) {
      return failWith(set, locale, error, 'change')
    }
  }, {
    ...signedIn,
    body: t.Object({ tag: t.String({ minLength: 1, maxLength: 65 }), follow: t.Boolean() }),
    detail: { description: 'Follows (follow: true) or unfollows (follow: false) one hashtag, with or without its #. Answers the whole list. Errors: 400 INVALID_HASHTAG (also past the Pod\'s limit of 500), 403 HASHTAGS_ACCESS_REQUIRED.' },
  })

export default followedHashtagsPlugin
