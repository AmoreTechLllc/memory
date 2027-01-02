import Elysia, { t } from 'elysia'
import { SUPPORTED_ATTACHMENT_MEDIA_TYPES } from '../utils/mediaTypes'
import { signedIn } from './elysiaCompat'
import { posts, postsView } from '../db/schema'
import { selectQueryObject, type SelectPost } from '../types'
import { db } from '../db/client'
import setupPlugin from './setup'
import { eq, ilike, or, sql } from 'drizzle-orm'
import { localeFromHeaders, translate } from '../i18n'
import { normalizeHashtag } from '../utils/hashtags'
import { MediaAttachmentError } from '../services/MediaAttachments'
import { MAX_LANGUAGE_TAG } from '../utils/postLanguage'
import { MAX_ALT_TEXT_LENGTH } from '../services/altText'
import { editOwnPost, postSource } from '../services/editPost'
import { setPostPinned } from '../services/profileFeatured'
import { QUOTE_LIMITS, REPLY_LIMITS } from '../postLimits'
import { deleteOwnPost, PublishError, publishPost, type Published } from '../services/publishPost'
import { PostEditError } from '../services/postEdit'

const EDIT = {
  content: t.String({ minLength: 0, maxLength: 100_000 }),
  hashtags: t.Optional(t.Array(t.String({ minLength: 1, maxLength: 65 }), { maxItems: 50 })),
  name: t.Optional(t.Union([t.String({ minLength: 1, maxLength: 160 }), t.Null()])),
  summary: t.Optional(t.Union([t.String({ minLength: 1, maxLength: 500 }), t.Null()])),
  sensitive: t.Optional(t.Union([t.Boolean(), t.Null()])),
  language: t.Optional(t.Union([t.String({ minLength: 2, maxLength: MAX_LANGUAGE_TAG }), t.Null()])),
  formats: t.Optional(t.Array(t.Object({
    start: t.Integer({ minimum: 0 }),
    end: t.Integer({ minimum: 1 }),
    style: t.Union([t.Literal('bold'), t.Literal('italic'), t.Literal('underline')]),
  }), { maxItems: 200 })),
  alts: t.Optional(t.Array(t.Object({ id: t.String({ minLength: 1, maxLength: 3072 }), alt: t.String({ maxLength: MAX_ALT_TEXT_LENGTH }) }), { maxItems: 20 })),
}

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
        canReply: t.Optional(t.Union(REPLY_LIMITS.map(limit => t.Literal(limit)), { description: 'Who may reply: anyone (the default), your followers, the accounts you follow, only the people it mentions, or nobody. The people it mentions may always reply. Not on a reply: who started the conversation decides.' })),
        canQuote: t.Optional(t.Union(QUOTE_LIMITS.map(limit => t.Literal(limit)), { description: 'Who may quote it. Bluesky has no choice for followers, so that is nobody there.' })),
        postType: t.Optional(t.Union([t.Literal('note'), t.Literal('article')], { default: 'note' })),
        name: t.Optional(t.String({ minLength: 1, maxLength: 160 })),
        summary: t.Optional(t.String({ minLength: 1, maxLength: 500, description: 'On a note: its content warning (shown before the post, as on Mastodon). On an article: its teaser.' })),
        sensitive: t.Optional(t.Boolean({ description: 'Marks the post (its media) sensitive: ActivityPub `sensitive`, and a self-label on Bluesky when it has media.' })),
        language: t.Optional(t.String({ minLength: 2, maxLength: MAX_LANGUAGE_TAG, description: 'The language it is written in, as a BCP 47 tag such as en or pt-BR. Goes out as `contentMap` on the fediverse and `langs` on Bluesky.' })),
        attachments: t.Optional(t.Array(t.Object({
          type: t.Union([t.Literal('Image'), t.Literal('Video'), t.Literal('Audio')]),
          mediaType: t.String({ minLength: 3, maxLength: 120, pattern: SUPPORTED_ATTACHMENT_MEDIA_TYPES.source }),
          url: t.String({ minLength: 1, maxLength: 2048 }),
          name: t.Optional(t.String({ minLength: 1, maxLength: MAX_ALT_TEXT_LENGTH }))
        }), { maxItems: 10 })),
        attachmentIds: t.Optional(t.Array(t.String({ minLength: 36, maxLength: 36 }), { maxItems: 10 })),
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
  .post(
    '/posts/pin',
    async ({ set, body, user, headers }) => {
      try {
        return { pinned: await setPostPinned(user, body.uri, body.pinned) }
      } catch (error) {
        return publishRefusal(error, set, headers)
      }
    },
    {
      body: t.Object({ uri: t.String({ minLength: 6, maxLength: 3072 }), pinned: t.Boolean() }),
      detail: { description: 'Pins one of your own posts to your profile (pinned: true) or takes the pin off. The Pod tells other servers, and the newest public pin is also your pinned post on Bluesky. Answers the addresses of the posts now pinned, newest first. 422 when the Pod\'s limit (5) is reached or the post can\'t be pinned.' },
      ...signedIn,
    }
  )
  .get(
    '/posts/source',
    async ({ set, query, user, headers }) => {
      try {
        return await postSource(user, query.uri)
      } catch (error) {
        return publishRefusal(error, set, headers)
      }
    },
    {
      query: t.Object({ uri: t.String({ minLength: 6, maxLength: 3072 }) }),
      detail: { description: 'One of your own posts as you can edit it again, read from your Pod or your ATProto repository: { uri, network, postType, content, formats, name, summary, sensitive, language, audience, hasMedia, media }. `media` lists its files as { id, type, alt, media }, where the inner `media` is what shows the file. `uri` is the post to send the edit to.' },
      ...signedIn,
    }
  )
  .post(
    '/posts/edit',
    async ({ set, body, user, headers }) => {
      try {
        const { uri, ...edit } = body
        return { edited: true, ...await editOwnPost(user, uri, edit) }
      } catch (error) {
        return publishRefusal(error, set, headers)
      }
    },
    {
      body: t.Object({ uri: t.String({ minLength: 6, maxLength: 3072 }), ...EDIT }),
      detail: { description: 'Edits one of your own posts, by its https:// or at:// address, on both networks. Its files, audience and what it answers stay; `alts` changes the descriptions of files, each by its `id` from GET /posts/source (an empty one takes it off). summary is a note\'s content warning (an article\'s teaser); null removes it. sensitive marks the post sensitive (a note with a warning always is); left out, both stay as they are. language: a BCP 47 tag; null takes it off, left out it stays.' },
      ...signedIn,
    }
  )
  .patch(
    '/posts/:id',
    async ({ set, body, user, headers, params }) => {
      const locale = localeFromHeaders(headers)
      const postId = Number(params.id)
      const find = async () => (await db.select().from(posts).where(eq(posts.id, postId)).limit(1))[0]
      const row = Number.isSafeInteger(postId) && postId > 0 ? await find() : undefined
      if (!row?.objectUri) {
        set.status = 404
        return translate(locale, 'posts.editNotFound')
      }
      if (row.authorId !== user.userId) {
        set.status = 403
        return translate(locale, 'posts.editForbidden')
      }
      try {
        await editOwnPost(user, row.objectUri, body)
      } catch (error) {
        return publishRefusal(error, set, headers)
      }
      return toSelectPost(await find() ?? row, user)
    },
    {
      params: t.Object({ id: t.String({ pattern: '^[0-9]{1,12}$' }) }),
      body: t.Object(EDIT),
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
  if (!(error instanceof PublishError) && !(error instanceof MediaAttachmentError) && !(error instanceof PostEditError)) throw error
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
