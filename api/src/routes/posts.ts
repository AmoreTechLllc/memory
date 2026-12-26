import Elysia, { t } from 'elysia'
import { SUPPORTED_ATTACHMENT_MEDIA_TYPES } from '../utils/mediaTypes'
import { signedIn } from './elysiaCompat'
import { posts, postsView } from '../db/schema'
import ActivityPod from '../services/ActivityPod'
import { selectQueryObject, type SelectPost } from '../types'
import { db } from '../db/client'
import setupPlugin from './setup'
import { and, eq, ilike, or, sql } from 'drizzle-orm'
import { localeFromHeaders, translate } from '../i18n'
import { publishedNoteHtml, publishedSensitive } from '../postPayload'
import { mergeHashtags, normalizeHashtag } from '../utils/hashtags'
import { looksLikeMfm } from '../utils/mfm'
import { MediaAttachmentError } from '../services/MediaAttachments'
import { MAX_ALT_TEXT_LENGTH } from '../services/altText'
import { deleteOwnPost, mentionsOf, PublishError, publishPost, type Published } from '../services/publishPost'
import { assertEditable, buildPostEditUpdate, PostEditError } from '../services/postEdit'

const postsRoutes = new Elysia({ name: 'posts' })
  .use(setupPlugin)
  .post(
    '/posts',
    async ({ set, body, user, headers }) => {
      const { isPublic, audience, ...input } = body
      if (audience === undefined && isPublic === undefined) {
        set.status = 400
        return translate(localeFromHeaders(headers), 'posts.audienceRequired')
      }
      try {
        const published = await publishPost(user, {
          ...input,
          audience: audience ?? (isPublic ? 'public' : 'followers'),
          idempotencyKey: headers['idempotency-key'] ?? body.idempotencyKey,
        })
        return publishedAnswer(published, user)
      } catch (error) {
        return publishRefusal(error, set, headers)
      }
    },
    {
      body: t.Object({
        content: t.String({ minLength: 0, maxLength: 100_000 }),
        hashtags: t.Optional(t.Array(t.String({ minLength: 1, maxLength: 65 }), { maxItems: 50 })),
        isPublic: t.Optional(t.Boolean({ description: 'Public, or followers only. `audience` says more and wins.' })),
        audience: t.Optional(t.Union([t.Literal('public'), t.Literal('followers'), t.Literal('mentioned')], { description: 'Who the post is for: everyone, your followers, or only the people it mentions (each has to be found, or the post is refused).' })),
        formats: t.Optional(t.Array(t.Object({
          start: t.Integer({ minimum: 0 }),
          end: t.Integer({ minimum: 1 }),
          style: t.Union([t.Literal('bold'), t.Literal('italic'), t.Literal('underline')]),
        }), { maxItems: 200, description: 'Styled parts of a note, as places in `content` counted in UTF-16 units.' })),
        replyTo: t.Optional(t.String({ minLength: 6, maxLength: 3072, description: 'The post this answers: its https:// address, or at:// for a Bluesky post (then public, at most 300 characters).' })),
        quoteOf: t.Optional(t.String({ minLength: 6, maxLength: 3072, description: 'The post this quotes, the same way. Not together with replyTo.' })),
        postType: t.Optional(t.Union([t.Literal('note'), t.Literal('article')], { default: 'note' })),
        name: t.Optional(t.String({ minLength: 1, maxLength: 160 })),
        summary: t.Optional(t.String({ minLength: 1, maxLength: 500, description: 'On a note: its content warning (shown before the post, as on Mastodon). On an article: its teaser.' })),
        sensitive: t.Optional(t.Boolean({ description: 'Marks the post (its media) sensitive: ActivityPub `sensitive`, and a self-label on Bluesky when it has media.' })),
        attachments: t.Optional(t.Array(t.Object({
          type: t.Union([t.Literal('Image'), t.Literal('Video'), t.Literal('Audio')]),
          mediaType: t.String({ minLength: 3, maxLength: 120, pattern: SUPPORTED_ATTACHMENT_MEDIA_TYPES.source }),
          url: t.String({ minLength: 1, maxLength: 2048 }),
          name: t.Optional(t.String({ minLength: 1, maxLength: MAX_ALT_TEXT_LENGTH }))
        }), { maxItems: 8 })),
        attachmentIds: t.Optional(t.Array(t.String({ minLength: 36, maxLength: 36 }), { maxItems: 8 })),
        idempotencyKey: t.Optional(t.String({ minLength: 1, maxLength: 128 }))
      }),
      detail: { description: 'Publishes a post, a reply (replyTo) or a quote (quoteOf) as you, on the fediverse and on Bluesky' },
      ...signedIn,
    }
  )
  .post(
    '/posts/remove',
    async ({ set, body, user, headers }) => {
      try {
        await deleteOwnPost(user, body.uri)
        return { removed: true, uri: body.uri }
      } catch (error) {
        return publishRefusal(error, set, headers)
      }
    },
    {
      body: t.Object({ uri: t.String({ minLength: 6, maxLength: 3072 }) }),
      detail: { description: 'Deletes one of your own posts, by its https:// or at:// address, on both networks' },
      ...signedIn,
    }
  )
  .patch(
    '/posts/:id',
    async ({ set, body, user, headers, params }) => {
      const locale = localeFromHeaders(headers)
      const postId = Number(params.id)
      const { content, hashtags, name, summary, sensitive, formats } = body
      if (content.trim().length === 0) {
        set.status = 400
        return translate(locale, 'posts.editEmpty')
      }

      const [row] = Number.isSafeInteger(postId) && postId > 0
        ? await db.select().from(posts).where(eq(posts.id, postId)).limit(1)
        : []
      if (!row || !row.objectUri) {
        set.status = 404
        return translate(locale, 'posts.editNotFound')
      }
      if (row.authorId !== user.userId) {
        set.status = 403
        return translate(locale, 'posts.editForbidden')
      }

      const normalizedHashtags = mergeHashtags(content, hashtags)
      const isArticle = row.postType === 'article'
      const nextName = isArticle ? (name === undefined ? row.name : name) : null
      // A note's summary is its content warning: kept unless the edit changes it (null removes it).
      const nextSummary = summary === undefined ? row.summary : summary
      // As published: a note that keeps or gains a warning is sensitive. Left out, the stored flag stays (a post
      // whose warning is removed stays sensitive unless the edit sends sensitive: false).
      const askedSensitive = sensitive === undefined || sensitive === null ? row.sensitive : sensitive
      let nextSensitive = publishedSensitive({ postType: isArticle ? 'article' : 'note', summary: nextSummary, sensitive: askedSensitive })

      let storedContent = content
      try {
        const stored = await ActivityPod.getOwnObject(user, row.objectUri)
        const postType = assertEditable(user, row.objectUri, stored)
        // The Pod's type decides how the edit is published; keep the stored flag to what goes out.
        nextSensitive = publishedSensitive({ postType, summary: nextSummary, sensitive: askedSensitive })
        const mentions = postType === 'note' ? await mentionsOf(user, content, row.isPublic ? 'public' : 'followers') : []
        if (postType === 'note' && !looksLikeMfm(content)) storedContent = publishedNoteHtml(user, content, { mentions, formats })
        const update = buildPostEditUpdate(user, stored, {
          content,
          mentions,
          formats,
          hashtags: normalizedHashtags,
          name: nextName,
          summary: nextSummary,
          sensitive: nextSensitive,
        }, postType)
        await ActivityPod.publishUpdate(user, update)
      } catch (error) {
        if (error instanceof PostEditError) {
          set.status = error.status
          return translate(locale, error.translationKey)
        }
        console.error('[posts] pod-post-edit-failed', {
          userId: user.userId,
          objectUri: row.objectUri,
          error: error instanceof Error ? error.message : String(error),
        })
        set.status = 502
        return translate(locale, 'posts.editFailed')
      }

      // The Pod holds the edit now; keep Memory's copy in step.
      const [updated] = await db
        .update(posts)
        .set({ content: storedContent, hashtags: normalizedHashtags, name: nextName, summary: nextSummary, sensitive: nextSensitive })
        .where(and(eq(posts.id, row.id), eq(posts.authorId, user.userId)))
        .returning()
      return toSelectPost(updated ?? { ...row, content: storedContent, hashtags: normalizedHashtags, name: nextName, summary: nextSummary, sensitive: nextSensitive }, user)
    },
    {
      params: t.Object({ id: t.String({ pattern: '^[0-9]{1,12}$' }) }),
      body: t.Object({
        content: t.String({ minLength: 0, maxLength: 100_000 }),
        hashtags: t.Optional(t.Array(t.String({ minLength: 1, maxLength: 65 }), { maxItems: 50 })),
        name: t.Optional(t.Union([t.String({ minLength: 1, maxLength: 160 }), t.Null()])),
        summary: t.Optional(t.Union([t.String({ minLength: 1, maxLength: 500 }), t.Null()])),
        sensitive: t.Optional(t.Union([t.Boolean(), t.Null()])),
        formats: t.Optional(t.Array(t.Object({
          start: t.Integer({ minimum: 0 }),
          end: t.Integer({ minimum: 1 }),
          style: t.Union([t.Literal('bold'), t.Literal('italic'), t.Literal('underline')]),
        }), { maxItems: 200 })),
      }),
      detail: { description: 'Edits one of your own posts on your Pod. summary is a note\'s content warning (an article\'s teaser); null removes it. sensitive marks the post sensitive (a note with a warning always is); left out, both stay as they are, so removing a warning keeps the post sensitive unless sensitive: false is sent.' },
      ...signedIn,
    }
  )
  .get(
    '/posts',
    async ({ query: { limit, offset, hashtag } }) => {
      let query = db
        .select({
          id: postsView.id,
          content: postsView.content,
            hashtags: postsView.hashtags,
          isPublic: postsView.isPublic,
          createdAt: postsView.createdAt,
          authorId: postsView.authorId,
          objectUri: postsView.objectUri,
          canonicalUrl: postsView.canonicalUrl,
          postType: postsView.postType,
          name: postsView.name,
          summary: postsView.summary,
          author: {
            id: postsView.authorId,
            name: postsView.authorName,
            webId: postsView.authorWebId
          }
        })
        .from(postsView)

      if (hashtag && hashtag.trim().length > 0) {
        const normalizedHashtag = normalizeHashtag(hashtag)
        if (normalizedHashtag) {
          const pattern = `%${normalizedHashtag}%`
          query = query.where(
            or(
              ilike(postsView.content, pattern),
              sql`${postsView.hashtags} @> ARRAY[${normalizedHashtag}]::text[]`
            )
          ) as typeof query
        }
      }

      const postsQuery = await query.limit(limit).offset(offset)
      return postsQuery
    },
    {
      detail: { description: 'Returns all public posts' },
      ...signedIn,
      query: selectQueryObject,
      response: {
        200: t.Array(t.Any())
      }
    }
  )

/** A published post as the API answers it: Memory's own row, or the Bluesky record a reply or quote was written as. */
function publishedAnswer(published: Published, user: any) {
  if (published.network === 'activitypods') {
    const { post, pendingApproval, policyLabel } = published
    return {
      ...toSelectPost(post, user), source: 'activitypods', atUri: null,
      replyParentUri: post.replyParentUri, replyRootUri: post.replyRootUri, pendingApproval, policyLabel,
    }
  }
  const { atUri, cid, content, createdAt, replyParentUri, replyRootUri } = published
  return { source: 'atproto', atUri, cid, objectUri: null, content, isPublic: true, createdAt: createdAt.toISOString(), replyParentUri, replyRootUri, pendingApproval: false, policyLabel: null }
}

/** Why a post didn't go out, with the status to answer; anything unforeseen is thrown on. */
export function publishRefusal(error: unknown, set: { status?: number | string }, headers: Record<string, string | undefined>): string {
  if (!(error instanceof PublishError) && !(error instanceof MediaAttachmentError)) throw error
  set.status = error.status
  const message = translate(localeFromHeaders(headers), error.translationKey)
  return error instanceof PublishError && error.detail ? `${message}: ${error.detail}` : message
}

function toSelectPost(row: typeof posts.$inferSelect, user: any): SelectPost {
  return {
    id: row.id,
    content: row.content,
    hashtags: row.hashtags,
    isPublic: row.isPublic,
    postType: row.postType,
    name: row.name ?? null,
    summary: row.summary ?? null,
    sensitive: row.sensitive === true,
    authorId: user.userId,
    objectUri: row.objectUri ?? null,
    canonicalUrl: row.canonicalUrl ?? null,
    createdAt: row.createdAt?.toString() || '',
    author: {
      id: user.userId,
      name: user.userName,
      webId: user.getWebId()
    }
  }
}

export default postsRoutes
