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
import { apObjectHasMedia, contentSafetyFromApObject, findingOf, mediaFinding, normalizeContentWarning, type ContentSafety, type MediaFinding } from './contentSafety'
import { namedCaptions, shownNamed, type NamedCaptions } from './captions'
import type { FeedMediaItem } from './MediaReadback'
import { klipyFile } from './klipy'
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
  captions?: NamedCaptions[]
  /** How long a video is, where its server says. */
  seconds?: number
  /** From a server made for videos: one without sound is no GIF. */
  notGif?: true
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
  const captions = kind === 'video' || kind === 'audio' ? namedCaptions(entry.subtitleLanguage) : []
  return {
    type: kind,
    url: file.url,
    ...(poster ? { poster } : {}),
    ...(alt ? { alt } : {}),
    ...(width && height ? { width, height } : {}),
    ...(/^[0-9A-Za-z#$%*+,\-.:;=?@[\]^_{|}~]{6,120}$/.test(blurhash) ? { blurhash } : {}),
    ...(captions.length > 0 ? { captions } : {}),
  }
}

// ---------------------------------------------------------------------------
// Posts that are a video or a sound themselves (PeerTube, Funkwhale)
// ---------------------------------------------------------------------------

/** Our media pipeline takes files up to this size and length; anything beyond is watched on its own page. */
const MAX_FILE_BYTES = 99_000_000
const MAX_VIDEO_SECONDS = 60 * 60
const MAX_AUDIO_SECONDS = 4 * 60 * 60
/** The shorter side of the largest version taken: no feed shows more. */
const MAX_VIDEO_SIDE = 1080

export const isMediaPost = (post: Raw): boolean => post.type === 'Video' || post.type === 'Audio'

/** An ISO 8601 duration (`PT6299S`, `PT1H2M`) in seconds. */
function seconds(value: unknown): number | null {
  const parts = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)(?:\.\d+)?S)?$/.exec(text(value))
  return parts && parts[0] !== 'PT' ? Number(parts[1] ?? 0) * 3600 + Number(parts[2] ?? 0) * 60 + Number(parts[3] ?? 0) : null
}

/** What a PeerTube file holds, by its `ffprobe_codec_type` properties; empty when it doesn't say. */
const codecsOf = (link: Raw): string[] => list(link.attachment).map(object)
  .flatMap(property => property?.name === 'ffprobe_codec_type' ? [text(property.value)] : [])

/** Every file a post names in `url`, and those inside its playlists (a PeerTube playlist lists its files as `tag`). */
const filesOf = (post: Raw): Raw[] => list(post.url).map(object).flatMap(link => link ? [link, ...list(link.tag).map(object)] : [])
  .filter((link): link is Raw => link !== null)

function videoFile(post: Raw): Raw | null {
  const files = filesOf(post).filter(link => /^video\/(?:mp4|webm)$/i.test(text(link.mediaType)) && webAddress(link.href))
  const isSound = (link: Raw) => link.height === 0 || (codecsOf(link).includes('audio') && !codecsOf(link).includes('video'))
  // A server can keep picture and sound apart, for players that join them: such a picture would play without its sound.
  const apart = files.some(isSound)
  const side = (link: Raw) => Math.min(dimension(link.height) ?? 0, dimension(link.width) ?? Infinity)
  return files
    .filter(link => !isSound(link) && !(apart && codecsOf(link).length > 0 && !codecsOf(link).includes('audio')))
    .filter(link => side(link) <= MAX_VIDEO_SIDE && !(typeof link.size === 'number' && link.size > MAX_FILE_BYTES))
    .sort((a, b) => side(b) - side(a))[0] ?? null
}

/** The post's own file, when it is one our pipeline can take. */
function ownFile(post: Raw): RemoteAttachment[] {
  const length = seconds(post.duration) ?? 0
  const captions = namedCaptions(post.subtitleLanguage)
  const said = captions.length > 0 ? { captions } : {}
  if (post.type === 'Audio') {
    const file = fileOf(post.url, 'audio')
    const size = file?.link?.size
    if (!file || length > MAX_AUDIO_SECONDS || (typeof size === 'number' && size > MAX_FILE_BYTES)) return []
    const name = text(post.name).trim().slice(0, MAX_ALT)
    return [{ type: 'audio', url: file.url, ...(name ? { alt: name } : {}), ...said }]
  }
  const file = length > MAX_VIDEO_SECONDS ? null : videoFile(post)
  if (!file) return []
  const still = list(post.icon).map(object).filter((icon): icon is Raw => icon !== null)
    .sort((a, b) => (dimension(b.width) ?? 0) - (dimension(a.width) ?? 0))[0]
  const poster = still ? fileOf(still.url ?? still.href, 'image')?.url : undefined
  const width = dimension(file.width)
  const height = dimension(file.height)
  return [{ type: 'video', url: file.href as string, ...(poster ? { poster } : {}), ...(width && height ? { width, height } : {}), ...(length ? { seconds: length } : {}), notGif: true, ...said }]
}

/** The page a post is on: PeerTube and Funkwhale name it among the files. */
export function pageOf(post: Raw): string | null {
  const page = list(post.url).find(entry => typeof entry === 'string' || text(object(entry)?.mediaType) === 'text/html')
  return webAddress(object(page)?.href ?? page)
}

/** Servers made for short videos, whose posts are notes like any other's. */
const VIDEO_SERVERS = new Set(['loops.video'])
const fromVideoServer = (post: Raw) => {
  const id = webAddress(post.id)
  return id !== null && VIDEO_SERVERS.has(new URL(id).hostname)
}

/** What an ActivityPub post attaches that a feed can show, in its order. */
export function attachmentsOf(post: Raw): RemoteAttachment[] {
  if (isMediaPost(post)) return ownFile(post)
  const seen = new Set<string>()
  return list(post.attachment).flatMap(value => {
    const attachment = attachmentOf(value)
    if (!attachment || seen.has(attachment.url)) return []
    seen.add(attachment.url)
    return [attachment.type === 'video' && fromVideoServer(post) ? { ...attachment, notGif: true as const } : attachment]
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

type Asked = { url: string, account: string, kind?: 'video' }
/** A file's link, and once the pipeline has fetched it, what it may show and whether a video is shown as a GIF. */
type FileLink = { link: string, presentation?: 'gif' | 'video', state?: 'ready' | 'failed', found?: MediaFinding, askAgainAt?: number }
export const keyOf = ({ url, account }: Asked) => `${url}\n${account}`
/** How long a file the pipeline hasn't fetched yet waits before it is asked about again. */
const FILE_RETRY_MS = 60_000
/** A file's link never changes; it is asked for again until what is in the file is known. */
const links = new Map<string, FileLink>()
let restingUntil = 0

async function askForLinks(asked: Asked[], fetchImpl: typeof fetch, signal: AbortSignal, fetchNow: boolean): Promise<void> {
  const response = await fetchImpl(`${sidecarBaseUrl()}/internal/media/links`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${sidecarToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ items: asked, ...(fetchNow ? { fetch: true } : {}) }),
    redirect: 'error',
    signal,
  })
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`status ${response.status}`)
  }
  const wanted = new Map(asked.map(entry => [keyOf(entry), entry]))
  for (const value of list((await readJsonBodyCapped(response, MAX_ANSWER_BYTES))?.['items'])) {
    const item = object(value)
    const link = text(item?.link)
    const key = keyOf({ url: text(item?.url), account: text(item?.account) })
    const entry = wanted.get(key)
    if (!entry || !/^https?:\/\//.test(link)) continue
    if (links.size >= MAX_LINKS_KEPT && !links.has(key)) links.delete(links.keys().next().value as string)
    const presentation = item?.presentation === 'gif' || item?.presentation === 'video' ? item.presentation : undefined
    const state = item?.state === 'ready' || item?.state === 'failed' ? item.state : presentation ? 'ready' : undefined
    const found = mediaFinding(item?.sensitive)
    links.set(key, {
      link,
      ...(presentation ? { presentation } : {}),
      ...(state ? { state } : {}),
      ...(found ? { found } : {}),
      ...(state === 'ready' ? {} : { askAgainAt: Date.now() + FILE_RETRY_MS }),
    })
  }
}

/**
 * The links for these files, by `keyOf`; those without one are missing. With `fetchNow`, files the pipeline doesn't
 * have are fetched now and asked about again however recently they were. Never throws.
 */
export async function linksFor(asked: Asked[], fetchImpl: typeof fetch = fetch, fetchNow = false): Promise<Map<string, FileLink>> {
  const unknown = [...new Map(asked.map(entry => [keyOf(entry), entry])).values()].filter(entry => {
    if (klipyFile(entry.url)) return false
    const known = links.get(keyOf(entry))
    return !known || (known.askAgainAt !== undefined && (fetchNow || known.askAgainAt <= Date.now()))
  })
  if (unknown.length > 0 && sidecarBaseUrl() && sidecarToken() && Date.now() >= restingUntil) {
    const signal = AbortSignal.timeout(LINKS_WAIT_MS)
    const calls: Asked[][] = []
    for (let start = 0; start < unknown.length; start += LINKS_PER_CALL) calls.push(unknown.slice(start, start + LINKS_PER_CALL))
    const answers = await Promise.allSettled(calls.map(call => askForLinks(call, fetchImpl, signal, fetchNow)))
    const failed = answers.find(answer => answer.status === 'rejected')
    if (failed) {
      restingUntil = Date.now() + LINKS_REST_MS
      console.warn('[remote media] links unavailable; pictures and videos of fediverse posts left out:', failed.reason instanceof Error ? failed.reason.message : failed.reason)
    }
  }
  return new Map(asked.flatMap(entry => {
    const link: FileLink | undefined = klipyFile(entry.url) ? { link: entry.url } : links.get(keyOf(entry))
    return link ? [[keyOf(entry), link] as const] : []
  }))
}

/** A link through the media pipeline's proxy, which also has a small still of each file. */
const isProxied = (link: string) => new URL(link).pathname.startsWith('/media/proxy/')

export function shown(attachment: RemoteAttachment, account: string, known: Map<string, FileLink>): FeedMediaItem | null {
  const linkOf = (url: string) => known.get(keyOf({ url, account }))?.link
  const url = linkOf(attachment.url)
  if (!url) return null
  const { type, alt, width, height, blurhash } = attachment
  const captions = shownNamed(attachment.captions)
  // Other servers send GIFs as videos, and nothing says so: the pipeline tells by the file, as Mastodon does.
  const { presentation, state, found } = known.get(keyOf({ url: attachment.url, account })) ?? {}
  const looping = type === 'video' && !attachment.notGif && presentation === 'gif'
  const still = type === 'video' || type === 'gif'
    ? (attachment.poster && linkOf(attachment.poster)) || (isProxied(url) ? `${url}?variant=thumbnail` : undefined)
    : undefined
  return {
    type,
    url,
    ...(looping ? { presentation: 'gif' as const } : {}),
    ...(type === 'video' && !presentation && isProxied(url) ? { pending: true as const } : {}),
    ...(type !== 'audio' && !state && isProxied(url) ? { unchecked: true as const } : {}),
    ...(found ? { found } : {}),
    ...(still ? { poster: still } : {}),
    ...(alt ? { alt } : {}),
    ...(width && height ? { width, height } : {}),
    ...(blurhash ? { blurhash } : {}),
    ...(captions.length > 0 ? { captions } : {}),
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

const askedOf = (attachments: RemoteAttachment[] | null, account: string): Asked[] => (attachments ?? []).flatMap(({ type, url, poster }): Asked[] =>
  [{ url, account, ...(type === 'video' ? { kind: 'video' as const } : {}) }, ...(poster ? [{ url: poster, account }] : [])])

/** What is known to be in the media of these posts, by address: of a file nobody has looked at yet, nothing. Never throws. */
export async function findingsIn(
  posts: Array<{ uri: string, author: string, attachments: RemoteAttachment[] | null }>, fetchImpl: typeof fetch = fetch,
): Promise<Map<string, MediaFinding>> {
  const known = await linksFor(posts.flatMap(({ attachments, author }) => askedOf(attachments, author)), fetchImpl)
  return new Map(posts.flatMap(({ uri, author, attachments }) => {
    const found = findingOf(askedOf(attachments, author).map(asked => known.get(keyOf(asked)) ?? {}))
    return found ? [[uri, found] as const] : []
  }))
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
    const known = await linksFor(stored.flatMap(({ author, attachments }) => askedOf(attachments, author)), fetchImpl)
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
// Looking before showing
// ---------------------------------------------------------------------------

export type MediaCheck = { uri: string, state: 'ready' | 'waiting', found: MediaFinding | null }

const CHECK_WAIT_MS = 7_000
const CHECK_AGAIN_MS = 400

/**
 * Has the media of these public posts fetched, which the pipeline looks into as it does, and answers once it has or
 * after a while: an app asks this for posts whose media is `unchecked`, so a picture is known before it is shown, not
 * after its first view. "ready" is also said of a post with nothing to wait for. Never throws.
 *
 * With `partial`, it answers as soon as one of them is known, so that one slow file doesn't hold up a screen of pictures:
 * the app shows that one and asks again for the rest. Apps from before this count how often they ask, so they don't get it.
 */
export async function checkPostMedia(
  uris: string[],
  { read = publicAttachments, fetchImpl = fetch, waitMs = CHECK_WAIT_MS, againMs = CHECK_AGAIN_MS, partial = false }: {
    read?: (uris: string[]) => Promise<Array<Pick<Stored, 'objectUri' | 'author' | 'attachments'>>>, fetchImpl?: typeof fetch, waitMs?: number, againMs?: number, partial?: boolean
  } = {},
): Promise<MediaCheck[]> {
  try {
    const asked = new Map((await read(uris)).map(({ objectUri, author, attachments }) => [objectUri, askedOf(attachments, author)]))
    const until = Date.now() + waitMs
    for (;;) {
      const known = await linksFor([...asked.values()].flat(), fetchImpl, true)
      const answers = uris.map((uri): MediaCheck => {
        // A file without a link isn't shown at all.
        const files = (asked.get(uri) ?? []).flatMap(file => known.get(keyOf(file)) ?? [])
        return { uri, state: files.every(({ state }) => state) ? 'ready' : 'waiting', found: findingOf(files) ?? null }
      })
      const enough = partial ? answers.some(({ state }) => state === 'ready') : answers.every(({ state }) => state === 'ready')
      if (enough || Date.now() + againMs >= until) return answers
      await new Promise(resolve => setTimeout(resolve, againMs))
    }
  } catch (error) {
    console.warn('[remote media] could not look into the media of posts:', error instanceof Error ? error.message : error)
    return uris.map(uri => ({ uri, state: 'waiting', found: null }))
  }
}

const publicAttachments = (uris: string[]) => db
  .select({ objectUri: apRemotePosts.objectUri, author: apRemotePosts.authorWebId, attachments: apRemotePosts.attachments })
  .from(apRemotePosts)
  .where(and(inArray(apRemotePosts.objectUri, uris), eq(apRemotePosts.isPublic, true)))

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
