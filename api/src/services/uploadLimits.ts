/** The most a video may weigh, as on mastodon.social (99 MB). A larger one would not be copied to servers with that limit. */
export const MAX_VIDEO_BYTES = 99 * 1024 * 1024
export const MAX_PICTURE_BYTES = 50 * 1024 * 1024
/** The largest video frame, 4K in either direction. */
export const MAX_VIDEO_PIXELS = 3840 * 2160
export const MAX_VIDEO_FRAME_RATE = 120

/** Bytes accepted for a media type; MEMORY_MEDIA_UPLOAD_MAX_BYTES, when set, caps every type. */
export function maxUploadBytes(mediaType?: string, configured = process.env.MEMORY_MEDIA_UPLOAD_MAX_BYTES): number {
  const limit = mediaType?.startsWith('image/') ? MAX_PICTURE_BYTES : MAX_VIDEO_BYTES
  const cap = Number(configured)
  return Number.isFinite(cap) && cap > 0 ? Math.min(cap, limit) : limit
}
