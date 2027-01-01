import type User from './decorater/User'
import type { MediaAttachmentInput, NoteCreateRequest } from './types'
import { attachmentTypeOf, SUPPORTED_ATTACHMENT_MEDIA_TYPES } from './utils/mediaTypes'
import { mergeHashtags, toActivityPubHashtagTags } from './utils/hashtags'
import { FEP_C16B_CONTEXT, looksLikeMfm, renderMfmToHtml } from './utils/mfm'
import { noteHtml, type TextFormat, type TextLink } from './utils/noteHtml'
import { normalizeContentWarning } from './services/contentSafety'
import { MAX_ALT_TEXT_LENGTH } from './services/altText'
import { CAPTIONS_CONTEXT } from './services/captions'

export type MemoryPostType = 'note' | 'article'

/** Who a post is for: everyone, the account's followers, or only the people it mentions. */
export type PostAudience = 'public' | 'followers' | 'mentioned'
export const AS_PUBLIC = 'https://www.w3.org/ns/activitystreams#Public'

/** Who may answer a post: everyone, the people its author follows, or only the people it mentions. */
export const REPLY_LIMITS = ['everyone', 'following', 'mentioned', 'nobody'] as const
export type ReplyLimit = typeof REPLY_LIMITS[number]

/** An account the post mentions, as its text writes it; `uri` is what the post is addressed to. */
export interface PostMention {
  name: string
  uri: string | null
  /** Where the mention links: the account's page. */
  href: string
}

export interface BuildOutboxPostInput {
  user: User
  content: string
  hashtags?: string[] | null
  isPublic: boolean
  postType?: MemoryPostType
  name?: string | null
  /** On a note: its content warning (ActivityPub `summary`). On an article: its teaser. */
  summary?: string | null
  /** The post (its media) is sensitive: ActivityPub `sensitive`, as Mastodon sends it. */
  sensitive?: boolean | null
  attachments?: MediaAttachmentInput[] | null
  /** The language of the content, as a BCP 47 tag. */
  language?: string | null
  /** Left out, `isPublic` says it. */
  audience?: PostAudience
  mentions?: readonly PostMention[]
  formats?: readonly TextFormat[]
  /** Words that lead somewhere, kept from before an edit. */
  links?: readonly TextLink[]
  /** The post being answered, its author, and whether the author first has to let the reply in. */
  reply?: { uri: string, author: { uri: string, name: string } | null, needsApproval?: boolean } | null
  /** The post being quoted. */
  quote?: string | null
  /** Who may answer it; left out, everyone. */
  canReply?: ReplyLimit | null
}

/** Mastodon's term for `sensitive`; the ActivityStreams context does not define it. */
export const SENSITIVE_CONTEXT = { sensitive: 'as:sensitive' } as const

/** The quote terms, as the sidecar and the other servers define them. */
export const QUOTE_CONTEXT = {
  quote: { '@id': 'https://w3id.org/fep/044f#quote', '@type': '@id' },
  quoteUrl: 'as:quoteUrl',
  quoteUri: 'http://fedibird.com/ns#quoteUri',
  _misskey_quote: 'https://misskey-hub.net/ns/#_misskey_quote',
} as const

/** Mastodon's term for who may answer a post (FEP-5624), which the Pod holds every answer to. */
export const REPLY_LIMIT_CONTEXT = { toot: 'http://joinmastodon.org/ns#', canReply: 'toot:canReply' } as const

/**
 * Whom the Pod lets answer. It always lets in the people a post mentions, and adds them to what is named here.
 *
 * With nobody else allowed it names the author alone, never an empty list: a list with nothing in it leaves nothing
 * behind in the Pod's store, which would then read the post as having no limit and let everyone in.
 */
export function replyLimitOf(webId: string, limit: ReplyLimit | null | undefined): string[] | null {
  if (!limit || limit === 'everyone') return null
  return limit === 'following' ? [webId, `${webId}/following`] : [webId]
}

function contextFor(hasMfm: boolean, sensitive: boolean, quotes = false, captions = false, limited = false): NoteCreateRequest['@context'] {
  const extras: Array<Record<string, unknown>> = []
  if (quotes) extras.push(QUOTE_CONTEXT)
  if (sensitive) extras.push(SENSITIVE_CONTEXT)
  if (hasMfm) extras.push(FEP_C16B_CONTEXT)
  if (captions) extras.push(CAPTIONS_CONTEXT)
  if (limited) extras.push(REPLY_LIMIT_CONTEXT)
  return extras.length > 0 ? ['https://www.w3.org/ns/activitystreams', ...extras] : 'https://www.w3.org/ns/activitystreams'
}

/** A note's content warning as it is published: one line of plain text (no markup), or null. */
export function publishedContentWarning(summary: string | null | undefined): string | null {
  return normalizeContentWarning(normalizeOptionalText(summary))?.replace(/[<>]/g, '').trim() || null
}

/**
 * Whether the post is published as sensitive: marked so, or a note with a content warning (Mastodon marks those
 * sensitive, so every server folds them). Memory stores this same value, so its own decisions match the post.
 */
export function publishedSensitive({ postType = 'note', summary, sensitive }: {
  postType?: MemoryPostType
  summary?: string | null
  sensitive?: boolean | null
}): boolean {
  return sensitive === true || (postType === 'note' && publishedContentWarning(summary) !== null)
}

const MAX_MEDIA_ATTACHMENTS = 10

const MEDIA_EXTENSION_MIME_TYPES: Record<string, string> = {
  avif: 'image/avif',
  gif: 'image/gif',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  mov: 'video/quicktime',
  mp4: 'video/mp4',
  png: 'image/png',
  webm: 'video/webm',
  webp: 'image/webp',
}

function normalizeOptionalText(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim()
  return normalized.length > 0 ? normalized : null
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function plainTextToHtmlParagraphs(value: string): string {
  const normalized = value.replace(/\r\n/g, '\n').trim()
  if (!normalized) return ''

  return normalized
    .split(/\n{2,}/)
    .map(paragraph => `<p>${escapeHtml(paragraph).replace(/\n/g, '<br>')}</p>`)
    .join('')
}

function extractMediaAttachments(content: string): NonNullable<NoteCreateRequest['attachment']> | undefined {
  const attachments: NonNullable<NoteCreateRequest['attachment']> = []
  const seen = new Set<string>()
  const urlPattern = /https?:\/\/[^\s<>()"']+/gi
  const matches = content.match(urlPattern) || []

  for (const rawUrl of matches) {
    if (attachments.length >= MAX_MEDIA_ATTACHMENTS) break

    const normalized = normalizeMediaUrl(rawUrl)
    if (!normalized || seen.has(normalized.url)) continue

    seen.add(normalized.url)
    attachments.push({
      type: attachmentTypeOf(normalized.mediaType),
      mediaType: normalized.mediaType,
      url: normalized.url,
    })
  }

  return attachments.length > 0 ? attachments : undefined
}

function mergeMediaAttachments(
  content: string,
  explicitAttachments: MediaAttachmentInput[] | null | undefined
): NonNullable<NoteCreateRequest['attachment']> | undefined {
  const merged: NonNullable<NoteCreateRequest['attachment']> = []
  const seen = new Set<string>()

  for (const attachment of explicitAttachments || []) {
    const normalized = normalizeExplicitMediaAttachment(attachment)
    if (!normalized || seen.has(normalized.url)) continue
    seen.add(normalized.url)
    merged.push(normalized)
  }

  for (const attachment of extractMediaAttachments(content) || []) {
    if (seen.has(attachment.url)) continue
    seen.add(attachment.url)
    merged.push(attachment)
  }

  return merged.length > 0 ? merged.slice(0, MAX_MEDIA_ATTACHMENTS) : undefined
}

function normalizeExplicitMediaAttachment(attachment: MediaAttachmentInput): NonNullable<NoteCreateRequest['attachment']>[number] | null {
  if (!attachment || typeof attachment !== 'object') return null
  const mediaType = typeof attachment.mediaType === 'string' ? attachment.mediaType.trim().toLowerCase() : ''
  if (!SUPPORTED_ATTACHMENT_MEDIA_TYPES.test(mediaType)) return null

  try {
    const parsed = new URL(attachment.url)
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) return null
    return {
      type: attachmentTypeOf(mediaType),
      mediaType,
      url: parsed.toString(),
      ...(typeof attachment.name === 'string' && attachment.name.trim() ? { name: attachment.name.trim().slice(0, MAX_ALT_TEXT_LENGTH) } : {}),
      ...(attachment.width && attachment.height ? { width: attachment.width, height: attachment.height } : {}),
      ...(attachment.subtitleLanguage?.length ? { subtitleLanguage: attachment.subtitleLanguage } : {}),
    }
  } catch {
    return null
  }
}

function normalizeMediaUrl(rawUrl: string): { url: string; mediaType: string } | null {
  try {
    const parsed = new URL(rawUrl.replace(/[.,;:!?]+$/g, ''))
    if (parsed.username || parsed.password) return null

    const extension = parsed.pathname.split('/').pop()?.split('.').pop()?.toLowerCase()
    if (!extension) return null

    const mediaType = MEDIA_EXTENSION_MIME_TYPES[extension]
    if (!mediaType) return null

    parsed.hash = ''
    return { url: parsed.toString(), mediaType }
  } catch {
    return null
  }
}

/** What a note's typed text is published as: HTML, like every fediverse post. Memory stores the same. */
export function publishedNoteHtml(
  user: User,
  content: string,
  { mentions = [], formats, links }: { mentions?: readonly PostMention[], formats?: readonly TextFormat[], links?: readonly TextLink[] } = {},
): string {
  return noteHtml(content, {
    tagHref: tag => toActivityPubHashtagTags([tag], user.endpoint)[0]?.href ?? '',
    mentions: new Map(mentions.map(({ name, href }) => [name, href])),
    formats,
    links,
  })
}

/**
 * Who the post is addressed to. A reply always reaches the author of the post it answers; one that the author has to
 * let in goes to nobody else until then, as the Pod's own reply route does.
 */
function recipients(user: User, audience: PostAudience, mentions: readonly PostMention[], reply: BuildOutboxPostInput['reply']) {
  const own = `${user.endpoint}/${user.userName}`
  const author = reply?.author?.uri
  if (reply?.needsApproval && author) return { to: [author], cc: [] }
  const people = [...new Set([...(author ? [author] : []), ...mentions.flatMap(({ uri }) => uri ? [uri] : [])])].filter(uri => uri !== own)
  if (audience === 'mentioned') return { to: people, cc: [] }
  return { to: [`${user.endpoint}/${user.userName}/followers`, ...(audience === 'public' ? [AS_PUBLIC] : [])], cc: people }
}

function mentionTags(mentions: readonly PostMention[], author: { uri: string, name: string } | null) {
  const names = new Map(author ? [[author.uri, author.name]] : [])
  for (const { uri, name } of mentions) if (uri) names.set(uri, name)
  return [...names].map(([href, name]) => ({ type: 'Mention' as const, href, name }))
}

const inLanguage = (content: string, language: string | null | undefined) =>
  (language && content ? { contentMap: { [language]: content } } : {})

export function buildOutboxPost({
  user,
  content,
  hashtags,
  isPublic,
  postType = 'note',
  name,
  summary,
  sensitive,
  attachments,
  audience = isPublic ? 'public' : 'followers',
  mentions = [],
  formats,
  links,
  reply,
  quote,
  language,
  canReply,
}: BuildOutboxPostInput): NoteCreateRequest {
  const { to: addressats, cc } = recipients(user, audience, mentions, reply ?? null)

  const normalizedName = normalizeOptionalText(name)
  const normalizedSummary = normalizeOptionalText(summary)
  const hasMfm = looksLikeMfm(content)
  const normalizedHashtags = mergeHashtags(content, hashtags)
  const activityPubTags = toActivityPubHashtagTags(normalizedHashtags, user.endpoint)
  const mediaAttachments = mergeMediaAttachments(content, attachments)
  const isSensitive = publishedSensitive({ postType, summary, sensitive })
  const replyLimit = replyLimitOf(`${user.endpoint}/${user.userName}`, canReply)
  const hasCaptions = mediaAttachments?.some(attachment => attachment.subtitleLanguage?.length) ?? false

  if (postType === 'article') {
    const post: NoteCreateRequest = {
      '@context': contextFor(hasMfm, isSensitive, false, hasCaptions, replyLimit !== null),
      type: 'https://www.w3.org/ns/activitystreams#Article',
      attributedTo: `${user.endpoint}/${user.userName}`,
      content,
      ...inLanguage(content, language),
      to: addressats,
      ...(cc.length > 0 ? { cc } : {}),
      ...(activityPubTags.length > 0 ? { tag: activityPubTags } : {}),
      ...(mediaAttachments ? { attachment: mediaAttachments } : {}),
      ...(replyLimit ? { canReply: replyLimit } : {}),
      source: {
        content,
        mediaType: hasMfm ? 'text/x.misskeymarkdown' : 'text/markdown',
      },
    }

    if (normalizedName) post.name = normalizedName
    if (normalizedSummary) post.summary = plainTextToHtmlParagraphs(normalizedSummary)
    if (isSensitive) post.sensitive = true

    return post
  }

  const tags = [...activityPubTags, ...mentionTags(mentions, reply?.author ?? null)]
  const html = hasMfm ? renderMfmToHtml(content) : publishedNoteHtml(user, content, { mentions, formats, links })
  const post: NoteCreateRequest = {
    '@context': contextFor(hasMfm, isSensitive, Boolean(quote), hasCaptions, replyLimit !== null),
    type: 'https://www.w3.org/ns/activitystreams#Note',
    attributedTo: `${user.endpoint}/${user.userName}`,
    content: html,
    ...inLanguage(html, language),
    to: addressats,
    ...(cc.length > 0 ? { cc } : {}),
    ...(tags.length > 0 ? { tag: tags } : {}),
    ...(reply ? { inReplyTo: reply.uri } : {}),
    ...(quote ? { quote, quoteUrl: quote, quoteUri: quote, _misskey_quote: quote } : {}),
    ...(mediaAttachments ? { attachment: mediaAttachments } : {}),
    ...(replyLimit ? { canReply: replyLimit } : {}),
    ...(hasMfm && {
      htmlMfm: true,
      source: { content, mediaType: 'text/x.misskeymarkdown' },
    }),
  }

  if (normalizedName) post.name = normalizedName
  // A note's summary is its content warning: one line of plain text, as Mastodon sends it (no markup).
  const warning = publishedContentWarning(normalizedSummary)
  if (warning) post.summary = warning
  if (isSensitive) post.sensitive = true

  return post
}
