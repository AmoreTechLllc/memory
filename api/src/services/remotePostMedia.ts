// The pictures, videos and sound of fediverse posts, for the feed. What a post attaches is kept with it, as its
// server names it (ap_remote_posts.attachments), and turned into links when it is shown: the sidecar gives each file
// a link through our own media pipeline, so a reader never contacts the other server, a takedown or suspension
// stops the file, and no copy is made of what nobody looks at. A file without such a link is left out.
import { and, eq, inArray, isNull } from 'drizzle-orm'
import { db } from '../db/client'
import { apRemotePosts } from '../db/atBridgeSchema'
import { isPublicHttpUrl } from '../utils/urlGuards'
import { readJsonBodyCapped } from '../utils/readJsonBodyCapped'
import { readPublicPost } from './apObjectResolution'
import { apObjectHasMedia, contentSafetyFromApObject, normalizeContentWarning, type ContentSafety } from './contentSafety'
import type { FeedMediaItem } from './MediaReadback'
import { signedFetch } from './signedFetch'

/** One file as the post's own server names it. */
export type RemoteAttachment = {
  type: FeedMediaItem['type']
  url: string
  /** A still image its server gives for a video. */
  poster?: string
  alt?: string
  width?: number
  height?: number
  blurhash?: string
}

/** As many as a post shows, whatever it attaches. */
const MAX_ITEMS = 10
const MAX_ALT = 5_000
const MAX_URL = 2_048

type Raw = Record<string, unknown>

const object = (value: unknown): Raw | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Raw : null
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]
const text = (value: unknown): string => typeof value === 'string' ? value : ''
const webAddress = (value: unknown): string | null =>
  typeof value === 'string' && value.length <= MAX_URL && isPublicHttpUrl(value) ? value : null
const dimension = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 100_000 ? value : undefined

function kindOf(mediaType: string, type: string): RemoteAttachment['type'] | null {
  const mime = mediaType.toLowerCase()
  if (mime === 'image/gif') return 'gif'
  // A drawing can carry scripts, and the pipeline takes none.
  if (mime.startsWith('image/svg')) return null
  const named = /^(image|video|audio)\//.exec(mime)?.[1] ?? (mime ? '' : type.toLowerCase())
  return named === 'image' || named === 'video' || named === 'audio' ? named : null
}

/** The file a `url` names: an address, a Link, or a list of either (the first of the same kind). */
function fileOf(value: unknown, kind: RemoteAttachment['type']): { url: string, link: Raw | null } | null {
  for (const entry of list(value)) {
    const link = object(entry)
    const url = webAddress(link ? link.href ?? link.url : entry)
    if (!url) continue
    const mediaType = text(link?.mediaType)
    // A page about the file, or a playlist whose parts only the other server has.
    if (mediaType && kindOf(mediaType, '') !== kind) continue
    return { url, link }
  }
  return null
}

function attachmentOf(value: unknown): RemoteAttachment | null {
  const entry = object(value)
  if (!entry) return null
  const kind = kindOf(text(entry.mediaType), list(entry.type).map(text).find(type => /^(image|video|audio)$/i.test(type)) ?? '')
  if (!kind) return null
  const file = fileOf(entry.url ?? entry.href, kind)
  if (!file) return null
  const alt = (text(entry.name) || text(entry.summary)).trim().slice(0, MAX_ALT)
  const width = dimension(entry.width) ?? dimension(file.link?.width)
  const height = dimension(entry.height) ?? dimension(file.link?.height)
  const still = kind === 'video' ? [...list(entry.icon), ...list(entry.preview), ...list(entry.image)].map(object).find(Boolean) : null
  const poster = still ? fileOf(still.url ?? still.href, 'image')?.url : undefined
  const blurhash = text(entry.blurhash)
  return {
    type: kind,
    url: file.url,
    ...(poster ? { poster } : {}),
    ...(alt ? { alt } : {}),
    ...(width && height ? { width, height } : {}),
    ...(/^[0-9A-Za-z#$%*+,\-.:;=?@[\]^_{|}~]{6,120}$/.test(blurhash) ? { blurhash } : {}),
  }
}

/** What an ActivityPub post attaches that a feed can show, in its order. */
export function attachmentsOf(post: Raw): RemoteAttachment[] {
  const seen = new Set<string>()
  return list(post.attachment).flatMap(value => {
    const attachment = attachmentOf(value)
    if (!attachment || seen.has(attachment.url)) return []
    seen.add(attachment.url)
    return [attachment]
  }).slice(0, MAX_ITEMS)
}

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

const sidecarBaseUrl = () => (process.env.FEDIFY_SIDECAR_URL || process.env.ACTIVITYPODS_SIDECAR_URL || '').replace(/\/+$/, '')
// Only the sidecar's own token: never another service's secret sent to the sidecar's address.
const sidecarToken = () => process.env.MEMORY_DISCOVERY_SIDECAR_TOKEN || process.env.SIDECAR_TOKEN || ''
const LINKS_WAIT_MS = 2_000
/** After the sidecar fails to answer, feeds don't wait for it again this long. */
const LINKS_REST_MS = 30_000
const LINKS_PER_CALL = 100
const MAX_LINKS_KEPT = 20_000
const MAX_ANSWER_BYTES = 1_000_000

type Asked = { url: string, account: string }
const keyOf = ({ url, account }: Asked) => `${url}\n${account}`
/** A file's link never changes, so it is asked for once. */
const links = new Map<string, string>()
let restingUntil = 0

async function askForLinks(asked: Asked[], fetchImpl: typeof fetch, signal: AbortSignal): Promise<void> {
  const response = await fetchImpl(`${sidecarBaseUrl()}/internal/media/links`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${sidecarToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ items: asked }),
    redirect: 'error',
    signal,
  })
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`status ${response.status}`)
  }
  const wanted = new Set(asked.map(keyOf))
  for (const value of list((await readJsonBodyCapped(response, MAX_ANSWER_BYTES))?.['items'])) {
    const item = object(value)
    const link = text(item?.link)
    const key = keyOf({ url: text(item?.url), account: text(item?.account) })
    if (!wanted.has(key) || !/^https?:\/\//.test(link)) continue
    if (links.size >= MAX_LINKS_KEPT) links.delete(links.keys().next().value as string)
    links.set(key, link)
  }
}

/** The links for these files, by `keyOf`; those without one are missing. Never throws. */
async function linksFor(asked: Asked[], fetchImpl: typeof fetch): Promise<Map<string, string>> {
  const unknown = [...new Map(asked.map(entry => [keyOf(entry), entry])).values()].filter(entry => !links.has(keyOf(entry)))
  if (unknown.length > 0 && sidecarBaseUrl() && sidecarToken() && Date.now() >= restingUntil) {
    const signal = AbortSignal.timeout(LINKS_WAIT_MS)
    const calls: Asked[][] = []
    for (let start = 0; start < unknown.length; start += LINKS_PER_CALL) calls.push(unknown.slice(start, start + LINKS_PER_CALL))
    const answers = await Promise.allSettled(calls.map(call => askForLinks(call, fetchImpl, signal)))
    const failed = answers.find(answer => answer.status === 'rejected')
    if (failed) {
      restingUntil = Date.now() + LINKS_REST_MS
      console.warn('[remote media] links unavailable; pictures and videos of fediverse posts left out:', failed.reason instanceof Error ? failed.reason.message : failed.reason)
    }
  }
  return new Map(asked.flatMap(entry => {
    const link = links.get(keyOf(entry))
    return link ? [[keyOf(entry), link] as const] : []
  }))
}

/** A link through the media pipeline's proxy, which also has a small still of each file. */
const isProxied = (link: string) => new URL(link).pathname.startsWith('/media/proxy/')

function shown(attachment: RemoteAttachment, account: string, known: Map<string, string>): FeedMediaItem | null {
  const linkOf = (url: string) => known.get(keyOf({ url, account }))
  const url = linkOf(attachment.url)
  if (!url) return null
  const { type, alt, width, height, blurhash } = attachment
  const still = type === 'video' || type === 'gif'
    ? (attachment.poster && linkOf(attachment.poster)) || (isProxied(url) ? `${url}?variant=thumbnail` : undefined)
    : undefined
  return {
    type,
    url,
    ...(still ? { poster: still } : {}),
    ...(alt ? { alt } : {}),
    ...(width && height ? { width, height } : {}),
    ...(blurhash ? { blurhash } : {}),
  }
}

// ---------------------------------------------------------------------------
// Showing them
// ---------------------------------------------------------------------------

type Stored = {
  objectUri: string, author: string, attachments: RemoteAttachment[] | null, postType: string, sensitive: boolean, summary: string | null
}
type Shows = {
  source: 'activitypods' | 'atproto', authorId: number | null, objectUri: string | null, hasMedia?: boolean, media?: FeedMediaItem[]
  contentSafety?: ContentSafety | null
}

const storedAttachments = (uris: string[]): Promise<Stored[]> => db
  .select({
    objectUri: apRemotePosts.objectUri, author: apRemotePosts.authorWebId, attachments: apRemotePosts.attachments,
    postType: apRemotePosts.postType, sensitive: apRemotePosts.sensitive, summary: apRemotePosts.summary,
  })
  .from(apRemotePosts)
  .where(inArray(apRemotePosts.objectUri, uris))

/** Whether the page read these warnings: an edit may have added them, with other media, just after it did. */
const warned = (item: Shows, { postType, sensitive, summary }: Stored) =>
  (!sensitive || item.contentSafety?.sensitive === true)
  && (!(postType === 'note' || sensitive) || !normalizeContentWarning(summary) || Boolean(item.contentSafety?.contentWarning))

/**
 * Adds the media of the fediverse posts among these. A post taken in before attachments were kept is read again from
 * its server, without waiting: the next load has it. Never throws; what can't be read is left out.
 */
export async function attachRemotePostMedia<T extends Shows>(
  items: T[],
  { read = storedAttachments, fetchImpl = fetch, readAgain = readMissingAttachments }: {
    read?: typeof storedAttachments, fetchImpl?: typeof fetch, readAgain?: (posts: Stored[]) => unknown
  } = {},
): Promise<T[]> {
  // hasMedia is read together with what the author said about the media, so media is never shown without its warning.
  const uriOf = (item: T) => item.source === 'activitypods' && item.authorId == null && item.hasMedia === true ? item.objectUri : null
  const uris = [...new Set(items.flatMap(item => uriOf(item) ?? []))]
  if (uris.length === 0) return items
  try {
    const stored = await read(uris)
    const missing = stored.filter(post => post.attachments === null)
    if (missing.length > 0) void readAgain(missing)
    const known = await linksFor(stored.flatMap(({ author: account, attachments }) =>
      (attachments ?? []).flatMap(({ url, poster }) => [{ url, account }, ...(poster ? [{ url: poster, account }] : [])])), fetchImpl)
    const byUri = new Map(stored.map(post => [post.objectUri, post]))
    return items.map(item => {
      const post = byUri.get(uriOf(item) ?? '')
      if (!post || !warned(item, post)) return item
      const media = (post.attachments ?? []).flatMap(attachment => shown(attachment, post.author, known) ?? [])
      return media.length ? { ...item, media } : item
    })
  } catch (error) {
    console.warn('[remote media] media of fediverse posts unavailable:', error instanceof Error ? error.message : error)
    return items
  }
}

// ---------------------------------------------------------------------------
// Posts from before attachments were kept
// ---------------------------------------------------------------------------

/** Posts read again per page shown, at most. */
const READS_PER_PAGE = 10
/** One that couldn't be read is tried again this much later. */
const READ_AGAIN_MS = 60 * 60_000
const MAX_TRIED = 5_000
const triedAt = new Map<string, number>()

/** Reads what these posts attach from their own servers, and keeps it. Never throws. */
export async function readMissingAttachments(posts: Array<Pick<Stored, 'objectUri' | 'author'>>, fetcher: typeof signedFetch = signedFetch): Promise<void> {
  const now = Date.now()
  const due = posts.filter(post => now - (triedAt.get(post.objectUri) ?? -Infinity) >= READ_AGAIN_MS).slice(0, READS_PER_PAGE)
  for (const { objectUri } of due) {
    if (triedAt.size >= MAX_TRIED) triedAt.delete(triedAt.keys().next().value as string)
    triedAt.set(objectUri, now)
  }
  await Promise.allSettled(due.map(async ({ objectUri, author }) => {
    const post = await readPublicPost(objectUri, author, fetcher)
    // Not public any more, or refused: nothing to show, and nothing to ask again.
    // Its warnings are kept with them: an edit that added both may never have reached Memory.
    const kept = post
      ? {
          attachments: attachmentsOf(post), hasMedia: apObjectHasMedia(post), summary: text(post.summary) || null,
          sensitive: contentSafetyFromApObject(post, post.type === 'Note' ? 'note' : 'article').sensitive,
        }
      : { attachments: [] }
    await db.update(apRemotePosts).set(kept).where(and(
      eq(apRemotePosts.objectUri, objectUri), eq(apRemotePosts.authorWebId, author),
      isNull(apRemotePosts.attachments), eq(apRemotePosts.isPublic, true),
    ))
  }))
}

export function forgetRemoteMediaForTests() {
  links.clear()
  triedAt.clear()
  restingUntil = 0
}
