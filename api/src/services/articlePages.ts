/**
 * The web address of a Standard.site article whose record names its publication by at:// address: it is in the
 * publication's own record, which has to be read first. The article is stored without waiting for that, and shows
 * no link until it is known.
 */
import { and, eq, isNull } from 'drizzle-orm'
import { db } from '../db/client'
import { atPosts } from '../db/atBridgeSchema'
import { parseAtRecordUri } from './atprotoRecords'
import { PAGE_AUTHOR_SOURCES, type PageAuthorSources } from './pageAuthors'
import { DOCUMENT, documentPage, PUBLICATION, publicationRef } from './standardSite'

/** One is looked up at a time; with this many waiting, further ones stay without a link. */
const MAX_WAITING = 500
/** The column's length. */
const MAX_LENGTH = 3072

/** The page a document's own records give it, or null. */
export async function articlePage(atUri: string, record: PageAuthorSources['record'] = PAGE_AUTHOR_SOURCES.record): Promise<string | null> {
  const ref = parseAtRecordUri(atUri)
  if (ref?.collection !== DOCUMENT) return null
  const document = await record(ref.did, DOCUMENT, ref.rkey)
  if (typeof document?.site !== 'string') return null
  const publication = publicationRef(document.site)
  const site = publication ? (await record(publication.did, PUBLICATION, publication.rkey))?.url : document.site
  const page = typeof site === 'string' ? documentPage(site, typeof document.path === 'string' ? document.path : null)?.href : null
  return page && page.length <= MAX_LENGTH ? page : null
}

let waiting = 0
let last: Promise<void> = Promise.resolve()

/** Gives a stored article its page's address, soon. */
export function findArticlePage(atUri: string): void {
  if (waiting >= MAX_WAITING) return
  waiting += 1
  last = last.then(async () => {
    const page = await articlePage(atUri)
    if (page) await db.update(atPosts).set({ canonicalUrl: page }).where(and(eq(atPosts.atUri, atUri), isNull(atPosts.canonicalUrl)))
  }).catch((error) => {
    console.warn('[articlePages] an article\'s address could not be found:', error instanceof Error ? error.message : error)
  }).finally(() => { waiting -= 1 })
}
