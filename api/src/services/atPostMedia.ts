/**
 * The pictures and video of a post that Memory writes on Bluesky (a reply to, or a quote of, a Bluesky post).
 *
 * The files are on the account's Pod already. The Pod's media route has each made ready as a blob, the same way as the
 * media of a fediverse post that goes to Bluesky, and says its size. Bluesky shows one video, or up to ten pictures:
 * the rest is left out, which the composer says before the post goes out. An animated GIF is a video there.
 */
import { HTTPError } from 'ky'
import type User from '../decorater/User'
import { namingMissingRight } from './appRights'
import { gifWords } from './AtprotoMedia'
import { AT_MAX_VTT_BYTES, type SavedCaptions } from './captions'
import { isKlipyGif } from './klipy'
import { podKy } from './podRequest'

/** What the sidecar gives a fediverse post's pictures on Bluesky too (projectors/atproto/post-shared.ts). */
export const AT_MAX_PICTURES = 10
const AT_MAX_IMAGES_EMBED = 4
/** The Pod answers within 170 seconds: a phone's video may have to be converted. */
const TIMEOUT_MS = 180_000

export interface AtPostFile { url: string, mediaType: string, alt: string | null, width?: number | null, height?: number | null, captions?: SavedCaptions | null }
interface Prepared { blob: { mimeType: string }, width?: number, height?: number, presentation?: 'gif' }
type Embed = Record<string, unknown>

/** The file can't go on Bluesky as it is, or could not be prepared right now. */
export class AtMediaError extends Error {
  constructor(readonly refused: boolean) {
    super(refused ? 'The file cannot be used on Bluesky' : 'The file could not be prepared for Bluesky')
  }
}

export const isAtMedia = (mediaType: string): boolean => /^(?:image|video)\//.test(mediaType)

const isPixels = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0

async function prepare(user: User, url: string): Promise<Prepared> {
  let answer: Partial<Prepared>
  try {
    answer = await namingMissingRight(() => podKy.post(`${user.endpoint.replace(/\/$/, '')}/api/atproto/records/media`, {
      headers: { Authorization: `Bearer ${user.token}` }, json: { url }, timeout: TIMEOUT_MS, retry: 0, redirect: 'error',
    }).json<Partial<Prepared>>())
  } catch (error) {
    // 422: too large, or another file than its name says. 415: a kind Bluesky has no place for.
    if (error instanceof HTTPError && [415, 422].includes(error.response.status)) throw new AtMediaError(true)
    throw error
  }
  if (typeof answer.blob?.mimeType !== 'string') throw new AtMediaError(false)
  const sized = isPixels(answer.width) && isPixels(answer.height)
  return { blob: answer.blob, ...(sized ? { width: answer.width, height: answer.height } : {}), ...(answer.presentation === 'gif' ? { presentation: 'gif' } : {}) }
}

/**
 * The author's captions as the video's own on Bluesky. A long video's can be more than Bluesky takes: the video then
 * goes out without them, as it does when the Pod can't take them.
 */
async function captionsBlob(user: User, { language, vtt }: SavedCaptions): Promise<Embed[]> {
  if (new TextEncoder().encode(vtt).byteLength > AT_MAX_VTT_BYTES) return []
  try {
    const { blob } = await namingMissingRight(() => podKy.post(`${user.endpoint.replace(/\/$/, '')}/api/atproto/records/media`, {
      headers: { Authorization: `Bearer ${user.token}` }, json: { vtt }, timeout: 30_000, retry: 0, redirect: 'error',
    }).json<{ blob?: { mimeType?: unknown } }>())
    return blob?.mimeType === 'text/vtt' ? [{ lang: language, file: blob }] : []
  } catch (error) {
    if (error instanceof HTTPError && error.response.status < 500 && ![401, 403].includes(error.response.status)) return []
    throw error
  }
}

const shape = ({ width, height }: Prepared) => (width && height ? { aspectRatio: { width, height } } : {})
const isVideo = ({ blob }: Prepared) => blob.mimeType.startsWith('video/')

/** A GIF of Klipy's goes out as a link to it, which is how Bluesky's own app posts one (as the sidecar does too). */
function linkedGif({ url, alt, width, height }: AtPostFile): Embed {
  const uri = new URL(url)
  if (width && height) {
    uri.searchParams.set('hh', String(height))
    uri.searchParams.set('ww', String(width))
  }
  return {
    $type: 'app.bsky.embed.external',
    external: { uri: uri.href, ...gifWords(alt) },
  }
}

/** The embed for a post's files, or null when Bluesky has a place for none of them. */
export async function atMediaEmbed(user: User, files: readonly AtPostFile[], make: typeof prepare = prepare, caption: typeof captionsBlob = captionsBlob): Promise<Embed | null> {
  const video = (file: AtPostFile, made: Prepared): Embed => ({
    $type: 'app.bsky.embed.video', video: made.blob, ...(file.alt ? { alt: file.alt.slice(0, 1000) } : {}), ...shape(made),
    ...(made.presentation ? { presentation: made.presentation } : {}),
  })
  const first = files.find(file => file.mediaType.startsWith('video/'))
  if (first) {
    const embed = video(first, await make(user, first.url))
    const captions = first.captions ? await caption(user, first.captions) : []
    return captions.length > 0 ? { ...embed, captions } : embed
  }
  const linked = files.find(file => isKlipyGif(file.url))
  if (linked) return linkedGif(linked)

  const pictures: Array<{ file: AtPostFile, made: Prepared }> = []
  // A GIF first: when it moves, it is the video, and the others need no work.
  const chosen = files.filter(file => file.mediaType.startsWith('image/')).slice(0, AT_MAX_PICTURES)
  const gif = chosen.find(file => file.mediaType === 'image/gif')
  const known = gif ? await make(user, gif.url) : null
  if (gif && known && isVideo(known)) return video(gif, known)
  for (const file of chosen) pictures.push({ file, made: file === gif ? known! : await make(user, file.url) })
  const entries = pictures.filter(({ made }) => !isVideo(made)).map(({ file, made }) => ({ image: made.blob, alt: file.alt ?? '', ...shape(made) }))
  if (entries.length === 0) return null
  // A gallery has to know every picture's size.
  return entries.length <= AT_MAX_IMAGES_EMBED || entries.some(entry => !('aspectRatio' in entry))
    ? { $type: 'app.bsky.embed.images', images: entries.slice(0, AT_MAX_IMAGES_EMBED) }
    : { $type: 'app.bsky.embed.gallery', items: entries.map(entry => ({ $type: 'app.bsky.embed.gallery#image', ...entry })) }
}
