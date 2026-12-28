/**
 * What a web page is: a podcast, a video, an article, or none of these. Read from what the page says about itself
 * (Open Graph, schema.org JSON-LD), and from its address for the podcast apps whose pages don't say it.
 */
import { tagsIn } from '../utils/htmlTags'
import { isPublicHttpUrl } from '../utils/urlGuards'

export type PageKind = 'podcast' | 'video' | 'article'

export interface PageFacts {
  kind?: PageKind
  /** The show an episode belongs to. */
  show?: string
  /** An episode's sound file, when the page gives one. */
  audio?: string
  /** How long an episode or a video is. */
  durationSeconds?: number
  /** The page's language, as a code such as "en". */
  language?: string
  /** The page says it is for adults only. */
  adult?: boolean
  /** What a video's page says the video is about. */
  keywords?: string[]
}

/** Podcast hosts and players: the host or any name under it, and which of its paths are podcasts when not all are. */
const PODCAST_SITES: ReadonlyArray<readonly [host: string, path?: RegExp]> = [
  ['podcasts.apple.com'],
  ['open.spotify.com', /^\/(?:intl-[a-z-]+\/)?(?:episode|show)\//i],
  ['pca.st'],
  ['play.pocketcasts.com', /^\/(?:podcasts?|episode)\//i],
  ['pocketcasts.com', /^\/podcasts?\//i],
  ['overcast.fm', /^\/(?:\+|itunes|p\d)/i],
  ['castbox.fm', /^\/(?:episode|channel|vb|va)\//i],
  ['podcastaddict.com', /^\/(?:podcast|episode|[^/]+\/(?:podcast|episode))/i],
  ['podverse.fm', /^\/(?:podcast|episode|clip)\//i],
  ['fountain.fm', /^\/(?:episode|show)\//i],
  ['podcastindex.org', /^\/podcast\//i],
  ['goodpods.com', /^\/podcasts\//i],
  ['player.fm', /^\/series\//i],
  ['iheart.com', /^\/podcast\//i],
  ['buzzsprout.com', /^\/\d+/],
  ['podbean.com', /^\/(?:e|ew|media)\//i],
  ['transistor.fm', /^\/(?:s|e)\//i],
  ['simplecast.com', /^\/episodes\//i],
  ['libsyn.com', /^\/.+/],
  ['spreaker.com', /^\/(?:episode|podcast|show)\//i],
  ['shows.acast.com'],
  ['rss.com', /^\/podcasts\//i],
]
const VIDEO_SITES: ReadonlyArray<readonly [host: string, path?: RegExp]> = [
  ['youtube.com', /^\/(?:watch|shorts\/|live\/)/i],
  ['youtu.be', /^\/[\w-]{6,}/],
  ['vimeo.com', /^\/(?:\d+|channels\/[^/]+\/\d+)/i],
]

function listed(sites: typeof PODCAST_SITES, url: string): boolean {
  if (!URL.canParse(url)) return false
  const { hostname, pathname } = new URL(url)
  return sites.some(([host, path]) => (hostname === host || hostname.endsWith(`.${host}`)) && (!path || path.test(pathname)))
}

/** What the address alone says. */
export function kindOfAddress(url: string): PageKind | undefined {
  return listed(PODCAST_SITES, url) ? 'podcast' : listed(VIDEO_SITES, url) ? 'video' : undefined
}

/** Finds podcast addresses in Postgres (~*), before kindOfAddress says for sure. */
export const PODCAST_HOSTS_PATTERN = `https?://([a-z0-9-]+\\.)*(${PODCAST_SITES.map(([host]) => host.replaceAll('.', '\\.')).join('|')})/`

type Node = Record<string, unknown>
export const isNode = (value: unknown): value is Node => value !== null && typeof value === 'object' && !Array.isArray(value)
const nodes = (value: unknown): Node[] => (Array.isArray(value) ? value : [value]).filter(isNode)
export const typesOf = (node: Node): string[] => (Array.isArray(node['@type']) ? node['@type'] : [node['@type']]).filter((type): type is string => typeof type === 'string')

/** The things a page's JSON-LD is about: not those inside them, such as an article's own video. */
export function pageNodes(html: string): Node[] {
  const found: Node[] = []
  const lower = html.toLowerCase()
  let read = 0
  for (const { 0: tag, index } of html.matchAll(/<script\b[^>]{0,500}>/gi)) {
    // What a script holds is not markup, whatever it looks like.
    if (index < read || !/\btype\s*=\s*["']?application\/ld\+json/i.test(tag)) continue
    const start = index + tag.length
    const end = lower.indexOf('</script', start)
    // Never closed, and so are the ones after it.
    if (end < 0) break
    read = end
    const json = html.slice(start, end)
    try {
      for (const node of nodes(JSON.parse(json!))) found.push(node, ...nodes(node['@graph']))
    } catch {
      // Not JSON: the page's other markup still counts.
    }
    if (found.length > 50) break
  }
  return found
}

/** Seconds of an ISO 8601 duration such as PT1H2M3S; undefined for nothing sensible. */
export function secondsOf(duration: unknown): number | undefined {
  const match = typeof duration === 'string' ? /^P(?:(\d{1,3})D)?(?:T(?:(\d{1,5})H)?(?:(\d{1,6})M)?(?:(\d{1,8})(?:\.\d+)?S)?)?$/i.exec(duration.trim()) : null
  if (!match) return undefined
  const [days, hours, minutes, seconds] = match.slice(1).map(part => Number(part ?? 0)) as [number, number, number, number]
  const total = ((days * 24 + hours) * 60 + minutes) * 60 + seconds
  return total > 0 && total < 7 * 86_400 ? total : undefined
}

const words = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.replace(/\s+/g, ' ').trim().slice(0, 200) : undefined)
const soundFile = (value: unknown): string | undefined =>
  (typeof value === 'string' && value.length <= 2048 && value.startsWith('https://') && isPublicHttpUrl(value) ? value : undefined)

export const ARTICLE = /^(?:\w*Article|BlogPosting|\w+NewsArticle|Report)$/

/** What a page's JSON-LD may say beside its video without being about something else, such as a product. */
const AROUND_VIDEO = /^(?:VideoObject|\w*WebPage|WebSite|BreadcrumbList|\w*Organization|Person|ImageObject)$/

const MAX_KEYWORDS = 30
/** Lists of keywords, each an array or words with commas between. */
const keywordsOf = (...lists: unknown[]): string[] => [...new Set(lists
  .flatMap(list => (Array.isArray(list) ? list : typeof list === 'string' ? list.slice(0, 2_000).split(',') : []))
  .flatMap(word => words(word) ?? []))].slice(0, MAX_KEYWORDS)

/** `meta` is the page's <meta> tags by name. */
export function readPageFacts(html: string, url: string, meta: ReadonlyMap<string, string>): PageFacts {
  const about = pageNodes(html)
  const ofType = (test: (type: string) => boolean) => about.find(node => typesOf(node).some(test))
  const episode = ofType(type => type === 'PodcastEpisode')
  const video = ofType(type => type === 'VideoObject')
  const type = meta.get('og:type')?.toLowerCase() ?? ''
  const streamed = meta.get('twitter:player:stream:content_type')?.toLowerCase().startsWith('audio/') ? meta.get('twitter:player:stream') : undefined
  const audio = soundFile(nodes(episode?.associatedMedia).concat(nodes(episode?.audio)).map(media => media.contentUrl).find(soundFile))
    ?? soundFile(meta.get('og:audio:secure_url')) ?? soundFile(meta.get('og:audio')) ?? soundFile(meta.get('og:audio:url')) ?? soundFile(streamed)
  // A page with a sound file and a feed is an episode; a sound file alone may be a song.
  const hasFeed = [...tagsIn(html, /<link\s/gi)].some(tag => /application\/rss\+xml/i.test(tag))

  const kind: PageKind | undefined = episode || ofType(name => name === 'PodcastSeries') ? 'podcast'
    : kindOfAddress(url)
      ?? (audio && hasFeed && !type.startsWith('music') ? 'podcast'
        : type.startsWith('video') ? 'video'
          : type === 'article' || ofType(name => ARTICLE.test(name)) ? 'article'
            : video && new URL(url).pathname !== '/' && about.every(node => typesOf(node).every(name => AROUND_VIDEO.test(name))) ? 'video' : undefined)
  const show = kind === 'podcast' ? words(nodes(episode?.partOfSeries)[0]?.name) : undefined
  const durationSeconds = kind === 'podcast' ? secondsOf(episode?.duration) ?? secondsOf(episode?.timeRequired) : kind === 'video' ? secondsOf(video?.duration) : undefined
  const language = /<html\b[^>]{0,2000}\blang\s*=\s*["']?([a-z]{2,3})\b/i.exec(html)?.[1]?.toLowerCase()
  const rating = meta.get('rating')?.toLowerCase()
  const keywords = kind === 'video' ? keywordsOf(video?.keywords, meta.get('keywords'), meta.get('og:video:tag')) : []
  return {
    ...(kind ? { kind } : {}),
    ...(show ? { show } : {}),
    ...(kind === 'podcast' && audio ? { audio } : {}),
    ...(durationSeconds ? { durationSeconds } : {}),
    ...(language ? { language } : {}),
    // "RTA-5042-1996-1400-1577-RTA" is the label adult sites agreed on (rtalabel.org).
    ...(rating === 'adult' || rating === 'mature' || rating?.startsWith('rta-5042') ? { adult: true } : {}),
    ...(keywords.length ? { keywords } : {}),
  }
}
