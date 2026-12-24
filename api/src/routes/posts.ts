import Elysia, { t } from 'elysia'
import { signedIn } from './elysiaCompat'
import { posts, postsView } from '../db/schema'
import ActivityPod from '../services/ActivityPod'
import { _createPost, selectQueryObject, type SelectPost } from '../types'
import type { NoteCreateRequest } from '../types'
import { db } from '../db/client'
import setupPlugin from './setup'
import { and, eq, ilike, or, sql } from 'drizzle-orm'
import { localeFromHeaders, translate } from '../i18n'
import { buildOutboxPost, publishedSensitive } from '../postPayload'
import { deriveArticleCanonicalUrl } from '../articleShare'
import { mergeHashtags, normalizeHashtag } from '../utils/hashtags'
import {
  hashPostRequest,
  markMediaAttachmentsAttached,
  MediaAttachmentError,
  normalizeIdempotencyKey,
  normalizeMediaAttachmentIds,
  resolveAttachableMediaAttachments,
  toActivityPubMediaAttachment,
} from '../services/MediaAttachments'
import { noteNewPost } from '../services/newPostsStream'
import { assertEditable, buildPostEditUpdate, PostEditError } from '../services/postEdit'

const postsRoutes = new Elysia({ name: 'posts' })
  .use(setupPlugin)
  .post(
    '/posts',
    async ({ set, body, user, headers }) => {
      const locale = localeFromHeaders(headers)
      const { content, hashtags, isPublic, postType = 'note', name, summary, attachments, attachmentIds = [] } = body
      // Asked to be marked sensitive (Mastodon's flag). What is published and stored is publishedSensitive below.
      const sensitive = body.sensitive === true
      if (content.trim().length === 0 && (!attachments || attachments.length === 0) && attachmentIds.length === 0) {
        set.status = 400
        return translate(locale, 'posts.contentOrAttachmentRequired')
      }
      const normalizedHashtags = mergeHashtags(content, hashtags)

      let idempotencyKey: string | null = null
      let idempotencyRequestHash: string | null = null
      const normalizedAttachmentIds = normalizeMediaAttachmentIds(attachmentIds)
      let durableAttachments: Awaited<ReturnType<typeof resolveAttachableMediaAttachments>> = []

      try {
        idempotencyKey = normalizeIdempotencyKey(headers['idempotency-key'] ?? body.idempotencyKey)
        if (idempotencyKey) {
          idempotencyRequestHash = hashPostRequest({
            content,
            hashtags: normalizedHashtags,
            isPublic,
            postType,
            name: name ?? null,
            summary: summary ?? null,
            attachmentIds: normalizedAttachmentIds,
            attachments: attachments ?? [],
            // Only when set, so a retry of a post sent before this field keeps its key.
            ...(sensitive ? { sensitive: true } : {}),
          })

          const existingPost = await findIdempotentPost(user.userId, idempotencyKey)
          if (existingPost) {
            if (existingPost.clientPostRequestHash !== idempotencyRequestHash) {
              set.status = 409
              return translate(locale, 'posts.idempotencyKeyConflict')
            }
            return toSelectPost(existingPost, user)
          }
        }

        durableAttachments = await resolveAttachableMediaAttachments(user.userId, normalizedAttachmentIds)
      } catch (error) {
        if (error instanceof MediaAttachmentError) {
          set.status = error.status as any
          return translate(locale, error.translationKey)
        }
        throw error
      }

      const outboxAttachments = [
        ...durableAttachments.map(toActivityPubMediaAttachment),
        ...(attachments ?? []),
      ]

      // The flag as published (a note with a content warning is sensitive too); Memory keeps the same value.
      const effectiveSensitive = publishedSensitive({ postType, summary, sensitive })
      const post: NoteCreateRequest = buildOutboxPost({
        user,
        content,
        hashtags: normalizedHashtags,
        isPublic,
        postType,
        name,
        summary,
        sensitive: effectiveSensitive,
        attachments: outboxAttachments,
      })

      let objectUri: string | null = null
      let canonicalUrl: string | null = null
      let newPost: SelectPost

      try {
        // Create the post in the ActivityPods pod outbox.
        // user.token is the pod-native JWT (from /auth/login), stored in the DB
        // and used by both the legacy /signin flow and the OIDC flow.
        const created = await ActivityPod.createPost(user, post)
        objectUri = created.objectUri
        canonicalUrl = postType === 'article' ? deriveArticleCanonicalUrl(objectUri) : null

        // Structured audit record written BEFORE the DB insert so that the
        // objectUri is durably logged even if the insert fails or the process
        // crashes.  This lets an operator reconcile split-brain cases where the
        // post exists in the pod but not in Memory's database.
        console.info('[posts] pod-post-created', {
          userId: user.userId,
          objectUri,
          idempotencyKey: idempotencyKey ?? null,
        })

        // insert the post into the database
        const newPosts = await db
          .insert(posts)
          .values({
            authorId: user.userId,
            content,
            hashtags: normalizedHashtags,
            isPublic,
            objectUri,
            canonicalUrl,
            postType,
            name: name ?? null,
            summary: summary ?? null,
            sensitive: effectiveSensitive,
            clientPostKey: idempotencyKey,
            clientPostRequestHash: idempotencyRequestHash,
          })
          .returning()
        if (normalizedAttachmentIds.length > 0) {
          await markMediaAttachmentsAttached(user.userId, normalizedAttachmentIds, newPosts[0].id)
        }
        // Private posts are left to the app's own check: nothing about them goes on the stream.
        if (isPublic) {
          noteNewPost({ network: 'activitypods', authors: [user.getWebId(), user.atprotoDid], hashtags: newPosts[0].hashtags, uris: [objectUri], createdAt: newPosts[0].createdAt })
        }
        newPost = {
          id: newPosts[0].id,
          content,
          hashtags: newPosts[0].hashtags,
          isPublic,
          postType,
          name: name ?? null,
          summary: summary ?? null,
          sensitive: effectiveSensitive,
          authorId: user.userId,
          objectUri: newPosts[0].objectUri || objectUri || null,
          canonicalUrl: newPosts[0].canonicalUrl || canonicalUrl || null,
          createdAt: newPosts[0].createdAt?.toString() || '',
          author: {
            id: user.userId,
            name: user.userName,
            webId: user.getWebId()
          }
        }
      } catch (e) {
        if (idempotencyKey && isUniqueViolation(e)) {
          const existingPost = await findIdempotentPost(user.userId, idempotencyKey)
          if (existingPost?.clientPostRequestHash === idempotencyRequestHash) {
            return toSelectPost(existingPost, user)
          }
        }
        // If we already created the pod post (objectUri is set) but the local
        // DB insert failed, log a structured reconciliation record so an
        // operator can manually re-insert the row.  The audit log line written
        // before the insert (pod-post-created) also persists the objectUri.
        if (objectUri) {
          console.error('[posts] pod-post-db-failure', {
            userId: user.userId,
            objectUri,
            idempotencyKey: idempotencyKey ?? null,
            error: e instanceof Error ? e.message : String(e),
          })
        } else {
          console.error('Error while creating the post: ', e)
        }
        set.status = 500
        return translate(locale, 'posts.createFailed')
      }

      return newPost
    },
    {
      body: t.Object({
        content: t.String({ minLength: 0 }),
        hashtags: t.Optional(t.Array(t.String({ minLength: 1, maxLength: 65 }), { maxItems: 50 })),
        isPublic: t.Boolean(),
        postType: t.Optional(t.Union([t.Literal('note'), t.Literal('article')], { default: 'note' })),
        name: t.Optional(t.String({ minLength: 1, maxLength: 160 })),
        summary: t.Optional(t.String({ minLength: 1, maxLength: 500, description: 'On a note: its content warning (shown before the post, as on Mastodon). On an article: its teaser.' })),
        sensitive: t.Optional(t.Boolean({ description: 'Marks the post (its media) sensitive: ActivityPub `sensitive`, and a self-label on Bluesky when it has media.' })),
        attachments: t.Optional(t.Array(t.Object({
          type: t.Union([t.Literal('Image'), t.Literal('Video')]),
          mediaType: t.String({ minLength: 3, maxLength: 120, pattern: '^(image/(avif|gif|jpeg|png|webp)|video/(mp4|quicktime|webm))$' }),
          url: t.String({ minLength: 1, maxLength: 2048 }),
          name: t.Optional(t.String({ minLength: 1, maxLength: 160 }))
        }), { maxItems: 8 })),
        attachmentIds: t.Optional(t.Array(t.String({ minLength: 36, maxLength: 36 }), { maxItems: 8 })),
        idempotencyKey: t.Optional(t.String({ minLength: 1, maxLength: 128 }))
      }),
      detail: { description: 'Creates a new post' },
      ...signedIn,
    }
  )
  .patch(
    '/posts/:id',
    async ({ set, body, user, headers, params }) => {
      const locale = localeFromHeaders(headers)
      const postId = Number(params.id)
      const { content, hashtags, name, summary, sensitive } = body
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

      try {
        const stored = await ActivityPod.getOwnObject(user, row.objectUri)
        const postType = assertEditable(user, row.objectUri, stored)
        // The Pod's type decides how the edit is published; keep the stored flag to what goes out.
        nextSensitive = publishedSensitive({ postType, summary: nextSummary, sensitive: askedSensitive })
        const update = buildPostEditUpdate(user, stored, {
          content,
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
        .set({ content, hashtags: normalizedHashtags, name: nextName, summary: nextSummary, sensitive: nextSensitive })
        .where(and(eq(posts.id, row.id), eq(posts.authorId, user.userId)))
        .returning()
      return toSelectPost(updated ?? { ...row, content, hashtags: normalizedHashtags, name: nextName, summary: nextSummary, sensitive: nextSensitive }, user)
    },
    {
      params: t.Object({ id: t.String({ pattern: '^[0-9]{1,12}$' }) }),
      body: t.Object({
        content: t.String({ minLength: 0, maxLength: 100_000 }),
        hashtags: t.Optional(t.Array(t.String({ minLength: 1, maxLength: 65 }), { maxItems: 50 })),
        name: t.Optional(t.Union([t.String({ minLength: 1, maxLength: 160 }), t.Null()])),
        summary: t.Optional(t.Union([t.String({ minLength: 1, maxLength: 500 }), t.Null()])),
        sensitive: t.Optional(t.Union([t.Boolean(), t.Null()])),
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

async function findIdempotentPost(userId: number, idempotencyKey: string): Promise<typeof posts.$inferSelect | null> {
  const [row] = await db
    .select()
    .from(posts)
    .where(and(eq(posts.authorId, userId), eq(posts.clientPostKey, idempotencyKey)))
    .limit(1)
  return row ?? null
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

function isUniqueViolation(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { code?: string }).code === '23505')
}

export default postsRoutes
