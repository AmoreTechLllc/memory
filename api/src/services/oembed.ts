/**
 * What a site answers about one of its pages through oEmbed (oembed.com). Used for the sites whose own page says
 * nothing, or little, to a server that isn't a browser.
 */
import { readJsonBodyCapped } from '../utils/readJsonBodyCapped'
import { secureFetch } from '../utils/secureFetch'

const TIMEOUT_MS = 4500
const MAX_BYTES = 64_000

type Site = { endpoint: string, kind?: 'video', hosts: readonly string[], path?: RegExp }

/** Checked with real pages on 2026-12-27: these pages lack a title for us, refuse us, or say it past what we read. */
const SITES: readonly Site[] = [
  { endpoint: 'https://www.youtube.com/oembed?format=json&url=', kind: 'video', hosts: ['youtube.com', 'youtu.be', 'youtube-nocookie.com'] },
  { endpoint: 'https://www.tiktok.com/oembed?url=', kind: 'video', hosts: ['tiktok.com'], path: /^\/@[^/]+\/video\/\d+/ },
  { endpoint: 'https://www.tiktok.com/oembed?url=', hosts: ['tiktok.com'], path: /^\/@[^/]+\/photo\/\d+/ },
  { endpoint: 'https://www.dailymotion.com/services/oembed?format=json&url=', kind: 'video', hosts: ['dailymotion.com', 'dai.ly'] },
  { endpoint: 'https://www.reddit.com/oembed?url=', hosts: ['reddit.com'], path: /\/comments\// },
  { endpoint: 'https://publish.twitter.com/oembed?omit_script=1&dnt=1&url=', hosts: ['x.com', 'twitter.com'], path: /^\/[^/]+\/status\/\d+/ },
]

/** Where to ask about this page, or null for a page that speaks for itself. */
export function oembedOf(url: string): { ask: string, kind?: 'video' } | null {
  const { hostname, pathname } = new URL(url)
  const site = SITES.find(({ hosts, path }) => hosts.some(host => hostname === host || hostname.endsWith(`.${host}`)) && (!path || path.test(pathname)))
  return site ? { ask: site.endpoint + encodeURIComponent(url), ...(site.kind ? { kind: site.kind } : {}) } : null
}

/** A site's answer, or null when it has none. */
export async function askOembed(ask: string, read = secureFetch): Promise<Record<string, unknown> | null> {
  try {
    const { response } = await read(ask, {
      timeoutMs: TIMEOUT_MS,
      signal: AbortSignal.timeout(TIMEOUT_MS * 2),
      headers: { Accept: 'application/json' },
    })
    if (response.ok) return await readJsonBodyCapped(response, MAX_BYTES)
    await response.body?.cancel().catch(() => undefined)
    return null
  } catch {
    return null
  }
}
