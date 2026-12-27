/**
 * The descriptions (alt text) of a post's pictures, videos and audio, as they can be read and changed after posting.
 * A file is named by its address in the fediverse post, or by its blob in the Bluesky record; a GIF that the record
 * links to, by the link.
 */
import { and, eq, or } from 'drizzle-orm'
import type { db } from '../db/client'
import { mediaAttachments } from '../db/schema'
import { MAX_ALT_TEXT_LENGTH } from './altText'
import { atprotoFeedMedia, atprotoGif, gifWords } from './AtprotoMedia'
import { isKlipyGif } from './klipy'
import { toFeedMediaItem, type FeedMediaItem } from './MediaReadback'
import { attachmentsOf, keyOf, linksFor } from './remotePostMedia'

type Raw = Record<string, unknown>

/** One of a post's files, to describe. `media` is what shows it; null when nothing does right now. */
export interface PostMediaSource { id: string, type: FeedMediaItem['type'], alt: string, media: FeedMediaItem | null }
/** New descriptions, by file; an empty one takes it off. Files left out keep theirs. */
export type AltEdits = ReadonlyArray<{ id: string, alt: string }>

const isObject = (value: unknown): value is Raw => !!value && typeof value === 'object' && !Array.isArray(value)
const clean = (alt: string): string => alt.trim().slice(0, MAX_ALT_TEXT_LENGTH)
const editsById = (edits: AltEdits): Map<string, string> => new Map(edits.map(({ id, alt }) => [id, clean(alt)]))

/** The note's attachments with these descriptions, or null when none of them changes. */
export function withNoteAlts(note: Raw, edits: AltEdits): unknown[] | null {
  const wanted = editsById(edits)
  let changed = false
  const attachments = (Array.isArray(note.attachment) ? note.attachment : note.attachment ? [note.attachment] : []).map(entry => {
    const known = attachmentsOf({ attachment: [entry] })[0]
    const alt = known && wanted.get(known.url)
    if (alt === undefined || alt === (known!.alt ?? '')) return entry
    changed = true
    // A description can be the summary on some servers: it would come back once the name is taken off.
    const { name: _name, summary: _summary, ...rest } = entry as Raw
    return alt ? { ...rest, name: alt } : rest
  })
  return changed ? attachments : null
}

const cidOf = (blob: unknown): string | null => {
  const ref = isObject(blob) && isObject(blob.ref) ? blob.ref.$link : null
  return typeof ref === 'string' ? ref : null
}

/** Runs `change` on each described file of a Bluesky embed, beside a quote too. */
function mapEmbed(embed: unknown, change: (entry: Raw, id: string) => Raw): unknown {
  if (!isObject(embed)) return embed
  const each = (entries: unknown) => Array.isArray(entries)
    ? entries.map(entry => { const cid = isObject(entry) ? cidOf(entry.image) : null; return cid ? change(entry as Raw, cid) : entry })
    : entries
  switch (embed.$type) {
    case 'app.bsky.embed.images': return { ...embed, images: each(embed.images) }
    case 'app.bsky.embed.gallery': return { ...embed, items: each(embed.items) }
    case 'app.bsky.embed.video': { const cid = cidOf(embed.video); return cid ? change(embed, cid) : embed }
    // A GIF's description is in the words of its link card.
    case 'app.bsky.embed.external': {
      const gif = atprotoGif(embed)
      if (!gif) return embed
      const entry = { alt: gif.alt ?? '' }
      const next = change(entry, gif.url)
      return next === entry ? embed : { ...embed, external: { ...embed.external as Raw, ...gifWords(typeof next.alt === 'string' ? next.alt : '') } }
    }
    case 'app.bsky.embed.recordWithMedia': return { ...embed, media: mapEmbed(embed.media, change) }
    default: return embed
  }
}

/** The Bluesky record with these descriptions, or the same record when none changes. */
export function withRecordAlts<T extends Raw>(record: T, edits: AltEdits): T {
  const wanted = editsById(edits)
  let changed = false
  const embed = mapEmbed(record.embed, (entry, id) => {
    const alt = wanted.get(id)
    if (alt === undefined || alt === (typeof entry.alt === 'string' ? entry.alt : '')) return entry
    changed = true
    // A picture's record always has an alt, empty or not; a video's may leave it out.
    if (alt || entry.image) return { ...entry, alt }
    const { alt: _alt, ...rest } = entry
    return rest
  })
  return changed ? { ...record, embed } : record
}

export function recordMedia(did: string, record: Raw): PostMediaSource[] {
  const files: Array<{ id: string, alt: string }> = []
  mapEmbed(record.embed, (entry, id) => { files.push({ id, alt: typeof entry.alt === 'string' ? entry.alt : '' }); return entry })
  const gif = atprotoGif(record.embed)
  const shown = atprotoFeedMedia(did, record.embed)
  return files.flatMap(({ id, alt }): PostMediaSource[] => {
    if (gif?.url === id) return [{ id, type: gif.type, alt, media: isKlipyGif(id) ? gif : null }]
    const media = shown.find(item => item.url.includes(`/${id}`))
    return media ? [{ id, type: media.type, alt, media }] : []
  })
}

/** The note's files: as Memory's own row shows them, or through the media pipeline when it was posted in another app. */
export async function noteMedia(note: Raw, author: string, rows: ReadonlyArray<typeof mediaAttachments.$inferSelect>): Promise<PostMediaSource[]> {
  const files = attachmentsOf(note)
  if (files.length === 0) return []
  const own = new Map(rows.flatMap(row => {
    const item = toFeedMediaItem(row)
    return item ? [row.sourceUrl, row.canonicalUrl].flatMap(url => url ? [[url, item] as const] : []) : []
  }))
  const others = files.filter(({ url }) => !own.has(url)).map(({ url }) => ({ url, account: author }))
  const links = others.length ? await linksFor(others) : new Map()
  return files.map(({ url, type, alt = '' }) => {
    const link = links.get(keyOf({ url, account: author }))?.link
    return { id: url, type, alt, media: own.get(url) ?? (link ? { type, url: link } : null) }
  })
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

/** Memory's own rows of the files say the same as the post. */
export async function keepAlts(tx: Transaction, postId: number, edits: AltEdits): Promise<void> {
  for (const [url, alt] of editsById(edits)) {
    await tx.update(mediaAttachments).set({ altText: alt || null })
      .where(and(eq(mediaAttachments.postId, postId), or(eq(mediaAttachments.sourceUrl, url), eq(mediaAttachments.canonicalUrl, url))))
  }
}
