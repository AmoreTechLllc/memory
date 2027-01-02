/**
 * A post as an `app.bsky.feed.post` record: what a reply to (or a quote of) a Bluesky post is written as, in the
 * account's own repository. The content warning and the sensitive mark take the same form as the sidecar gives posts
 * that began on the Pod (protocol-bridge/canonical/CanonicalContentSafety.ts), so both read back the same.
 */
import { hasSensitiveSelfLabel, selfLabelsFromAtRecord, SENSITIVE_SELF_LABELS } from './contentSafety'
import { normalizeHashtag } from '../utils/hashtags'
import { textEntities } from '../utils/noteHtml'
import { graphemeCount } from './atprotoRecords'
import { placeAfterEdit } from '../utils/textMove'
import type { MentionedAccount } from './mentions'

export const AT_POST_MAX_GRAPHEMES = 300
const AT_POST_MAX_BYTES = 3000
/** What a Bluesky post holds. */
const BLUESKY: TextLimits = { graphemes: AT_POST_MAX_GRAPHEMES, bytes: AT_POST_MAX_BYTES }
export interface TextLimits { graphemes: number, bytes: number }
const WARNING_MAX_GRAPHEMES = 100

export class AtPostTooLongError extends Error {
  constructor(readonly over: number) {
    super(`The post is ${over} characters over the limit`)
  }
}

export interface AtPostInput {
  text: string
  createdAt: Date
  mentions?: readonly MentionedAccount[]
  contentWarning?: string | null
  reply?: { root: StrongRef, parent: StrongRef } | null
  quote?: StrongRef | null
  /** The embed for its pictures or video (see atPostMedia.ts). */
  media?: Record<string, unknown> | null
  /** Marks its pictures or video sensitive. */
  sensitive?: boolean
  /** Its language, as a BCP 47 tag. */
  language?: string | null
  /** How much text fits, where that isn't what a Bluesky post holds. */
  limits?: TextLimits
}
interface StrongRef { uri: string, cid: string }

const bytes = (value: string) => Buffer.byteLength(value, 'utf8')
const strongRef = ({ uri, cid }: StrongRef): StrongRef => ({ uri, cid })

/** Links, hashtags and mentions as rich-text facets, which count in UTF-8 bytes. */
export function atFacets(text: string, mentions: readonly MentionedAccount[] = []): Array<Record<string, unknown>> {
  return textEntities(text).flatMap((entity): Array<Record<string, unknown>> => {
    const index = { byteStart: bytes(text.slice(0, entity.start)), byteEnd: bytes(text.slice(0, entity.end)) }
    if (entity.kind === 'url') return [{ index, features: [{ $type: 'app.bsky.richtext.facet#link', uri: entity.text }] }]
    if (entity.kind === 'tag') {
      const tag = normalizeHashtag(entity.text)
      return tag ? [{ index, features: [{ $type: 'app.bsky.richtext.facet#tag', tag: entity.text.slice(1) }] }] : []
    }
    const did = mentions.find(mention => mention.name === entity.text)?.did
    return did ? [{ index, features: [{ $type: 'app.bsky.richtext.facet#mention', did }] }] : []
  })
}

/** "CW: <warning>" and an empty line, in front of the text: Bluesky has no field for a warning. */
function warningLine(warning: string | null | undefined): string {
  if (!warning) return ''
  const line = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(warning)]
    .slice(0, WARNING_MAX_GRAPHEMES).map(part => part.segment).join('').trimEnd()
  return line ? `CW: ${line}\n\n` : ''
}

/** Whether the words, with their warning, are more than a Bluesky post holds, or than `limits` allow. */
export function atTextIsTooLong(typed: string, contentWarning?: string | null, limits = BLUESKY): boolean {
  const text = `${warningLine(contentWarning)}${typed}`
  return graphemeCount(text) > limits.graphemes || bytes(text) > limits.bytes
}

export function atPostRecord({ text: typed, createdAt, mentions, contentWarning, reply, quote, media, sensitive, language, limits = BLUESKY }: AtPostInput): Record<string, unknown> {
  const text = `${warningLine(contentWarning)}${typed}`
  const over = graphemeCount(text) - limits.graphemes
  if (over > 0 || bytes(text) > limits.bytes) throw new AtPostTooLongError(Math.max(over, 1))
  const facets = atFacets(text, mentions)
  const quoted = quote ? { $type: 'app.bsky.embed.record', record: strongRef(quote) } : null
  const embed = quoted && media ? { $type: 'app.bsky.embed.recordWithMedia', record: quoted, media } : media ?? quoted
  return {
    $type: 'app.bsky.feed.post',
    text,
    ...(facets.length > 0 ? { facets } : {}),
    ...(contentWarning ? { activitypodsContentWarning: contentWarning } : {}),
    ...(reply ? { reply: { root: strongRef(reply.root), parent: strongRef(reply.parent) } } : {}),
    ...(embed ? { embed } : {}),
    // As the sidecar marks a sensitive post with media: the label covers the pictures, not the words.
    ...(media && sensitive ? { labels: { $type: 'com.atproto.label.defs#selfLabels', values: [{ val: 'graphic-media' }] } } : {}),
    ...(language ? { langs: [language] } : {}),
    createdAt: createdAt.toISOString(),
  }
}

type AtRecord = Record<string, unknown>
const text = (value: unknown): string => (typeof value === 'string' ? value : '')

/** An app.bsky.feed.post's own words, and its content warning when it was written with one. */
export function atPostSource(record: AtRecord): { text: string, contentWarning: string | null } {
  const contentWarning = text(record.activitypodsContentWarning) || null
  const line = warningLine(contentWarning)
  const written = text(record.text)
  return { text: line && written.startsWith(line) ? written.slice(line.length) : written, contentWarning }
}

/**
 * The record with new words: everything else in it (what it answers, its pictures or quote, its languages and labels)
 * stays. Links and mentions that the words alone don't give, such as a Bluesky app's shortened address, are kept on
 * the same words. `sensitive` or `language` left out keeps what is there; a null language takes it off.
 */
export function editedAtPostRecord(record: AtRecord, { sensitive, language, ...edit }: Pick<AtPostInput, 'text' | 'mentions' | 'contentWarning' | 'language' | 'limits'> & { sensitive?: boolean | null }): AtRecord {
  const { text: words, facets: found = [], activitypodsContentWarning } = atPostRecord({ ...edit, createdAt: new Date(0) }) as
    { text: string, facets?: Facet[], activitypodsContentWarning?: string }
  let facets = [...found]
  const old = text(record.text)
  const before = Buffer.from(old, 'utf8')
  let from = 0
  for (const facet of (Array.isArray(record.facets) ? record.facets as Facet[] : []).toSorted((a, b) => (a?.index?.byteStart ?? 0) - (b?.index?.byteStart ?? 0))) {
    const { byteStart, byteEnd } = facet?.index ?? {}
    if (!Number.isInteger(byteStart) || !Number.isInteger(byteEnd) || byteStart! < 0 || byteEnd! <= byteStart! || byteEnd! > before.length) continue
    const start = before.subarray(0, byteStart).toString('utf8').length
    const shown = before.subarray(byteStart, byteEnd).toString('utf8')
    const place = placeAfterEdit(old, words, start, start + shown.length, from)
    if (place === null) continue
    const at = bytes(words.slice(0, place))
    const end = at + bytes(shown)
    // The same words lead where they led, also when they look like an address of their own ("https://a.example/lo...").
    // Words that are now part of something longer, such as an address typed further, are what they became.
    const over = facets.filter(other => at < other.index.byteEnd && end > other.index.byteStart)
    if (over.some(other => other.index.byteStart < at || other.index.byteEnd > end)) continue
    facets = facets.filter(other => !over.includes(other))
    facets.push({ ...facet, index: { ...facet.index, byteStart: at, byteEnd: end } })
    from = place + shown.length
  }
  const next: AtRecord = { ...record, text: words }
  for (const field of ['facets', 'entities', 'activitypodsContentWarning']) delete next[field]
  if (facets.length) next.facets = facets.toSorted((a, b) => a.index.byteStart - b.index.byteStart)
  if (activitypodsContentWarning) next.activitypodsContentWarning = activitypodsContentWarning
  if (language) next.langs = [language]
  else if (language === null) delete next.langs
  return sensitive === undefined || sensitive === null ? next : marked(next, sensitive)
}

/**
 * The record marked sensitive or not, by its self-labels: "graphic-media" where it has none that says so, as the
 * sidecar marks a sensitive post with media. Labels that say something else stay.
 */
function marked(record: AtRecord, sensitive: boolean): AtRecord {
  const labels = selfLabelsFromAtRecord(record)
  if (hasSensitiveSelfLabel(labels) === sensitive) return record
  const values = sensitive ? [...labels, 'graphic-media'] : labels.filter(label => !SENSITIVE_SELF_LABELS.has(label))
  const { labels: _, ...rest } = record
  return values.length ? { ...rest, labels: { $type: 'com.atproto.label.defs#selfLabels', values: values.map(val => ({ val })) } } : rest
}
interface Facet { index: { byteStart: number, byteEnd: number }, features?: unknown }
