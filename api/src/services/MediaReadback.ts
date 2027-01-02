// Media on Memory's own posts, for the feed, and the processed versions read back from the Pod.
//
// The media pipeline does not call Memory: it hands what it made (CDN URL, size, blurhash, poster) to the
// sidecar, which writes it onto the file's own document on the author's Pod. The Pod is the record, so Memory
// reads it from there: when a feed shows a post whose media is not marked processed yet, the file document is
// read with its author's Pod token and the row is updated (updateMediaAttachmentProcessed). Until then the feed
// shows the uploaded file at its Pod address.
import { and, eq, inArray, lt } from 'drizzle-orm'
import { db } from '../db/client'
import { mediaAttachments, posts, users } from '../db/schema'
import User from '../decorater/User'
import ActivityPod from './ActivityPod'
import { shownSaved, type ShownCaptions } from './captions'
import { mediaFinding, type MediaFinding } from './contentSafety'
import { isKlipyGif } from './klipy'
import { updateMediaAttachmentProcessed, type MediaAttachmentProcessedUpdate } from './MediaAttachments'
import { decryptPodTokenForUser } from './PodTokenService'
import { privateMediaPath } from './privateMedia'

export type FeedMediaItem = {
  type: 'image' | 'gif' | 'video' | 'audio'
  /** Its address, or for a post that isn't public, a path on this API. */
  url: string
  /** A video to be shown as a GIF: it is short, has no sound, and loops. */
  presentation?: 'gif'
  /** Another server's video that our media pipeline hasn't fetched yet: it is on its way, and may prove to be a GIF. */
  pending?: true
  /** Another server's file that our media pipeline hasn't looked at yet: ask about its post before showing it. */
  unchecked?: true
  /** What it may show, as our media pipeline finds: to be shown as sensitive. */
  found?: MediaFinding
  alt?: string
  poster?: string
  width?: number
  height?: number
  blurhash?: string
  /** WebVTT for each language, at a path on this API. */
  captions?: ShownCaptions[]
}

const SHOWN_STATES = ['uploaded', 'processing', 'ready'] as const
const PENDING_STATES = ['uploaded', 'processing'] as const
/** Files read back from Pods per feed request, at most. */
const READBACK_BATCH = 8
/** A pending file is read again at most this often. */
const READBACK_INTERVAL_MS = 15_000

/** The media of local posts, in upload order, keyed by post id. */
export async function loadLocalPostMedia(postIds: number[]): Promise<Map<number, FeedMediaItem[]>> {
  const ids = [...new Set(postIds.filter(id => Number.isSafeInteger(id) && id > 0))]
  const byPost = new Map<number, FeedMediaItem[]>()
  if (ids.length === 0) return byPost
  const rows = await db
    .select({ row: mediaAttachments, isPublic: posts.isPublic })
    .from(mediaAttachments)
    .innerJoin(posts, eq(posts.id, mediaAttachments.postId))
    .where(and(inArray(mediaAttachments.postId, ids), inArray(mediaAttachments.state, [...SHOWN_STATES])))
    .orderBy(mediaAttachments.createdAt)
  for (const { row, isPublic } of rows) {
    const item = toFeedMediaItem(row)
    if (!item || row.postId == null) continue
    // The Pod gives the file of any other post only to readers it knows, which a picture or a player can't tell it.
    if (!isPublic && item.url === row.sourceUrl && !isKlipyGif(item.url)) item.url = privateMediaPath(row.id)
    const list = byPost.get(row.postId) ?? []
    list.push(item)
    byPost.set(row.postId, list)
  }
  return byPost
}

export function toFeedMediaItem(row: typeof mediaAttachments.$inferSelect): FeedMediaItem | null {
  const url = row.state === 'ready' ? (row.canonicalUrl ?? row.sourceUrl) : row.sourceUrl
  if (!url || row.kind === 'unknown') return null
  const item: FeedMediaItem = { type: row.kind, url }
  if (row.altText) item.alt = row.altText
  if (row.previewUrl && (row.state === 'ready' || isKlipyGif(url))) item.poster = row.previewUrl
  if (row.width) item.width = row.width
  if (row.height) item.height = row.height
  if (row.blurhash) item.blurhash = row.blurhash
  const found = mediaFinding(row.found)
  if (found) item.found = found
  if (row.captions) item.captions = shownSaved(row.id, row.captions)
  return item
}

const inFlight = new Set<string>()

/**
 * Reads back, from their authors' Pods, the processed versions of pending media on these posts. Bounded per
 * call and per file; never throws. The feed does not wait for it: the next load shows the result.
 */
export async function refreshPendingPostMedia(postIds: number[]): Promise<number> {
  const ids = [...new Set(postIds.filter(id => Number.isSafeInteger(id) && id > 0))]
  if (ids.length === 0) return 0
  let updated = 0
  try {
    const pending = await db
      .select()
      .from(mediaAttachments)
      .where(and(
        inArray(mediaAttachments.postId, ids),
        inArray(mediaAttachments.state, [...PENDING_STATES]),
        lt(mediaAttachments.updatedAt, new Date(Date.now() - READBACK_INTERVAL_MS)),
      ))
      .limit(READBACK_BATCH)
    const owners = new Map<number, User | null>()
    for (const row of pending) {
      if (!row.sourceUrl || inFlight.has(row.id)) continue
      // Never a file of the Pod's: it is shown from Klipy as it is.
      if (isKlipyGif(row.sourceUrl)) {
        await db.update(mediaAttachments).set({ state: 'ready', updatedAt: new Date() }).where(eq(mediaAttachments.id, row.id))
        continue
      }
      inFlight.add(row.id)
      try {
        if (!owners.has(row.userId)) owners.set(row.userId, await ownerWithToken(row.userId))
        const owner = owners.get(row.userId)
        if (!owner) continue
        const document = await ActivityPod.getOwnObject(owner, row.sourceUrl)
        const processed = stillToBeLookedAt(document, row) ? null : processedFieldsFromPodFile(document, row.sourceUrl)
        if (processed && await updateMediaAttachmentProcessed(row.sourceUrl, processed) === 'updated') {
          updated += 1
        } else {
          // Not processed yet: wait READBACK_INTERVAL_MS before reading this file again.
          await db.update(mediaAttachments).set({ updatedAt: new Date() }).where(eq(mediaAttachments.id, row.id))
        }
      } catch (error) {
        await db.update(mediaAttachments).set({ updatedAt: new Date() }).where(eq(mediaAttachments.id, row.id)).catch(() => {})
        console.warn('[MediaReadback] Could not read a file document from its Pod', {
          attachmentId: row.id,
          error: error instanceof Error ? error.message : String(error),
        })
      } finally {
        inFlight.delete(row.id)
      }
    }
  } catch (error) {
    console.warn('[MediaReadback] Pending media lookup failed', error instanceof Error ? error.message : String(error))
  }
  return updated
}

/** How long a picture or video waits, at most, for what the pipeline finds in it once it is public. */
const LOOK_WAIT_MS = 10 * 60_000

/**
 * Whether the pipeline has only made the private copy, which it doesn't look into: a post that is public has a
 * public one made, a moment later. What is never made public is looked at by nobody, and not waited for longer.
 */
export function stillToBeLookedAt(document: Record<string, unknown>, row: { kind: string, createdAt: Date }, now = Date.now()): boolean {
  const visibility = firstString(document['apods:mediaPipelineVisibility'] ?? document.mediaPipelineVisibility)
  return visibility === 'private' && row.kind !== 'audio' && now - row.createdAt.getTime() < LOOK_WAIT_MS
}

async function ownerWithToken(userId: number): Promise<User | null> {
  const [dbUser] = await db.select().from(users).where(eq(users.id, userId)).limit(1)
  if (!dbUser) return null
  const token = await decryptPodTokenForUser(dbUser)
  return token ? new User(dbUser, token) : null
}

function firstString(value: unknown): string | null {
  if (typeof value === 'string' && value.length > 0) return value
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = firstString(entry)
      if (found) return found
    }
    return null
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return firstString(record.href ?? record.url ?? record.id ?? record['@id'] ?? record['@value'])
  }
  return null
}

function positiveInt(value: unknown): number | null {
  const raw = value && typeof value === 'object' ? (value as Record<string, unknown>)['@value'] : value
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN
  return Number.isInteger(n) && n > 0 && n <= 100_000 ? n : null
}

function httpsUrl(value: string | null): string | null {
  if (!value) return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password ? url.toString() : null
  } catch {
    return null
  }
}

/**
 * What the pipeline wrote onto the Pod's file document, or null while it has written nothing yet. The delivery
 * URL (url) is what readers get: the CDN copy once processed, else the file's own Pod address.
 */
export function processedFieldsFromPodFile(
  document: Record<string, unknown>,
  sourceUrl: string,
): MediaAttachmentProcessedUpdate | null {
  const url = httpsUrl(firstString(document.url ?? document['as:url']))
  const width = positiveInt(document.width ?? document['as:width'])
  const height = positiveInt(document.height ?? document['as:height'])
  const rawBlurhash = firstString(document.blurhash ?? document['toot:blurhash'])
  const blurhash = rawBlurhash && /^[0-9A-Za-z#$%*+,\-.:;=?@[\]^_{|}~]{6,128}$/.test(rawBlurhash) ? rawBlurhash : null
  const poster = httpsUrl(firstString(document.icon ?? document['as:icon']))
  const moved = url !== null && url !== sourceUrl
  if (!moved && !width && !blurhash) return null
  // The label can be one value or several.
  const marks = [document['apods:mediaPipelineModerationLabel'] ?? document.mediaPipelineModerationLabels].flat().map(firstString)
  return {
    canonicalUrl: url ?? sourceUrl,
    width,
    height,
    blurhash,
    previewUrl: poster,
    ...(marks.includes('graphic') ? { found: 'graphic' } : marks.includes('nudity') ? { found: 'nudity' } : {}),
  }
}
