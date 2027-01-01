import { sanitizeHttpUrl as sharedSanitizeHttpUrl } from '../utils/urlGuards'
import { secureFetch } from '../utils/secureFetch'
import { tagsIn, without } from '../utils/htmlTags'
import { readPageFacts, type PageFacts } from './pageKind'
import { MAX_PAGE_AUTHORS, PAGE_AUTHOR_SOURCES, verifyPageAuthors, type PageAuthor, type PageAuthorClaims } from './pageAuthors'
import { fediversePlayer, type FediversePlayer } from './fediversePlayers'
import { askOembed, oembedOf } from './oembed'
import { parseAtRecordUri } from './atprotoRecords'
import { documentCover } from './AtprotoMedia'
import { pagePicture } from './pagePicture'
import { DOCUMENT, PUBLICATION } from './standardSite'
import { onBlockedServer } from './serverBlocks'

const PREVIEW_CACHE_TTL_MS = 15 * 60 * 1000
const MAX_CACHED = 2_000
const MAX_HTML_BYTES = 512_000
/** YouTube writes its tags after some 900 KB of script (measured on channel and playlist pages, 2026-12-27). */
const MAX_YOUTUBE_BYTES = 1_500_000
const NETWORK_TIMEOUT_MS = 4500
/** For a page's whole answer, its body included. */
const PAGE_TIMEOUT_MS = 9000
/** For the cover of a page that has no picture itself. */
const COVER_WAIT_MS = 2500
/** For whether a video has a larger still; without an answer the named one stands. */
const STILL_TIMEOUT_MS = 2000
/** How long a preview waits for its page's authors to be confirmed; later ones are there for the next reader. */
const AUTHORS_WAIT_MS = 4000
/** The same for a page that says nothing about its author, where one is only found now and then. */
const UNCLAIMED_WAIT_MS = 1000

/**
 * Re-export the shared sanitizer under the legacy name so existing
 * tests/imports keep working. The synchronous guard semantics are identical.
 */
export function sanitizeHttpUrl(raw: string): string {
  return sharedSanitizeHttpUrl(raw)
}

export interface LinkPreviewResult {
  url: string
  title: string
  description?: string
  image?: string
  domain: string
  authorName?: string
  authorUrl?: string
  /** The accounts that made the page, each confirmed from both sides. */
  authors?: PageAuthor[]
  /** What plays the page inside a post, for fediverse programs whose address doesn't say it. */
  player?: FediversePlayer
  /** What the page is, for lists that mix kinds. GET /link-preview doesn't give it. */
  facts?: PageFacts
}

type CacheEntry = {
  value: LinkPreviewResult
  expiresAt: number
}

const cache = new Map<string, CacheEntry>()

function keep(url: string, value: LinkPreviewResult): LinkPreviewResult {
  cache.delete(url)
  if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value as string)
  cache.set(url, { value, expiresAt: Date.now() + PREVIEW_CACHE_TTL_MS })
  return value
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function codePoint(code: number): string {
  return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : ''
}

function decodeEntities(value: string): string {
  return value
    .replace(/&#(\d{1,7});/g, (_, code: string) => codePoint(Number(code)))
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, code: string) => codePoint(parseInt(code, 16)))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&amp;/gi, '&')
}

function sanitizeText(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const normalized = normalizeWhitespace(decodeEntities(value))
  return normalized.length > 0 ? normalized : null
}

/** The attributes of a tag; a value ends at the kind of quote it began with, so "Don't" stays whole. A name is tried only from
 * its beginning, or a very long one takes seconds. */
export function attributesOf(tag: string): Map<string, string> {
  const found = new Map<string, string>()
  for (const match of tag.matchAll(/(?<![a-z:-])([a-z:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi)) {
    const name = match[1].toLowerCase()
    if (!found.has(name)) found.set(name, match[2] ?? match[3] ?? match[4] ?? '')
  }
  return found
}

/** What the page's <meta> tags say, by property or name: sites use either for both Open Graph and Twitter's. */
export function readMetaTags(html: string): Map<string, string> {
  const found = new Map<string, string>()
  for (const tag of tagsIn(html, /<meta\s/gi)) {
    const attributes = attributesOf(tag)
    const key = (attributes.get('property') ?? attributes.get('name'))?.toLowerCase()
    const content = sanitizeText(attributes.get('content'))
    if (key && content && !found.has(key)) found.set(key, content)
  }
  return found
}

/** Blog software whose pages answer with their ActivityPub object at the same address, though not all say so in the page. */
const ANSWERS_AS_OBJECT = /^(?:writefreely|write\.as|plume|ghost)\b/i

/** The accounts the page's own markup names as its authors, and where else to look. Nothing here is confirmed yet. */
export function readPageAuthorClaims(html: string, pageUrl: string): PageAuthorClaims {
  const creators: string[] = []
  let document: string | null = null
  let publication: string | null = null
  let object: string | null = null
  let generator: string | null = null
  // Markup in a comment isn't the page's.
  for (const tag of tagsIn(without(html, /<!--/g, () => '-->'), /<(?:meta|link)\s/gi)) {
    const attributes = attributesOf(tag)
    if (/^<link/i.test(tag)) {
      const rels = attributes.get('rel')?.toLowerCase().split(/\s+/) ?? []
      const href = sanitizeText(attributes.get('href'))
      if (rels.includes(DOCUMENT)) document ??= href
      if (rels.includes(PUBLICATION)) publication ??= href
      if (rels.includes('alternate') && /^application\/(?:activity\+json|ld\+json\s*;.*activitystreams)/i.test(sanitizeText(attributes.get('type')) ?? '')) {
        object ??= resolveRelativeUrl(href, pageUrl)
      }
      continue
    }
    if (attributes.get('name')?.toLowerCase() === 'generator') generator ??= sanitizeText(attributes.get('content'))
    if ((attributes.get('name') ?? attributes.get('property'))?.toLowerCase() !== 'fediverse:creator') continue
    const handle = sanitizeText(attributes.get('content'))?.replace(/^@/, '').toLowerCase()
    if (handle && creators.length < MAX_PAGE_AUTHORS && !creators.includes(handle)) creators.push(handle)
  }
  if (!object && generator && ANSWERS_AS_OBJECT.test(generator)) object = pageUrl
  return { creators, document, publication, object }
}

function readTitle(html: string): string | null {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  return sanitizeText(match?.[1])
}

const letters = (value: string) => value.toLowerCase().replace(/\+/g, 'plus').replace(/[^\p{L}\p{N}]/gu, '')

/** A title without the site's own name at its end ("… | Netflix Official Site"): the card names the site already. */
export function withoutSiteName(title: string, url: string, siteName?: string): string {
  const cut = title.lastIndexOf(' | ')
  if (cut < 1) return title
  const end = letters(title.slice(cut + 3).replace(/\s+official\s+(?:web)?site$/i, ''))
  const host = letters(inferDomain(url).split('.').at(-2) ?? '')
  const names = [host, letters(siteName ?? '')].filter(name => name.length > 2)
  return names.includes(end) ? title.slice(0, cut).trim() : title
}

function resolveRelativeUrl(candidate: string | null, base: string): string | null {
  if (!candidate) return null
  try {
    const resolved = new URL(candidate, base)
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return null
    return resolved.toString()
  } catch {
    return null
  }
}

function inferDomain(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return url
  }
}

function fallbackPreview(url: string): LinkPreviewResult {
  return {
    url,
    title: inferDomain(url),
    domain: inferDomain(url),
  }
}

async function readCappedTextBody(response: Response, maxBytes: number): Promise<string> {
  const body = response.body
  if (!body) return ''

  const reader = body.getReader()
  const decoder = new TextDecoder()
  let bytesRead = 0
  let text = ''

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done || !value) break

      if (bytesRead >= maxBytes) {
        break
      }

      const remaining = maxBytes - bytesRead
      const chunk = value.byteLength > remaining ? value.subarray(0, remaining) : value
      text += decoder.decode(chunk, { stream: true })
      bytesRead += chunk.byteLength

      if (chunk.byteLength < value.byteLength) {
        break
      }
    }
  } finally {
    try { await reader.cancel() } catch { /* ignore */ }
  }

  text += decoder.decode()
  return text
}

/** The post's own words in the HTML that X gives for it: its first paragraph. */
function quotedText(html: string): string | null {
  const paragraph = /<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(html)?.[1]
  return sanitizeText(paragraph?.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]*>/g, ''))
}

/**
 * YouTube names a 480 pixel wide still with black bars. Most videos have one of 1280 pixels without them, and many of the
 * others one of 640; which ones only asking tells. Exported for tests.
 */
export async function bestYouTubeStill(named: string, exists = stillExists): Promise<string> {
  if (!/^https:\/\/i\d?\.ytimg\.com\/vi\/[\w-]+\/hqdefault\.jpg$/.test(named)) return named
  const larger = ['maxresdefault', 'sddefault'].map(name => named.replace(/hqdefault(?=\.jpg$)/, name))
  const found = await Promise.all(larger.map(exists))
  return larger.find((_, index) => found[index]) ?? named
}

async function stillExists(url: string): Promise<boolean> {
  try {
    const { response } = await secureFetch(url, { method: 'HEAD', timeoutMs: STILL_TIMEOUT_MS, skipSafeBrowsing: true })
    await response.body?.cancel().catch(() => undefined)
    return response.ok
  } catch {
    return false
  }
}

/** What a site's oEmbed answer says, as a preview; null when it says too little. */
export function previewOfOembed(url: string, found: Record<string, unknown>, kind?: 'video'): LinkPreviewResult | null {
  const said = (key: string) => sanitizeText(typeof found[key] === 'string' ? found[key] : null)
  const { hostname, pathname } = new URL(url)
  // TikTok leaves out both for some videos; the address always has the account.
  const authorName = said('author_name') ?? (/(?:^|\.)tiktok\.com$/.test(hostname) ? /^\/(@[\w.]+)\//.exec(pathname)?.[1] : undefined)
  const provider = said('provider_name')
  const quoted = provider === 'X' || provider === 'Twitter' ? quotedText(typeof found.html === 'string' ? found.html : '') : null
  const title = said('title') ?? (authorName && provider ? `${authorName} on ${provider}` : null)
  if (!title) return null
  const image = resolveRelativeUrl(said('thumbnail_url'), url)
  const authorUrl = resolveRelativeUrl(said('author_url'), url)
  const description = quoted ?? (provider === 'reddit' ? /reddit\.com(\/r\/\w+)\//.exec(url)?.[1]?.slice(1) : null)
  return {
    url,
    title,
    domain: hostname,
    ...(kind ? { facts: { kind } } : {}),
    ...(description ? { description } : {}),
    ...(image ? { image } : {}),
    ...(authorName ? { authorName } : {}),
    ...(authorUrl ? { authorUrl } : {}),
  }
}

/** The preview of a page whose site is better asked than read; null for any other page, and without an answer. */
async function askedPreview(url: string): Promise<LinkPreviewResult | null> {
  const site = oembedOf(url)
  const answer = site && await askOembed(site.ask)
  const preview = answer ? previewOfOembed(url, answer, site.kind) : null
  return preview?.image ? { ...preview, image: await bestYouTubeStill(preview.image) } : preview
}

/** The cover of the Standard.site article a page says it is. */
async function coverOf(document: string | null): Promise<string | null> {
  const ref = document?.startsWith('at://') ? parseAtRecordUri(document) : null
  if (ref?.collection !== DOCUMENT) return null
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), COVER_WAIT_MS) })
  try {
    return documentCover(ref.did, await Promise.race([PAGE_AUTHOR_SOURCES.record(ref.did, DOCUMENT, ref.rkey).catch(() => null), late]))
  } finally {
    clearTimeout(timer)
  }
}

/** The preview with its page's confirmed authors, or as it is when that takes too long. */
async function withAuthors(url: string, preview: LinkPreviewResult, claims: PageAuthorClaims): Promise<LinkPreviewResult> {
  const claimed = claims.creators.length || claims.document || claims.publication || claims.object
  const confirmed = verifyPageAuthors(claims, preview.url)
    .then(authors => keep(url, authors.length ? { ...preview, authors } : preview))
    .catch(() => keep(url, preview))
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<LinkPreviewResult>(resolve => { timer = setTimeout(() => resolve(preview), claimed ? AUTHORS_WAIT_MS : UNCLAIMED_WAIT_MS) })
  try {
    return await Promise.race([confirmed, late])
  } finally {
    clearTimeout(timer)
  }
}

const reading = new Map<string, Promise<LinkPreviewResult>>()

/** A page of a server this provider blocks isn't read, nor shown from before the block. */
function notOnBlockedServer(url: string) {
  if (onBlockedServer(url)) throw new Error('This URL is on a server that is blocked here')
}

export async function fetchLinkPreview(inputUrl: string, read = readPreview): Promise<LinkPreviewResult> {
  const url = sanitizeHttpUrl(inputUrl)
  notOnBlockedServer(url)
  const preview = await previewOf(url, read)
  // A short address says only in its preview whose page it is, also in one read before the block.
  notOnBlockedServer(preview.url)
  return preview
}

async function previewOf(url: string, read: typeof readPreview): Promise<LinkPreviewResult> {
  const cached = cache.get(url)
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value
  }
  // Many readers open the same post at once: the page and its authors are looked up once for all of them.
  const already = reading.get(url)
  if (already) return already
  const request = read(url).finally(() => { reading.delete(url) })
  reading.set(url, request)
  return request
}

async function readPreview(url: string): Promise<LinkPreviewResult> {
  const asked = await askedPreview(url)
  if (asked) return keep(url, asked)

  // `secureFetch` runs sanitize → DNS-public-resolution → Safe Browsing on
  // the initial URL and on every redirect hop, so we don't repeat those
  // checks here.
  const { response, finalUrl } = await secureFetch(url, {
    method: 'GET',
    timeoutMs: NETWORK_TIMEOUT_MS,
    signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
    headers: {
      Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
      'User-Agent': 'MemoryLinkPreviewBot/1.0 (+https://memory.local)'
    },
  })

  try {
    // A short address (vm.tiktok.com, redd.it) only now says whose page it is.
    const led = finalUrl === url ? null : await askedPreview(finalUrl)
    if (led) return keep(url, led)

    if (!response.ok) {
      throw new Error(`upstream returned status ${response.status}`)
    }

    const contentType = response.headers.get('content-type') || ''
    if (!contentType.toLowerCase().includes('text/html')) {
      return keep(url, fallbackPreview(finalUrl))
    }

    const html = await readCappedTextBody(response, /(?:^|\.)youtube\.com$/.test(inferDomain(finalUrl)) ? MAX_YOUTUBE_BYTES : MAX_HTML_BYTES)
    const playing = fediversePlayer(finalUrl)

    const meta = readMetaTags(html)
    const title = withoutSiteName(meta.get('og:title') || meta.get('twitter:title') || readTitle(html) || inferDomain(finalUrl), finalUrl, meta.get('og:site_name'))
    const description = meta.get('og:description') || meta.get('twitter:description') || meta.get('description')
    const claims = readPageAuthorClaims(html, finalUrl)
    const found = resolveRelativeUrl(sanitizeText(pagePicture(html, meta, attributesOf)), finalUrl)
    // A picture without encryption can't be shown; most servers have the same one with it.
    const image = found?.replace(/^http:/, 'https:') ?? await coverOf(claims.document)
    // Many sites put a profile address here, which is not a name.
    const authorName = [meta.get('article:author'), meta.get('author')].find(name => name && !/^https?:/i.test(name))
    const authorUrl = resolveRelativeUrl(meta.get('article:author:url') ?? null, finalUrl)

    const preview: LinkPreviewResult = {
      url: finalUrl,
      title,
      ...(description ? { description } : {}),
      ...(image ? { image } : {}),
      domain: inferDomain(finalUrl),
      ...(authorName ? { authorName } : {}),
      ...(authorUrl ? { authorUrl } : {}),
      facts: readPageFacts(html, finalUrl, meta),
    }

    const player = await playing
    return await withAuthors(url, player ? { ...preview, player } : preview, claims)
  } finally {
    // Drain any remaining body so the connection is released.
    try { await response.body?.cancel() } catch { /* ignore */ }
  }
}
