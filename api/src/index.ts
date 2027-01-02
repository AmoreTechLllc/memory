import { installConsoleRedaction } from './services/logRedaction'
installConsoleRedaction()

import { Elysia } from 'elysia'
import { swagger } from '@elysiajs/swagger'
import { _createPost, _selectUsers } from './types'
import { postsPlugin, authPlugin, oidcAuthPlugin, oidcClientPlugin, setupPlugin, atBridgePlugin, followPlugin, replyPlugin, actorMetadataPlugin, profilePlugin, mastodonApiPlugin, conversationsPlugin, activityPodsAppPublicPlugin, activityPodsNotificationsPlugin, chatPlugin, linkPreviewPlugin, bookmarksPlugin, mediaUploadsPlugin, mediaSidecarCallbackPlugin, wallPlugin, storiesPlugin, podStoriesPlugin, adminPlugin, myDataPlugin, onboardingPlugin, closedPromptsPlugin, friendsPlugin, starterPacksPlugin, savedFeedsPlugin, reportsPlugin, moderationStrikesPlugin, feedsPlugin, followedHashtagsPlugin, encryptedChatPlugin, activityPlugin, accountsPlugin, explorePlugin, streamsPlugin, translationPlugin, ownFeedsPlugin, listsPlugin, tasteChoicesPlugin } from './routes'
import atBridgeWebhookPlugin from './routes/atBridgeWebhook'
import feedGeneratorPlugin from './routes/feedGenerator'
import apBridgeWebhookPlugin from './routes/apBridgeWebhook'
import { db } from './db/client'
import { startAtBridgeRetentionService } from './services/AtBridgeRetentionService'
import { startApRemoteReconciliationService, startSubjectResolution } from './services/ApRemoteIngestionService'
import { sweepDeletedPosts } from './services/ownPostCopies'
import { startBlockSweep } from './services/blockSweep'
import { startServerBlocks } from './services/serverBlocks'
import { startSiteAccounts } from './services/siteAccounts'
import { startPublicLists } from './services/publicLists'
import { startHighlights } from './services/Highlights'
import { sendLastNewPosts, startNewPostsStream } from './services/newPostsStream'
import { endLiveReads } from './services/durableStreams'
import { expectOwnChange, handleNotingOwnChange } from './services/ownChanges'
import { assertTokenVaultReadyForProduction } from './services/TokenVault'
import { assertJwtSecretReadyForProduction } from './services/jwtSecret'
import { sessionFromHeaders, signInFromHeaders } from './services/session'
import { isTunnelPath, newTunnel, tunnelFrom, tunnelHandler, tunnelHost, type TunnelData } from './services/keyTunnel'
import { apiError, invalidJsonResponse, normalizeErrorResponse, toApiError, withoutEmptyJsonBody } from './errors'
import { API_PREFIX, DOCS_PATH, isProtocolPath, withApiPrefix } from './apiPrefix'

export { db }

assertTokenVaultReadyForProduction()
assertJwtSecretReadyForProduction()

const publicRoutes = new Elysia({ aot: false })
  .use(setupPlugin)
  .use(authPlugin)
  .use(oidcAuthPlugin)
  .use(oidcClientPlugin)
  .use(activityPodsAppPublicPlugin)
  .use(mastodonApiPlugin)
  .use(apBridgeWebhookPlugin)
  .use(mediaSidecarCallbackPlugin)
  .use(feedGeneratorPlugin)

const protectedRoutes = new Elysia({ aot: false })
  .use(setupPlugin)
  // Signs the user in when a valid token is sent; routes that require it use the isSignedIn macro from setupPlugin.
  .onBeforeHandle(async (context: any) => {
    await signInFromHeaders(context.headers, context.jwt, context.user)
    expectOwnChange(context)
  })
  .use(postsPlugin)
  .use(atBridgePlugin)
  .use(atBridgeWebhookPlugin)
  .use(followPlugin)
  .use(replyPlugin)
  .use(actorMetadataPlugin)
  .use(profilePlugin)
  .use(conversationsPlugin)
  .use(bookmarksPlugin)
  .use(activityPodsNotificationsPlugin)
  .use(linkPreviewPlugin)
  .use(mediaUploadsPlugin)
  .use(storiesPlugin as any)
  .use(podStoriesPlugin as any)
  .use(chatPlugin)
  .use(wallPlugin)
  .use(adminPlugin)
  .use(myDataPlugin)
  .use(onboardingPlugin)
  .use(closedPromptsPlugin)
  .use(friendsPlugin)
  .use(starterPacksPlugin)
  .use(savedFeedsPlugin)
  .use(reportsPlugin)
  .use(moderationStrikesPlugin)
  .use(translationPlugin)
  .use(feedsPlugin)
  .use(ownFeedsPlugin)
  .use(listsPlugin)
  .use(tasteChoicesPlugin)
  .use(followedHashtagsPlugin)
  .use(encryptedChatPlugin)
  .use(activityPlugin)
  .use(accountsPlugin)
  .use(explorePlugin)
  .use(streamsPlugin)

const apiRoutes = new Elysia({ aot: false, prefix: API_PREFIX })
  .use(publicRoutes)
  .use(protectedRoutes)

export const app = new Elysia({ aot: false })
  .use(
    swagger({
      path: DOCS_PATH,
      // Protocol routes live at their unprefixed paths (/api/v1, /oauth, /xrpc, webhooks); they are not for the frontend.
      exclude: ['/health', /^\/v1\/(api\/v1|oauth|xrpc|activitypods\/webhooks|ap\/webhook|at\/webhook|media\/sidecar)(\/|$)/],
      documentation: {
        info: {
          title: 'Memory API',
          version: '1.0.0',
          description:
            'Backend API for the Memory social app on ActivityPods. Send the session token from ' +
            'sign-in as `Authorization: Bearer <token>`. Every 4xx and 5xx response has the body ' +
            '`{ error: { code, message, details? } }` (schema `ApiError`), even where a route lists its error ' +
            'response as a string. The Mastodon-compatible `/api/v1`, `/oauth`, `/xrpc` and webhook paths keep ' +
            'their own protocol error formats.'
        },
        components: {
          schemas: {
            ApiError: {
              type: 'object',
              required: ['error'],
              properties: {
                error: {
                  type: 'object',
                  required: ['code', 'message'],
                  properties: {
                    code: { type: 'string', example: 'UNAUTHORIZED' },
                    message: { type: 'string', example: 'You must be signed in to do that' },
                    details: {}
                  }
                }
              }
            }
          },
          securitySchemes: {
            bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' }
          }
        }
      }
    })
  )
  .onError({ as: 'global' }, ({ code, error, set }) => {
    const { status, body } = toApiError(code, error)
    if (status >= 500) console.error('[api] unhandled error', error)
    set.status = status
    if (status === 503) set.headers['retry-after'] = '5'
    return body
  })
  // Top-level health check — used by Docker healthcheck and the Mastopod harness
  .get('/health', () => ({ status: 'ok', timestamp: new Date().toISOString() }))
  .use(apiRoutes)

// Every app error leaves in the standard body; protocol paths keep their own error formats.
export async function handleRequest(incoming: Request): Promise<Response> {
  const protocol = isProtocolPath(new URL(incoming.url).pathname)
  let request = incoming
  if (!protocol) {
    const badJson = await invalidJsonResponse(request)
    if (badJson) return badJson
    request = await withoutEmptyJsonBody(request)
  }
  const response = await withApiPrefix(request, req => handleNotingOwnChange(req, asked => app.handle(asked)))
  return protocol ? response : normalizeErrorResponse(response)
}

const port = Number(process.env.API_PORT || 8794)

/** The account of a session token, as every signed-in route has it (routes/setup.ts). */
async function accountOf(token: string): Promise<number | null> {
  const session = await sessionFromHeaders({ authorization: `Bearer ${token}` }, (setupPlugin as any).decorator.jwt)
  const id = session && Number(JSON.parse(session.user).userId)
  return id || null
}

const server = Bun.serve<TunnelData>({
  port,
  websocket: tunnelHandler({ accountOf }),
  // Unified feed aggregation can exceed Bun's short default request timeout
  // during local cold-start and large replay windows.
  idleTimeout: 30,
  fetch: (request, server) => {
    // A translation service may take longer to answer, and trying an own key asks it twice.
    const { pathname } = new URL(request.url)
    if (isTunnelPath(pathname)) {
      const host = tunnelHost(pathname)
      if (host && server.upgrade(request, { data: newTunnel(host, tunnelFrom(request, server.requestIP(request)?.address)) })) return
      return Response.json(apiError('NOT_FOUND', 'Route not found'), { status: 404 })
    }
    if (/\/translation(\/|$)/.test(pathname)) server.timeout(request, 80)
    // Posting a video as a story waits for the Pod's media server (POST_STORY_TIMEOUT_MS), with nothing sent meanwhile.
    if (request.method === 'POST' && pathname === `${API_PREFIX}/stories`) server.timeout(request, 210)
    return handleRequest(request)
  }
})

console.info(`Listening on port ${port}`)

startAtBridgeRetentionService()
startApRemoteReconciliationService()
startSubjectResolution()
sweepDeletedPosts()
startNewPostsStream()
startBlockSweep()
startServerBlocks()
startSiteAccounts()
startPublicLists()
startHighlights()

/** How long requests under way have to finish when this server is told to stop, as at each deploy. */
const STOP_MS = 5_000
let stopping = false

/** Takes nothing new, lets what is under way finish, sends open apps on from where they are, and passes on the last new posts. */
async function stop(): Promise<void> {
  if (stopping) return
  stopping = true
  setTimeout(() => process.exit(0), 2 * STOP_MS)
  const served = server.stop()
  endLiveReads()
  await Promise.race([served, Bun.sleep(STOP_MS)])
  await sendLastNewPosts(STOP_MS - 1_000)
  process.exit(0)
}
process.on('SIGTERM', () => void stop())
process.on('SIGINT', () => void stop())

export type App = typeof app
