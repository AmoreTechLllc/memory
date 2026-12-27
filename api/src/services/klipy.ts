// GIFs from Klipy, the library Paper's GIF picker searches. Its terms want each GIF loaded from Klipy itself: never
// copied, kept or passed through another server. So a post carries the address, readers load it from there, and our
// media pipeline is not asked for a link to it.
import { db } from '../db/client'
import { mediaAttachments } from '../db/schema'
import { parseAttachmentTtlMs, sanitizeAltText, type MediaAttachmentRow } from './MediaAttachments'

const MAX_URL = 2_048
const MAX_SIDE = 10_000

/** A file on Klipy's own servers, or null. */
export function klipyFile(value: unknown): URL | null {
  if (typeof value !== 'string' || value.length > MAX_URL || !URL.canParse(value)) return null
  const url = new URL(value)
  return url.protocol === 'https:' && !url.port && !url.username && !url.password && /(?:^|\.)klipy\.com$/i.test(url.hostname) ? url : null
}

const isGif = (url: URL | null): url is URL => url !== null && /\.gif$/i.test(url.pathname)
const side = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= MAX_SIDE ? value : null

/** Whether an uploaded or attached file is one of Klipy's GIFs. */
export const isKlipyGif = (url: string): boolean => isGif(klipyFile(url))

/**
 * One GIF for a post of this account, as an attachment like an uploaded file: it takes its place among the others and
 * its description can be edited. Null when it isn't a GIF of Klipy's.
 */
export async function attachKlipyGif(userId: number, input: {
  url: string, still?: string, alt?: string, width?: number, height?: number
}): Promise<MediaAttachmentRow | null> {
  const url = klipyFile(input.url)
  if (!isGif(url)) return null
  const still = klipyFile(input.still)
  const [width, height] = [side(input.width), side(input.height)]
  const [row] = await db.insert(mediaAttachments).values({
    userId, kind: 'gif', state: 'uploaded',
    sourceUrl: url.href, sourceMediaType: 'image/gif',
    // Its size isn't known, and none of it is kept here.
    sourceSize: 1,
    altText: sanitizeAltText(input.alt),
    previewUrl: still?.href ?? null,
    ...(width && height ? { width, height } : {}),
    expiresAt: new Date(Date.now() + parseAttachmentTtlMs()),
  }).returning()
  return row
}
