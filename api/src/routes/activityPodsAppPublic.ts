import Elysia, { t } from 'elysia'
import { applyLocaleHeaders, localeFromHeaders, translate } from '../i18n'
import { buildOidcClientDocument, isSolidOidcContextRequest } from '../services/oidcClientDocument'
import { ACCESS_NEEDS_VERSION } from '../services/accessNeeds'
import { getAccessNeedDocument, getFrontendRegistrationCallbackUrl, getMemoryAppUri, getMemoryApplicationDocument, getRequiredAccessNeedGroupDocument, getUserById, processInboxNotification, recordNotificationDelivery, verifyWebhookTarget } from '../services/ActivityPodsNotifications'

const MAX_WEBHOOK_BODY_BYTES = 200_000

const activityPodsAppPublicPlugin = new Elysia({ name: 'activitypods-app-public' })
  .get('/activitypods/app', ({ set, headers }) => {
    set.headers['Content-Type'] = 'application/ld+json'
    set.headers['Access-Control-Allow-Origin'] = '*'
    // One URI, two documents: ActivityPods asks for the Solid-OIDC client
    // document with this header, and for the interop application otherwise.
    set.headers['Vary'] = 'JsonLdContext'
    if (isSolidOidcContextRequest(headers['jsonldcontext'])) {
      return buildOidcClientDocument(getMemoryAppUri())
    }
    return getMemoryApplicationDocument()
  })
  .get('/activitypods/authorization-callback', ({ redirect }) => redirect(getFrontendRegistrationCallbackUrl(), 302))
  .get('/activitypods/access-need/:version/:slug', ({ params, set }) => {
    const document = params.version === ACCESS_NEEDS_VERSION ? getAccessNeedDocument(params.slug) : null
    if (!document) {
      set.status = 404
      return 'Not found'
    }
    set.headers['Content-Type'] = 'application/ld+json'
    set.headers['Access-Control-Allow-Origin'] = '*'
    return document
  })
  .get('/activitypods/access-needs/required', ({ set }) => {
    set.headers['Content-Type'] = 'application/ld+json'
    set.headers['Access-Control-Allow-Origin'] = '*'
    return getRequiredAccessNeedGroupDocument()
  })
  .get('/activitypods/access-needs/required/:version', ({ params, set }) => {
    if (params.version !== ACCESS_NEEDS_VERSION) {
      set.status = 404
      return 'Not found'
    }
    set.headers['Content-Type'] = 'application/ld+json'
    set.headers['Access-Control-Allow-Origin'] = '*'
    return getRequiredAccessNeedGroupDocument()
  })
  .post('/activitypods/webhooks/inbox/:userId', async ({ params, query, body, request, headers, set }) => {
    const locale = localeFromHeaders(headers)
    applyLocaleHeaders(set, locale)

    const userId = Number.parseInt(String(params.userId), 10)
    if (!Number.isInteger(userId) || userId <= 0) {
      set.status = 400
      return translate(locale, 'activitypods.webhooks.invalidUserId')
    }

    const targetUser = await getUserById(userId)
    if (!targetUser) {
      set.status = 404
      return translate(locale, 'activitypods.webhooks.unknownTargetUser')
    }

    const signature = typeof query.signature === 'string' ? query.signature : undefined
    const isValid = await verifyWebhookTarget(userId, signature)
    if (!isValid) {
      set.status = 401
      return translate(locale, 'activitypods.webhooks.unauthorized')
    }

    const contentLengthHeader = request.headers.get('content-length')
    if (contentLengthHeader) {
      const contentLength = Number.parseInt(contentLengthHeader, 10)
      if (Number.isFinite(contentLength) && contentLength > MAX_WEBHOOK_BODY_BYTES) {
        set.status = 413
        return translate(locale, 'activitypods.webhooks.payloadTooLarge')
      }
    }

    let parsedBody =
      typeof body === 'string'
        ? (() => {
            if (body.length > MAX_WEBHOOK_BODY_BYTES) return null
            try {
              return JSON.parse(body) as Record<string, unknown>
            } catch {
              return null
            }
          })()
        : body && typeof body === 'object' && !Array.isArray(body)
          ? (body as Record<string, unknown>)
          : null

    if (!parsedBody) {
      set.status = 400
      return translate(locale, 'activitypods.webhooks.invalidPayload')
    }

    const result = await recordNotificationDelivery(userId, parsedBody)

    // Best-effort, after recording and without holding up the Pod: a direct message goes to chat, a public
    // post or boost from someone else goes into the feed.
    if (!result.duplicate) {
      processInboxNotification(userId, parsedBody).catch(err => {
        console.error('[InboxWebhook] processing error:', err instanceof Error ? err.message : String(err))
      })
    }

    return {
      duplicate: result.duplicate,
      received: true,
    }
  }, {
    body: t.Any(),
    query: t.Object({
      signature: t.String(),
    }),
    response: {
      200: t.Object({
        duplicate: t.Boolean(),
        received: t.Boolean(),
      }),
      400: t.String(),
      401: t.String(),
      404: t.String(),
      413: t.String(),
    },
  })

export default activityPodsAppPublicPlugin
