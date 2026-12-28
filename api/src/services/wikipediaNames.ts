/**
 * What a name means on Wikipedia, for names Wikidata's labels don't settle. The article a name leads to is what its
 * authors agreed most people mean by it: "Trump" leads to the president and not to the card game term, and a name
 * several people share leads to a list of meanings, which settles nothing.
 */
import { readJsonBodyCapped } from '../utils/readJsonBodyCapped'
import { secureFetch } from '../utils/secureFetch'
import { noteAnswer, throwIfRefused, wikimediaClient } from './wikidata'

/** Titles Wikipedia takes in one question. */
export const TITLES_PER_QUESTION = 50
const ARTICLES_FOUND = 5
const MAX_BYTES = 1_000_000
const TIMEOUT_MS = 20_000
const ITEM = /^Q[1-9][0-9]{0,14}$/

type Json = Record<string, unknown>
const isJson = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value)
const jsonList = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isJson) : [])

/** The Wikidata item of an article; null for a list of meanings, and where there is no article. */
function itemOfPage(page: Json): string | null {
  const props = isJson(page.pageprops) ? page.pageprops : {}
  return page.missing === true || 'disambiguation' in props || typeof props.wikibase_item !== 'string' || !ITEM.test(props.wikibase_item) ? null : props.wikibase_item
}

/** The item each of these titles leads to, from an answer; null when it isn't one. Exported for tests. */
export function readTitles(answer: Json | null, titles: readonly string[]): Map<string, string> | null {
  const query = isJson(answer?.query) ? answer.query : null
  if (!query || !Array.isArray(query.pages)) return null
  const next = new Map([...jsonList(query.normalized), ...jsonList(query.redirects)].map(({ from, to }) => [from, to] as [unknown, unknown]))
  const items = new Map(jsonList(query.pages).map(page => [page.title as unknown, itemOfPage(page)]))
  return new Map(titles.flatMap(title => {
    let at: unknown = title
    // Changed capitals, then at most a redirect: more steps than that would be a circle.
    for (let step = 0; step < 3 && next.has(at); step += 1) at = next.get(at)
    const item = items.get(at)
    return item ? [[title, item] as [string, string]] : []
  }))
}

/** The items of the articles a search found, best first; null when the answer isn't one. Exported for tests. */
export function readFound(answer: Json | null): string[] | null {
  if (!isJson(answer) || 'error' in answer) return null
  const pages = isJson(answer.query) ? jsonList(answer.query.pages) : []
  return pages.sort((a, b) => Number(a.index) - Number(b.index)).flatMap(page => itemOfPage(page) ?? [])
}

async function askWikipedia(language: string, query: Record<string, string>): Promise<Json | null> {
  const parameters = new URLSearchParams({ action: 'query', format: 'json', formatversion: '2', maxlag: '5', prop: 'pageprops', ppprop: 'wikibase_item|disambiguation', ...query })
  throwIfRefused()
  const { response } = await secureFetch(`https://${language}.wikipedia.org/w/api.php?${parameters}`, {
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
  return await readJsonBodyCapped(response, MAX_BYTES)
}

export type AskTitles = (language: string, titles: readonly string[]) => Promise<Map<string, string>>
export const askTitles: AskTitles = async (language, titles) => {
  const found = readTitles(await askWikipedia(language, { redirects: '1', titles: titles.join('|') }), titles)
  if (!found) throw new Error('Wikipedia\'s answer was too long or something else')
  return found
}

export type FindArticles = (name: string) => Promise<string[]>
/** Articles that say this name, for someone no label or title is called exactly so. They are only where to look. */
export const findArticles: FindArticles = async name => {
  const found = readFound(await askWikipedia('en', { generator: 'search', gsrsearch: `"${name.replace(/["\\]/g, ' ')}"`, gsrlimit: String(ARTICLES_FOUND) }))
  if (!found) throw new Error('Wikipedia\'s answer was too long or something else')
  return found
}

/** How many Wikipedias have to agree where one of them, other than the English one, takes a name for something else. */
const AGREEING = 3

/** The item most Wikipedias mean, where at most one differs: "Japan" is a band in Spanish and the country in the others. */
function agreedOn(meant: ReadonlyMap<string, string>): string | null {
  const counts = new Map<string, number>()
  for (const item of meant.values()) counts.set(item, (counts.get(item) ?? 0) + 1)
  const [best] = [...counts].sort((a, b) => b[1] - a[1])
  if (!best) return null
  const differing = meant.size - best[1]
  // English says whether a word also starts a sentence as itself: "Apple" there is the fruit.
  return !differing || (differing === 1 && best[1] >= AGREEING && meant.get('en') === best[0]) ? best[0] : null
}

/**
 * The one item each of these names means on the Wikipedias that have an article called so; names they differ on are left
 * out. What Wikidata alone takes a name for counts as one more opinion.
 */
export async function mainMeanings(names: readonly string[], languages: readonly string[], question: AskTitles, pause: number, wikidata: ReadonlyMap<string, string> = new Map()): Promise<Map<string, string>> {
  const titles = names.filter(name => !/[|#<>[\]{}]/.test(name))
  const meanings = new Map([...wikidata].map(([name, item]) => [name, new Map([['wikidata', item]])]))
  for (const language of languages) {
    for (let at = 0; at < titles.length; at += TITLES_PER_QUESTION) {
      for (const [name, item] of await question(language, titles.slice(at, at + TITLES_PER_QUESTION))) meanings.set(name, (meanings.get(name) ?? new Map<string, string>()).set(language, item))
      await Bun.sleep(pause)
    }
  }
  return new Map([...meanings].flatMap(([name, meant]) => {
    const item = agreedOn(meant)
    return item ? [[name, item] as [string, string]] : []
  }))
}
