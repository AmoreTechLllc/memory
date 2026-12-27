import Elysia, { t } from 'elysia'
import { signedInGuard } from './elysiaCompat'
import ActivityPod from '../services/ActivityPod'
import { MAX_LANGUAGE_TAG } from '../utils/postLanguage'
import { publishPost } from '../services/publishPost'
import setupPlugin from './setup'
import { publishRefusal } from './posts'
import { localeFromHeaders, translate } from '../i18n'

// ---------------------------------------------------------------------------
// Shared validation helpers
// ---------------------------------------------------------------------------

/** Validates that a string is an absolute https:// URL. */
const isAbsoluteHttpsUrl = (value: string): boolean => {
  try {
    const u = new URL(value)
    return u.protocol === 'https:'
  } catch {
    return false
  }
}

const replyPlugin = new Elysia({ name: 'reply' })
  .use(setupPlugin)
  .guard(signedInGuard)
  .post(
    '/replies/resolve',
    async ({ body, user, headers, status }: any) => {
      const locale = localeFromHeaders(headers)
      if (!isAbsoluteHttpsUrl(body.objectUri)) {
        return status(400, translate(locale, 'reply.objectUriHttps'))
      }
      try {
        return await ActivityPod.resolveReplyPolicy(user, body.objectUri)
      } catch (e) {
        console.error('Error while resolving reply policy:', e)
        return status(502, translate(locale, 'reply.resolveFailed'))
      }
    },
    {
      body: t.Object({
        objectUri: t.String({ minLength: 9, maxLength: 2048 })
      }),
      response: {
        200: t.Any(),
        400: t.String(),
        401: t.String(),
        502: t.String()
      },
      detail: { description: 'Resolve ActivityPub reply policy for an object' }
    }
  )
  .post(
    '/replies',
    async ({ body, user, headers, set }: any) => {
      if (!!body.objectUri === !!body.atUri) {
        set.status = 400
        return translate(localeFromHeaders(headers), 'reply.targetRequired')
      }
      if (body.content.trim().length === 0) {
        set.status = 400
        return translate(localeFromHeaders(headers), 'reply.contentEmpty')
      }
      try {
        const published = await publishPost(user, {
          content: body.content,
          audience: body.isPublic === false ? 'followers' : 'public',
          replyTo: body.atUri ?? body.objectUri,
          language: body.language,
        })
        if (published.network === 'atproto') {
          const { atUri, cid, replyParentUri, replyRootUri } = published
          return { atUri, cid, replyObjectUri: atUri, replyParentUri, replyRootUri }
        }
        const { post, pendingApproval, policyLabel } = published
        return { success: true, pendingApproval, policyLabel, objectUri: body.objectUri, replyObjectUri: post.objectUri }
      } catch (error) {
        return publishRefusal(error, set, headers)
      }
    },
    {
      body: t.Object({
        objectUri: t.Optional(t.String({ minLength: 9, maxLength: 2048 })),
        atUri: t.Optional(t.String({ minLength: 6, maxLength: 3072, pattern: '^at://' })),
        content: t.String({ minLength: 1, maxLength: 5000 }),
        isPublic: t.Optional(t.Boolean()),
        language: t.Optional(t.String({ minLength: 2, maxLength: MAX_LANGUAGE_TAG }))
      }),
      response: {
        200: t.Any(),
        202: t.Any(),
        400: t.String(),
        401: t.String(),
        403: t.String(),
        422: t.String(),
        500: t.String(),
        502: t.String()
      },
      detail: {
        description:
          'Reply to a post. Send objectUri for an ActivityPub post (pending approval is used automatically when required), ' +
          'or atUri for a Bluesky post: the reply is published as an app.bsky.feed.post in the user\'s repo ' +
          '(needs a Bluesky identity, at most 300 characters, and the post must already be known here). Bluesky replies are always public.'
      }
    }
  )

export default replyPlugin
