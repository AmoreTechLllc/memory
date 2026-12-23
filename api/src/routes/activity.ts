import Elysia, { t } from 'elysia'
import { apiError } from '../errors'
import { type ApiLocale, localeFromHeaders, translate } from '../i18n'
import { ProviderAccountError } from '../services/ProviderAccount'
import { listActivity, markActivityRead, PodNotificationsUnavailable, unreadActivity } from '../services/PodNotifications'
import {
  choicesOf,
  InvalidPushSubscription,
  pushKey,
  pushStatus,
  PushUnavailable,
  saveChoices,
  subscribePush,
  unsubscribePush,
} from '../services/PodPush'
import {
  alertFor,
  alertSettings,
  AlertsNotAllowed,
  AlertsUnavailable,
  listAlerts,
  listStories,
  markStorySeen,
  setAlert,
  setAlertSettings,
} from '../services/PodAlerts'
import setupPlugin from './setup'
import { openActivityStream, PodStreamLoginRequired, PodStreamTooMany, PodStreamUnavailable } from '../services/PodStream'
import { signedIn } from './elysiaCompat'

// What the Pod answered that an app can act on; anything else is the provider being unavailable (502).
const KNOWN: Record<number, { code: string, key: string }> = {
  400: { code: 'INVALID_NOTIFICATION', key: 'notifications.invalidMarker' },
  401: { code: 'POD_SESSION_EXPIRED', key: 'onboarding.podSessionExpired' },
  503: { code: 'TRY_AGAIN', key: 'notifications.tryAgain' },
}

function failWith(set: any, locale: ApiLocale, error: unknown, label: string) {
  if (error instanceof PodNotificationsUnavailable) {
    set.status = 404
    return apiError('POD_NOTIFICATIONS_UNAVAILABLE', translate(locale, 'notifications.podUnavailable'))
  }
  if (error instanceof PushUnavailable) {
    set.status = 404
    return apiError('POD_PUSH_UNAVAILABLE', translate(locale, 'notifications.pushUnavailable'))
  }
  if (error instanceof AlertsUnavailable) {
    set.status = 404
    return apiError('POD_ALERTS_UNAVAILABLE', translate(locale, 'notifications.alertsUnavailable'))
  }
  if (error instanceof AlertsNotAllowed) {
    set.status = 403
    return apiError('ALERTS_NOT_ALLOWED', translate(locale, 'notifications.alertsNotAllowed'))
  }
  if (error instanceof InvalidPushSubscription) {
    set.status = 400
    return apiError('INVALID_PUSH_SUBSCRIPTION', translate(locale, 'notifications.invalidSubscription'))
  }
  const known = error instanceof ProviderAccountError ? KNOWN[error.status] : undefined
  if (!known) {
    console.error(`[activity] ${label} failed`, error instanceof ProviderAccountError ? error.type : error)
    set.status = 502
    return apiError('PROVIDER_UNAVAILABLE', translate(locale, 'onboarding.providerUnavailable'))
  }
  set.status = (error as ProviderAccountError).status
  return apiError(known.code, translate(locale, known.key))
}

const ID = t.String({ pattern: '^[1-9][0-9]{0,18}$' })
const ENDPOINT = t.String({ minLength: 9, maxLength: 2048, pattern: '^https://' })
const B64URL = t.String({ minLength: 16, maxLength: 128, pattern: '^[A-Za-z0-9_-]+={0,2}$' })
const ACTOR = t.String({ minLength: 9, maxLength: 2048, pattern: '^https://' })
const DID = t.String({ minLength: 8, maxLength: 512, pattern: '^did:(plc|web):[A-Za-z0-9.%:-]+$' })
const SUBJECT = t.Union([ACTOR, DID])

const activityPlugin = new Elysia({ name: 'activity' })
  .use(setupPlugin)
  .get('/activity', async ({ user, set, headers, query }: any) => {
    try {
      return { data: await listActivity(user, typeof query?.maxId === 'string' ? query.maxId : null) }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'list')
    }
  }, {
    ...signedIn,
    query: t.Object({ maxId: t.Optional(ID) }),
    detail: { description: 'The account\'s activity, newest first, from the notification list its Pod keeps for both protocols, with its mutes and blocks applied there and its notification keyword filters here. items: [{ id, kind: react|reply|follow|accepted|quote|repost|mention, count, unreadCount, latestAt, latestId, people: [{ id, name, handle, avatarUrl, protocol }], emoji, text, post: { uri, text }, statusUri, warning }]; pass nextMaxId back as maxId for the next page. 404 POD_NOTIFICATIONS_UNAVAILABLE: the Pod keeps no notification list.' },
  })
  .get('/activity/unread', async ({ user, set, headers }: any) => {
    try {
      return { data: await unreadActivity(user) }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'unread')
    }
  }, {
    ...signedIn,
    detail: { description: 'How many notifications are unread, as the badge shows them: { count, more } (more: past 80, the Pod\'s count).' },
  })
  .get('/activity/stream', async ({ user, set, headers, request }: any) => {
    try {
      const stream = await openActivityStream(user, request.signal)
      return new Response(stream, {
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Accel-Buffering': 'no',
          Connection: 'keep-alive',
        },
      })
    } catch (error) {
      const locale = localeFromHeaders(headers)
      if (error instanceof PodStreamLoginRequired) {
        set.status = 401
        return apiError('POD_SESSION_EXPIRED', translate(locale, 'notifications.streamLogin'))
      }
      if (error instanceof PodStreamTooMany) {
        set.status = 429
        return apiError('TOO_MANY_STREAMS', translate(locale, 'notifications.streamUnavailable'))
      }
      if (error instanceof PodStreamUnavailable) {
        console.warn('[activity] live stream unavailable', error.message)
        set.status = 503
        return apiError('POD_STREAM_UNAVAILABLE', translate(locale, 'notifications.streamUnavailable'))
      }
      return failWith(set, locale, error, 'stream')
    }
  }, {
    ...signedIn,
    detail: { description: 'Live word of new activity (text/event-stream). event: activity (data {}) means a notification came in or the read marker moved: read GET /activity and GET /activity/unread again. Nothing else from the stream is passed on. 503 POD_STREAM_UNAVAILABLE: no live stream now, keep reading on a timer.' },
  })
  .post('/activity/read', async ({ user, set, headers, body }: any) => {
    try {
      await markActivityRead(user, typeof body?.lastReadId === 'string' ? body.lastReadId : null)
      return { data: { read: true } }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'read')
    }
  }, {
    ...signedIn,
    body: t.Object({ lastReadId: t.Optional(ID) }),
    detail: { description: 'Marks read every notification up to lastReadId, or up to the newest one. The Pod\'s read marker only moves forward, so every app and device agrees.' },
  })
  .get('/activity/choices', async ({ user }: any) => ({ data: await choicesOf(user.userId) }), {
    ...signedIn,
    detail: { description: 'What the account wants to hear about: { replies, followers, requests, likes } (replies covers mentions, quotes and messages; likes covers reactions and reposts). Onboarding\'s defaults until chosen.' },
  })
  .put('/activity/choices', async ({ user, body }: any) => ({ data: await saveChoices(user.userId, body) }), {
    ...signedIn,
    body: t.Object({ replies: t.Boolean(), followers: t.Boolean(), requests: t.Boolean(), likes: t.Boolean() }),
    detail: { description: 'Saves what the account wants to hear about, and nothing else of its onboarding answers. Each device then sends POST /activity/push again so its pushes follow.' },
  })
  .get('/activity/push/key', async ({ user, set, headers }: any) => {
    try {
      return { data: { publicKey: await pushKey(user) } }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'push key')
    }
  }, {
    ...signedIn,
    detail: { description: 'The key a browser subscribes to push with (PushManager.subscribe\'s applicationServerKey): { publicKey }. 404 POD_PUSH_UNAVAILABLE: the Pod sends no push.' },
  })
  .get('/activity/push', async ({ user, set, headers, query }: any) => {
    try {
      return { data: await pushStatus(user, query.endpoint) }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'push status')
    }
  }, {
    ...signedIn,
    query: t.Object({ endpoint: ENDPOINT }),
    detail: { description: 'Whether this device (its push endpoint) gets pushes: { subscribed }.' },
  })
  .post('/activity/push', async ({ user, set, headers, body }: any) => {
    try {
      return { data: await subscribePush(user, body.subscription) }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'push subscribe')
    }
  }, {
    ...signedIn,
    body: t.Object({
      subscription: t.Object({ endpoint: ENDPOINT, keys: t.Object({ p256dh: B64URL, auth: B64URL }) }),
    }),
    detail: { description: 'Sends this device pushes from the account\'s Pod for the account\'s notification choices (replies and mentions, new followers, likes and reposts). subscription is PushSubscription.toJSON(). Send it again after the choices change. Errors: 400 INVALID_PUSH_SUBSCRIPTION, 404 POD_PUSH_UNAVAILABLE.' },
  })
  .delete('/activity/push', async ({ user, set, headers, body }: any) => {
    try {
      await unsubscribePush(user, body.endpoint)
      return { data: { subscribed: false } }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'push unsubscribe')
    }
  }, {
    ...signedIn,
    body: t.Object({ endpoint: ENDPOINT }),
    detail: { description: 'Stops pushes to this device.' },
  })
  .get('/activity/alerts', async ({ user, set, headers }: any) => {
    try {
      return { data: await listAlerts(user) }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'alerts')
    }
  }, {
    ...signedIn,
    detail: { description: 'The people the account gets alerts from (the bell): [{ person, uri, did, posts, replies }], newest first. 404 POD_ALERTS_UNAVAILABLE: the Pod keeps no alerts.' },
  })
  .get('/activity/alerts/one', async ({ user, set, headers, query }: any) => {
    try {
      return { data: await alertFor(user, { uri: query.uri ?? null, did: query.did ?? null }) }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'alert')
    }
  }, {
    ...signedIn,
    query: t.Object({ uri: t.Optional(ACTOR), did: t.Optional(DID) }),
    detail: { description: 'The account\'s alerts for one person, by fediverse address (uri) and/or Bluesky DID (did): { posts, replies }.' },
  })
  .put('/activity/alerts', async ({ user, set, headers, body }: any) => {
    if (!body.uri && !body.did) {
      set.status = 400
      return apiError('INVALID_SUBJECT', translate(localeFromHeaders(headers), 'notifications.alertsNotAllowed'))
    }
    try {
      return { data: await setAlert(user, { uri: body.uri ?? null, did: body.did ?? null }, { posts: body.posts, replies: body.replies }) }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'set alert')
    }
  }, {
    ...signedIn,
    body: t.Object({ uri: t.Optional(ACTOR), did: t.Optional(DID), posts: t.Boolean(), replies: t.Boolean() }),
    detail: { description: 'Turns the bell on or off for one person: posts, and replies too when asked. Both false turns it off. 403 ALERTS_NOT_ALLOWED: the account doesn\'t follow them, or they don\'t allow alerts.' },
  })
  .get('/activity/alerts/settings', async ({ user, set, headers }: any) => {
    try {
      return { data: await alertSettings(user) }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'alert settings')
    }
  }, {
    ...signedIn,
    detail: { description: '{ delivery: notifications | stories, allow: followers | mutuals | none }. delivery stories keeps posts from the bell in Stories only (no notification or push); allow says who may turn on the bell for this account.' },
  })
  .put('/activity/alerts/settings', async ({ user, set, headers, body }: any) => {
    try {
      return { data: await setAlertSettings(user, { delivery: body.delivery, allow: body.allow }) }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'set alert settings')
    }
  }, {
    ...signedIn,
    body: t.Object({
      delivery: t.Optional(t.Union([t.Literal('notifications'), t.Literal('stories')])),
      allow: t.Optional(t.Union([t.Literal('followers'), t.Literal('mutuals'), t.Literal('none')])),
    }),
    detail: { description: 'Changes where posts from the bell go, and who may turn on the bell for this account (published as its Bluesky declaration too).' },
  })
  .get('/activity/stories', async ({ user, set, headers }: any) => {
    try {
      return { data: await listStories(user) }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'stories')
    }
  }, {
    ...signedIn,
    detail: { description: 'Stories: the last day\'s new posts from the people the account gets alerts from, newest person first: [{ subject, person, unseen, items: [{ id, statusUri, text, warning, createdAt, unseen }] }]. Keyword filters for notifications apply.' },
  })
  .post('/activity/stories/seen', async ({ user, set, headers, body }: any) => {
    try {
      await markStorySeen(user, body.subject, body.id)
      return { data: { seen: true } }
    } catch (error) {
      return failWith(set, localeFromHeaders(headers), error, 'story seen')
    }
  }, {
    ...signedIn,
    body: t.Object({ subject: SUBJECT, id: ID }),
    detail: { description: 'Marks a person\'s Stories opened up to this post, on every device.' },
  })

export default activityPlugin
