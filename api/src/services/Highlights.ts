/**
 * What the carousel at the top of Home shows: videos, links and podcasts from the posts Memory has, mixed.
 *
 * One pool is made for everyone, every few minutes: recent public posts that carry a video or lead to a web page,
 * put together by what they share, with what each page says about itself. From it each reader gets their own choice:
 * what people they follow shared counts for more, and every entry comes with a post they may see. One whose posts are
 * all hidden for the reader (blocks, mutes, filters, labels) isn't there. Videos about what the reader is interested in,
 * and those that people they follow reposted, count for more too.
 *
 * Podcast episodes come from podcast platforms on both networks too (Podcasts.ts). Those need no post.
 */
import { sql } from 'drizzle-orm'
import { db } from '../db/client'
import { isPublicHttpUrl } from '../utils/urlGuards'
import { atprotoCaptionLanguages, atprotoFeedMedia, atprotoLinkCard, documentCover, fullSize, GIF_HOSTS } from './AtprotoMedia'
import { combinedCounts, readPostReadings } from './bothNetworks'
import { originalsOfCopies, textArray } from './bridgedCopies'
import { popularPosts } from './Explore'
import { fetchLinkPreview, type LinkPreviewResult } from './LinkPreviewService'
import type { PageAuthor } from './pageAuthors'
import type { RemoteAttachment } from './remotePostMedia'
import { platformEpisodes, type PlatformEpisode } from './Podcasts'
import { kindOfAddress, PODCAST_HOSTS_PATTERN, type PageKind } from './pageKind'
import { NO_TOPICS, allSignals, signalsOf, topicOf, type Signals, type Topics } from './readerTopics'
import { languageTag } from './captions'
import { serverStanding, withoutBlockedReposters } from './serverBlocks'
import { plainText } from '../utils/plainText'
import { normalizeRepostRecord, type RepostRecordInput } from '../utils/repostGroups'

export const MAX_HIGHLIGHTS = 20
export type HighlightKind = 'video' | 'link' | 'podcast'

const HOUR_MS = 3_600_000
const DAYS = 3
/** Podcast episodes come out weekly and are shared less than news, so they are looked for further back. */
const PODCAST_DAYS = 7
const MAX_ROWS = 4_000
const FRESH_MS = 5 * 60_000
/** An older pool isn't shown while a new one is made: its readers wait for the new one. Posts gone since are left out either way. */
const STALE_MS = 12 * 60 * 60_000
/** How long the making of a pool waits for its pages. The rest are there for the next one. */
const PAGES_WAIT_MS = 4_000
const PAGE_KEPT_MS = 6 * HOUR_MS
/** How often a page is read until its authors are known, and how long confirming them may take. */
const AUTHOR_TRIES = 3
const AUTHOR_RETRY_MS = 60_000
const PAGES_KEPT = 1_000
const PAGES_AT_ONCE = 6
/** Pages read ahead for a pool, of each kind the addresses tell. */
const PAGES_AHEAD: Record<HighlightKind, number> = { link: 24, podcast: 12, video: 10 }
/** Entries tried for a reader, for some may be hidden for them, and posts tried for each. */
const TRIED: Record<HighlightKind, number> = { link: 14, podcast: 8, video: 14 }
const POSTS_TRIED = 3
/** With fewer entries than this, ones that nobody reacted to yet, or in a language the reader didn't ask for, fill up. */
const FEWEST = 5

/** A post as the pool needs it. */
export interface SharedPost {
  uri: string
  author: string
  at: number
  /** Likes, reposts and replies, as far as Memory knows. */
  reactions: number
  /** The post's own video. A fediverse one has its still only once our media pipeline has fetched it. */
  video?: { poster: string | null, captions?: string[] }
  /** What the post says, its video's description included, and its hashtags: for a video, to tell what it is about. */
  text?: string
  hashtags?: string[]
  /** The language its author declared, such as "en". */
  language?: string
  /** The page it leads to, with what the post itself says about it. */
  link?: { url: string, title?: string, description?: string, image?: string, article?: true }
}

export interface Entry {
  key: string
  kind: HighlightKind
  /** The page; null for a post's own video. */
  url: string | null
  title: string | null
  description: string | null
  image: string | null
  posts: SharedPost[]
  /** A post here is the article itself (Standard.site, or a blog on the fediverse), whatever its page says it is. */
  article?: true
  /** Who reposted its posts, as far as Memory knows, for the videos that count for most. */
  reposters?: Map<string, string[]>
  /** The same episode on a podcast platform, and its place among those (0 is the best). */
  episode?: PlatformEpisode & { place: number }
}

export interface Highlight<Item> {
  kind: HighlightKind
  url: string | null
  title: string | null
  description: string | null
  image: string
  /** The site's name for people: its host without www. */
  site: string | null
  article: boolean
  /** Who made the page: the accounts that confirm it, else the name the page gives. Whoever shares it is in `item`. */
  authors: PageAuthor[]
  authorName: string | null
  show: string | null
  audio: string | null
  durationSeconds: number | null
  /** Different people who shared it, of those Memory knows. */
  people: number
  /** Someone the reader follows posted it. */
  followed: boolean
  /** Accounts the reader follows that reposted the post in `item`, newest first. The post itself is always its author's own. */
  repostedBy: string[]
  /** The hashtag of the reader's (followed, featured or of an interest) that a video is about, without the #. */
  topic: string | null
  /** The languages a video has captions in, as far as its post tells; null when that isn't known (a video on another site). */
  captions: string[] | null
  /** Where it was found, for an episode from a podcast platform. */
  source: { platform: PlatformEpisode['platform'], publishedAt: string, account: PlatformEpisode['account'] } | null
  /** The post it is shown with, as in GET /at/feed; null for an episode from a podcast platform that no post shares. */
  item: Item | null
}

// --- Links -----------------------------------------------------------------------------------------------------

const TRACKING = /^(?:utm_\w+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|igshid|igsh|si|smid|cmpid|ref_src|ref_url)$/i
/** Profiles, posts and hashtags on a social network: what they lead to isn't a page to read. */
const SOCIAL_PATH = /^\/(?:@[^/]+(?:\/\d+)?|users\/[^/]+(?:\/statuses\/.*)?|tags?\/[^/]+|hashtag\/[^/]+|explore\/tags\/.*|notes\/[a-z0-9]+|objects\/.*|notice\/.*|profile\/[^/]+(?:\/post\/.*)?)\/?$/i
/** Sites that use such addresses for what people make there. */
const NOT_SOCIAL = /(?:^|\.)(?:youtube\.com|medium\.com|tiktok\.com|substack\.com|podlibre\.org)$/i

/** The address without what only says who sent the reader; null for what the carousel doesn't show. */
export function sharedPage(raw: unknown): string | null {
  if (!isPublicHttpUrl(raw) || raw.length > 2048) return null
  const url = new URL(raw)
  if (url.username || url.password || GIF_HOSTS.test(url.hostname)) return null
  if (SOCIAL_PATH.test(url.pathname) && !NOT_SOCIAL.test(url.hostname)) return null
  for (const name of [...url.searchParams.keys()]) if (TRACKING.test(name)) url.searchParams.delete(name)
  url.hash = ''
  return url.href
}

/** The same page for everyone who shared it, however they wrote its address. */
export function pageKey(address: string): string {
  const url = new URL(address)
  const host = url.hostname.replace(/^(?:www|m|amp)\./, '')
  const video = host === 'youtu.be' ? url.pathname.slice(1) : host === 'youtube.com' ? url.searchParams.get('v') ?? /^\/(?:shorts|live)\/([\w-]+)/.exec(url.pathname)?.[1] : null
  if (video) return `youtube:${video}`
  url.searchParams.sort()
  return `${host}${url.pathname.replace(/\/+$/, '')}${url.search}`
}

const unescape = (value: string) => value.replace(/&amp;/g, '&').replace(/&#0?38;/g, '&')

/** The first web page a fediverse post's HTML leads to, past its mentions and hashtags. Exported for tests. */
export function firstPageIn(html: string): string | null {
  for (const [tag] of html.slice(0, 20_000).matchAll(/<a\s[^>]*>/gi)) {
    if (/\bclass\s*=\s*["'][^"']*\b(?:mention|hashtag)\b/i.test(tag) || /\brel\s*=\s*["'][^"']*\btag\b/i.test(tag)) continue
    const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag)
    const page = sharedPage(unescape(href?.[1] ?? href?.[2] ?? ''))
    if (page) return page
  }
  return html.includes('<') ? null : sharedPage(/https?:\/\/[^\s<>"')\]]+/.exec(html)?.[0]?.replace(/[.,;:!?]+$/, ''))
}

// --- The pool --------------------------------------------------------------------------------------------------

type Row = Record<string, unknown>
const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '')
const time = (value: unknown) => new Date(value as string).getTime()

/** The shorter side of a video, in pixels, that looks good on a phone's whole width. */
const SMALLEST_SIDE = 360
/** A video too small to be sharp here. Bluesky's apps may give only a shape (16 by 9), which says nothing of its size. */
const isSmall = ({ width, height }: { width?: number | null, height?: number | null }) => {
  const side = Math.min(width || Infinity, height || Infinity)
  return side >= 100 && side < SMALLEST_SIDE
}

/** Recent public posts that nobody marked sensitive or put behind a warning, with a video or a link. Exported for tests. */
export async function sharedPosts(): Promise<SharedPost[]> {
  // The candidates are found by when they came in, which is indexed, and only for those are the reactions counted.
  const since = sql.raw(`now() - interval '${PODCAST_DAYS} days'`)
  const recent = sql.raw(`now() - interval '${DAYS} days'`)
  const embed = (path: string) => sql.raw(`(embeds ${path} IN ('app.bsky.embed.external', 'app.bsky.embed.video'))`)
  const [bluesky, fediverse, own] = await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL statement_timeout = '10s'`)
    return [
      await tx.execute(sql`
        WITH found AS MATERIALIZED (
          SELECT at_uri, author_did, embeds, content, hashtags, language, canonical_url, title, summary, post_type, created_at,
            COALESCE(origin_like_count, 0) + COALESCE(origin_repost_count, 0) + COALESCE(origin_reply_count, 0) AS stated FROM at_posts
          WHERE ingested_at > ${since} AND created_at > ${since} AND is_public AND reply_parent_uri IS NULL
            AND NOT sensitive AND content_warning IS NULL AND cardinality(self_labels) = 0
            AND (${embed(`->> '$type'`)} OR ${embed(`#>> '{media,$type}'`)} OR (post_type = 'article' AND canonical_url IS NOT NULL)
              OR (jsonb_typeof(embeds) = 'array' AND embeds::text LIKE '%"video/%'))
            AND (created_at > ${recent} OR COALESCE(embeds #>> '{external,uri}', embeds #>> '{media,external,uri}') ~* ${PODCAST_HOSTS_PATTERN})
          ORDER BY ingested_at DESC LIMIT ${MAX_ROWS}
        )
        SELECT found.*,
          CASE WHEN post_type = 'article' THEN (SELECT jsonb_build_object('coverImage', r.record -> 'coverImage') FROM at_records r WHERE r.at_uri = found.at_uri AND r.is_active) END AS record,
          GREATEST(stated, (SELECT count(*) FROM at_records r WHERE r.record #>> '{subject,uri}' = found.at_uri AND r.is_active)::int
          + (SELECT count(*) FROM at_posts reply WHERE reply.reply_root_uri = found.at_uri)::int) AS reactions
        FROM found`),
      await tx.execute(sql`
        SELECT object_uri, author_web_id, attachments, hashtags, language, content, canonical_url, title, summary, post_type, created_at,
          COALESCE(origin_like_count, 0) + COALESCE(origin_repost_count, 0) + COALESCE(origin_reply_count, 0) AS reactions
        FROM ap_remote_posts
        WHERE ingested_at > ${since} AND created_at > ${since} AND is_public AND deleted_at IS NULL AND reply_parent_uri IS NULL
          AND NOT sensitive AND (post_type = 'article' OR summary IS NULL OR summary = '')
          AND (post_type = 'article' OR content ~* 'https?://' OR attachments @> '[{"type":"video"}]')
          AND (created_at > ${recent} OR content ~* ${PODCAST_HOSTS_PATTERN})
        ORDER BY ingested_at DESC LIMIT ${MAX_ROWS}`),
      await tx.execute(sql`
        SELECT p.object_uri, u.web_id, p.hashtags, p.language, p.content, p.canonical_url, p.name AS title, p.summary, p.post_type, p.created_at,
          COALESCE(p.origin_like_count, 0) + COALESCE(p.origin_repost_count, 0) + COALESCE(p.origin_reply_count, 0) AS reactions,
          (SELECT jsonb_build_object('poster', m.preview_url, 'alt', m.alt_text, 'width', m.width, 'height', m.height) FROM media_attachments m
            WHERE m.post_id = p.id AND m.kind = 'video' AND m.state = 'ready' AND m.preview_url IS NOT NULL LIMIT 1) AS video
        FROM posts p JOIN users u ON u.id = p.author_id
        WHERE p.created_at > ${since} AND p.is_public AND p.object_uri IS NOT NULL AND p.reply_parent_uri IS NULL
          AND NOT p.sensitive AND (p.post_type = 'article' OR p.summary IS NULL OR p.summary = '')
          AND (p.created_at > ${recent} OR p.content ~* ${PODCAST_HOSTS_PATTERN})
        ORDER BY p.created_at DESC LIMIT ${MAX_ROWS}`),
    ]
  }) as unknown as [{ rows: Row[] }, { rows: Row[] }, { rows: Row[] }]

  // Lemmy and its like list links to anyone's page as articles, so a page elsewhere is only a link.
  const isItself = (uri: string, url: string) => uri.startsWith('at://') || new URL(uri).host === new URL(url).host
  const article = (row: Row) => {
    const url = row.post_type === 'article' ? sharedPage(row.canonical_url) : null
    const cover = documentCover(text(row.author_did), row.record)
    return url ? { url, ...(isItself(text(row.at_uri) || text(row.object_uri), url) ? { article: true as const } : {}), ...(cover ? { image: cover } : {}), ...(text(row.title) ? { title: text(row.title) } : {}) } : undefined
  }
  const about = (row: Row, alt?: unknown) => {
    const language = languageTag(row.language)?.split('-')[0]?.replace(/^(?:und|mul|zxx)$/, '')
    return {
      text: [plainText(text(row.content)), text(alt)].filter(Boolean).join('\n'),
      hashtags: Array.isArray(row.hashtags) ? row.hashtags.map(String) : [],
      ...(language ? { language } : {}),
    }
  }
  const shared = [
    ...bluesky!.rows.map((row): SharedPost => {
      const did = text(row.author_did)
      const video = atprotoFeedMedia(did, row.embeds).find(media => media.type === 'video')
      const card = atprotoLinkCard(did, row.embeds)
      const url = sharedPage(card?.url)
      return {
        uri: text(row.at_uri), author: did, at: time(row.created_at), reactions: Number(row.reactions) || 0,
        ...about(row, video?.alt),
        ...(video?.poster && !isSmall(video) ? { video: { poster: video.poster, captions: atprotoCaptionLanguages(row.embeds) } } : {}),
        link: card && url ? { ...card, url, ...(card.image ? { image: fullSize(card.image) } : {}) } : article(row),
      }
    }),
    // Explore is a public feed: nothing of a blocked or limited server.
    ...fediverse!.rows.filter(row => !serverStanding(text(row.author_web_id)) && !serverStanding(text(row.object_uri))).map((row): SharedPost => {
      const url = row.post_type === 'article' ? null : firstPageIn(text(row.content))
      const video = (Array.isArray(row.attachments) ? row.attachments as RemoteAttachment[] : []).find(media => media?.type === 'video')
      return {
        uri: text(row.object_uri), author: text(row.author_web_id), at: time(row.created_at), reactions: Number(row.reactions) || 0,
        ...about(row, video?.alt),
        ...(video && !isSmall(video) ? { video: { poster: null } } : {}),
        link: url ? { url } : article(row),
      }
    }),
    ...own!.rows.map((row): SharedPost => {
      const url = row.post_type === 'article' ? null : firstPageIn(text(row.content))
      const video = row.video as { poster: string, alt: string | null, width: number | null, height: number | null } | null
      return {
        uri: text(row.object_uri), author: text(row.web_id), at: time(row.created_at), reactions: Number(row.reactions) || 0,
        ...about(row, video?.alt),
        ...(video && isPublicHttpUrl(video.poster) && !isSmall(video) ? { video: { poster: video.poster } } : {}),
        link: url ? { url } : article(row),
      }
    }),
  ].filter(post => post.video || post.link)
    // What a post says is needed for videos. A link may prove to be one (PeerTube) once its page is read, but the pool
    // holds thousands of posts, so those keep less.
    .map((post): SharedPost => (post.video || kindOfAddress(post.link!.url) === 'video' ? post : { ...post, text: post.text?.slice(0, LINK_TEXT_KEPT) }))
  return withBothNetworks(shared, new Set(own!.rows.map(row => text(row.object_uri))))
}

const LINK_TEXT_KEPT = 500

/** Videos whose reposters are looked up, and reposts read for them at most. */
const REPOSTS_FOR = 300
const MAX_REPOSTS = 20_000

/** Who reposted these posts, the newest repost first, by the posts' addresses. Exported for tests. */
export async function repostersOf(uris: readonly string[]): Promise<Map<string, string[]>> {
  const found = new Map<string, Set<string>>()
  if (!uris.length) return new Map()
  const { rows } = await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL statement_timeout = '5s'`)
    return tx.execute(sql`
      SELECT author_did, collection, record, reposts.created_at, at_uri, ai.handle FROM (
        SELECT * FROM at_records WHERE (record #>> '{subject,uri}') = ANY(${textArray(uris)}) AND collection = 'app.bsky.feed.repost' AND is_active
        UNION ALL
        SELECT * FROM at_records WHERE (record #>> '{object,canonicalObjectId}') = ANY(${textArray(uris)}) AND collection = 'canonical.share' AND is_active
          AND source_relay IS DISTINCT FROM author_did AND NOT starts_with(author_did, 'at://')
      ) reposts LEFT JOIN at_identities ai ON ai.did = reposts.author_did ORDER BY reposts.created_at DESC NULLS LAST LIMIT ${MAX_REPOSTS}`)
  }) as unknown as { rows: Row[] }
  for (const { row } of withoutBlockedReposters(rows.map(row => ({ row, authorId: text(row.author_did), authorDisplayName: text(row.handle) })), false)) {
    const repost = normalizeRepostRecord({ authorId: text(row.author_did), collection: text(row.collection), record: row.record, createdAt: row.created_at as RepostRecordInput['createdAt'], repostUri: text(row.at_uri) })
    if (!repost) continue
    found.set(repost.subjectUri, (found.get(repost.subjectUri) ?? new Set()).add(repost.actorId))
  }
  return new Map([...found].map(([uri, people]) => [uri, [...people]]))
}

/** Each post once, with what it collected on both networks. Without that, the posts stay as they are. */
async function withBothNetworks(shared: SharedPost[], own: ReadonlySet<string>): Promise<SharedPost[]> {
  const uris = shared.map(({ uri }) => uri)
  try {
    const [originals, readings] = await Promise.all([
      originalsOfCopies(uris),
      readPostReadings({
        own: uris.filter(uri => own.has(uri)),
        remote: uris.filter(uri => !own.has(uri) && !uri.startsWith('at://')),
        bluesky: uris.filter(uri => uri.startsWith('at://')),
      }),
    ])
    const present = new Set(uris)
    return shared.filter(({ uri }) => !present.has(originals.get(uri) ?? '')).map((post) => {
      const known = readings.get(post.uri)
      const { like, repost, reply } = known ? combinedCounts(known) : {}
      return { ...post, reactions: Math.max(post.reactions, (like ?? 0) + (repost ?? 0) + (reply ?? 0)) }
    })
  } catch (error) {
    console.warn('[highlights] counts of both networks unavailable:', error instanceof Error ? error.message : error)
    return shared
  }
}

/** What the most popular post counts for, in reactions; those after it a little less each. */
const MOST_POPULAR = 50

/**
 * The same posts, with those popular on their own network counted as such: Memory sees few of the likes and reposts of
 * a Bluesky post, where the sidecar ranks by all it reads (GET /explore/popular). Exported for tests.
 */
export function withPopularity(posts: SharedPost[], popular: readonly string[]): SharedPost[] {
  const place = new Map(popular.map((uri, index) => [uri, index]))
  return posts.map((post) => {
    const at = place.get(post.uri)
    return at === undefined ? post : { ...post, reactions: Math.max(post.reactions, MOST_POPULAR - at, 3) }
  })
}

async function currentPosts(): Promise<SharedPost[]> {
  const [posts, popular] = await Promise.all([
    sharedPosts(),
    popularPosts().catch((error) => {
      console.warn('[highlights] popular posts unavailable:', error instanceof Error ? error.message : error)
      return []
    }),
  ])
  return withPopularity(posts, popular.map(({ uri }) => uri))
}

/** Posts put together by the page they lead to; a post with its own video stands for itself. Exported for tests. */
export function entriesOf(posts: SharedPost[]): Entry[] {
  const entries = new Map<string, Entry>()
  for (const post of posts) {
    if (!post.uri || !Number.isFinite(post.at)) continue
    if (post.video) {
      entries.set(post.uri, { key: post.uri, kind: 'video', url: null, title: null, description: null, image: post.video.poster, posts: [post] })
      continue
    }
    if (!post.link) continue
    const { url, title, description, image } = post.link
    const key = pageKey(url)
    const entry: Entry = entries.get(key) ?? { key, kind: kindOf(kindOfAddress(url)), url, title: null, description: null, image: null, posts: [] }
    entry.title ??= title ?? null
    entry.description ??= description ?? null
    entry.image ??= image ?? null
    if (post.link.article) entry.article = true
    entry.posts.push(post)
    entries.set(key, entry)
  }
  return [...entries.values()]
}

/** Adds the platforms' episodes, best first, to what posts share. One that is shared too stays one entry. Exported for tests. */
export function withEpisodes(entries: Entry[], episodes: PlatformEpisode[]): Entry[] {
  const all = new Map(entries.map(entry => [entry.key, entry]))
  episodes.forEach((episode, place) => {
    const key = pageKey(episode.url)
    const { url, title, description, image } = episode
    // What the platform says is about this episode, where a shared page may only name the show.
    if (!all.get(key)?.episode) all.set(key, { key, posts: all.get(key)?.posts ?? [], kind: 'podcast', url, title, description, image, episode: { ...episode, place } })
  })
  return [...all.values()]
}

/** A post's own video, rather than one on another site. */
const isOwnVideo = ({ kind, url }: Entry) => kind === 'video' && url === null

const kindOf = (page: PageKind | undefined): HighlightKind => (page === 'podcast' || page === 'video' ? page : 'link')
const peopleOf = (entry: Entry) => new Set(entry.posts.map(({ author }) => author)).size
const reactionsTo = (entry: Entry) => entry.posts.reduce((sum, { reactions }) => sum + reactions, 0)

/** What the best episode of the platforms counts for, near an episode that a few people here shared; the next a little less. */
const BEST_EPISODE = 12
const episodeScore = ({ episode }: Entry) => (episode ? BEST_EPISODE / (1 + episode.place / 10) : 0)

/** What speaks for a video to this reader, in points like those of `scoreOf`: about the same as a repost or a follow. */
const REPOSTED_POINTS = 4
const TOPIC_POINTS = 6
const CAPTIONS_POINTS = 1

/**
 * More people and more reactions count for more, and less with each day; a page's own person counts once. `personal`:
 * what else speaks for it to a reader. Exported for tests.
 */
export function scoreOf(entry: Entry, now: number, followed = false, personal = 0): number {
  // The platforms' order already counts how old an episode is.
  if (!entry.posts.length) return episodeScore(entry)
  const newest = Math.max(...entry.posts.map(({ at }) => at))
  const hours = Math.max(0, now - newest) / HOUR_MS
  // An episode is worth hearing for longer than a news page is worth reading.
  const pace = entry.kind === 'podcast' ? 72 : 18
  return (3 * peopleOf(entry) + 2 * Math.log2(1 + reactionsTo(entry)) + (followed ? 6 : 0) + personal) / (1 + hours / pace) + episodeScore(entry)
}

/** Whether anyone but its poster showed interest: what a stranger alone posted needs that to be on top of Home. */
const noticed = (entry: Entry) => Boolean(entry.episode) || peopleOf(entry) > 1 || reactionsTo(entry) >= (entry.kind === 'podcast' ? 1 : 3)

// --- Pages -----------------------------------------------------------------------------------------------------

type ReadPage = (url: string) => Promise<LinkPreviewResult>
const pages = new Map<string, { page: LinkPreviewResult | null, at: number, tries: number }>()
const reading = new Map<string, Promise<void>>()
let queue: Array<() => void> = []

function pageOf(entry: Entry): LinkPreviewResult | null | undefined {
  const known = pages.get(entry.key)
  return known && Date.now() - known.at < PAGE_KEPT_MS ? known.page : undefined
}

/** What an entry is: its page knows better than its address, once it has been read. */
const kindNow = (entry: Entry): HighlightKind => {
  const said = entry.episode ? undefined : pageOf(entry)?.facts?.kind
  return said ? kindOf(said) : entry.kind
}

function readPage(entry: Entry, read: ReadPage): Promise<void> {
  // A platform's episode comes with everything its slide needs.
  if (!entry.url || entry.episode) return Promise.resolve()
  const known = pageOf(entry)
  // Confirming who made a page can take longer than its preview waits, and the preview has them once that is done. So
  // a page without authors is asked for again, a few times and not while they may still be looked up.
  const last = pages.get(entry.key)
  const again = Boolean(known && last && !known.authors?.length && last.tries < AUTHOR_TRIES && Date.now() - last.at >= AUTHOR_RETRY_MS)
  if (known !== undefined && !again) return Promise.resolve()
  const already = reading.get(entry.key)
  if (already) return already
  const url = entry.url
  const run = (async () => {
    if (reading.size >= PAGES_AT_ONCE) await new Promise<void>(resolve => queue.push(resolve))
    // One that can't be read is left alone as long as one that can: many sites refuse servers.
    const page = await read(url).catch(() => null) ?? known ?? null
    pages.delete(entry.key)
    pages.set(entry.key, { page, at: Date.now(), tries: again && last ? last.tries + 1 : 1 })
    if (pages.size > PAGES_KEPT) pages.delete(pages.keys().next().value as string)
  })().finally(() => {
    reading.delete(entry.key)
    queue.shift()?.()
  })
  reading.set(entry.key, run)
  return run
}

async function readPages(entries: Entry[], read: ReadPage, waitMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    Promise.all(entries.map(entry => readPage(entry, read))),
    new Promise(resolve => { timer = setTimeout(resolve, waitMs) }),
  ])
  clearTimeout(timer)
}

/**
 * The entry with what its page says; null when it can't be shown: for adults only, or without a title or picture. An
 * article may still get the picture of the post that is that article.
 */
function complete(entry: Entry): (Entry & { page: LinkPreviewResult | null }) | null {
  const page = pageOf(entry) ?? null
  if (page?.facts?.adult) return null
  if (entry.episode) return { ...entry, page: null }
  const title = page?.title && page.title !== page.domain ? page.title : entry.title
  // The cover its author chose comes first: many sites make a picture of the title for sharing.
  const makers = new Set(page?.authors?.flatMap(idsOf))
  const cover = entry.posts.find(({ author, link }) => link?.article && link.image && makers.has(author))?.link?.image
  const image = [cover, page?.image, entry.image].find(address => address?.startsWith('https://') && isPublicHttpUrl(address)) ?? null
  if ((!image && !entry.article && !isOwnVideo(entry)) || (entry.url && !title)) return null
  return { ...entry, kind: kindNow(entry), title, description: page?.description ?? entry.description, image, page }
}

// --- What a reader gets ----------------------------------------------------------------------------------------

type Pool = { entries: Entry[], at: number }
let pool: Pool | null = null
let making: Promise<Pool> | null = null

interface Sources {
  load: () => Promise<SharedPost[]>
  episodes: () => Promise<PlatformEpisode[]>
  read: ReadPage
  reposters: typeof repostersOf
  /** Has our media pipeline fetch a video by asking for its still. */
  fetchStill: (url: string) => Promise<unknown>
}

function makePool({ load, episodes, read, reposters }: Omit<Sources, 'fetchStill'>): Promise<Pool> {
  making ??= (async () => {
    const [posts, found] = await Promise.all([
      load(),
      episodes().catch((error) => {
        console.warn('[highlights] podcast platforms unavailable:', error instanceof Error ? error.message : error)
        return []
      }),
    ])
    const entries = withEpisodes(entriesOf(posts), found)
    const now = Date.now()
    entries.sort((a, b) => scoreOf(b, now) - scoreOf(a, now))
    const ahead = (['link', 'podcast', 'video'] as const)
      .flatMap(kind => entries.filter(entry => entry.kind === kind && entry.url).slice(0, PAGES_AHEAD[kind]))
    // The pages first: they tell which links are videos.
    await readPages(ahead, read, PAGES_WAIT_MS)
    const videos = entries.filter(entry => kindNow(entry) === 'video').slice(0, REPOSTS_FOR)
    const reposts = await reposters(videos.flatMap(({ posts: shared }) => shared.slice(0, POSTS_TRIED).map(({ uri }) => uri))).catch((error) => {
      console.warn('[highlights] reposts unavailable:', error instanceof Error ? error.message : error)
      return new Map<string, string[]>()
    })
    for (const entry of videos) entry.reposters = reposts
    pool = { entries, at: Date.now() }
    return pool
  })().finally(() => { making = null })
  return making
}

async function currentPool(sources: Omit<Sources, 'fetchStill'>): Promise<Pool> {
  const age = pool ? Date.now() - pool.at : Infinity
  if (pool && age < FRESH_MS) return pool
  const next = makePool(sources)
  if (!pool || age > STALE_MS) return next
  next.catch((error) => { console.warn('[highlights] could not be renewed:', error instanceof Error ? error.message : error) })
  return pool
}

/** Gathers what the carousel shows before anyone opens Home: after a start the first reader would wait seconds for it. */
export function startHighlights(): void {
  makePool({ load: currentPosts, episodes: platformEpisodes, read: fetchLinkPreview, reposters: repostersOf })
    .catch((error) => { console.warn('[highlights] could not be made ahead:', error instanceof Error ? error.message : error) })
}

/** Exported for tests. */
export function forgetHighlights(): void {
  pool = null
  pages.clear()
  warmed.clear()
}

/** The kinds in turn, so that none buries the others; each kind keeps its own order. Exported for tests. */
export function mixKinds<T extends { kind: HighlightKind }>(entries: T[]): T[] {
  const waiting = new Map<HighlightKind, T[]>()
  for (const entry of entries) waiting.set(entry.kind, [...waiting.get(entry.kind) ?? [], entry])
  const mixed: T[] = []
  // Map keeps the order kinds came in, so the kind of the best entry goes first.
  while (mixed.length < entries.length) for (const list of waiting.values()) mixed.push(...list.splice(0, 1))
  return mixed
}

interface FeedItem {
  atUri?: string | null
  objectUri?: string | null
  authorWebId: string
  contentSafety?: { sensitive?: boolean, contentWarning?: string | null } | null
  moderation?: { action?: string } | null
  media?: ReadonlyArray<{ type: string, url: string, poster?: string, presentation?: string, pending?: boolean, unchecked?: boolean, captions?: ReadonlyArray<{ language: string }> }> | null
}

/** A slide has no room for a warning or a cover, so a post that needs one is left to the feeds. */
const plain = (item: FeedItem) => !item.contentSafety?.sensitive && !item.contentSafety?.contentWarning
  && ['none', 'inform'].includes(item.moderation?.action ?? 'none')

export interface Reader<Item> {
  followed: ReadonlySet<string>
  languages: string[]
  limit: number
  /** These posts as the reader may see them; those hidden for them are left out. */
  posts: (uris: string[]) => Promise<Item[]>
  /** The accounts hidden for the reader; null when that can't be told now. */
  hidden: ReadonlySet<string> | null
  /** People whose reposts the reader hides, in lower case. */
  hiddenReposters?: ReadonlySet<string>
  /** What the reader is interested in. */
  topics?: Topics
}

/** Reposters named for one post. */
const MAX_REPOSTERS = 3

/** The larger of the stills that our media pipeline makes of another server's video: a feed asks for the small one. */
const still = (poster: string | undefined) => (poster?.startsWith('https://') ? poster.replace(/\?variant=thumbnail$/, '?variant=preview') : undefined)

const STILL_WAIT_MS = 30_000
/** The pipeline holds the answer back while it fetches the file. The still itself isn't needed here. */
const askForStill = async (url: string) => {
  const answer = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(STILL_WAIT_MS) })
  await answer.body?.cancel()
}
const WARM_AGAIN_MS = 10 * 60_000
const WARMING_AT_ONCE = 4
const warmed = new Map<string, number>()
let warming = 0

/** Asks for a still once in a while and a few at a time, whoever's carousel it was missing from. */
function warm(url: string, fetchStill: Sources['fetchStill']): void {
  const now = Date.now()
  for (const [known, at] of warmed) if (now - at >= WARM_AGAIN_MS) warmed.delete(known)
  if (warming >= WARMING_AT_ONCE || warmed.has(url)) return
  warmed.set(url, now)
  warming += 1
  void fetchStill(url).catch(() => undefined).finally(() => { warming -= 1 })
}

/** Posts of one video that are read for what it is about. */
const SIGNALS_FROM = 20
const signals = new WeakMap<Entry, { page: LinkPreviewResult | null, signals: Signals }>()
/** What a video is about, by its posts and its page. Kept, for every reader asks. */
function signalsFor(entry: Entry): Signals {
  const page = pageOf(entry) ?? null
  const known = signals.get(entry)
  if (known && known.page === page) return known.signals
  // Each post by itself: one with a heap of hashtags says nothing about the others.
  const found = allSignals([
    ...entry.posts.slice(0, SIGNALS_FROM).map(({ text: said, hashtags }) => signalsOf([said], hashtags)),
    signalsOf([entry.title, entry.description, page?.title, page?.description, page?.facts?.keywords?.join(', ')]),
  ])
  signals.set(entry, { page, signals: found })
  return found
}

/** Every id a page's author can post under. */
const idsOf = ({ uri, did, other }: PageAuthor) => [uri, did, other?.uri, other?.did].filter((id): id is string => Boolean(id))

export async function highlightsFor<Item extends FeedItem>(
  reader: Reader<Item>,
  { load = currentPosts, episodes = platformEpisodes, read = fetchLinkPreview, reposters = repostersOf, fetchStill = askForStill }: Partial<Sources> = {},
): Promise<Highlight<Item>[]> {
  const { entries } = await currentPool({ load, episodes, read, reposters })
  const now = Date.now()
  const topics = reader.topics ?? NO_TOPICS
  const isFollowed = (post: SharedPost) => reader.followed.has(post.author)
  /** People the reader follows who reposted this post; nobody while it isn't known whom the reader hides. */
  const repostedBy = (entry: Entry, uri: string) => (reader.hidden ? entry.reposters?.get(uri) ?? [] : [])
    .filter(id => reader.followed.has(id) && !reader.hidden!.has(id.toLowerCase()) && !reader.hiddenReposters?.has(id.toLowerCase()))
  const ranked = entries.map((entry) => {
    const followed = entry.posts.some(isFollowed)
    if (kindNow(entry) !== 'video') return { entry, followed, reposted: false, topic: null, score: scoreOf(entry, now, followed) }
    const reposted = entry.posts.some(({ uri }) => repostedBy(entry, uri).length > 0)
    const topic = topicOf(signalsFor(entry), topics)
    const personal = (reposted ? REPOSTED_POINTS : 0) + (topic ? TOPIC_POINTS * topic.strength : 0) + (entry.posts.some(({ video }) => video?.captions?.length) ? CAPTIONS_POINTS : 0)
    return { entry, followed, reposted, topic: topic?.tag ?? null, score: scoreOf(entry, now, followed, personal) }
  })
  // Pages shared by people this reader follows weren't all read ahead: they are now, for the next time.
  void readPages(ranked.filter(({ followed, entry }) => followed && entry.url).sort((a, b) => b.score - a.score).slice(0, PAGES_AT_ONCE).map(({ entry }) => entry), read, 0)

  const showable = ranked.flatMap(({ entry, followed, reposted, topic, score }) => {
    const whole = complete(entry)
    const publisher = entry.episode?.account?.id.toLowerCase()
    // Nor anything of a server this provider blocks or limits: an episode or a page has no post of theirs to tell by.
    if ([entry.url, whole?.page?.url, entry.episode?.url, entry.episode?.account?.id, entry.episode?.account?.handle, ...whole?.page?.authors?.flatMap(author => [...idsOf(author), author.handle]) ?? []].some(serverStanding)) return []
    // Nor is an article by someone the reader hides, whoever shares it.
    if (whole?.page?.authors?.flatMap(idsOf).some(id => reader.hidden?.has(id.toLowerCase()))) return []
    if (!whole || (publisher && (!reader.hidden || reader.hidden.has(publisher)))) return []
    const written = entry.episode?.langs ?? [whole.page?.facts?.language ?? (entry.url ? [] : entry.posts[0]?.language ?? [])].flat()
    const readable = !written.length || !reader.languages.length || written.some(language => reader.languages.includes(language))
    // A video about what the reader is interested in needs less of others' interest.
    const wanted = topic !== null && reactionsTo(entry) > 0
    return [{ ...whole, followed, topic, noticed: followed || reposted || (readable && (noticed(entry) || wanted)), score: readable ? score : score / 4 }]
  }).sort((a, b) => Number(b.noticed) - Number(a.noticed) || b.score - a.score)

  const tried = (['link', 'podcast', 'video'] as const).flatMap(kind => showable.filter(entry => entry.kind === kind).slice(0, TRIED[kind]))
  /** Those by people the reader follows first, then those such people reposted, then its author's own, then the ones with most reactions. */
  const postsOf = (entry: Entry & { page: LinkPreviewResult | null }) => {
    const makers = new Set(entry.page?.authors?.flatMap(idsOf))
    const isMakers = (post: SharedPost) => makers.has(post.author)
    const isReposted = (post: SharedPost) => repostedBy(entry, post.uri).length > 0
    return [...entry.posts].sort((a, b) => Number(isFollowed(b)) - Number(isFollowed(a)) || Number(isReposted(b)) - Number(isReposted(a)) || Number(isMakers(b)) - Number(isMakers(a)) || b.reactions - a.reactions || b.at - a.at).slice(0, POSTS_TRIED)
  }
  /** The posts that are the article themselves, for its picture when its page has none, whoever's post is shown. */
  const articlesOf = (entry: Entry) => (entry.image ? [] : entry.posts.filter(({ link }) => link?.article).slice(0, POSTS_TRIED))
  const visible = new Map((await reader.posts([...new Set(tried.flatMap(entry => [...postsOf(entry), ...articlesOf(entry)].map(({ uri }) => uri)))])).filter(plain)
    .flatMap(item => [item.atUri, item.objectUri].flatMap(uri => (uri ? [[uri, item] as const] : []))))

  // One entry for each person and each show, so that nobody fills the carousel, and two for each site.
  const authors = new Set<string>()
  const shows = new Set<string>()
  const sites = new Map<string, number>()
  const chosen = tried.sort((a, b) => Number(b.noticed) - Number(a.noticed) || b.score - a.score).flatMap((entry) => {
    const item = postsOf(entry).map(({ uri }) => visible.get(uri)).find(found => found && !authors.has(found.authorWebId)) ?? null
    if (!item && !entry.episode) return []
    const own = isOwnVideo(entry) ? item?.media?.find(({ type }) => type === 'video') : undefined
    if (own?.pending) {
      // Nobody has looked at it yet, and only a look has it fetched: it can be here the next time.
      // The video's own still, never `poster`: that can be a picture of its own, which has nothing fetched.
      warm(`${own.url}?variant=thumbnail`, fetchStill)
      return []
    }
    if (own?.presentation === 'gif') return []
    const picture = entry.image ? undefined : articlesOf(entry).flatMap(({ uri }) => visible.get(uri)?.media ?? [])
      .find(({ type, url }) => type === 'image' && url.startsWith('https://'))
    // Nobody has looked into it yet: it can be here the next time.
    if (picture?.unchecked && !own) {
      warm(`${picture.url}?variant=thumbnail`, fetchStill)
      return []
    }
    const image = still(own?.poster) ?? entry.image ?? picture?.url
    if (!image) return []
    const site = entry.url ? new URL(entry.page?.url ?? entry.url).hostname.replace(/^www\./, '') : null
    if (site && (sites.get(site) ?? 0) >= 2) return []
    const facts = entry.page?.facts
    const show = entry.episode?.show ?? facts?.show ?? null
    if (show && shows.has(show.toLowerCase())) return []
    if (show) shows.add(show.toLowerCase())
    if (item) authors.add(item.authorWebId)
    if (site) sites.set(site, (sites.get(site) ?? 0) + 1)
    const highlight: Highlight<Item> = {
      kind: entry.kind,
      url: entry.url,
      title: entry.title,
      description: entry.description,
      image,
      site,
      article: entry.kind === 'link' && (facts?.kind === 'article' || entry.article === true),
      // Whether the reader hides them can't be told without their blocks.
      authors: reader.hidden ? entry.page?.authors ?? [] : [],
      authorName: entry.page?.authorName ?? null,
      show,
      audio: entry.episode?.audio ?? facts?.audio ?? null,
      durationSeconds: entry.episode?.durationSeconds ?? facts?.durationSeconds ?? null,
      people: peopleOf(entry),
      followed: entry.followed && Boolean(item),
      repostedBy: item ? [...new Set([item.atUri, item.objectUri].flatMap(uri => (uri ? repostedBy(entry, uri) : [])))].slice(0, MAX_REPOSTERS) : [],
      topic: entry.topic,
      captions: isOwnVideo(entry) ? [...new Set([...entry.posts.flatMap(({ video }) => video?.captions ?? []), ...(own?.captions ?? []).map(({ language }) => language)])] : null,
      source: entry.episode ? { platform: entry.episode.platform, publishedAt: entry.episode.publishedAt, account: entry.episode.account } : null,
      item,
    }
    return [{ kind: entry.kind, noticed: entry.noticed, highlight }]
  })
  const enough = chosen.filter((entry, index) => entry.noticed || index < FEWEST)
  return mixKinds(enough).slice(0, reader.limit).map(({ highlight }) => highlight)
}
