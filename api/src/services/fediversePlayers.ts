/**
 * The player of a Pixelfed post or a Loops video. Anyone can run either on any domain, so an address alone doesn't
 * say which it is: its server is asked. Both answer only for public posts whose author allows it, and not for
 * sensitive ones.
 */
import { readTextCapped } from '../utils/readJsonBodyCapped'
import { secureFetch } from '../utils/secureFetch'
import { askOembed } from './oembed'

export interface FediversePlayer {
  site: 'pixelfed' | 'loops'
  /** The page to show in a frame. */
  url: string
  /** Its size as the server gives it, until the player says its own. */
  width?: number
  height?: number
}

const PIXELFED = /^\/p\/([\w.-]{1,64})\/(\d{1,20})\/?$/
const LOOPS = /^\/v\/([\w-]{6,24})\/?$/
const TIMEOUT_MS = 4000
const MAX_BYTES = 128_000

const size = (value: unknown) => (typeof value === 'number' && value >= 100 && value <= 2000 ? Math.round(value) : undefined)

export async function fediversePlayer(page: string, read = secureFetch): Promise<FediversePlayer | null> {
  const { origin, protocol, pathname } = new URL(page)
  if (protocol !== 'https:') return null
  const post = PIXELFED.exec(pathname)
  if (post) {
    const url = `${origin}/p/${post[1]}/${post[2]}/embed`
    const answer = await askOembed(`${origin}/api/oembed?url=${encodeURIComponent(`${origin}/p/${post[1]}/${post[2]}`)}`, read)
    // The answer's own HTML must name the player, so that another program's oEmbed isn't taken for Pixelfed's.
    if (typeof answer?.html !== 'string' || !answer.html.includes(`/p/${post[1]}/${post[2]}/embed`)) return null
    const width = size(answer.width)
    const height = size(answer.height)
    return { site: 'pixelfed', url, ...(width && height ? { width, height } : {}) }
  }
  const video = LOOPS.exec(pathname)
  if (!video) return null
  const url = `${origin}/embed/${video[1]}`
  try {
    const { response, finalUrl } = await read(url, { timeoutMs: TIMEOUT_MS, signal: AbortSignal.timeout(TIMEOUT_MS), headers: { Accept: 'text/html' } })
    const framed = response.ok && finalUrl === url && /frame-ancestors \*/.test(response.headers.get('content-security-policy') ?? '')
    if (!framed) {
      await response.body?.cancel().catch(() => undefined)
      return null
    }
    // A video that can't be shown answers too, with a page that doesn't name it.
    return (await readTextCapped(response, MAX_BYTES))?.includes(video[1]!) ? { site: 'loops', url } : null
  } catch {
    return null
  }
}
