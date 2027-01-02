/**
 * What an author said about a post's safety, on either network, as Memory stores and shows it:
 *
 *   ActivityPub  `sensitive` (Misskey/Pleroma `nsfw`), and `summary` on a Note = its content warning
 *   ATProto      self-labels (com.atproto.label.defs#selfLabels) on the post record
 *
 * and, beside what the author said, what our own media pipeline found in the media (`found`): a picture or video that
 * may show nudity or gore is treated as if its author had marked it.
 *
 * The sidecar carries the author's three on canonical intents (content.contentSafety). This is never a moderation
 * decision: labelers' labels and the viewer's settings are applied when a post is shown (moderationDecision.ts).
 */
import { isLabelIdentifier } from './labelSyntax'

/** What a picture or video may show, as our media pipeline finds. It can be wrong. */
export type MediaFinding = 'nudity' | 'graphic'

export const mediaFinding = (value: unknown): MediaFinding | undefined => value === 'nudity' || value === 'graphic' ? value : undefined

/** The finding a post is shown with, of those on its files: gore before nudity. */
export const findingOf = (media: ReadonlyArray<{ found?: MediaFinding }> | null | undefined): MediaFinding | undefined =>
  media?.some(({ found }) => found === 'graphic') ? 'graphic' : media?.find(({ found }) => found)?.found

export type ContentSafety = {
  /** The author marked the post (or its media) sensitive, or something was found in its media. */
  sensitive: boolean
  /** Why it is sensitive when the author didn't say so. */
  found?: MediaFinding
  /** The text the post is folded behind, plain text; null for none. */
  contentWarning: string | null
  /** ATProto self-label values, lower case, e.g. "nudity". */
  selfLabels: string[]
}

export const NO_CONTENT_SAFETY: ContentSafety = Object.freeze({ sensitive: false, contentWarning: null, selfLabels: [] }) as ContentSafety

const MAX_SELF_LABELS = 32
export const MAX_CONTENT_WARNING = 2048

function truthyFlag(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value
  if (value === 'true') return true
  if (value === 'false') return false
  return null
}

/** Self-label values: lower case, label syntax, no repeats, at most 32. */
export function normalizeSelfLabels(values: unknown): string[] {
  if (!Array.isArray(values)) return []
  const out: string[] = []
  for (const value of values) {
    if (typeof value !== 'string') continue
    const label = value.trim().toLowerCase()
    if (isLabelIdentifier(label) && !out.includes(label)) out.push(label)
    if (out.length >= MAX_SELF_LABELS) break
  }
  return out
}

/** The self-label values that say a post's media is adult or graphic (Bluesky's self-applicable labels). */
export const SENSITIVE_SELF_LABELS: ReadonlySet<string> = new Set(['porn', 'sexual', 'nudity', 'graphic-media', 'nsfw', 'suggestive', 'gore'])

export function hasSensitiveSelfLabel(selfLabels: readonly string[]): boolean {
  return selfLabels.some(label => SENSITIVE_SELF_LABELS.has(label))
}

/** A warning as plain text on one line (ActivityPub summaries may carry HTML), bounded; null for none. */
export function normalizeContentWarning(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim()
  return text ? text.slice(0, MAX_CONTENT_WARNING) : null
}

/** An ATProto record's self-label values (`labels: { $type: '…#selfLabels', values: [{ val }] }`). */
export function selfLabelsFromAtRecord(record: unknown): string[] {
  if (!record || typeof record !== 'object') return []
  const labels = (record as { labels?: unknown }).labels
  if (!labels || typeof labels !== 'object') return []
  const { $type, values } = labels as { $type?: unknown, values?: unknown }
  if ($type !== undefined && $type !== 'com.atproto.label.defs#selfLabels') return []
  if (!Array.isArray(values)) return []
  return normalizeSelfLabels(values.map(value => value && typeof value === 'object' ? (value as { val?: unknown }).val : null))
}

/**
 * An ActivityPub object's safety. `summary` is the warning on a Note; on an Article it stays the teaser unless the
 * article is also marked sensitive (as the sidecar reads it).
 */
export function contentSafetyFromApObject(object: Record<string, unknown>, postType: 'note' | 'article'): ContentSafety {
  const sensitive = truthyFlag(object['sensitive']) ?? truthyFlag(object['as:sensitive']) ?? truthyFlag(object['nsfw']) ?? false
  const summary = postType === 'note' || sensitive ? normalizeContentWarning(object['summary']) : null
  return { sensitive, contentWarning: summary, selfLabels: [] }
}

const MEDIA_TYPES = new Set(['image', 'video', 'audio'])

/** Whether an ActivityPub object carries media: an image, video or audio attachment. */
export function apObjectHasMedia(object: Record<string, unknown>): boolean {
  if (object['type'] === 'Video' || object['type'] === 'Audio') return true
  const raw = object['attachment']
  const attachments = Array.isArray(raw) ? raw : raw ? [raw] : []
  return attachments.some(attachment => {
    if (!attachment || typeof attachment !== 'object') return false
    const entry = attachment as Record<string, unknown>
    const mediaType = typeof entry.mediaType === 'string' ? entry.mediaType.toLowerCase() : ''
    if (/^(image|video|audio)\//.test(mediaType)) return true
    const type = typeof entry.type === 'string' ? entry.type.toLowerCase() : ''
    return MEDIA_TYPES.has(type)
  })
}

/** The canonical intent's safety part (content.contentSafety), or nothing said. */
export function contentSafetyFromCanonical(value: unknown): ContentSafety {
  if (!value || typeof value !== 'object') return { ...NO_CONTENT_SAFETY, selfLabels: [] }
  const raw = value as Record<string, unknown>
  const selfLabels = normalizeSelfLabels(raw.selfLabels)
  return {
    sensitive: raw.sensitive === true || hasSensitiveSelfLabel(selfLabels),
    contentWarning: normalizeContentWarning(raw.contentWarning),
    selfLabels,
  }
}

/** The safety a feed row shows, from the columns Memory keeps. */
export function contentSafetyOf(values: {
  sensitive?: boolean | null
  contentWarning?: string | null
  selfLabels?: readonly string[] | null
  found?: MediaFinding
}): ContentSafety {
  return {
    sensitive: values.sensitive === true || values.found !== undefined,
    ...(values.found && values.sensitive !== true ? { found: values.found } : {}),
    contentWarning: normalizeContentWarning(values.contentWarning ?? null),
    selfLabels: normalizeSelfLabels(values.selfLabels ?? []),
  }
}
