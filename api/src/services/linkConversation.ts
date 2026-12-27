/**
 * Who is talking about a web page: the posts from both networks that link to it, found by the sidecar and shown as
 * the reader may see them. The sidecar is sent the page's address only, never who opened it.
 */
import { sql } from 'drizzle-orm'
import { db } from '../db/client'
import { isPublicHttpUrl } from '../utils/urlGuards'
import { discoveryRequest } from './Discovery'

/** The sidecar gives at most 15 posts of each network. */
const MAX_POSTS = 40
/** Fewer characters than this beside the link say nothing about the page. */
const MIN_WORDS_LENGTH = 15

/** The addresses of posts that link to a page. The sidecar brings in those Memory doesn't have yet. */
export async function postsAbout(url: string): Promise<string[]> {
  const body = await discoveryRequest<{ posts?: unknown }>('link-posts', { url }, 12_000)
  const uris = (Array.isArray(body?.posts) ? body.posts : []).flatMap((post: unknown) => {
    const uri = post && typeof post === 'object' ? (post as { uri?: unknown }).uri : null
    return typeof uri === 'string' && uri.length <= 2048 && (uri.startsWith('at://did:') || isPublicHttpUrl(uri)) ? [uri] : []
  })
  return [...new Set(uris)].slice(0, MAX_POSTS)
}

/** Whether some of these posts are still on their way to Memory. */
export async function someMissing(uris: readonly string[]): Promise<boolean> {
  if (!uris.length) return false
  const list = sql`ARRAY[${sql.join(uris.map(uri => sql`${uri}`), sql`, `)}]::text[]`
  const { rows } = await db.execute(sql`
    SELECT count(*)::int AS known FROM (
      SELECT at_uri FROM at_posts WHERE at_uri = ANY(${list})
      UNION SELECT object_uri FROM ap_remote_posts WHERE object_uri = ANY(${list})
      UNION SELECT object_uri FROM posts WHERE object_uri = ANY(${list})
    ) found`)
  return Number((rows[0] as { known?: unknown } | undefined)?.known ?? 0) < uris.length
}

export interface ConversationPost {
  content: string
  authorWebId: string
  createdAt: Date | string | null
  likeCount?: number | null
  repostCount?: number | null
  threadReplyCount?: number | null
}

/** Whether a post says something itself, beyond the link, hashtags and the page's own title. Exported for tests. */
export function hasWords(content: string, title: string | null): boolean {
  const plain = (text: string) => text.replace(/<[^>]*>/g, ' ').replace(/&[a-z0-9#]+;/gi, ' ')
    .replace(/https?:\/\/\S+/gi, ' ').replace(/#[\p{L}\p{N}_]+/gu, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().toLowerCase()
  const said = plain(content)
  const named = title ? plain(title) : ''
  return [...(named ? said.replace(named, '') : said).trim()].length >= MIN_WORDS_LENGTH
}

/**
 * The conversation in reading order: people the reader follows, then the page's own site and its people, then others who
 * say something, then posts that are only the link; in each, what drew most answer first. One post per person, so no account fills the page.
 */
export function conversationOrder<T extends ConversationPost>(items: readonly T[], followed: ReadonlySet<string>, title: string | null, fromSite: ReadonlySet<string> = new Set()): { item: T, followed: boolean, fromSite: boolean }[] {
  const drew = (item: T) => (item.likeCount ?? 0) + 2 * (item.repostCount ?? 0) + 3 * (item.threadReplyCount ?? 0)
  const time = (item: T) => (item.createdAt ? new Date(item.createdAt).getTime() : 0)
  const seen = new Set<string>()
  return items
    .map(item => ({ item, followed: followed.has(item.authorWebId), fromSite: fromSite.has(item.authorWebId), words: hasWords(item.content, title) }))
    .sort((a, b) => Number(b.followed) - Number(a.followed) || Number(b.fromSite) - Number(a.fromSite) || Number(b.words) - Number(a.words) || drew(b.item) - drew(a.item) || time(b.item) - time(a.item))
    .filter(({ item }) => !seen.has(item.authorWebId) && seen.add(item.authorWebId))
    .map(({ item, followed, fromSite }) => ({ item, followed, fromSite }))
}
