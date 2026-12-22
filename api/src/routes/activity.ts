import Elysia, { t } from 'elysia'
import { apiError } from '../errors'
import { type ApiLocale, localeFromHeaders, translate } from '../i18n'
import { ProviderAccountError } from '../services/ProviderAccount'
import { listActivity, markActivityRead, PodNotificationsUnavailable, unreadActivity } from '../services/PodNotifications'
import setupPlugin from './setup'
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

export default activityPlugin
