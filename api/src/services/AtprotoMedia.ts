// The pictures and videos of Bluesky posts, for the feed: the post's record says which blobs it embeds, and
// Bluesky's own CDN serves each one by its author's DID and the blob's CID (videos as HLS, with a still image).
import type { FeedMediaItem } from './MediaReadback'

const IMAGE_CDN = 'https://cdn.bsky.app/img/feed_fullsize/plain'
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
