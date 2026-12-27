/**
 * Whom a reply answers, for places that show it without its thread. Mastodon starts an answer with everyone in the
 * conversation; an app can only tell those names from ones the author brought in when it knows who wrote the post
 * above and whom that post names.
 */
import { and, eq, inArray, isNull } from 'drizzle-orm'
import { db } from '../db/client'
import { apRemotePosts, atPosts } from '../db/atBridgeSchema'
import { posts } from '../db/schema'

/** A mention as it stands in a post's HTML: the link's words and address. */
export interface PostMention { text: string, href: string }

export interface ReplyTarget {
  /** The post that is answered. */
  uri: string
  authorId: string
  authorName: string
  authorHandle: string | null
  /** The accounts that post names itself. */
  mentions: PostMention[]
}

const MOST_MENTIONS = 50

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", '#x27': "'", '#64': '@', '#x40': '@', nbsp: ' ' }
const decoded = (html: string) => html.replace(/&(#?\w{1,6});/g, (whole, name: string) => ENTITIES[name.toLowerCase()] ?? whole)

/** The mentions in a fediverse post's HTML, in the order they stand. */
export function mentionsIn(html: string): PostMention[] {
  const found: PostMention[] = []
  for (const [, attributes, inner] of html.matchAll(/<a\s([^>]*)>([\s\S]*?)<\/a>/gi)) {
    if (found.length === MOST_MENTIONS) break
    const text = decoded(inner.replace(/<[^>]*>/g, '')).trim()
    const [, , double, single] = /(^|\s)href=(?:"([^"]*)"|'([^']*)')/i.exec(attributes) ?? []
    const href = decoded(double ?? single ?? '')
    if (/^@[^\s@/]{1,128}(?:@[^\s@/]{1,255})?$/.test(text) && /^https?:\/\//i.test(href) && href.length <= 2048) found.push({ text, href })
  }
  return found
}

/** What a status says about its place in a conversation, for a line in Activity or a story, which have its bare words. */
export interface StatusPlace {
  mentions: PostMention[]
  replyTo: ReplyTarget | null
}

/** The posts at these addresses that the viewer may see, as what an answer to them says (visibleReplyTargets). */
export type ReplyTargets = (uris: string[]) => Promise<Map<string, ReplyTarget>>

/** For the public posts among these that Memory has and that answer someone; the rest are left out. */
export async function statusPlaces(uris: readonly string[], targets: ReplyTargets): Promise<Map<string, StatusPlace>> {
  const wanted = [...new Set(uris)]
  const [at, ap] = [wanted.filter(uri => uri.startsWith('at://')), wanted.filter(uri => !uri.startsWith('at://'))]
  const [bluesky, remote, own] = await Promise.all([
    at.length ? db.select({ uri: atPosts.atUri, parent: atPosts.replyParentUri }).from(atPosts)
      .where(and(inArray(atPosts.atUri, at), eq(atPosts.isPublic, true))) : [],
    ap.length ? db.select({ uri: apRemotePosts.objectUri, content: apRemotePosts.content, parent: apRemotePosts.replyParentUri }).from(apRemotePosts)
      .where(and(inArray(apRemotePosts.objectUri, ap), eq(apRemotePosts.isPublic, true), isNull(apRemotePosts.deletedAt))) : [],
    ap.length ? db.select({ uri: posts.objectUri, content: posts.content, parent: posts.replyParentUri }).from(posts)
      .where(and(inArray(posts.objectUri, ap), eq(posts.isPublic, true))) : [],
  ])
  // A post written here can also have come in as a copy: the one its author can edit stands. Bluesky's words name nobody by a link.
  const replies = new Map([...bluesky.map(row => ({ ...row, content: '' })), ...remote, ...own]
    .flatMap(({ uri, content, parent }) => uri && parent ? [[uri, { parent, mentions: mentionsIn(content) }] as const] : []))
  if (!replies.size) return new Map()
  const above = await targets([...new Set([...replies.values()].map(reply => reply.parent))])
  return new Map([...replies].map(([uri, { parent, mentions }]) => [uri, { mentions, replyTo: above.get(parent) ?? null }]))
}

/** statusPlaces for a list that does without when it can't be read. */
export async function placesOf(uris: readonly string[], targets: ReplyTargets): Promise<Map<string, StatusPlace>> {
  try {
    return await statusPlaces(uris, targets)
  } catch (error) {
    console.warn('[replies] Whom these answer is unavailable:', error instanceof Error ? error.message : error)
    return new Map()
  }
}
