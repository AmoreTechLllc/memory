/**
 * The first paragraph of Wikipedia articles, as their authors wrote it (CC BY-SA 4.0: always shown with a link to the
 * article). Asked for behind the readers, for things already in the news, so Wikipedia never learns who reads what.
 */
import { readJsonBodyCapped } from '../utils/readJsonBodyCapped'
import { secureFetch } from '../utils/secureFetch'
import { noteAnswer, throwIfRefused, wikimediaClient } from './wikidata'

/** The most articles whose beginnings Wikipedia gives in one answer. */
export const ARTICLES_PER_QUESTION = 20
const MAX_LENGTH = 1_200
const MAX_BYTES = 2_000_000
const TIMEOUT_MS = 20_000

/** An article's title, from its address on the Wikipedia of that language. */
export function titleOf(language: string, address: string): string | null {
  try {
    const { hostname, pathname } = new URL(address)
    if (hostname !== `${language}.wikipedia.org` || !pathname.startsWith('/wiki/')) return null
    const title = decodeURIComponent(pathname.slice('/wiki/'.length)).replace(/_/g, ' ').trim()
    return title && !title.includes('|') ? title : null
  } catch {
    return null
  }
}

/** The first paragraph, without what is left of the pronunciations and notes that plain text leaves out. */
export function firstParagraph(extract: string): string | null {
  const paragraph = extract.split('\n').map(line => line.trim()).find(Boolean)
    ?.replace(/([(（])[\s;,、；]+/g, '$1').replace(/\s*[(（]\s*[)）]/g, '').replace(/\s{2,}/g, ' ').trim()
  if (!paragraph) return null
  if (paragraph.length <= MAX_LENGTH) return paragraph
  const cut = paragraph.slice(0, MAX_LENGTH)
  return `${cut.slice(0, cut.lastIndexOf(' ') > MAX_LENGTH / 2 ? cut.lastIndexOf(' ') : MAX_LENGTH).replace(/[\uD800-\uDBFF]$/, '')}…`
}

/** First paragraphs by Wikidata item, from an answer; null when it isn't one. Exported for tests. */
export function readIntros(answer: Record<string, unknown> | null): Map<string, string> | null {
  const pages = (answer?.query as { pages?: unknown } | undefined)?.pages
  if (!Array.isArray(pages)) return null
  const found = new Map<string, string>()
  for (const page of pages as { extract?: unknown, pageprops?: { wikibase_item?: unknown } }[]) {
    const item = page?.pageprops?.wikibase_item
    const intro = typeof page?.extract === 'string' ? firstParagraph(page.extract) : null
    // An article moved or merged since is about another item, and then isn't taken for this one.
    if (typeof item === 'string' && intro) found.set(item, intro)
  }
  return found
}

export type AskIntros = (language: string, titles: readonly string[]) => Promise<Map<string, string>>

export const askIntros: AskIntros = async (language, titles) => {
  const query = new URLSearchParams({
    action: 'query', format: 'json', formatversion: '2', redirects: '1', maxlag: '5', prop: 'extracts|pageprops', ppprop: 'wikibase_item',
    exintro: '1', explaintext: '1', exlimit: String(ARTICLES_PER_QUESTION), titles: titles.join('|'),
  })
  throwIfRefused()
  const { response } = await secureFetch(`https://${language}.wikipedia.org/w/api.php?${query}`, {
    headers: { 'Accept': 'application/json', 'User-Agent': wikimediaClient('PaperEntities') },
    timeoutMs: TIMEOUT_MS,
    signal: AbortSignal.timeout(TIMEOUT_MS),
    maxRedirects: 0,
  })
  noteAnswer(response.status)
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    throw new Error(`Wikipedia answered ${response.status}`)
  }
  const found = readIntros(await readJsonBodyCapped(response, MAX_BYTES))
  if (!found) throw new Error('Wikipedia\'s answer was too long or something else')
  return found
}
