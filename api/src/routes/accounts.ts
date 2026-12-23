import Elysia, { t } from 'elysia'
import { HTTPError } from 'ky'
import { apiError } from '../errors'
import { localeFromHeaders, translate } from '../i18n'
import { AccountNotFound, accountProfile, follow, FollowSelf, sentFollowRequest, unfollow } from '../services/AccountProfiles'
import { resolveFollowedAuthorIds } from './atBridge'
import setupPlugin from './setup'
import { signedIn } from './elysiaCompat'

// An actor URI, @user@host, a DID or a Bluesky handle.
const ACCOUNT_ID = t.String({ minLength: 3, maxLength: 2048 })
const RELATIONSHIPS = { followed: (user: any) => resolveFollowedAuthorIds(user), requested: sentFollowRequest }

function failWith(set: any, headers: any, error: unknown, label: string) {
  const locale = localeFromHeaders(headers)
  if (error instanceof AccountNotFound) {
    set.status = 404
    return apiError('ACCOUNT_NOT_FOUND', translate(locale, 'accounts.notFound'))
  }
  if (error instanceof FollowSelf) {
    set.status = 400
    return apiError('FOLLOW_SELF', translate(locale, 'accounts.followSelf'))
  }
  console.error(`[accounts] ${label} failed`, error instanceof HTTPError ? error.response.status : error)
  set.status = 502
  return apiError('PROVIDER_UNAVAILABLE', translate(locale, 'follow.failed'))
}

/** Another account's profile, read from where it lives, with this account's follow and bell; follow and unfollow. */
const accountsPlugin = new Elysia({ name: 'accounts' })
  .use(setupPlugin)
  .get('/accounts/profile', async ({ user, set, headers, query }: any) => {
    try {
      return { data: await accountProfile(user, query.id, RELATIONSHIPS) }
    } catch (error) {
      return failWith(set, headers, error, 'profile')
    }
  }, {
    ...signedIn,
    query: t.Object({ id: ACCOUNT_ID }),
    detail: {
      description: 'Another account\'s profile by actor URI, @user@host, DID or Bluesky handle: name, handle, pictures, bio, '
        + 'counts, protocol (activitypub, atproto or both, both sides of the link checked), locked, following, requested, the bell '
        + '(alerts) and who may turn it on (alertsAllow). 404 ACCOUNT_NOT_FOUND.',
    },
  })
  .post('/accounts/follow', async ({ user, set, headers, body }: any) => {
    try {
      return { data: await follow(user, body.id) }
    } catch (error) {
      return failWith(set, headers, error, 'follow')
    }
  }, {
    ...signedIn,
    body: t.Object({ id: ACCOUNT_ID }),
    detail: { description: 'Follows the account by one path (ActivityPub when it has an actor, else Bluesky): { following, requested }.' },
  })
  .post('/accounts/unfollow', async ({ user, set, headers, body }: any) => {
    try {
      return { data: await unfollow(user, body.id) }
    } catch (error) {
      return failWith(set, headers, error, 'unfollow')
    }
  }, {
    ...signedIn,
    body: t.Object({ id: ACCOUNT_ID }),
    detail: { description: 'Unfollows the account on both networks: { following: false }.' },
  })

export default accountsPlugin
