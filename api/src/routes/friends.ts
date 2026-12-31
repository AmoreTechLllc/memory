import Elysia, { t } from 'elysia'
import { apiError } from '../errors'
import { localeFromHeaders, translate } from '../i18n'
import { AccountNotFound, requireOpenTo } from '../services/AccountProfiles'
import { FRIEND_VISIBILITIES, friendsPage, FriendsUnavailable, MAX_TOP_FRIENDS, saveFriendChoices } from '../services/friends'
import setupPlugin from './setup'
import { signedIn } from './elysiaCompat'

function failWith(set: any, headers: any, error: unknown) {
  const locale = localeFromHeaders(headers)
  if (error instanceof AccountNotFound) {
    set.status = 404
    return apiError('ACCOUNT_NOT_FOUND', translate(locale, 'accounts.notFound'))
  }
  if (!(error instanceof FriendsUnavailable)) console.error('[friends] failed', error)
  set.status = 503
  return apiError('TRY_AGAIN', translate(locale, 'accounts.friendsUnavailable'))
}

/** Friends (people who follow each other) and the top friends an account shows on its profile. */
const friendsPlugin = new Elysia({ name: 'friends' })
  .use(setupPlugin)
  .get('/accounts/friends', async ({ user, set, headers, query }: any) => {
    try {
      if (query.id) await requireOpenTo(user, query.id)
      return { data: await friendsPage(user, query.id ?? null, { cursor: query.cursor, q: query.q }) }
    } catch (error) {
      return failWith(set, headers, error)
    }
  }, {
    ...signedIn,
    query: t.Object({
      id: t.Optional(t.String({ minLength: 3, maxLength: 2048 })),
      cursor: t.Optional(t.String({ maxLength: 10, pattern: '^[0-9]+$' })),
      q: t.Optional(t.String({ maxLength: 100 })),
    }),
    detail: {
      description: 'The friends of an account (its actor URI, @user@host, DID or Bluesky handle; your own without `id`): people who follow '
        + 'each other, on either network. `top` holds the ones it put first, in its order, and comes with the first page; `items` all of '
        + 'them, the ones who are your friends too (`yours`) first. `q` searches names and handles. `total` is a lower bound when `more` is '
        + 'true. Nobody is listed when the account keeps its friends to itself. `visibility` is sent for your own. '
        + '404 ACCOUNT_NOT_FOUND, 503 TRY_AGAIN when the follow lists could not be read.',
    },
  })
  .put('/friends/top', async ({ user, set, headers, body }: any) => {
    try {
      return { data: await saveFriendChoices(user, body) }
    } catch (error) {
      return failWith(set, headers, error)
    }
  }, {
    ...signedIn,
    body: t.Object({
      top: t.Array(t.String({ minLength: 8, maxLength: 2048, pattern: '^(https?://|did:)' }), { maxItems: MAX_TOP_FRIENDS }),
      visibility: t.Union(FRIEND_VISIBILITIES.map(value => t.Literal(value))),
    }),
    detail: { description: `Sets your top friends, in order (at most ${MAX_TOP_FRIENDS}; anyone who isn't a friend is left out), and who sees your friends on your profile: everyone, friends or me. Answers with what was kept.` },
  })

export default friendsPlugin
