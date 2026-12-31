import Elysia, { t } from 'elysia'
import { HTTPError } from 'ky'
import { apiError } from '../errors'
import { localeFromHeaders, translate } from '../i18n'
import { AccountNotFound, accountProfile, accountRelationships, bridgedCopyOf, follow, FollowBlocked, FollowSelf, isSelf, NoAtprotoIdentity, publicProfile, requireOpenTo, sentFollowRequest, unfollow, verifiedLinks } from '../services/AccountProfiles'
import { AppRightMissingError, appRightMissing } from '../services/appRights'
import { blockedBetween, blockOwnerOf } from '../services/blockMarks'
import { feedPostsByUri, resolveFollowedAuthorIds } from './atBridge'
import { authorArticles } from '../services/authorArticles'
import { dropTopFriend, forgetFriends } from '../services/friends'
import { setRepostsHidden } from '../services/hiddenReposts'
import { readerLanguages } from '../services/Explore'
import { knownAs } from '../services/knownAccounts'
import { accountFeatured, FeaturedUnavailable, pinnedPosts } from '../services/profileFeatured'
import { COLLECTION_KINDS, CollectionsUnavailable, profileCollections } from '../services/ProfileCollections'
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
  if (error instanceof CollectionsUnavailable) {
    set.status = 503
    return apiError('TRY_AGAIN', translate(locale, 'accounts.collectionsUnavailable'))
  }
  if (error instanceof FeaturedUnavailable) {
    set.status = 503
    return apiError('TRY_AGAIN', translate(locale, 'accounts.featuredUnavailable'))
  }
  if (error instanceof FollowSelf) {
    set.status = 400
    return apiError('FOLLOW_SELF', translate(locale, 'accounts.followSelf'))
  }
  if (error instanceof FollowBlocked) {
    set.status = 403
    return apiError('FOLLOW_BLOCKED', translate(locale, 'accounts.followBlocked'))
  }
  if (error instanceof NoAtprotoIdentity) {
    set.status = 409
    return apiError('NO_BLUESKY_IDENTITY', translate(locale, 'accounts.noBlueskyIdentity'))
  }
  if (error instanceof AppRightMissingError) return appRightMissing(set, locale, error.right)
  console.error(`[accounts] ${label} failed`, error instanceof HTTPError ? error.response.status : error)
  set.status = 502
  return apiError('PROVIDER_UNAVAILABLE', translate(locale, 'follow.failed'))
}

/** Another account's profile, read from where it lives, with this account's follow and bell; follow and unfollow. */
const accountsPlugin = new Elysia({ name: 'accounts' })
  .use(setupPlugin)
  .get('/accounts/profile', async ({ user, set, headers, query }: any) => {
    try {
      await requireOpenTo(user, query.id)
      return { data: await accountProfile(user, query.id, RELATIONSHIPS) }
    } catch (error) {
      return failWith(set, headers, error, 'profile')
    }
  }, {
    ...signedIn,
    query: t.Object({ id: ACCOUNT_ID }),
    detail: {
      description: 'Another account\'s profile by actor URI, @user@host, DID or Bluesky handle: name, handle, pictures, bio, '
        + 'links and facts (the profile\'s fields; /accounts/verified-links says which links are the person\'s), joinedAt, '
        + 'counts, protocol (activitypub, atproto or both, both sides of the link checked), locked, following, requested, the bell '
        + '(alerts) and who may turn it on (alertsAllow), repostsHidden (see PUT /accounts/reposts), and verifiedBy: who verified it on '
        + 'Bluesky ([{ did, name, trusted, at }], empty for an account that is itself trusted to verify others), null when not verified. 404 ACCOUNT_NOT_FOUND, also for someone who blocks the account.',
    },
  })
  .get('/accounts/known-as', async ({ user, set, headers, query }: any) => {
    try {
      await requireOpenTo(user, query.id)
      const { known, pending } = await knownAs(query.id, readerLanguages(headers['accept-language']))
      return { data: known, pending }
    } catch (error) {
      return failWith(set, headers, error, 'known as')
    }
  }, {
    ...signedIn,
    query: t.Object({ id: ACCOUNT_ID }),
    detail: {
      description: 'Who an account is, when Wikidata or Wikipedia and the account itself agree on it: { data: { id, name, description, kind, picture, photo, intro, '
        + 'wikipedia, stories, signals } }, as in GET /explore/entity, which opens id, their Wikidata item. stories is how many trending pages of the last '
        + 'days named them. signals say why: verified (on Bluesky), listed (by Wikidata), domain (their own or their employer\'s as handle), back-link (their own site '
        + 'names the account with rel="me"), website, profile, organization, article, description, account (their account on the other network). null for everyone '
        + 'else. The first time anyone asks about a verified account this takes some seconds; pending: true beside data: null means it takes longer, and to ask again. 404 ACCOUNT_NOT_FOUND.',
    },
  })
  .get('/accounts/verified-links', async ({ user, set, headers, query }: any) => {
    try {
      await requireOpenTo(user, query.id)
      return { data: await verifiedLinks(query.id) }
    } catch (error) {
      return failWith(set, headers, error, 'verified links')
    }
  }, {
    ...signedIn,
    query: t.Object({ id: ACCOUNT_ID }),
    detail: {
      description: 'Which links on this account\'s profile are its own: [{ url, verified, by, checkedAt }]. Checked by reading each page: '
        + 'by "back-link" when it links to the profile with rel="me", "handle" when it is the site of the account\'s Bluesky handle. '
        + 'Reading the pages can take some seconds, so ask after the profile is on screen. 404 ACCOUNT_NOT_FOUND.',
    },
  })
  .get('/accounts/featured', async ({ user, set, headers, query }: any) => {
    try {
      await requireOpenTo(user, query.id)
      const featured = await accountFeatured(user, query.id)
      const items = await pinnedPosts(featured, uris => feedPostsByUri(uris, user, { context: 'account' }))
      return { data: { items, tags: featured.tags } }
    } catch (error) {
      return failWith(set, headers, error, 'featured')
    }
  }, {
    ...signedIn,
    query: t.Object({ id: ACCOUNT_ID }),
    detail: {
      description: 'What an account shows on top of its profile: `items`, its pinned posts as in GET /at/feed (your blocks, mutes, '
        + 'filters and labels applied, so some may be missing), and `tags`, its featured hashtags in its order '
        + '[{ name, posts }] (posts is null when its server does not say). Bluesky accounts have one pinned post and no hashtags. '
        + '404 ACCOUNT_NOT_FOUND, 503 TRY_AGAIN when it could not be read.',
    },
  })
  .post('/accounts/relationships', async ({ user, set, headers, body }: any) => {
    try {
      return { data: await accountRelationships(user, body.ids, RELATIONSHIPS) }
    } catch (error) {
      return failWith(set, headers, error, 'relationships')
    }
  }, {
    ...signedIn,
    body: t.Object({ ids: t.Array(t.String({ minLength: 8, maxLength: 2048, pattern: '^(https?://|did:)' }), { minItems: 1, maxItems: 20 }) }),
    detail: { description: 'Whether you follow each of these accounts (actor URIs or DIDs, at most 20), or have asked to: [{ id, following, requested, isSelf }].' },
  })
  .get('/accounts/collections', async ({ user, set, headers, query }: any) => {
    try {
      await requireOpenTo(user, query.id)
      return { data: await profileCollections(query.id, query.kind, query.cursor || undefined) }
    } catch (error) {
      return failWith(set, headers, error, 'collections')
    }
  }, {
    ...signedIn,
    query: t.Object({
      id: ACCOUNT_ID,
      kind: t.Union(COLLECTION_KINDS.map(kind => t.Literal(kind))),
      cursor: t.Optional(t.String({ maxLength: 512 })),
    }),
    detail: {
      description: 'The Feeds, Starter Packs or Lists tab of an account\'s profile, read from where it lives: Bluesky feeds, '
        + 'starter packs and curation and moderation lists from the AppView, and ActivityPub starter packs (FEP-7aa9 '
        + 'featuredCollections). An account on both networks is listed once. { items, cursor }. 404 ACCOUNT_NOT_FOUND, '
        + '503 TRY_AGAIN when nothing could be read.',
    },
  })
  .get('/accounts/articles', async ({ user, set, headers, query }: any) => {
    try {
      await requireOpenTo(user, query.id)
      return { data: await authorArticles(query.id) }
    } catch (error) {
      return failWith(set, headers, error, 'articles')
    }
  }, {
    ...signedIn,
    query: t.Object({ id: ACCOUNT_ID }),
    detail: {
      description: 'Articles by an account, newest first, at most 20: [{ url, title, description, publishedAt }]. Its Standard.site documents, '
        + 'articles it published on either network that Memory has, and publicly shared pages confirmed to be by it. 404 ACCOUNT_NOT_FOUND.',
    },
  })
  .put('/accounts/reposts', async ({ user, set, headers, body }: any) => {
    try {
      const person = await publicProfile(body.id)
      const hidden = body.hidden && !isSelf(user, person)
      await setRepostsHidden(user, person, hidden, hidden ? await bridgedCopyOf(person, body.id) : null)
      return { data: { hidden } }
    } catch (error) {
      return failWith(set, headers, error, 'reposts')
    }
  }, {
    ...signedIn,
    body: t.Object({ id: ACCOUNT_ID, hidden: t.Boolean() }),
    detail: { description: 'Keeps what the account reposts out of your feeds and Home\'s carousel, or lets it back in: { hidden }. Their own posts stay, and so do reposts on their profile. They are not told. Your own reposts can\'t be hidden. Safe to repeat. 404 ACCOUNT_NOT_FOUND.' },
  })
  .post('/accounts/follow', async ({ user, set, headers, body }: any) => {
    try {
      const data = await follow(user, body.id, ids => blockedBetween(blockOwnerOf(user), ids))
      forgetFriends(user)
      return { data }
    } catch (error) {
      return failWith(set, headers, error, 'follow')
    }
  }, {
    ...signedIn,
    body: t.Object({ id: ACCOUNT_ID }),
    detail: { description: 'Follows the account by one path (ActivityPub when it has an actor, else Bluesky): { following, requested }. Safe to repeat. 403 APP_RIGHT_MISSING while the person has not let Memory follow for them on their Pod. 409 NO_BLUESKY_IDENTITY when it is only on Bluesky and the signed-in account has no identity there. 403 FOLLOW_BLOCKED when either blocks the other.' },
  })
  .post('/accounts/unfollow', async ({ user, set, headers, body }: any) => {
    try {
      const data = await unfollow(user, body.id)
      forgetFriends(user)
      await dropTopFriend(user, body.id)
      return { data }
    } catch (error) {
      return failWith(set, headers, error, 'unfollow')
    }
  }, {
    ...signedIn,
    body: t.Object({ id: ACCOUNT_ID }),
    detail: { description: 'Unfollows the account on both networks: { following: false }.' },
  })

export default accountsPlugin
