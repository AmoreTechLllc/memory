/**
 * Captions of videos and voice notes.
 *
 * The author asks for them in the composer. The Pod makes a first version (POST /api/captions) for the author to check
 * and change, and what they saved is kept with the upload until the post goes out. Then it becomes a WebVTT file on the
 * account's Pod that the attachment names (`subtitleLanguage`, as PeerTube does), and on Bluesky the video's captions.
 *
 * Readers get captions through Memory, by a signed link: a post on another server names a file there, and a reader
 * never contacts that server.
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import { HTTPError } from 'ky'
import type User from '../decorater/User'
import { isPublicHttpUrl } from '../utils/urlGuards'
import { readTextCapped } from '../utils/readJsonBodyCapped'
import { secureFetch } from '../utils/secureFetch'
import { namingMissingRight } from './appRights'
import { getJwtSecret } from './jwtSecret'
import { podKy } from './podRequest'

export interface Cue { start: number, end: number, text: string }
/** What the author saved, on the upload's row. `url` is the file on the Pod, once a post has needed it. */
export interface SavedCaptions { language: string, vtt: string, automatic?: boolean, url?: string }
/** A captions file that a post names. */
export interface NamedCaptions { language: string, url: string, automatic?: boolean }
/** The same for a reader: `url` is a path on this API. */
export interface ShownCaptions { language: string, url: string, automatic?: boolean }
/** PeerTube's shape. */
export interface SubtitleLanguage {
  identifier: string, name: string, automaticallyGenerated?: true, url: { type: 'Link', mediaType: 'text/vtt', href: string }
}

export const MAX_CUES = 5_000
export const MAX_CUE_TEXT = 500
/** Four hours, the longest sound our media pipeline takes. */
export const MAX_CUE_SECONDS = 4 * 60 * 60
const MAX_VTT_BYTES = 1_000_000
/** The most Bluesky takes for one language. */
export const AT_MAX_VTT_BYTES = 20_000
const MAX_LANGUAGES = 20
/** The Pod answers within 170 seconds: it takes the sound out of the file first. */
const MAKE_TIMEOUT_MS = 180_000

export const CAPTIONS_CONTEXT = {
  subtitleLanguage: 'http://schema.org/subtitleLanguage',
  identifier: 'http://schema.org/identifier',
  automaticallyGenerated: 'https://joinpeertube.org/ns#automaticallyGenerated',
} as const

/** A language tag as BCP 47 writes it ("pt-BR"), or null. */
export function languageTag(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 35) return null
  try {
    return Intl.getCanonicalLocales(value.trim().replace(/_/g, '-'))[0] ?? null
  } catch {
    return null
  }
}

function clock(seconds: number): string {
  const ms = Math.round(seconds * 1000)
  const two = (value: number) => String(value).padStart(2, '0')
  return `${two(Math.floor(ms / 3_600_000))}:${two(Math.floor(ms / 60_000) % 60)}:${two(Math.floor(ms / 1000) % 60)}.${String(ms % 1000).padStart(3, '0')}`
}

/** The author's lines as a WebVTT file; null when nothing is left of them. The words can't add cues or markup. */
export function webVtt(cues: readonly Cue[]): string | null {
  const kept = cues.flatMap(({ start, end, text }) => {
    const lines = text.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').split('\n').map(line => line.replace(/ +/g, ' ').trim()).filter(Boolean)
    return lines.length > 0 && end > start ? [{ start, end, text: lines.join('\n') }] : []
  }).sort((a, b) => a.start - b.start)
  if (kept.length === 0) return null
  const escaped = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  return `WEBVTT\n${kept.map(cue => `\n${clock(cue.start)} --> ${clock(cue.end)}\n${escaped(cue.text)}\n`).join('')}`
}

// ---------------------------------------------------------------------------
// Asking the Pod for a first version
// ---------------------------------------------------------------------------

export interface CaptionsJob { id: string, status: 'waiting' | 'working' | 'done' | 'failed', progress: number, language: string | null, vtt: string | null }

/** Why there are none: the file's own reason, or the server's. */
export class CaptionsError extends Error {
  constructor(readonly reason: 'no-sound' | 'too-long' | 'unusable' | 'busy' | 'too-often' | 'gone' | 'unavailable') {
    super(`Captions could not be made: ${reason}`)
  }
}

async function askPod(user: User, path: string, body?: Record<string, unknown>): Promise<CaptionsJob> {
  let answer: Partial<CaptionsJob>
  try {
    answer = await namingMissingRight(() => podKy(`${user.endpoint.replace(/\/$/, '')}/api/captions${path}`, {
      method: body ? 'post' : 'get', ...(body ? { json: body } : {}),
      headers: { Authorization: `Bearer ${user.token}` }, timeout: body ? MAKE_TIMEOUT_MS : 25_000, retry: 0, redirect: 'error',
    }).json<Partial<CaptionsJob>>())
  } catch (error) {
    if (!(error instanceof HTTPError) || [401, 403].includes(error.response.status)) throw error
    const said = await error.response.clone().json().catch(() => null) as { data?: { reason?: unknown } | null } | null
    const reason = said?.data?.reason
    if (error.response.status === 422) throw new CaptionsError(reason === 'no-sound' || reason === 'too-long' ? reason : 'unusable')
    if (error.response.status === 429) throw new CaptionsError('too-often')
    if (error.response.status === 404 && !body) throw new CaptionsError('gone')
    throw new CaptionsError(reason === 'busy' ? 'busy' : 'unavailable')
  }
  const { id, status, progress, language, vtt } = answer
  if (typeof id !== 'string' || !status || !['waiting', 'working', 'done', 'failed'].includes(status)) throw new CaptionsError('unavailable')
  return { id, status, progress: typeof progress === 'number' ? progress : 0, language: languageTag(language), vtt: typeof vtt === 'string' ? vtt : null }
}

export const makeCaptions = (user: User, fileUrl: string, language: string | null): Promise<CaptionsJob> =>
  askPod(user, '', { url: fileUrl, ...(language ? { language } : {}) })

export const captionsJob = (user: User, id: string): Promise<CaptionsJob> => askPod(user, `/${encodeURIComponent(id)}`)

// ---------------------------------------------------------------------------
// In a post
// ---------------------------------------------------------------------------

export function subtitleLanguage({ language, url, automatic }: NamedCaptions): SubtitleLanguage {
  let name = language
  try {
    name = new Intl.DisplayNames([language], { type: 'language' }).of(language) ?? language
  } catch { /* the tag will do */ }
  return { identifier: language, name, ...(automatic ? { automaticallyGenerated: true as const } : {}), url: { type: 'Link', mediaType: 'text/vtt', href: url } }
}

const list = (value: unknown): unknown[] => Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]

/** The WebVTT files that a video or a sound names, one for each language. */
export function namedCaptions(value: unknown): NamedCaptions[] {
  const found: NamedCaptions[] = []
  for (const entry of list(value).slice(0, MAX_LANGUAGES)) {
    if (!entry || typeof entry !== 'object') continue
    const { identifier, url: given, automaticallyGenerated } = entry as Record<string, unknown>
    const language = languageTag(identifier)
    const file = list(given).map(link => typeof link === 'string' ? { href: link, mediaType: /\.vtt(?:$|\?)/i.test(link) ? 'text/vtt' : '' } : (link ?? {}) as Record<string, unknown>)
      .find(link => typeof link.mediaType === 'string' && link.mediaType.split(';')[0]!.trim().toLowerCase() === 'text/vtt')
    const url = file?.href
    if (!language || typeof url !== 'string' || url.length > 2_048 || !isPublicHttpUrl(url) || found.some(known => known.language === language)) continue
    found.push({ language, url, ...(String(automaticallyGenerated) === 'true' ? { automatic: true } : {}) })
  }
  return found
}

// ---------------------------------------------------------------------------
// For readers
// ---------------------------------------------------------------------------

/** What a link leads to: a file elsewhere, or the captions kept on an upload. */
type Target = { file: string } | { upload: string }

const signatureOf = (payload: string) => createHmac('sha256', getJwtSecret()).update(`captions:${payload}`).digest('base64url').slice(0, 32)

/** A link that only Memory can make, so its reader never picks what Memory fetches. */
function linkTo(target: Target): string {
  const payload = Buffer.from('file' in target ? `f${target.file}` : `u${target.upload}`).toString('base64url')
  return `/media/captions/${payload}.${signatureOf(payload)}`
}

export function targetOf(token: string): Target | null {
  const [, payload, signature] = /^([A-Za-z0-9_-]{1,4000})\.([A-Za-z0-9_-]{32})$/.exec(token) ?? []
  if (!payload || !signature || !timingSafeEqual(new TextEncoder().encode(signature), new TextEncoder().encode(signatureOf(payload)))) return null
  const text = Buffer.from(payload, 'base64url').toString()
  return text.startsWith('f') ? { file: text.slice(1) } : { upload: text.slice(1) }
}

const shown = ({ language, automatic }: Pick<NamedCaptions, 'language' | 'automatic'>, target: Target): ShownCaptions =>
  ({ language, url: linkTo(target), ...(automatic ? { automatic: true } : {}) })

export const shownNamed = (captions: readonly NamedCaptions[] | undefined): ShownCaptions[] => (captions ?? []).map(entry => shown(entry, { file: entry.url }))
export const shownSaved = (id: string, captions: SavedCaptions): ShownCaptions[] => [shown(captions, { upload: id })]

/** A captions file from the server it is on, or null when it can't be had or isn't one. */
export async function readCaptionsFile(url: string, fetcher: typeof secureFetch = secureFetch, limitMs = 8_000): Promise<string | null> {
  try {
    // The signal stays on while the file is read, where secureFetch's own limit ends with the answer's first line.
    const { response } = await fetcher(url, { headers: { Accept: 'text/vtt, text/plain;q=0.5, */*;q=0.1' }, timeoutMs: limitMs, signal: AbortSignal.timeout(limitMs) })
    const text = response.ok ? await readTextCapped(response, MAX_VTT_BYTES) : null
    if (!response.ok) await response.body?.cancel().catch(() => {})
    return text && /^\uFEFF?WEBVTT(?:[ \t\r\n]|$)/.test(text) ? text.replace(/^\uFEFF/, '') : null
  } catch {
    return null
  }
}
