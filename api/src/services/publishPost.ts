/**
 * Publishes a post, a reply or a quote as the signed-in account, on both networks at once.
 *
 * What the account's own Pod holds decides how it is written. A post, and a reply to (or a quote of) a fediverse post,
 * goes to the Pod's outbox as a Note. A reply to (or a quote of) a Bluesky post is written as an app.bsky.feed.post in
 * the account's own repository, so that it hangs under that very post; one to a post or comment in an ATProto community
 * as a comment there (covesComments.ts), which has no version on the fediverse. Otherwise the account's server publishes it
 * on the other network too, so neither is a copy made by Memory.
 */
import { and, eq, isNull } from 'drizzle-orm'
import { HTTPError } from 'ky'
import { db } from '../db/client'
import { apActorCache, apRemotePosts, atPosts } from '../db/atBridgeSchema'
import { posts, users } from '../db/schema'
import type User from '../decorater/User'
import { deriveArticleCanonicalUrl } from '../articleShare'
import { buildOutboxPost, publishedContentWarning, publishedNoteHtml, publishedSensitive, type MemoryPostType, type PostAudience, type PostMention } from '../postPayload'
import type { MediaAttachmentInput } from '../types'
import { cacheApActorIfStale } from './ApRemoteIngestionService'
import { gateRecords, type PostLimits } from '../postLimits'
import { mergeHashtags } from '../utils/hashtags'
import { looksLikeMfm } from '../utils/mfm'
import type { TextFormat } from '../utils/noteHtml'
import ActivityPod from './ActivityPod'
import { AtMediaError, atMediaEmbed, isAtMedia } from './atPostMedia'
import { atPostRecord, AtPostTooLongError, atTextIsTooLong } from './atPostRecord'
import { languageTag } from '../utils/postLanguage'
import { COMMENT_LIMITS, commentRecord } from './covesComments'
import { communitiesAreOff, COVES_COMMENT, isCommunityPost, isInAtCommunity } from './covesCommunities'
import { isKlipyGif } from './klipy'
import { hasSensitiveSelfLabel, selfLabelsFromAtRecord } from './contentSafety'
import { createAtRecord, deleteAtRecord, newTid, parseAtRecordUri, postRef } from './atprotoRecords'
import {
  hashPostRequest, markMediaAttachmentsAttached, normalizeIdempotencyKey, normalizeMediaAttachmentIds,
  resolveAttachableMediaAttachments, saveCaptions, toActivityPubMediaAttachment, type MediaAttachmentRow,
} from './MediaAttachments'
import { lookUpMentions, mentionHref, type MentionedAccount } from './mentions'
import { noteNewPost } from './newPostsStream'
import { joinThread } from './threadTree'
import { removeDeletedPost, withdrawCopies } from './ownPostCopies'

export type PostRow = typeof posts.$inferSelect

/** A reason a post can't go out, in words the person can act on (see i18n). */
export class PublishError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 422 | 500 | 502, readonly translationKey: string, readonly detail?: string) {
    super(translationKey)
  }
}

export interface PublishInput extends PostLimits {
  content: string
  hashtags?: string[] | null
  audience: PostAudience
  postType?: MemoryPostType
  name?: string | null
  summary?: string | null
  sensitive?: boolean
  formats?: readonly TextFormat[]
  attachments?: MediaAttachmentInput[] | null
  attachmentIds?: string[]
  /** The post being answered: an https:// (fediverse) or at:// (Bluesky) address. */
  replyTo?: string | null
  /** The post being quoted, the same way. */
  quoteOf?: string | null
  /** The language it is written in. */
  language?: string | null
  idempotencyKey?: string | null
}

export type Published =
  | { network: 'activitypods', post: PostRow, pendingApproval: boolean, policyLabel: string | null }
  | { network: 'atproto', atUri: string, cid: string, content: string, createdAt: Date, replyParentUri: string | null, replyRootUri: string | null }

// eslint-disable-next-line no-control-regex
export const cleaned = (text: string) => text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g, '')

/** The Pod no longer takes the app's sign-in: only signing in again helps, and what was written stays in the app. */
export function podSignInEnded(error: unknown): boolean {
  return error instanceof HTTPError && error.response.status === 401
}

export const isAt = (uri: string | null | undefined): uri is string => typeof uri === 'string' && uri.startsWith('at://')

/** A fediverse post's address: https, or any address on the account's own provider (http://localhost in development). */
function fediverseUri(user: User, value: string): string {
  try {
    const url = new URL(value)
    const own = url.origin === new URL(user.endpoint).origin
    if ((url.protocol === 'https:' || own) && !url.username && !url.password) return value
  } catch { /* Not an address. */ }
  throw new PublishError(400, 'reply.objectUriHttps')
}

/** Who the text mentions. A post only for the people it mentions has to know every one of them. */
async function mentionsFor(user: User, content: string, audience: PostAudience): Promise<MentionedAccount[]> {
  const { found, unknown } = await lookUpMentions(content, user)
  if (audience === 'mentioned') {
    // Someone who is only on Bluesky can't be sent a private post: it has none.
    const unreachable = [...unknown, ...found.filter(account => !account.uri).map(account => account.name)]
    if (unreachable.length > 0) throw new PublishError(422, 'posts.mentionUnknown', unreachable.join(', '))
  }
  return found
}

const asPostMentions = (accounts: readonly MentionedAccount[]): PostMention[] =>
  accounts.map(account => ({ name: account.name, uri: account.uri, href: mentionHref(account) }))

/** The accounts a note's text mentions, as the note carries them. */
export const mentionsOf = async (user: User, content: string, audience: PostAudience): Promise<PostMention[]> =>
  asPostMentions(await mentionsFor(user, content, audience))

/** "@name@server" for an account, from what Memory knows of it; else from its address. */
async function handleOf(uri: string): Promise<string> {
  const { host, pathname } = new URL(uri)
  const [local] = await db.select({ name: users.name }).from(users).where(eq(users.webId, uri)).limit(1)
  if (local) return `@${local.name}@${host}`
  const [known] = await db.select({ name: apActorCache.preferredUsername }).from(apActorCache).where(eq(apActorCache.actorUri, uri)).limit(1)
  return `@${known?.name || pathname.split('/').filter(Boolean).pop()?.replace(/^@/, '') || host}@${host}`
}

interface ReplyPolicy { mayReply?: boolean, requiresApproval?: boolean, policyLabel?: string | null, authorityUri?: string | null }

async function replyContext(user: User, uri: string) {
  let policy: ReplyPolicy
  try {
    policy = await ActivityPod.resolveReplyPolicy(user, uri) as ReplyPolicy
  } catch (error) {
    console.error('[publish] reply policy not read', { error: error instanceof Error ? error.message : String(error) })
    throw podSignInEnded(error) ? new PublishError(403, 'posts.podSignInEnded') : new PublishError(502, 'reply.resolveFailed')
  }
  // Under their own post a person always answers and waits for nobody, even where its limit names them among those the
  // Pod approves first (FEP-5624's canReply): that would send the answer to them alone.
  const own = policy.authorityUri === user.getWebId()
  if (policy.mayReply === false && !own) throw new PublishError(403, 'reply.notAllowed')
  // One for fewer people than everyone is in no public thread, but a reply written here says which it answers.
  const root = await joinThread(uri).catch(() => null)
    ?? (await db.select({ root: posts.replyRootUri }).from(posts).where(eq(posts.objectUri, uri)).limit(1))[0]?.root
  const author = policy.authorityUri ? { uri: policy.authorityUri, name: await handleOf(policy.authorityUri) } : null
  return {
    uri, author, needsApproval: policy.requiresApproval === true && !own,
    policyLabel: policy.policyLabel ?? null, rootUri: root ?? uri,
  }
}

export async function publishPost(user: User, input: PublishInput): Promise<Published> {
  const content = cleaned(input.content)
  const { replyTo = null, quoteOf = null } = input
  if (replyTo && quoteOf) throw new PublishError(400, 'posts.replyOrQuote')
  // Who may answer is up to whoever started the conversation.
  if (replyTo && input.canReply && input.canReply !== 'anyone') throw new PublishError(400, 'posts.replyLimitOnReply')
  const hasMedia = Boolean(input.attachments?.length || input.attachmentIds?.length)
  if (content.trim().length === 0 && !hasMedia) throw new PublishError(400, 'posts.contentOrAttachmentRequired')
  const language = input.language ? languageTag(input.language) : null
  if (input.language && !language) throw new PublishError(400, 'posts.languageInvalid')
  return isAt(replyTo) || isAt(quoteOf)
    ? publishAtPost(user, { ...input, content, language }, hasMedia)
    : publishNote(user, { ...input, content, language })
}

/** The post as an app.bsky.feed.post, or a comment in a community, in the account's repository, kept here so threads show it at once. */
async function publishAtPost(user: User, input: PublishInput, hasMedia: boolean): Promise<Published> {
  const did = user.atprotoDid
  if (!did) throw new PublishError(422, 'reply.atIdentityMissing')
  if (input.audience !== 'public') throw new PublishError(422, 'posts.atPublicOnly')
  // Only files uploaded to the account's own Pod can be made ready for Bluesky.
  if (input.attachments?.length) throw new PublishError(422, 'posts.atMediaUnsupported')

  const key = normalizeIdempotencyKey(input.idempotencyKey)
  const target = await postRef((input.replyTo ?? input.quoteOf)!)
  const root = target && input.replyTo && target.replyRootUri ? await postRef(target.replyRootUri) : target
  if (!target || !root) throw new PublishError(422, input.replyTo ? 'reply.atParentUnknown' : 'posts.quoteUnknown')

  const inCommunity = Boolean(input.replyTo) && isInAtCommunity(target.uri)
  if (inCommunity && (communitiesAreOff() || !isCommunityPost(root.uri))) throw new PublishError(422, 'reply.atParentUnknown')
  const tooLong = () => new PublishError(400, inCommunity ? 'reply.communityTooLong' : 'reply.atTooLong')
  const limits = inCommunity ? COMMENT_LIMITS : undefined

  const content = input.content.trim()
  const createdAt = new Date()
  const contentWarning = publishedContentWarning(input.summary)
  const mentions = await mentionsFor(user, content, 'public')
  // Before the files are prepared, which can take a while: words that are too long would be refused after it.
  if (atTextIsTooLong(content, contentWarning, limits)) throw tooLong()
  const media = hasMedia ? await atMediaOf(user, input.attachmentIds ?? [], inCommunity) : null
  let record: Record<string, unknown>
  try {
    record = atPostRecord({
      text: content, createdAt, mentions, contentWarning, media, language: input.language, limits,
      sensitive: publishedSensitive({ summary: input.summary, sensitive: input.sensitive }),
      reply: input.replyTo ? { root, parent: target } : null,
      quote: input.quoteOf ? target : null,
    })
  } catch (error) {
    if (error instanceof AtPostTooLongError) throw tooLong()
    throw error
  }

  const place = { did, collection: inCommunity ? COVES_COMMENT : 'app.bsky.feed.post', rkey: key ? tidOf(user, key) : newTid() }
  let created
  try {
    // The limits first, so that the post is never there without them, and its fediverse version finds them.
    for (const gate of inCommunity ? [] : gateRecords(`at://${did}/${place.collection}/${place.rkey}`, input, createdAt, mentions.length > 0)) {
      await createAtRecord(user, { ...place, collection: gate.collection }, gate.record)
    }
    created = await createAtRecord(user, place, inCommunity ? commentRecord(record) : record)
  } catch (error) {
    console.error('[publish] Bluesky post not written', { userId: user.userId, error: error instanceof Error ? error.message : String(error) })
    throw podSignInEnded(error) ? new PublishError(403, 'posts.podSignInEnded') : new PublishError(502, 'reply.atSubmitFailed')
  }
  const text = record.text as string
  const hashtags = mergeHashtags(content, input.hashtags)
  const replyParentUri = input.replyTo ? target.uri : null
  const replyRootUri = input.replyTo ? root.uri : null
  await db.insert(atPosts).values({
    authorDid: did, rkey: place.rkey, atUri: created.uri, cid: created.cid, content: text, hashtags, isPublic: true,
    facets: record.facets ?? null, embeds: record.embed ?? null, contentWarning, selfLabels: selfLabelsFromAtRecord(record),
    sensitive: hasSensitiveSelfLabel(selfLabelsFromAtRecord(record)), replyParentUri, replyRootUri, createdAt, sourceRelay: 'memory:ui',
    language: input.language,
  }).onConflictDoNothing({ target: atPosts.atUri })
  noteNewPost({
    network: 'atproto', authors: [did, user.getWebId()], hashtags, createdAt,
    uris: [created.uri, ...(replyParentUri ? [replyParentUri] : []), ...(replyRootUri ? [replyRootUri] : [])],
  })
  return { network: 'atproto', atUri: created.uri, cid: created.cid, content: text, createdAt, replyParentUri, replyRootUri }
}

/** The embed for the files uploaded for a Bluesky post. */
async function atMediaOf(user: User, attachmentIds: string[], picturesOnly = false): Promise<Record<string, unknown>> {
  const rows = await resolveAttachableMediaAttachments(user.userId, normalizeMediaAttachmentIds(attachmentIds))
  const files = rows.filter(row => isAtMedia(row.sourceMediaType)).map(row => ({ url: row.sourceUrl!, mediaType: row.sourceMediaType, alt: row.altText, width: row.width, height: row.height, captions: row.captions }))
  if (picturesOnly && (files.length < rows.length || files.some(({ url, mediaType }) => !mediaType.startsWith('image/') || mediaType === 'image/gif' || isKlipyGif(url)))) {
    throw new PublishError(422, 'posts.communityPicturesOnly')
  }
  if (files.length === 0) throw new PublishError(422, 'posts.atAudioUnsupported')
  try {
    const embed = await atMediaEmbed(user, files)
    if (embed) return embed
  } catch (error) {
    if (error instanceof AtMediaError && error.refused) throw new PublishError(422, 'posts.atMediaRefused')
    if (podSignInEnded(error)) throw new PublishError(403, 'posts.podSignInEnded')
    console.error('[publish] media for a Bluesky post not prepared', { userId: user.userId, error: error instanceof Error ? error.message : String(error) })
  }
  throw new PublishError(502, 'posts.atMediaFailed')
}

const retriedTids = new Map<string, string>()
/** The same record key for a retry of the same post, so a retry never writes a second one. */
function tidOf(user: User, key: string): string {
  const id = `${user.userId}:${key}`
  const known = retriedTids.get(id)
  if (known) return known
  if (retriedTids.size >= 5_000) retriedTids.delete(retriedTids.keys().next().value as string)
  const tid = newTid()
  retriedTids.set(id, tid)
  return tid
}

/** The uploads with their captions as files on the Pod, for the post to name. */
async function withCaptionFiles(user: User, rows: MediaAttachmentRow[]): Promise<MediaAttachmentRow[]> {
  return Promise.all(rows.map(async row => {
    // A retry of a post finds the file of the first try.
    if (!row.captions || row.captions.url) return row
    try {
      const { url } = await ActivityPod.uploadMedia(user, new Blob([row.captions.vtt], { type: 'text/vtt' }), `${crypto.randomUUID()}.vtt`)
      return await saveCaptions(user.userId, row.id, { ...row.captions, url }) ?? { ...row, captions: { ...row.captions, url } }
    } catch (error) {
      const status = (error as { response?: { status?: number } }).response?.status
      console.error('[publish] captions not saved on the Pod', { userId: user.userId, error: error instanceof Error ? error.message : String(error) })
      throw status === 401 || status === 403 ? new PublishError(403, 'posts.podSignInEnded') : new PublishError(502, 'posts.captionsFailed')
    }
  }))
}

/** The post as a Note (or Article) in the account's outbox, kept here for the feeds. */
async function publishNote(user: User, input: PublishInput): Promise<Published> {
  const { content, audience, postType = 'note', name = null, summary = null, attachments, formats, language = null } = input
  const isPublic = audience === 'public'
  const hashtags = mergeHashtags(content, input.hashtags)
  const attachmentIds = normalizeMediaAttachmentIds(input.attachmentIds ?? [])
  const idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey)
  const sensitive = publishedSensitive({ postType, summary, sensitive: input.sensitive })
  const requestHash = idempotencyKey
    ? hashPostRequest({
        content, hashtags, isPublic, postType, name, summary, attachmentIds, attachments: attachments ?? [],
        // Only when set, so a retry of a post sent before these fields keeps its key.
        ...(input.sensitive ? { sensitive: true } : {}),
        ...(audience === 'mentioned' ? { audience } : {}),
        ...(formats?.length ? { formats } : {}),
        ...(input.replyTo ? { replyTo: input.replyTo } : {}),
        ...(input.language ? { language: input.language } : {}),
        ...(input.quoteOf ? { quoteOf: input.quoteOf } : {}),
        ...(input.canReply ? { canReply: input.canReply } : {}),
        ...(input.canQuote ? { canQuote: input.canQuote } : {}),
      })
    : null
  const answer = (post: PostRow, pendingApproval = false, policyLabel: string | null = null): Published =>
    ({ network: 'activitypods', post, pendingApproval, policyLabel })
  const already = async (): Promise<PostRow | null> => {
    if (!idempotencyKey) return null
    const row = await findIdempotentPost(user.userId, idempotencyKey)
    if (row && row.clientPostRequestHash !== requestHash) throw new PublishError(409, 'posts.idempotencyKeyConflict')
    return row
  }
  const published = await already()
  if (published) return answer(published)

  const media = await withCaptionFiles(user, await resolveAttachableMediaAttachments(user.userId, attachmentIds))
  const reply = input.replyTo ? await replyContext(user, fediverseUri(user, input.replyTo)) : null
  const quote = input.quoteOf ? fediverseUri(user, input.quoteOf) : null
  const mentions = postType === 'note' ? await mentionsOf(user, content, audience) : []
  if (audience === 'mentioned' && mentions.length === 0 && !reply?.author) throw new PublishError(422, 'posts.mentionRequired')

  const note = buildOutboxPost({
    user, content, hashtags, isPublic, audience, postType, name, summary, sensitive, mentions, formats, reply, quote, language,
    limits: { canReply: input.canReply, canQuote: input.canQuote },
    attachments: [...media.map(toActivityPubMediaAttachment), ...(attachments ?? [])],
  })
  let objectUri: string | null = null
  try {
    objectUri = (await ActivityPod.createPost(user, note)).objectUri
    // Written before the insert: if that fails, the Pod's post can still be found and added by hand.
    console.info('[posts] pod-post-created', { userId: user.userId, objectUri, idempotencyKey })
    const [row] = await db.insert(posts).values({
      authorId: user.userId,
      // A note's text is kept as published, in HTML. An article's Markdown and MFM are kept as written.
      content: postType === 'note' && !looksLikeMfm(content) ? publishedNoteHtml(user, content, { mentions, formats }) : content,
      hashtags,
      // A reply that waits for the author's approval has reached nobody else yet.
      isPublic: isPublic && !reply?.needsApproval,
      objectUri,
      canonicalUrl: postType === 'article' ? deriveArticleCanonicalUrl(objectUri) : null,
      postType, name, summary, sensitive, language,
      replyParentUri: reply?.uri ?? null,
      replyRootUri: reply?.rootUri ?? null,
      quotedPostUri: quote,
      clientPostKey: idempotencyKey,
      clientPostRequestHash: requestHash,
    }).returning()
    if (attachmentIds.length > 0) await markMediaAttachmentsAttached(user.userId, attachmentIds, row.id)
    // Whether others may find it by its text is on the author's profile.
    void cacheApActorIfStale(user.getWebId())
    // Private posts are left to the app's own check: nothing about them goes on the stream.
    if (row.isPublic) {
      noteNewPost({
        network: 'activitypods', authors: [user.getWebId(), user.atprotoDid], hashtags, createdAt: row.createdAt,
        uris: [objectUri, ...(reply ? [reply.uri, reply.rootUri] : [])],
      })
    }
    return answer(row, reply?.needsApproval, reply?.policyLabel)
  } catch (error) {
    if ((error as { code?: string })?.code === '23505' || (error as { cause?: { code?: string } })?.cause?.code === '23505') {
      const row = await already()
      if (row) return answer(row)
    }
    console.error(objectUri ? '[posts] pod-post-db-failure' : '[posts] pod-post-failed', {
      userId: user.userId, objectUri, idempotencyKey, error: error instanceof Error ? error.message : String(error),
    })
    if (!objectUri && podSignInEnded(error)) throw new PublishError(403, 'posts.podSignInEnded')
    throw new PublishError(objectUri ? 500 : 502, reply ? 'reply.submitFailed' : 'posts.createFailed')
  }
}

async function findIdempotentPost(userId: number, key: string): Promise<PostRow | null> {
  const [row] = await db.select().from(posts).where(and(eq(posts.authorId, userId), eq(posts.clientPostKey, key))).limit(1)
  return row ?? null
}

/**
 * Takes one of the account's own posts down, on both networks: the Pod's post through its outbox, or a post written
 * on Bluesky from the account's own repository. The account's server takes the other network's version down.
 */
export async function deleteOwnPost(user: User, uri: string): Promise<void> {
  if (isAt(uri)) {
    const place = parseAtRecordUri(uri)
    if (!place || !user.atprotoDid || place.did !== user.atprotoDid || !['app.bsky.feed.post', COVES_COMMENT].includes(place.collection)) {
      throw new PublishError(403, 'posts.deleteForbidden')
    }
    try {
      await deleteAtRecord(user, place)
    } catch (error) {
      console.error('[publish] Bluesky post not deleted', { userId: user.userId, uri, error: error instanceof Error ? error.message : String(error) })
      throw podSignInEnded(error) ? new PublishError(403, 'posts.podSignInEnded') : new PublishError(502, 'posts.deleteFailed')
    }
    const { atprotoDid } = user
    await db.transaction(async (tx) => {
      await tx.delete(atPosts).where(and(eq(atPosts.atUri, uri), eq(atPosts.authorDid, atprotoDid)))
      await withdrawCopies(tx, { webId: user.getWebId(), atprotoDid }, uri)
    })
    return
  }
  const [row] = await db.select().from(posts).where(eq(posts.objectUri, uri)).limit(1)
  if (row && row.authorId !== user.userId) throw new PublishError(403, 'posts.deleteForbidden')
  if (!row) {
    // Their own post written in another app, which Memory has as it came over ActivityPub.
    const [other] = await db.select({ id: apRemotePosts.id }).from(apRemotePosts)
      .where(and(eq(apRemotePosts.objectUri, uri), eq(apRemotePosts.authorWebId, user.getWebId()), isNull(apRemotePosts.deletedAt))).limit(1)
    if (!other) throw new PublishError(404, 'posts.editNotFound')
  }
  try {
    await ActivityPod.publishDelete(user, uri)
  } catch (error) {
    console.error('[publish] post not deleted', { userId: user.userId, uri, error: error instanceof Error ? error.message : String(error) })
    throw podSignInEnded(error) ? new PublishError(403, 'posts.podSignInEnded') : new PublishError(502, 'posts.deleteFailed')
  }
  await removeDeletedPost({ webId: user.getWebId(), atprotoDid: user.atprotoDid }, uri, row?.id)
}
