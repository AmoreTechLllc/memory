import Elysia, { t } from 'elysia'
import { applyLocaleHeaders, localeFromHeaders, translate } from '../i18n'
import { buildOidcClientDocument, isSolidOidcContextRequest } from '../services/oidcClientDocument'
import { ACCESS_NEEDS_VERSION } from '../services/accessNeeds'
import { getAccessNeedDocument, getFrontendRegistrationCallbackUrl, getMemoryAppUri, getMemoryApplicationDocument, getRequiredAccessNeedGroupDocument, getUserById, recordNotificationDelivery, verifyWebhookTarget } from '../services/ActivityPodsNotifications'
import { handleOrRelease } from '../services/InboxCatchUp'
import { clearReturnCookieHeader, readAuthorizeState, returnCookieHeader, returnFrontendFromCookies } from '../services/appRegistrationReturn'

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
  // A frontend opens this signed link to approve Memory on the Pod: remember which frontend, then go on.
  .get('/activitypods/authorize', ({ query, set }) => {
    const state = readAuthorizeState(typeof query.state === 'string' ? query.state : null)
    if (!state) {
      set.status = 400
      return 'This approval link has expired. Please start again from Memory.'
    }
    set.headers['Set-Cookie'] = returnCookieHeader(state.frontend)
    set.headers['Cache-Control'] = 'no-store'
    set.headers['Referrer-Policy'] = 'no-referrer'
    set.status = 302
    set.headers['Location'] = state.to
    return ''
  })
  // The Pod sends the user here once they approve Memory; send them on to the frontend they started from.
  .get('/activitypods/authorization-callback', ({ headers, set }) => {
    const frontend = returnFrontendFromCookies(headers['cookie'])
    if (frontend) set.headers['Set-Cookie'] = clearReturnCookieHeader()
    set.headers['Cache-Control'] = 'no-store'
    set.status = 302
    set.headers['Location'] = getFrontendRegistrationCallbackUrl(frontend)
    return ''
  })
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
        return ignoredNotification('too large')
      }
    }

    // The Pod sends notifications as application/ld+json, which Elysia does not parse: the body then
    // arrives undefined and is read here as text, within the same size limit.
    let rawBody: unknown = body
    if (rawBody === undefined || rawBody === null) {
      rawBody = await readTextWithin(request, MAX_WEBHOOK_BODY_BYTES)
    }

    let parsedBody =
      typeof rawBody === 'string'
        ? (() => {
            if (rawBody.length > MAX_WEBHOOK_BODY_BYTES) return null
            try {
              const parsed = JSON.parse(rawBody) as unknown
              return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
                ? (parsed as Record<string, unknown>)
                : null
            } catch {
              return null
            }
          })()
        : rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
          ? (rawBody as Record<string, unknown>)
          : null

    if (!parsedBody) {
      return ignoredNotification('unreadable')
    }

    const result = await recordNotificationDelivery(userId, parsedBody)

    // Best-effort, after recording and without holding up the Pod: a direct message goes to chat, a public
    // post or boost from someone else goes into the feed.
    // One that can't be handled yet is released, so the inbox catch-up reads it again later.
    if (!result.duplicate) {
      const objectUri = typeof parsedBody.object === 'string' ? parsedBody.object : ''
      handleOrRelease(userId, objectUri, parsedBody, result.deliveryHash).catch(err => {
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
        ignored: t.Optional(t.Boolean()),
      }),
      400: t.String(),
      401: t.String(),
      404: t.String(),
      413: t.String(),
    },
  })

export default activityPodsAppPublicPlugin

/** Reads a request body as text, or null once it passes maxBytes (the stream is then cancelled). */
async function readTextWithin(request: Request, maxBytes: number): Promise<string | null> {
  if (!request.body || request.bodyUsed) return null
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        return null
      }
      chunks.push(value)
    }
  } catch {
    return null
  }
  return new TextDecoder().decode(Buffer.concat(chunks))
}

/**
 * The Pod deletes a webhook channel the first time it answers 4xx, so a notification that came from the user's own
 * channel (its signature was checked) but cannot be read is acknowledged and dropped, never refused: refusing it
 * would silently stop every later notification. Unknown users and bad signatures still answer 4xx.
 */
function ignoredNotification(reason: string) {
  console.warn(`[InboxWebhook] ignored a notification that could not be read (${reason})`)
  return { duplicate: false, received: false, ignored: true }
}
