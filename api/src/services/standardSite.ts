/**
 * Standard.site articles (https://standard.site): a `site.standard.document` record in its author's own ATProto
 * repository, and the `site.standard.publication` it appears in. A document gives its page as `site` (the
 * publication's at:// address, or a web address) and `path`.
 */
import { parseAtRecordUri, type AtRecordUri } from './atprotoRecords'

export const DOCUMENT = 'site.standard.document'
export const PUBLICATION = 'site.standard.publication'

export const isStandardSite = (collection: string) => collection.startsWith('site.standard.')

/** A publication's at:// address in parts, or null for any other address. */
export function publicationRef(uri: string | null | undefined): AtRecordUri | null {
  const ref = uri?.startsWith('at://') ? parseAtRecordUri(uri) : null
  return ref?.collection === PUBLICATION ? ref : null
}

const trimmedPath = (path: string) => path.replace(/\/+$/, '')

function webAddress(site: string): URL | null {
  try {
    const base = new URL(site)
    return (base.protocol === 'https:' || base.protocol === 'http:') && !base.username && !base.password ? base : null
  } catch {
    return null
  }
}

/** The page of a document: its publication's web address with the document's path; null when that leaves the site. */
export function documentPage(site: string, path: string | null): URL | null {
  const base = webAddress(site)
  if (!base) return null
  if (!path) return base
  try {
    const page = new URL(`${base.origin}${trimmedPath(base.pathname)}/${path.replace(/^\/+/, '')}`)
    return page.origin === base.origin ? page : null
  } catch {
    return null
  }
}

/** Whether a page is in a publication: on its host, at its path or under it. */
export function isPageOf(page: URL, site: string): boolean {
  const base = webAddress(site)
  if (!base || base.host !== page.host) return false
  const root = trimmedPath(base.pathname)
  const here = trimmedPath(page.pathname)
  return here === root || here.startsWith(`${root}/`)
}

/**
 * Whether the query of a page's own address allows this page. Pages told apart only by their query (`/?p=12`) name it;
 * on any other page a query is a tracking tag. A site's front page with one can be either, so there it must be the same.
 */
export const sameQuery = (named: URL, page: URL): boolean =>
  named.search === page.search || (!named.search && trimmedPath(named.pathname) !== '')

/** Whether a document record is this page's: its site is the page's, and so is its path when it has one. */
export function isRecordOf(page: URL, site: string, path: string | null): boolean {
  if (!isPageOf(page, site)) return false
  if (!path) return true
  const named = documentPage(site, path)
  return !!named && sameQuery(named, page) && trimmedPath(named.pathname) === trimmedPath(page.pathname)
}
