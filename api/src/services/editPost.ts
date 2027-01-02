/**
 * Edits one of the account's own posts, on both networks. Like publishing, the edit is made where the post was
 * written: the Pod's note through its outbox, or a post under a Bluesky post (or written in a Bluesky app) in the
 * account's own repository. The account's server changes the other network's version with it.
 */
import { and, eq, isNull } from 'drizzle-orm'
import { HTTPError } from 'ky'
import { db } from '../db/client'
import { apRemotePosts, atPosts, atRecords, postPairs } from '../db/atBridgeSchema'
import { withPostContent } from './postRecord'
import { mediaAttachments, posts } from '../db/schema'
import type User from '../decorater/User'
import { publishedNoteHtml, publishedSensitive, type MemoryPostType, type PostAudience } from '../postPayload'
import { mergeHashtags } from '../utils/hashtags'
import { looksLikeMfm } from '../utils/mfm'
import { mentionsIn, type TextFormat } from '../utils/noteHtml'
import { keptLinks, noteSource, type NoteSource } from '../utils/noteSource'
import { languageOfApObject, languageOfAtRecord, languageTag } from '../utils/postLanguage'
import ActivityPod from './ActivityPod'
import { hashtagsOfRecord } from './AtBridgeIngestionService'
import { atPostSource, AtPostTooLongError, editedAtPostRecord } from './atPostRecord'
import { AtprotoRepoError, ownRecord } from './AtprotoRepoReader'
import { parseAtRecordUri, updateAtRecord, type AtRecordUri } from './atprotoRecords'
import { apObjectHasMedia, contentSafetyFromApObject, hasSensitiveSelfLabel, selfLabelsFromAtRecord } from './contentSafety'
import { keepAlts, noteMedia, recordMedia, withNoteAlts, withRecordAlts, type AltEdits, type PostMediaSource } from './editAlt'
import { COMMENT_LIMITS, editedComment } from './covesComments'
import { asPostRecord, COVES_COMMENT, isCommunityComment } from './covesCommunities'
import { lookUpMentions } from './mentions'
import { assertEditable, buildPostEditUpdate, PostEditError } from './postEdit'
import { removeDeletedPost, removeMissedAtPost } from './ownPostCopies'
import { attachmentsOf } from './remotePostMedia'
import { cleaned, isAt, mentionsOf, podSignInEnded, PublishError } from './publishPost'

type JsonRecord = Record<string, unknown>

/** A post as it can be edited again. */
export interface PostSource {
  /** The post the edit is made to: the one that was written, when the address given is its version on the other network. */
  uri: string
  network: 'activitypods' | 'atproto'
  postType: MemoryPostType
  content: string
  formats: TextFormat[]
  name: string | null
  /** A note's content warning, an article's teaser. */
  summary: string | null
  sensitive: boolean
  language: string | null
  audience: PostAudience
  hasMedia: boolean
  /** Its files, whose descriptions can be changed. */
  media: PostMediaSource[]
}

export interface PostEdit {
  content: string
  formats?: readonly TextFormat[]
  hashtags?: string[] | null
  /** Left out, these stay as they are; null takes them off. */
  name?: string | null
  summary?: string | null
  sensitive?: boolean | null
  language?: string | null
  alts?: AltEdits
}

const POST = 'app.bsky.feed.post'
/** What the account writes in its own repository that can be edited: a post, or a comment in an ATProto community. */
const EDITABLE = [POST, COVES_COMMENT]

const isOwn = (user: User, uri: string): boolean => {
  const place = parseAtRecordUri(uri)
  if (place) return place.did === user.atprotoDid && EDITABLE.includes(place.collection)
  return uri.startsWith(`${user.getWebId().replace(/\/$/, '')}/`)
}

/** The account's own post at this address, or the one it is the other network's version of. */
export async function ownPostUri(user: User, uri: string): Promise<string> {
  if (!isOwn(user, uri)) throw new PublishError(403, 'posts.editForbidden')
  const [pair] = await db.select({ first: postPairs.firstUri }).from(postPairs).where(eq(postPairs.secondUri, uri)).limit(1)
  return pair && isOwn(user, pair.first) ? pair.first : uri
}

const rowOf = async (user: User, uri: string) =>
  (await db.select().from(posts).where(and(eq(posts.objectUri, uri), eq(posts.authorId, user.userId))).limit(1))[0] ?? null

/** The note as the Pod has it, with what kind of post it is. */
async function storedNote(user: User, uri: string): Promise<{ stored: JsonRecord, postType: MemoryPostType }> {
  const stored = await ActivityPod.getOwnObject(user, uri)
  if (stored.type === 'Tombstone') {
    await removeDeletedPost({ webId: user.getWebId(), atprotoDid: user.atprotoDid }, uri, (await rowOf(user, uri))?.id)
    throw new PublishError(404, 'posts.editNotFound')
  }
  return { stored, postType: assertEditable(user, uri, stored) }
}

const idsOf = (value: unknown): string[] => (Array.isArray(value) ? value : [value])
  .flatMap(entry => typeof entry === 'string' ? [entry] : typeof entry?.id === 'string' ? [entry.id] : [])

function audienceOf(user: User, stored: JsonRecord): PostAudience {
  const reached = [...idsOf(stored.to), ...idsOf(stored.cc)]
  if (reached.some(id => ['https://www.w3.org/ns/activitystreams#Public', 'as:Public', 'Public'].includes(id))) return 'public'
  return reached.includes(`${user.getWebId()}/followers`) ? 'followers' : 'mentioned'
}

/**
 * What the post was written as, when it is published from that again: an article's Markdown, or a note with MFM. A note
 * that another app wrote in Markdown is edited by its HTML, since a note goes out with its styles and not as Markdown.
 */
function markdownOf(stored: JsonRecord, postType: MemoryPostType): string | null {
  const source = stored.source as { content?: unknown, mediaType?: unknown } | undefined
  if ((source?.mediaType !== 'text/x.misskeymarkdown' && source?.mediaType !== 'text/markdown') || typeof source.content !== 'string') return null
  return postType === 'article' || looksLikeMfm(source.content) ? source.content : null
}

const textOf = ({ content, formats }: NoteSource) => ({ content, formats })

/** The warning or teaser as plain text: the Pod can hold it as HTML. */
const heldSummary = (stored: JsonRecord): string | null =>
  (typeof stored.summary === 'string' && noteSource(stored.summary).content) || null

function noteWords(stored: JsonRecord, postType: MemoryPostType): NoteSource {
  const marked = markdownOf(stored, postType)
  if (marked !== null) return { content: marked, formats: [], links: [] }
  const tags = (Array.isArray(stored.tag) ? stored.tag : [stored.tag]) as Array<JsonRecord | undefined>
  const mentions = new Map(tags.flatMap(tag => tag?.type === 'Mention' && typeof tag.href === 'string' && typeof tag.name === 'string' && /^@[^@]+@[^@]+$/.test(tag.name)
    ? [[tag.href, tag.name] as const] : []))
  return noteSource(typeof stored.content === 'string' ? stored.content : '', mentions)
}

/** The record as the account's repository has it; as Memory last saw it while that can't be read. */
async function storedRecord(place: AtRecordUri, read = ownRecord): Promise<JsonRecord> {
  try {
    return await read(place.did, place.collection, place.rkey)
  } catch (error) {
    if (error instanceof AtprotoRepoError && error.code === 'RECORD_NOT_FOUND') {
      await removeMissedAtPost(place.did, `at://${place.did}/${place.collection}/${place.rkey}`)
      throw new PublishError(404, 'posts.editNotFound')
    }
    const [row] = await db.select({ record: atRecords.record, post: { content: atPosts.content, facets: atPosts.facets, embeds: atPosts.embeds } })
      .from(atRecords).leftJoin(atPosts, eq(atPosts.atUri, atRecords.atUri))
      .where(and(eq(atRecords.atUri, `at://${place.did}/${place.collection}/${place.rkey}`), eq(atRecords.isActive, true))).limit(1)
    // A comment's words are in the record as it was written, where they are of another form.
    if (place.collection === POST && row?.record && typeof row.record === 'object') return withPostContent(row.record, row.post) as JsonRecord
    console.error('[edit] Bluesky post not read', { did: place.did, rkey: place.rkey, error: error instanceof Error ? error.message : String(error) })
    throw new PublishError(502, 'posts.editFailed')
  }
}

/** A record as posts are edited: a comment in a community has a form of its own. */
const asEdited = ({ did, collection, rkey }: AtRecordUri, record: JsonRecord): JsonRecord => (collection === COVES_COMMENT ? asPostRecord(did, rkey, record) : record)

export async function postSource(user: User, uri: string, read = ownRecord): Promise<PostSource> {
  const own = await ownPostUri(user, uri)
  if (isAt(own)) {
    const place = parseAtRecordUri(own)!
    const record = asEdited(place, await storedRecord(place, read))
    const { text, contentWarning } = atPostSource(record)
    return {
      uri: own, network: 'atproto', postType: 'note', content: text, formats: [], name: null, summary: contentWarning,
      sensitive: hasSensitiveSelfLabel(selfLabelsFromAtRecord(record)), language: languageOfAtRecord(record), audience: 'public', hasMedia: atRecordHasMedia(record),
      media: recordMedia(place.did, record),
    }
  }
  try {
    const { stored, postType } = await storedNote(user, own)
    // An article from before the Pod kept its Markdown has it only in Memory's own row.
    const row = await rowOf(user, own)
    const words = postType === 'article' && markdownOf(stored, postType) === null
      ? { content: row?.content ?? noteWords(stored, postType).content, formats: [] }
      : textOf(noteWords(stored, postType))
    return {
      uri: own, network: 'activitypods', postType, ...words,
      name: typeof stored.name === 'string' ? stored.name : null,
      summary: heldSummary(stored),
      sensitive: contentSafetyFromApObject(stored, postType).sensitive,
      language: languageOfApObject(stored),
      audience: audienceOf(user, stored),
      hasMedia: apObjectHasMedia(stored),
      media: await noteMedia(stored, user.getWebId(), row ? await db.select().from(mediaAttachments).where(eq(mediaAttachments.postId, row.id)) : []),
    }
  } catch (error) {
    throw refusal(user, own, error)
  }
}

export async function editOwnPost(user: User, uri: string, input: PostEdit): Promise<{ uri: string }> {
  const own = await ownPostUri(user, uri)
  const language = input.language ? languageTag(input.language) : input.language
  if (input.language && !language) throw new PublishError(400, 'posts.languageInvalid')
  const edit = { ...input, content: cleaned(input.content), language }
  try {
    if (isAt(own)) await editAtPost(user, own, edit)
    else await editNote(user, own, edit)
  } catch (error) {
    throw refusal(user, own, error)
  }
  return { uri: own }
}

async function editNote(user: User, uri: string, { content, formats, ...edit }: PostEdit): Promise<void> {
  const [{ stored: before, postType }, row] = await Promise.all([storedNote(user, uri), rowOf(user, uri)])
  const described = edit.alts?.length ? withNoteAlts(before, edit.alts) : null
  const stored = described ? { ...before, attachment: described } : before
  if (!content.trim() && !apObjectHasMedia(stored)) throw new PublishError(400, 'posts.editEmpty')
  const held = (value: unknown) => (typeof value === 'string' && value ? value : null)
  const name = postType === 'article' ? edit.name === undefined ? row?.name ?? held(stored.name) : edit.name : null
  // A note's summary is its content warning: kept unless the edit changes it (null removes it).
  const summary = edit.summary === undefined ? row ? row.summary : heldSummary(stored) : edit.summary
  // A note that keeps or gains a warning is sensitive. Left out, the flag stays, also when the warning goes.
  // The Pod can have marked the post as it went out, for what is in its pictures.
  const asked = edit.sensitive ?? (row?.sensitive || contentSafetyFromApObject(stored, postType).sensitive)
  const sensitive = publishedSensitive({ postType, summary, sensitive: asked })
  const language = edit.language === undefined ? languageOfApObject(stored) : edit.language
  const hashtags = mergeHashtags(content, edit.hashtags)
  const mentions = postType === 'note' ? await mentionsOf(user, content, audienceOf(user, stored)) : []

  // Links that another app set on words stay on them; the composer has no way to show or change them.
  const links = postType === 'note' ? keptLinks(noteWords(stored, postType), content) : []

  await ActivityPod.publishUpdate(user, buildPostEditUpdate(user, stored, { content, mentions, formats, links, hashtags, name, summary, sensitive, language }, postType))

  // The Pod holds the edit now; what Memory shows of the post follows. The copy that comes back says the same later.
  const html = postType === 'note' && !looksLikeMfm(content) ? publishedNoteHtml(user, content, { mentions, formats, links }) : content
  const shown = { content: html, hashtags, summary, sensitive, language }
  await db.transaction(async (tx) => {
    if (row) await tx.update(posts).set({ ...shown, name }).where(eq(posts.id, row.id))
    if (row && described) await keepAlts(tx, row.id, edit.alts!)
    // What our media pipeline finds can be wrong: the author's word stands.
    if (row && edit.sensitive === false) await tx.update(mediaAttachments).set({ found: null }).where(eq(mediaAttachments.postId, row.id))
    await tx.update(apRemotePosts).set({ ...shown, title: name, ...(described ? { attachments: attachmentsOf(stored) } : {}) })
      .where(and(eq(apRemotePosts.objectUri, uri), eq(apRemotePosts.authorWebId, user.getWebId()), isNull(apRemotePosts.deletedAt)))
  })
}

/** Pictures or a video, on their own or beside a quote; a link card or a quote alone is no media. */
function atRecordHasMedia(record: JsonRecord): boolean {
  const embed = record.embed as { $type?: unknown, media?: { $type?: unknown } } | undefined
  return [embed?.$type, embed?.media?.$type].some(type => ['app.bsky.embed.images', 'app.bsky.embed.gallery', 'app.bsky.embed.video'].includes(type as string))
}

async function editAtPost(user: User, uri: string, { content, summary, sensitive, language, alts }: PostEdit): Promise<void> {
  const place = parseAtRecordUri(uri)!
  const before = await storedRecord(place)
  const stored = withRecordAlts(asEdited(place, before), alts ?? [])
  const inCommunity = place.collection === COVES_COMMENT
  const words = content.trim()
  if (!words && !stored.embed) throw new PublishError(400, 'posts.editEmpty')
  const record = editedAtPostRecord(stored, {
    text: words,
    mentions: mentionsIn(words).length ? (await lookUpMentions(words, user)).found : [],
    contentWarning: summary === undefined ? atPostSource(stored).contentWarning : summary,
    sensitive,
    language,
    ...(inCommunity ? { limits: COMMENT_LIMITS } : {}),
  })
  const selfLabels = selfLabelsFromAtRecord(record)
  const written = inCommunity ? editedComment(before, record) : record
  const { cid } = await updateAtRecord(user, place, written)
  await db.transaction(async (tx) => {
    await tx.update(atPosts).set({ content: record.text as string, cid, facets: record.facets ?? null, hashtags: hashtagsOfRecord(record),
      ...(alts?.length ? { embeds: record.embed ?? null } : {}),
      contentWarning: atPostSource(record).contentWarning, language: languageOfAtRecord(record), selfLabels, sensitive: hasSensitiveSelfLabel(selfLabels) })
      .where(and(eq(atPosts.atUri, uri), eq(atPosts.authorDid, place.did)))
    await tx.update(atRecords).set({ record: { ...written, $type: place.collection }, cid }).where(and(eq(atRecords.atUri, uri), eq(atRecords.authorDid, place.did)))
  })
}

/** Why the edit didn't go through, as the person can be told it. */
function refusal(user: User, uri: string, error: unknown): PublishError | PostEditError {
  if (error instanceof PublishError || error instanceof PostEditError) return error
  if (error instanceof AtPostTooLongError) return new PublishError(400, isCommunityComment(uri) ? 'reply.communityTooLong' : 'reply.atTooLong')
  if (podSignInEnded(error)) return new PublishError(403, 'posts.podSignInEnded')
  if (error instanceof HTTPError && [404, 410].includes(error.response.status)) return new PublishError(404, 'posts.editNotFound')
  console.error('[edit] post not edited', { userId: user.userId, uri, error: error instanceof Error ? error.message : String(error) })
  return new PublishError(502, 'posts.editFailed')
}
