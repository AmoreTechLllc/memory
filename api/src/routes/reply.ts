import Elysia, { t } from 'elysia'
import { signedInGuard } from './elysiaCompat'
import { eq } from 'drizzle-orm'
import ActivityPod from '../services/ActivityPod'
import { db } from '../db/client'
import { posts } from '../db/schema'
import { atPosts } from '../db/atBridgeSchema'
import type User from '../decorater/User'
import { createAtRecord, graphemeCount, newTid, postRef } from '../services/atprotoRecords'
import { noteNewPost } from '../services/newPostsStream'
import setupPlugin from './setup'
import { localeFromHeaders, translate } from '../i18n'
import { mergeHashtags } from '../utils/hashtags'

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

type AtReplyOutcome =
  | { status: 400 | 422 | 502, messageKey: string }
  | { result: { atUri: string, cid: string, replyObjectUri: string, replyParentUri: string, replyRootUri: string } }

// Publishes a reply to a Bluesky post as an app.bsky.feed.post in the user's repo, then stores it in
// at_posts so threads show it before the network echoes it back.
export async function replyToAtPost(user: User, parentUri: string, content: string): Promise<AtReplyOutcome> {
  const did = user.atprotoDid
  if (!did) return { status: 422, messageKey: 'reply.atIdentityMissing' }
  if (graphemeCount(content) > 300) return { status: 400, messageKey: 'reply.atTooLong' }

  const parent = await postRef(parentUri)
  const root = parent && (parent.replyRootUri ? await postRef(parent.replyRootUri) : parent)
  if (!parent || !root) return { status: 422, messageKey: 'reply.atParentUnknown' }

  const target = { did, collection: 'app.bsky.feed.post', rkey: newTid() }
  const createdAt = new Date()
  let created
  try {
    created = await createAtRecord(user, target, {
      $type: 'app.bsky.feed.post',
      text: content,
      reply: { root: { uri: root.uri, cid: root.cid }, parent: { uri: parent.uri, cid: parent.cid } },
      createdAt: createdAt.toISOString(),
    })
  } catch (e) {
    console.error('Error while publishing a Bluesky reply:', e)
    return { status: 502, messageKey: 'reply.atSubmitFailed' }
  }

  await db.insert(atPosts).values({
    authorDid: did,
    rkey: target.rkey,
    atUri: created.uri,
    cid: created.cid,
    content,
    hashtags: mergeHashtags(content),
    isPublic: true,
    replyParentUri: parent.uri,
    replyRootUri: root.uri,
    createdAt,
    sourceRelay: 'memory:ui',
  }).onConflictDoNothing({ target: atPosts.atUri })
  noteNewPost({ network: 'atproto', authors: [did, user.getWebId()], hashtags: mergeHashtags(content), uris: [created.uri, parent.uri, root.uri], createdAt })

  return {
    result: {
      atUri: created.uri, cid: created.cid, replyObjectUri: created.uri,
      replyParentUri: parent.uri, replyRootUri: root.uri,
    },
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
    async ({ body, user, headers, status }: any) => {
      const locale = localeFromHeaders(headers)
      if (!!body.objectUri === !!body.atUri) {
        return status(400, translate(locale, 'reply.targetRequired'))
      }
      if (body.objectUri && !isAbsoluteHttpsUrl(body.objectUri)) {
        return status(400, translate(locale, 'reply.objectUriHttps'))
      }
      // Strip C0/C1 control characters before forwarding
      // eslint-disable-next-line no-control-regex
      const content = (body.content as string).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g, '').trim()
      if (content.length === 0) {
        return status(400, translate(locale, 'reply.contentEmpty'))
      }
      if (body.atUri) {
        const outcome = await replyToAtPost(user, body.atUri, content)
        if ('messageKey' in outcome) return status(outcome.status, translate(locale, outcome.messageKey))
        return outcome.result
      }
      try {
        const replyResult = await ActivityPod.replyToObject(user, body.objectUri, content, body.isPublic ?? true)
        const replyObjectUri = typeof replyResult.replyObjectUri === 'string' ? replyResult.replyObjectUri : null

        if (replyObjectUri) {
          const [parentPost] = await db
            .select({
              objectUri: posts.objectUri,
              replyRootUri: posts.replyRootUri,
            })
            .from(posts)
            .where(eq(posts.objectUri, body.objectUri))
            .limit(1)

          const replyRootUri = parentPost?.replyRootUri ?? parentPost?.objectUri ?? body.objectUri

          await db.insert(posts).values({
            authorId: user.userId,
            content,
            hashtags: mergeHashtags(content),
            isPublic: body.isPublic ?? true,
            objectUri: replyObjectUri,
            replyParentUri: body.objectUri,
            replyRootUri,
            postType: 'note',
            canonicalUrl: null,
            name: null,
            summary: null,
          })
          if (body.isPublic ?? true) {
            noteNewPost({ network: 'activitypods', authors: [user.getWebId(), user.atprotoDid], hashtags: mergeHashtags(content), uris: [replyObjectUri, body.objectUri, replyRootUri] })
          }
        }

        return replyResult
      } catch (e) {
        console.error('Error while submitting reply:', e)
        return status(502, translate(locale, 'reply.submitFailed'))
      }
    },
    {
      body: t.Object({
        objectUri: t.Optional(t.String({ minLength: 9, maxLength: 2048 })),
        atUri: t.Optional(t.String({ minLength: 6, maxLength: 3072, pattern: '^at://' })),
        content: t.String({ minLength: 1, maxLength: 5000 }),
        isPublic: t.Optional(t.Boolean())
      }),
      response: {
        200: t.Any(),
        202: t.Any(),
        400: t.String(),
        401: t.String(),
        422: t.String(),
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
