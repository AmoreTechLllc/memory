// The pictures and videos of Bluesky posts, for the feed: the post's record says which blobs it embeds, and
// Bluesky's own CDN serves each one by its author's DID and the blob's CID (videos as HLS, with a still image).
import type { FeedMediaItem } from './MediaReadback'

const IMAGE_CDN = 'https://cdn.bsky.app/img/feed_fullsize/plain'
const THUMBNAIL_CDN = 'https://cdn.bsky.app/img/feed_thumbnail/plain'
const VIDEO_CDN = 'https://video.bsky.app/watch'
/** As many as a post shows, whatever its record lists. */
const MAX_ITEMS = 10
const MAX_ALT = 5_000

type Raw = Record<string, unknown>

const DID = /^did:(?:plc:[a-z2-7]{24}|web:[a-zA-Z0-9.-]{1,253})$/
const CID = /^[a-zA-Z0-9]{32,128}$/

function object(value: unknown): Raw | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Raw : null
}

function objects(value: unknown): Raw[] {
  return Array.isArray(value) ? value.map(object).filter((entry): entry is Raw => entry !== null) : []
}

function dimension(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 100_000 ? value : undefined
}

function blobCid(blob: unknown): string | null {
  const cid = object(object(blob)?.ref)?.$link
  return typeof cid === 'string' && CID.test(cid) ? cid : null
}

function details(entry: Raw, size: Raw | null): Pick<FeedMediaItem, 'alt' | 'width' | 'height'> {
  const alt = typeof entry.alt === 'string' ? entry.alt.trim().slice(0, MAX_ALT) : ''
  const width = dimension(size?.width)
  const height = dimension(size?.height)
  return { ...(alt ? { alt } : {}), ...(width && height ? { width, height } : {}) }
}

function image(did: string, cid: string | null, entry: Raw, size: Raw | null): FeedMediaItem[] {
  return cid ? [{ type: 'image', url: `${IMAGE_CDN}/${did}/${cid}`, ...details(entry, size) }] : []
}

function video(did: string, cid: string | null, entry: Raw, size: Raw | null): FeedMediaItem[] {
  if (!cid) return []
  const base = `${VIDEO_CDN}/${encodeURIComponent(did)}/${cid}`
  // A GIF on Bluesky is a video its author's app marked to be shown as one.
  const type = entry.presentation === 'gif' ? 'gif' : 'video'
  return [{ type, url: `${base}/playlist.m3u8`, poster: `${base}/thumbnail.jpg`, ...details(entry, size) }]
}

/** A record's own embed (app.bsky.embed.*). */
function fromEmbed(did: string, embed: Raw): FeedMediaItem[] {
  switch (embed.$type) {
    case 'app.bsky.embed.images':
      return objects(embed.images).flatMap(entry => image(did, blobCid(entry.image), entry, object(entry.aspectRatio)))
    case 'app.bsky.embed.gallery':
      return objects(embed.items).flatMap(entry => image(did, blobCid(entry.image), entry, object(entry.aspectRatio)))
    case 'app.bsky.embed.video':
      return video(did, blobCid(embed.video), embed, object(embed.aspectRatio))
    case 'app.bsky.embed.recordWithMedia': {
      const media = object(embed.media)
      return media && media.$type !== 'app.bsky.embed.recordWithMedia' ? fromEmbed(did, media) : []
    }
    default:
      return []
  }
}

/** The sidecar's attachments (canonical intents), which name the same blobs by `blobCid`, or `cid` in older ones. */
function fromAttachments(did: string, attachments: Raw[]): FeedMediaItem[] {
  return attachments.flatMap(entry => {
    // A profile picture or banner says its role; a post's own media has none.
    if (entry.role) return []
    const given = typeof entry.blobCid === 'string' ? entry.blobCid : entry.cid
    const cid = typeof given === 'string' && CID.test(given) ? given : null
    const mediaType = typeof entry.mediaType === 'string' ? entry.mediaType.toLowerCase() : ''
    if (mediaType.startsWith('video/')) return video(did, cid, entry, entry)
    return mediaType.startsWith('image/') ? image(did, cid, entry, entry) : []
  })
}

/** What a stored Bluesky post (at_posts.embeds) shows, in its order; nothing for a shape or an address it can't trust. */
export function atprotoFeedMedia(authorDid: string, embeds: unknown): FeedMediaItem[] {
  if (!DID.test(authorDid)) return []
  const embed = object(embeds)
  const items = Array.isArray(embeds) ? fromAttachments(authorDid, objects(embeds)) : embed ? fromEmbed(authorDid, embed) : []
  return items.slice(0, MAX_ITEMS)
}

/** The languages of the captions that a post's video has. They are part of its stream. */
export function atprotoCaptionLanguages(embeds: unknown): string[] {
  const embed = object(embeds)
  const own = embed?.$type === 'app.bsky.embed.recordWithMedia' ? object(embed.media) : embed
  if (own?.$type !== 'app.bsky.embed.video') return []
  const languages = objects(own.captions).map(({ lang }) => lang).filter((lang): lang is string => typeof lang === 'string' && /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9-]{1,30})?$/.test(lang))
  return [...new Set(languages)].slice(0, 20)
}

/** The sites Bluesky's GIF picker takes its GIFs from. A post carries one as a link card, and Bluesky's app plays it. */
export const GIF_HOSTS = /(?:^|\.)(?:tenor\.com|giphy\.com|klipy\.com)$/i

/** The title of a GIF nobody described: a link card can't go without one. */
const NO_WORDS = 'GIF'

/** What a link card to a GIF says, as Bluesky's own app writes it. */
export const gifWords = (alt: string | null | undefined): { title: string, description: string } =>
  ({ title: alt?.slice(0, 300) || NO_WORDS, description: alt ? `Alt: ${alt.slice(0, 1000)}` : '' })

/** The GIF a Bluesky post was made with (a link card to the moving file itself), for our media pipeline to fetch. */
export function atprotoGif(embeds: unknown): { type: 'gif', url: string, alt?: string, width?: number, height?: number } | null {
  const embed = object(embeds)
  const own = embed?.$type === 'app.bsky.embed.recordWithMedia' ? object(embed.media) : embed
  const external = own?.$type === 'app.bsky.embed.external' ? object(own.external) : null
  const address = webAddress(external?.uri)
  if (!external || !address) return null
  const url = new URL(address)
  if (url.protocol !== 'https:' || !GIF_HOSTS.test(url.hostname) || !/\.gif$/i.test(url.pathname)) return null
  // The picker's sizes; the rest of the query says where it was searched for.
  const width = dimension(Number(url.searchParams.get('ww')))
  const height = dimension(Number(url.searchParams.get('hh')))
  url.search = ''
  url.hash = ''
  // Bluesky's app writes the description after a mark: "Alt: " for the author's own, "ALT: " for the GIF site's.
  const said = typeof external.description === 'string' ? external.description.trim().replace(/^alt:\s*/i, '') : ''
  const title = typeof external.title === 'string' ? external.title.trim() : ''
  const alt = (said || (title === NO_WORDS ? '' : title)).slice(0, MAX_ALT)
  return { type: 'gif', url: url.href, ...(alt ? { alt } : {}), ...(width && height ? { width, height } : {}) }
}

export type FeedLinkCard = { url: string, title: string, description?: string, image?: string }

const MAX_URL = 4_096

function webAddress(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_URL) return null
  try {
    const url = new URL(value)
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password ? url.href : null
  } catch {
    return null
  }
}

/** The same Bluesky picture as large as it is kept: a card in the feed needs less than a picture that fills the screen. */
export const fullSize = (image: string) => image.startsWith(`${THUMBNAIL_CDN}/`) ? `${IMAGE_CDN}${image.slice(THUMBNAIL_CDN.length)}` : image

/** The cover a Standard.site article's record gives it, as large as it is kept. */
export function documentCover(did: string, record: unknown): string | null {
  const cover = object(object(record)?.coverImage)
  const cid = DID.test(did) && typeof cover?.mimeType === 'string' && /^image\/(?!svg)/i.test(cover.mimeType) ? blobCid(cover) : null
  return cid ? `${IMAGE_CDN}/${did}/${cid}` : null
}

/** The link preview a Bluesky post carries (app.bsky.embed.external), alone or beside a quoted post. */
export function atprotoLinkCard(authorDid: string, embeds: unknown): FeedLinkCard | null {
  const embed = object(embeds)
  const own = embed?.$type === 'app.bsky.embed.recordWithMedia' ? object(embed.media) : embed
  const external = own?.$type === 'app.bsky.embed.external' ? object(own.external) : null
  const url = webAddress(external?.uri)
  if (!external || !url) return null
  const title = typeof external.title === 'string' ? external.title.trim().slice(0, 300) : ''
  const description = typeof external.description === 'string' ? external.description.trim().slice(0, 1_000) : ''
  const thumb = DID.test(authorDid) ? blobCid(external.thumb) : null
  return {
    url,
    title: title || new URL(url).hostname,
    ...(description ? { description } : {}),
    ...(thumb ? { image: `${THUMBNAIL_CDN}/${authorDid}/${thumb}` } : {}),
  }
}

/** A part of a post's text that leads somewhere. `start` and `end` count as JavaScript strings do (UTF-16). */
export type TextLink = { start: number, end: number, type: 'link' | 'tag' | 'mention', value: string }

const MAX_LINKS = 100

/** The links, hashtags and mentions of a Bluesky post's text, whose facets count in UTF-8 bytes. In order, never overlapping. */
export function atprotoTextLinks(text: string, facets: unknown): TextLink[] {
  const bytes = Buffer.from(text, 'utf8')
  /** The place in the string, or null when the byte is outside the text or inside a character. */
  const place = (byte: unknown): number | null => {
    if (typeof byte !== 'number' || !Number.isInteger(byte) || byte < 0 || byte > bytes.length) return null
    return byte < bytes.length && (bytes[byte] & 0xc0) === 0x80 ? null : bytes.toString('utf8', 0, byte).length
  }
  const found = objects(facets).slice(0, MAX_LINKS).flatMap((facet): TextLink[] => {
    const index = object(facet.index)
    const start = place(index?.byteStart)
    const end = place(index?.byteEnd)
    if (start === null || end === null || end <= start) return []
    for (const feature of objects(facet.features)) {
      if (feature.$type === 'app.bsky.richtext.facet#link') {
        const value = webAddress(feature.uri)
        if (value) return [{ start, end, type: 'link', value }]
      }
      if (feature.$type === 'app.bsky.richtext.facet#tag' && typeof feature.tag === 'string') {
        const value = feature.tag.trim().replace(/^[#＃]/, '')
        if (value && value.length <= 640) return [{ start, end, type: 'tag', value }]
      }
      if (feature.$type === 'app.bsky.richtext.facet#mention' && typeof feature.did === 'string' && DID.test(feature.did)) {
        return [{ start, end, type: 'mention', value: feature.did }]
      }
    }
    return []
  })
  let last = 0
  return found.sort((a, b) => a.start - b.start).filter(link => {
    if (link.start < last) return false
    last = link.end
    return true
  })
}
