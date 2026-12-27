/**
 * An author's other articles, newest first, from what is public about them:
 *  - their Standard.site documents, in their own ATProto repository;
 *  - articles they published here, or over ActivityPub or ATProto, that Memory has;
 *  - pages whose creator tag names them, confirmed from both sides (pageAuthors.ts). Those are kept only once people
 *    share the page publicly: a preview alone can be of a page nobody is meant to find.
 */
import { createHash } from 'node:crypto'
import { and, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { apRemotePosts, atPosts, creditedPages } from '../db/atBridgeSchema'
import { posts, users } from '../db/schema'
import { isPublicHttpUrl } from '../utils/urlGuards'
import { fetchLinkPreview, type LinkPreviewResult } from './LinkPreviewService'
import { publicProfile } from './AccountProfiles'
import { PAGE_AUTHOR_SOURCES, type PageAuthorSources } from './pageAuthors'
import { documentPage, PUBLICATION, publicationRef } from './standardSite'

export const MAX_ARTICLES = 20
const KEEP_MS = 5 * 60_000
const MAX_KEPT = 1_000
const NOTE_AGAIN_MS = 60 * 60_000
const MAX_NOTED = 5_000

export interface AuthorArticle {
  url: string
  title: string
  description: string | null
  publishedAt: string | null
}

const text = (value: unknown, most: number) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, most) : '')

/** Under one key, however the address is written. */
function keyOf(address: string): string {
  const url = new URL(address)
  return `${url.host.replace(/^www\./, '')}${url.pathname.replace(/\/+$/, '')}${url.search}`
}

/** One list without repeats, newest first; undated ones last. Exported for tests. */
export function mergeArticles(lists: AuthorArticle[][], now = Date.now()): AuthorArticle[] {
  const byPage = new Map<string, AuthorArticle>()
  for (const article of lists.flat()) {
    if (!article.title || !isPublicHttpUrl(article.url)) continue
    // Not out yet.
    if (article.publishedAt && Date.parse(article.publishedAt) > now) continue
    const key = keyOf(article.url)
    const known = byPage.get(key)
    byPage.set(key, known ? { ...known, description: known.description ?? article.description, publishedAt: known.publishedAt ?? article.publishedAt } : article)
  }
  const time = ({ publishedAt }: AuthorArticle) => (publishedAt ? Date.parse(publishedAt) : 0)
  return [...byPage.values()].sort((a, b) => time(b) - time(a)).slice(0, MAX_ARTICLES)
}

/** The account's Standard.site documents that have a page of their own. Exported for tests. */
export async function documentsOf(did: string, sources: Pick<PageAuthorSources, 'documents' | 'record'> = PAGE_AUTHOR_SOURCES): Promise<AuthorArticle[]> {
  const sites = new Map<string, Promise<string | null>>()
  const siteOf = (site: string) => {
    const publication = publicationRef(site)
    if (!publication) return Promise.resolve(site.startsWith('at://') ? null : site)
    const read = sites.get(site) ?? sources.record(publication.did, PUBLICATION, publication.rkey).then(value => text(value?.url, 2048) || null).catch(() => null)
    sites.set(site, read)
    return read
  }
  // The first part holds the newest, more than are shown.
  for await (const documents of sources.documents(did)) {
    const found = await Promise.all(documents.map(async ({ value }): Promise<AuthorArticle | null> => {
      const path = text(value.path, 2048)
      const at = text(value.site, 2048)
      const site = path && at ? await siteOf(at) : null
      const page = site && documentPage(site, path)
      const published = Date.parse(text(value.publishedAt, 64))
      return page ? {
        url: page.href, title: text(value.title, 300), description: text(value.description, 500) || null,
        publishedAt: Number.isFinite(published) ? new Date(published).toISOString() : null,
      } : null
    }))
    return found.filter((article): article is AuthorArticle => article !== null)
  }
  return []
}

type Row = { url: string | null, title: string | null, description: string | null, at: Date | null }
const toArticle = ({ url, title, description, at }: Row): AuthorArticle =>
  ({ url: url ?? '', title: text(title, 300), description: text(description?.replace(/<[^>]*>/g, ' '), 500) || null, publishedAt: at?.toISOString() ?? null })

/** What Memory has by the account. Exported for tests. */
export async function knownTo({ uri, did }: { uri: string | null, did: string | null }): Promise<AuthorArticle[]> {
  const ids = [uri, did].filter((id): id is string => !!id)
  const [local, remote, atproto, credited] = await Promise.all([
    uri ? db.select({ url: posts.canonicalUrl, title: posts.name, description: posts.summary, at: posts.createdAt }).from(posts).innerJoin(users, eq(users.id, posts.authorId))
      .where(and(eq(users.webId, uri), eq(posts.postType, 'article'), eq(posts.isPublic, true), eq(posts.sensitive, false), isNotNull(posts.canonicalUrl), isNotNull(posts.name)))
      .orderBy(desc(posts.createdAt)).limit(MAX_ARTICLES) : [],
    uri ? db.select({ url: apRemotePosts.canonicalUrl, title: apRemotePosts.title, description: apRemotePosts.summary, at: apRemotePosts.createdAt }).from(apRemotePosts)
      .where(and(eq(apRemotePosts.authorWebId, uri), eq(apRemotePosts.postType, 'article'), eq(apRemotePosts.isPublic, true), eq(apRemotePosts.sensitive, false),
        isNull(apRemotePosts.deletedAt), isNotNull(apRemotePosts.canonicalUrl), isNotNull(apRemotePosts.title)))
      .orderBy(desc(apRemotePosts.createdAt)).limit(MAX_ARTICLES) : [],
    did ? db.select({ url: atPosts.canonicalUrl, title: atPosts.title, description: atPosts.summary, at: atPosts.createdAt }).from(atPosts)
      .where(and(eq(atPosts.authorDid, did), eq(atPosts.postType, 'article'), eq(atPosts.isPublic, true), isNotNull(atPosts.canonicalUrl), isNotNull(atPosts.title)))
      .orderBy(desc(atPosts.createdAt)).limit(MAX_ARTICLES) : [],
    // When the page was published isn't known, only when it was first shared here. A page has a row for each of the ids.
    db.select({ url: creditedPages.url, title: creditedPages.title, description: creditedPages.description, at: sql<null>`NULL` }).from(creditedPages)
      .where(inArray(creditedPages.authorId, ids)).orderBy(desc(creditedPages.seenAt)).limit(MAX_ARTICLES * ids.length),
  ])
  return [...local, ...remote, ...atproto, ...credited].map(toArticle)
}

const kept = new Map<string, { until: number, articles: Promise<AuthorArticle[]> }>()

/** The author's articles, by any id their profile opens with; one part that can't be read leaves the others. */
export function authorArticles(id: string): Promise<AuthorArticle[]> {
  const known = kept.get(id)
  if (known && Date.now() < known.until) return known.articles
  const articles = (async () => {
    const { uri, did } = await publicProfile(id)
    const parts = await Promise.allSettled([did ? documentsOf(did) : [], knownTo({ uri, did })])
    if (parts.every(part => part.status === 'rejected')) throw (parts[0] as PromiseRejectedResult).reason
    return mergeArticles(parts.map(part => (part.status === 'fulfilled' ? part.value : [])))
  })()
  articles.catch(() => kept.delete(id))
  kept.delete(id)
  if (kept.size >= MAX_KEPT) kept.delete(kept.keys().next().value as string)
  kept.set(id, { until: Date.now() + KEEP_MS, articles })
  return articles
}

const noted = new Map<string, number>()

/** Keeps who made a page that people share publicly, for the author's list. Never holds up or fails the caller. */
export async function noteCredits(address: string, read: (url: string) => Promise<LinkPreviewResult> = fetchLinkPreview): Promise<void> {
  const now = Date.now()
  if ((noted.get(address) ?? 0) > now) return
  noted.delete(address)
  if (noted.size >= MAX_NOTED) noted.delete(noted.keys().next().value as string)
  noted.set(address, now + NOTE_AGAIN_MS)
  try {
    const { url, title, description, authors } = await read(address)
    const ids = [...new Set((authors ?? []).flatMap(({ uri, did, other }) => [uri, did, other?.uri, other?.did]))].filter((id): id is string => !!id && id.length <= 2048)
    if (!ids.length || !isPublicHttpUrl(url) || url.length > 2048) return
    await db.insert(creditedPages)
      .values(ids.map(authorId => ({ key: createHash('sha256').update(`${authorId}\n${url}`).digest('hex'), authorId, url, title: text(title, 300), description: text(description, 500) || null })))
      .onConflictDoUpdate({ target: creditedPages.key, set: { title: sql`excluded.title`, description: sql`excluded.description` } })
  } catch (error) {
    console.warn('[authorArticles] a page\'s authors were not kept:', error instanceof Error ? error.message : error)
  }
}
