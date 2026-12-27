/**
 * Whom a reply answers, for places that show it without its thread. Mastodon starts an answer with everyone in the
 * conversation; an app can only tell those names from ones the author brought in when it knows who wrote the post
 * above and whom that post names.
 */
import { and, eq, inArray, isNull } from 'drizzle-orm'
import { db } from '../db/client'
import { apRemotePosts } from '../db/atBridgeSchema'
import { posts, users } from '../db/schema'
import { profilesOf } from './profileDirectory'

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

/** What a fediverse status says about its place in a conversation, for its line in Activity. */
export interface StatusPlace {
  mentions: PostMention[]
  replyTo: ReplyTarget | null
}

/** For the public posts among these that Memory has and that name anyone; the rest are left out. */
export async function statusPlaces(uris: readonly string[]): Promise<Map<string, StatusPlace>> {
  const asked = [...new Set(uris)].filter(uri => !uri.startsWith('at://'))
  const places = new Map<string, StatusPlace>()
  if (!asked.length) return places
  const statuses = (await contentsOf(asked)).map(row => ({ ...row, mentions: mentionsIn(row.content) })).filter(row => row.mentions.length)
  const parents = new Map((await contentsOf(statuses.flatMap(row => row.parent ?? []))).map(row => [row.uri, row]))
  const profiles = parents.size ? await profilesOf([...new Set([...parents.values()].map(row => row.authorId))]) : new Map()
  for (const { uri, mentions, parent } of statuses) {
    const above = parents.get(parent ?? '')
    const profile = above && profiles.get(above.authorId)
    places.set(uri, {
      mentions,
      replyTo: above ? {
        uri: above.uri,
        authorId: above.authorId,
        authorName: profile?.name ?? above.authorName,
        authorHandle: profile?.handle ?? null,
        mentions: mentionsIn(above.content),
      } : null,
    })
  }
  return places
}

/** statusPlaces for lines that start with a name, the only ones with a name to leave out. A failed read gives none. */
export async function placesOfLines(lines: readonly { uri: string | null, text: string | null }[]): Promise<Map<string, StatusPlace>> {
  try {
    return await statusPlaces(lines.flatMap(({ uri, text }) => uri && text?.trimStart().startsWith('@') ? [uri] : []))
  } catch (error) {
    console.warn('[replies] Whom these answer is unavailable:', error instanceof Error ? error.message : error)
    return new Map()
  }
}

async function contentsOf(uris: readonly string[]) {
  if (!uris.length) return []
  const wanted = [...new Set(uris)]
  const [remote, own] = await Promise.all([
    db.select({ uri: apRemotePosts.objectUri, content: apRemotePosts.content, parent: apRemotePosts.replyParentUri, authorId: apRemotePosts.authorWebId, authorName: apRemotePosts.authorName })
      .from(apRemotePosts).where(and(inArray(apRemotePosts.objectUri, wanted), eq(apRemotePosts.isPublic, true), isNull(apRemotePosts.deletedAt))),
    db.select({ uri: posts.objectUri, content: posts.content, parent: posts.replyParentUri, authorId: users.webId, authorName: users.name })
      .from(posts).innerJoin(users, eq(posts.authorId, users.id)).where(and(inArray(posts.objectUri, wanted), eq(posts.isPublic, true))),
  ])
  // A post written here can also have come in as a copy: the one its author can edit stands.
  const byUri = new Map([...remote, ...own].flatMap(row => row.uri ? [[row.uri, { ...row, uri: row.uri }] as const] : []))
  return [...byUri.values()]
}
