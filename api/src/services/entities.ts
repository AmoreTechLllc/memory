/**
 * People, places and other things named in the headlines of pages that trend in Paper, as Wikidata knows them.
 *
 * Headlines are never held up: what is known already comes with them, and names not looked up yet are asked for behind
 * whoever opened Explore, many in one question, and kept. Wikidata only gets names from public headlines of pages many
 * people shared, never who reads them, and a reader opening an entity's page asks it nothing.
 */
import { createHash } from 'node:crypto'
import { and, desc, eq, gt, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { entities, entityAccounts, entityNames, entityPages } from '../db/atBridgeSchema'
import { isPublicHttpUrl } from '../utils/urlGuards'
import { FEDI_HANDLE, isDid } from './AccountProfiles'
import { abbreviates, type FoundName, isAbbreviation, knownEnough, meantBy, type NamedItem, namePhrases, namesIn } from './entityNames'
import { BLUESKY_HANDLE, MAX_LISTED, parseCsv } from './siteAccounts'
import { byStory, type Coverage } from './newsStories'
import { askWikidata, mayAskWikidata } from './wikidata'
import { askTitles, type AskTitles, findArticles, mainMeanings } from './wikipediaNames'
import { ARTICLES_PER_QUESTION, askIntros, type AskIntros, titleOf } from './wikipediaIntros'
import { serverStanding } from './serverBlocks'

export type EntityKind = 'person' | 'place' | 'organization' | 'work' | 'event'
export type Entity = typeof entities.$inferSelect & { kind: EntityKind | null }
export const ENTITY_ID = /^Q[1-9][0-9]{0,14}$/

/** Languages names are looked up and described in: those of the API, and "mul", which is Wikidata's for all of them. */
export const LANGUAGES = ['en', 'es', 'fr', 'de', 'pt', 'ja', 'mul'] as const
/** Fewer pages about an item than this say that hardly anyone would know who is meant. */
const LEAST_LINKS = 5
const KEEP_NAMES_DAYS = 30
const KEEP_ENTITIES_DAYS = 30
export const KEEP_PAGES_DAYS = 14
/** Shorter than the rest: anyone can edit an article, and a mistake about someone shouldn't stay for a month. */
const KEEP_INTROS_DAYS = 3
/** Names in one question: each is asked for in every language, and Wikidata refuses questions that are too long. */
const NAMES_PER_QUESTION = 100
const ITEMS_PER_QUESTION = 150
const ITEMS_PER_NAME = 5
const MAX_WAITING = 1_500
/** Between two questions, and after one that failed. */
const PAUSE_MS = 10_000
const REST_MS = 30 * 60_000
const TIMEOUT_MS = 60_000
const MAX_BYTES = 10_000_000
const MAX_STORIES = 30
const MAX_OTHERS = 8

export const literal = (text: string) => `"${text.replace(/[\\"]/g, '\\$&')}"`
export const PREFIXES = `PREFIX wd: <http://www.wikidata.org/entity/> PREFIX wdt: <http://www.wikidata.org/prop/direct/>
PREFIX wikibase: <http://wikiba.se/ontology#> PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX skos: <http://www.w3.org/2004/02/skos/core#> PREFIX schema: <http://schema.org/>
`

/**
 * Every item called one of these names. Exported for tests.
 * Labels and other names are asked for apart: together, as `rdfs:label|skos:altLabel`, Wikidata reads all there are,
 * which takes 10 seconds instead of a fifth of one.
 */
export const namesQuery = (names: readonly string[]) => {
  const those = `VALUES ?name { ${names.flatMap(name => LANGUAGES.map(language => `${literal(name)}@${language}`)).join(' ')} }`
  const called = ['rdfs:label', 'skos:altLabel'].map(property => `{ ${those} ?item ${property} ?name . }`).join('\n  UNION ')
  return `${PREFIXES}SELECT DISTINCT ?name ?item ?links WHERE {
  ${called}
  ?item wikibase:sitelinks ?links . FILTER(?links >= ${LEAST_LINKS})
}`
}

const TIES = '(wdt:P108|wdt:P1416|^wdt:P112)'
const MAX_TIES = 20
/** LinkedIn, GitHub, ORCID and Google Scholar. */
const PROFILE_SITES = [['P6634', 'linkedin.com/in/'], ['P2037', 'github.com/'], ['P496', 'orcid.org/'], ['P1960', 'scholar.google.com/citations?user=']] as const
const MAX_PROFILES = 8

/** What Wikidata says about these items, a fact per row. Exported for tests. */
export const itemsQuery = (items: readonly string[]) => {
  const those = `VALUES ?item { ${items.map(item => `wd:${item}`).join(' ')} }`
  const spoken = `FILTER(${LANGUAGES.map(language => `LANG(?value) = "${language}"`).join(' || ')})`
  const facts = [
    ['kind', '?item wdt:P31 ?value'], ['above', '?item wdt:P279 ?value'],
    ['name', `?item rdfs:label ?value ${spoken}`], ['description', `?item schema:description ?value ${spoken}`],
    ['article', `?value schema:about ?item . ?value schema:isPartOf ?wiki . VALUES ?wiki { ${LANGUAGES.filter(language => language !== 'mul').map(language => `<https://${language}.wikipedia.org/>`).join(' ')} }`],
    ['died', '?item wdt:P570 ?value'], ['links', '?item wikibase:sitelinks ?value'],
    ['picture', '?item wdt:P18 ?value'], ['site', '?item wdt:P856 ?value'], ['bluesky', '?item wdt:P12361 ?value'], ['mastodon', '?item wdt:P4033 ?value'],
    // Who someone works for or belongs to, and what they founded.
    // Their pages where people show their work, as the address without https.
    ...PROFILE_SITES.map(([property, start]) => ['profile', `?item wdt:${property} ?id . BIND(CONCAT("${start}", STR(?id)) AS ?value)`] as const),
    ['tieSite', `?item ${TIES} ?of . ?of wdt:P856 ?value`], ['tieName', `?item ${TIES} ?of . ?of rdfs:label ?value ${spoken}`],
    ['place', '?item wdt:P31/wdt:P279* wd:Q56061 . BIND("" AS ?value)'], ['place', '?item wdt:P31/wdt:P279* wd:Q618123 . BIND("" AS ?value)'],
    ['organization', '?item wdt:P31/wdt:P279* wd:Q43229 . BIND("" AS ?value)'], ['work', '?item wdt:P31/wdt:P279* wd:Q17537576 . BIND("" AS ?value)'],
    ['event', '?item wdt:P31/wdt:P279* wd:Q1656682 . BIND("" AS ?value)'],
  ] as const
  return `${PREFIXES}SELECT DISTINCT ?item ?fact ?value (LANG(?value) AS ?language) WHERE {
  ${facts.map(([fact, where]) => `{ ${those} ${where} BIND("${fact}" AS ?fact) }`).join('\n  UNION ')}
}`
}

const HUMAN = 'Q5'
const COUNTRIES = new Set(['Q6256', 'Q3624078', 'Q7275', 'Q3336843'])
/** Pages listing meanings, given names and surnames, Wikimedia's own pages: things nobody writes a headline about. */
export const NOTHING = new Set(['Q4167410', 'Q202444', 'Q12308941', 'Q11879590', 'Q3409032', 'Q101352', 'Q4167836', 'Q13406463', 'Q11266439', 'Q22808320', 'Q66480858'])
export const itemOf = (uri: string | undefined) => /^https?:\/\/www\.wikidata\.org\/entity\/(Q[1-9][0-9]{0,14})$/.exec(uri ?? '')?.[1] ?? null

/** The names in an answer to namesQuery, best known first; null when it isn't one. Exported for tests. */
export function readNames(csv: string): Map<string, NamedItem[]> | null {
  const [head, ...rows] = parseCsv(csv) ?? []
  if (head?.join() !== 'name,item,links') return null
  const found = new Map<string, NamedItem[]>()
  for (const [name = '', uri, count] of rows) {
    const item = itemOf(uri)
    const links = Math.floor(Number(count))
    if (!name || !item || !(links >= LEAST_LINKS)) continue
    const items = found.get(name) ?? []
    found.set(name, items)
    if (!items.some(other => other.item === item)) items.push({ item, links })
  }
  for (const [name, items] of found) found.set(name, items.sort((a, b) => b.links - a.links).slice(0, ITEMS_PER_NAME))
  return found
}

/** The items in an answer to itemsQuery; null when it isn't one. Exported for tests. */
export function readItems(csv: string): Omit<Entity, 'readAt' | 'intros' | 'introsReadAt'>[] | null {
  const [head, ...rows] = parseCsv(csv) ?? []
  if (head?.join() !== 'item,fact,value,language') return null
  const found = new Map<string, Map<string, { value: string, language: string }[]>>()
  for (const [uri, fact = '', value = '', language = ''] of rows) {
    const item = itemOf(uri)
    if (!item) continue
    const facts = found.get(item) ?? new Map<string, { value: string, language: string }[]>()
    found.set(item, facts)
    facts.set(fact, [...facts.get(fact) ?? [], { value, language }])
  }
  return [...found].map(([item, facts]) => {
    const values = (fact: string) => (facts.get(fact) ?? []).map(({ value }) => value)
    const byLanguage = (fact: string, most: number) => Object.fromEntries((facts.get(fact) ?? []).map(({ value, language }) => [language, value.slice(0, most)]))
    const kinds = values('kind').map(uri => itemOf(uri)).filter((kind): kind is string => kind !== null)
    const names = byLanguage('name', 200)
    const kind = !kinds.length || !Object.keys(names).length || facts.has('above') || kinds.some(entry => NOTHING.has(entry)) || (kinds.includes(HUMAN) && longDead(values('died'), Number(values('links')[0]))) ? null
      : kinds.includes(HUMAN) ? 'person'
        : (['place', 'organization', 'work', 'event'] as const).find(fact => facts.has(fact)) ?? null
    // A person's or place's one picture; of several, Wikidata's order says nothing.
    const picture = values('picture').map(pictureName).find(name => name !== null) ?? null
    const site = values('site').find(address => isPublicHttpUrl(address)) ?? null
    return {
      item, kind, country: kinds.some(entry => COUNTRIES.has(entry)), names, descriptions: byLanguage('description', 300),
      articles: Object.fromEntries(values('article').flatMap(address => {
        const language = /^https:\/\/([a-z]+)\.wikipedia\.org\/wiki\/\S+$/.exec(address)?.[1]
        return language ? [[language, address]] : []
      })),
      picture, site: site && site.length <= 2048 ? site : null,
      // One more than are looked at, so that too many are seen to be too many.
      bluesky: [...new Set(values('bluesky').map(handle => handle.trim().replace(/^@/, '')).filter(handle => isDid(handle) || BLUESKY_HANDLE.test(handle.toLowerCase())))].slice(0, MAX_LISTED + 1),
      mastodon: [...new Set(values('mastodon').map(handle => handle.trim()).filter(handle => FEDI_HANDLE.test(handle)))].slice(0, MAX_LISTED + 1),
      links: Math.max(0, Math.floor(Number(values('links')[0] ?? 0)) || 0),
      profiles: [...new Set(values('profile').filter(address => address.length <= 300 && isPublicHttpUrl(`https://${address}`)))].slice(0, MAX_PROFILES),
      tieSites: [...new Set(values('tieSite').filter(address => isPublicHttpUrl(address) && address.length <= 2048))].slice(0, MAX_TIES),
      tieNames: [...new Set(values('tieName').map(name => name.slice(0, 200)))].slice(0, MAX_TIES * 3),
    }
  })
}

/** Someone little known who died long ago is hardly in the news: the headline means another person of that name. */
const LONG_AGO_YEARS = 20
const FAMOUS_LINKS = 100
const longDead = (dates: readonly string[], links: number) =>
  links < FAMOUS_LINKS && dates.some(date => Number(/^-?\d+/.exec(date)?.[0]) < new Date().getUTCFullYear() - LONG_AGO_YEARS)

/** The file name of a picture on Commons, from the address Wikidata gives. */
function pictureName(address: string): string | null {
  try {
    const name = decodeURIComponent(/\/Special:FilePath\/([^/?#]+)$/.exec(address)?.[1] ?? '')
    return /\.(jpe?g|png|webp|svg)$/i.test(name) && name.length <= 512 ? name : null
  } catch {
    return null
  }
}

// ---- Looking names up behind the readers

export type Ask = (query: string) => Promise<string | null>
const ask: Ask = query => askWikidata('PaperEntities', query, { timeoutMs: TIMEOUT_MS, maxBytes: MAX_BYTES })

/** Does one thing after the other, in the order they came. */
function line() {
  let turn: Promise<unknown> = Promise.resolve()
  return <T>(work: () => Promise<T>): Promise<T> => {
    const mine = turn.then(work)
    turn = mine.catch(() => undefined)
    return mine
  }
}
/**
 * Wikimedia wants a client to ask one thing after the other. The long work for headlines, with its pauses, has one line,
 * and the few short questions about an account someone just opened have their own, so at most two are asked at a time.
 */
const inTurn = line()
const forReader = line()
const READER_TIMEOUT_MS = 15_000
export const askNow: Ask = query => forReader(() => askWikidata('PaperEntities', query, { timeoutMs: READER_TIMEOUT_MS, maxBytes: MAX_BYTES }))
const askTitlesNow: AskTitles = (language, titles) => forReader(() => askTitles(language, titles))
const askIntrosNow: AskIntros = (language, titles) => forReader(() => askIntros(language, titles))

const waiting = new Set<string>()
let working: Promise<void> | null = null
let restUntil = 0

const recent = (days: number) => sql`now() - make_interval(days => ${days})`

/** What is kept about these names; those missing were never asked for, or too long ago. */
async function keptNames(names: readonly string[]): Promise<Map<string, NamedItem[]>> {
  if (!names.length) return new Map()
  const rows = await db.select({ name: entityNames.name, items: entityNames.items }).from(entityNames)
    .where(and(inArray(entityNames.name, [...names]), gt(entityNames.readAt, recent(KEEP_NAMES_DAYS))))
  return new Map(rows.map(({ name, items }) => [name, items]))
}

const meantItems = (names: Iterable<[string, NamedItem[]]>) => [...new Set([...names].flatMap(([name, items]) => meantBy(name, items) ?? []))]

async function keptEntities(items: readonly string[]): Promise<Map<string, Entity>> {
  if (!items.length) return new Map()
  const rows = await db.select().from(entities).where(and(inArray(entities.item, [...items]), gt(entities.readAt, recent(KEEP_ENTITIES_DAYS))))
  return new Map(rows.map(row => [row.item, row as Entity]))
}

/** Asks what these items are, for those not kept yet. */
export async function describe(items: readonly string[], question: Ask = ask, pause = PAUSE_MS): Promise<Map<string, Entity>> {
  const described = await keptEntities(items)
  const unread = items.filter(item => !described.has(item))
  if (!unread.length) return described
  for (let at = 0; at < unread.length; at += ITEMS_PER_QUESTION) {
    const batch = unread.slice(at, at + ITEMS_PER_QUESTION)
    const answer = await question(itemsQuery(batch))
    const found = answer === null ? null : readItems(answer)
    if (!found) throw new Error('the answer about items was cut off or something else')
    // Nothing is said about an item that was merged or deleted; it is asked again a day later, not each time it comes up.
    const silent = batch.filter(item => !found.some(entity => entity.item === item))
    if (silent.length) await db.insert(entities).values(silent.map(item => ({ item, names: {}, descriptions: {}, articles: {}, bluesky: [], mastodon: [], readAt: recent(KEEP_ENTITIES_DAYS - 1) }))).onConflictDoUpdate({ target: entities.item, set: { readAt: sql`excluded.read_at` } })
    if (found.length) await db.insert(entities).values(found).onConflictDoUpdate({
      target: entities.item,
      set: Object.fromEntries([...['kind', 'country', 'names', 'descriptions', 'articles', 'picture', 'site', 'bluesky', 'mastodon', 'links'].map(column => [column, sql.raw(`excluded.${column}`)]),
        ['profiles', sql`excluded.profiles`], ['tieSites', sql`excluded.tie_sites`], ['tieNames', sql`excluded.tie_names`], ['readAt', sql`now()`]]),
    })
    await Bun.sleep(pause)
  }
  return keptEntities(items)
}

const WIKIPEDIA_PAUSE_MS = 1_000

/**
 * Adds what Wikipedia takes a name for where Wikidata has nothing called so, or several things. Of one word it is always
 * asked: the item best known by the label "Trump" is a card in a game, as the president's isn't called just that.
 */
async function settle(names: readonly string[], found: ReadonlyMap<string, NamedItem[]>, titles: AskTitles, pause: number): Promise<Map<string, NamedItem[]> | null> {
  const meant = new Map(names.flatMap(name => {
    const item = meantBy(name, found.get(name) ?? [])
    return item ? [[name, item] as [string, string]] : []
  }))
  const open = names.filter(name => !name.includes(' ') || !meant.has(name))
  const clear = new Map([...meant].filter(([name]) => !name.includes(' ')))
  try {
    const mains = await mainMeanings(open, LANGUAGES.filter(language => language !== 'mul'), titles, Math.min(pause, WIKIPEDIA_PAUSE_MS), clear)
    return new Map(names.map(name => {
      const items = found.get(name) ?? []
      const main = mains.get(name)
      if (!main && clear.has(name)) return [name, unsettled(items)]
      return [name, main ? [{ item: main, links: items.find(({ item }) => item === main)?.links ?? 0, main: true as const }, ...items.filter(({ item }) => item !== main)] : items]
    }))
  } catch (error) {
    console.warn('[entities] Wikipedia could not settle names:', error instanceof Error ? error.message : error)
    return null
  }
}

const unsettled = (items: readonly NamedItem[]): NamedItem[] => items.map((item, at) => (at ? item : { ...item, unsettled: true }))

/** Asks for names and then for what they mean. Exported for tests. */
export async function lookUp(names: readonly string[], question: Ask = ask, pause = PAUSE_MS, titles: AskTitles = askTitles): Promise<void> {
  await describe(meantItems(await nameItems(names, question, pause, titles)), question, pause)
}

/** Everything called by each of these names, asked for where it isn't kept. */
async function nameItems(names: readonly string[], question: Ask, pause: number, titles: AskTitles): Promise<Map<string, NamedItem[]>> {
  const known = await keptNames(names)
  const open = names.filter(name => !known.has(name))
  for (let at = 0; at < open.length; at += NAMES_PER_QUESTION) {
    const batch = open.slice(at, at + NAMES_PER_QUESTION)
    const answer = await question(namesQuery(batch))
    const found = answer === null ? null : readNames(answer)
    if (!found) throw new Error('the answer about names was cut off or something else')
    const settled = await settle(batch, found, titles, pause)
    // Without Wikipedia's word, a name still open is asked again a day later instead of a month, and one word means nothing yet.
    const unsure = (name: string) => !settled && (!name.includes(' ') || meantBy(name, found.get(name) ?? []) === null)
    const items = settled ?? new Map([...found].map(([name, called]) => [name, unsure(name) ? unsettled(called) : called]))
    const readAt = (name: string) => (unsure(name) ? recent(KEEP_NAMES_DAYS - 1) : sql`now()`)
    await db.insert(entityNames).values(batch.map(name => ({ name, items: items.get(name) ?? [], readAt: readAt(name) })))
      .onConflictDoUpdate({ target: entityNames.name, set: { items: sql`excluded.items`, readAt: sql`excluded.read_at` } })
    for (const name of batch) known.set(name, items.get(name) ?? [])
    await Bun.sleep(pause)
  }
  return known
}

/** Everything called so, the best known first, for someone a reader looks at. */
export async function calledNow(name: string): Promise<string[]> {
  return ((await nameItems([name], askNow, 0, askTitlesNow)).get(name) ?? []).map(({ item }) => item)
}

/** Articles that say this name, for someone a reader looks at. */
export const articlesNow = (name: string): Promise<string[]> => forReader(() => findArticles(name))

/** What these items are, with the first paragraphs about people, for someone a reader looks at. */
export async function describeNow(items: readonly string[]): Promise<Entity[]> {
  const found = [...(await describe(items, askNow, 0)).values()]
  const unread = found.filter(({ kind, introsReadAt }) => kind === 'person' && !introsReadAt)
  if (!unread.length) return found
  await readIntrosOf(unread, askIntrosNow, 0)
  return [...(await keptEntities(items)).values()]
}

function lookUpBehind(names: readonly string[]): void {
  if (!mayAskWikidata() || Date.now() < restUntil) return
  for (const name of names) if (waiting.size < MAX_WAITING) waiting.add(name)
  if (working || !waiting.size) return
  working = (async () => {
    const started = Date.now()
    let asked = 0
    try {
      while (waiting.size) {
        const batch = [...waiting].slice(0, NAMES_PER_QUESTION)
        await inTurn(() => lookUp(batch))
        asked += batch.length
        for (const name of batch) waiting.delete(name)
      }
      console.info('[entities] names looked up', { names: asked, tookMs: Date.now() - started })
    } catch (error) {
      restUntil = Date.now() + REST_MS
      waiting.clear()
      console.warn('[entities] names could not be looked up:', error instanceof Error ? error.message : error)
    } finally {
      working = null
    }
  })()
}

const INTROS_AT_ONCE = 100
const INTRO_PAUSE_MS = 1_000
const INTROS_EVERY_MS = 5 * 60_000
let readingIntros = false
let introsNotBefore = 0

/** Reads the first paragraphs of the articles about what was lately in the news. Exported for tests. */
export async function lookUpIntros(question: AskIntros = askIntros, pause = INTRO_PAUSE_MS): Promise<number> {
  const due = await db.select({ item: entities.item, articles: entities.articles }).from(entities).where(and(
    isNotNull(entities.kind),
    or(isNull(entities.introsReadAt), lt(entities.introsReadAt, recent(KEEP_INTROS_DAYS))),
    sql`EXISTS (SELECT 1 FROM ${entityPages} WHERE ${entityPages.items} @> ARRAY[${entities.item}]::text[])`,
  )).limit(INTROS_AT_ONCE)
  return readIntrosOf(due, question, pause)
}

/** Reads and keeps the first paragraphs of the articles about these. */
export async function readIntrosOf(due: readonly Pick<Entity, 'item' | 'articles'>[], question: AskIntros = askIntros, pause = INTRO_PAUSE_MS): Promise<number> {
  if (!due.length) return 0
  const intros = new Map(due.map(({ item }) => [item, {} as Record<string, string>]))
  for (const language of LANGUAGES.filter(language => language !== 'mul')) {
    const titles = due.flatMap(({ articles }) => titleOf(language, articles[language] ?? '') ?? [])
    for (let at = 0; at < titles.length; at += ARTICLES_PER_QUESTION) {
      for (const [item, intro] of await question(language, titles.slice(at, at + ARTICLES_PER_QUESTION))) {
        const those = intros.get(item)
        if (those) those[language] = intro
      }
      await Bun.sleep(pause)
    }
  }
  await db.transaction(async tx => {
    for (const [item, those] of intros) await tx.update(entities).set({ intros: those, introsReadAt: sql`now()` }).where(eq(entities.item, item))
  })
  return due.length
}

function lookUpIntrosBehind(): void {
  if (!mayAskWikidata() || readingIntros || Date.now() < introsNotBefore) return
  readingIntros = true
  introsNotBefore = Date.now() + INTROS_EVERY_MS
  void inTurn(() => lookUpIntros()).then(read => {
    if (read) console.info('[entities] first paragraphs read', { articles: read })
  }).catch(error => {
    introsNotBefore = Date.now() + REST_MS
    console.warn('[entities] first paragraphs could not be read:', error instanceof Error ? error.message : error)
  }).finally(() => { readingIntros = false })
}

// ---- What readers see

/** A name in a headline, as apps show it. */
export interface HeadlineName { id: string, start: number, length: number, name: string, description: string | null, kind: EntityKind, picture: string | null }

/** The reader's language first, then English, then any. */
export function inLanguage(values: Record<string, string>, languages: readonly string[]): string | null {
  for (const language of [...languages, 'en', 'mul']) if (values[language]) return values[language]!
  return Object.values(values)[0] ?? null
}

const pictureUrl = (file: string, width: number) => `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(file)}?width=${width}`

export type EntityName = Omit<HeadlineName, 'start' | 'length'>

const asName = (entity: Entity, languages: readonly string[]): EntityName => ({
  id: entity.item, name: inLanguage(entity.names, languages) ?? entity.item, description: inLanguage(entity.descriptions, languages),
  kind: entity.kind!, picture: entity.picture ? pictureUrl(entity.picture, 160) : null,
})

const fits = (entity: Entity | undefined, phrase: string, items: readonly NamedItem[]) =>
  !!entity?.kind && (!items.some(({ item, main }) => main && item === entity.item) || knownEnough(phrase, entity.links)) && (!isAbbreviation(phrase) || abbreviates(phrase, Object.values(entity.names)))

/**
 * The names in each of these headlines, as far as they are known. Never throws. `learn`: whether Wikidata is asked for the
 * others, behind the answer; only for headlines many people shared.
 */
export async function namesOf(titles: readonly string[], learn = true): Promise<{ found: FoundName, entity: Entity }[][]> {
  try {
    const phrases = [...new Set(titles.flatMap(namePhrases))]
    const names = await keptNames(phrases)
    const known = await keptEntities(meantItems(names))
    const open = !learn ? [] : phrases.filter(phrase => !names.has(phrase) || (meantBy(phrase, names.get(phrase)!) !== null && !known.has(meantBy(phrase, names.get(phrase)!)!)))
    if (open.length) lookUpBehind(open)
    return titles.map(title => namesIn(title, phrase => names.get(phrase) ?? [], (item, phrase) => fits(known.get(item), phrase, names.get(phrase) ?? [])).map(found => ({ found, entity: known.get(found.item)! })))
  } catch (error) {
    console.warn('[entities] names unavailable:', error instanceof Error ? error.message : error)
    return titles.map(() => [])
  }
}

export const asHeadlineNames = (names: readonly { found: FoundName, entity: Entity }[], languages: readonly string[]): HeadlineName[] =>
  names.map(({ found, entity }) => ({ start: found.start, length: found.text.length, ...asName(entity, languages) }))

export interface EntityStory { url: string, title: string, description: string | null, image: string | null, people: number }

/** Keeps trending pages under what their headlines name, for the pages of those. Never throws. */
export async function notePages(pages: readonly (EntityStory & { items: string[] })[]): Promise<void> {
  const named = new Map(pages.filter(({ items }) => items.length).map(({ url, title, description, image, people, items }) =>
    [createHash('sha256').update(url).digest('hex'), { url, title, description, image, people, items }]))
  if (!named.size) return
  try {
    await db.insert(entityPages).values([...named].map(([key, page]) => ({ key, ...page }))).onConflictDoUpdate({
      target: entityPages.key,
      set: { title: sql`excluded.title`, description: sql`excluded.description`, image: sql`excluded.image`, people: sql`greatest(excluded.people, ${entityPages.people})`, items: sql`excluded.items`, seenAt: sql`now()` },
    })
    await db.delete(entityPages).where(lt(entityPages.seenAt, recent(KEEP_PAGES_DAYS)))
    lookUpIntrosBehind()
  } catch (error) {
    console.warn('[entities] pages could not be kept:', error instanceof Error ? error.message : error)
  }
}

/** What a page about an entity, or a trend, starts from. */
export interface EntityOverview extends EntityName {
  /** For a large picture: where it is, and its page on Commons with its author and licence. */
  photo: { url: string, page: string } | null
  /** The first paragraph of that article, under CC BY-SA 4.0: only shown together with the link to it. */
  intro: string | null
  wikipedia: string | null
}

/** Trending pages of the last days about one subject, one entry per event, and who and what else they name. */
export interface EntityNews { stories: (EntityStory & { coverage: Coverage[] })[], others: EntityName[] }

/** A first paragraph and the article it is from; without one, just the article. */
export function articleFor({ intros, articles }: Pick<Entity, 'intros' | 'articles'>, languages: readonly string[]): { intro: string | null, wikipedia: string | null } {
  const from = [...languages, 'en', ...Object.keys(intros)].find(language => intros[language] && articles[language])
  return from ? { intro: intros[from]!, wikipedia: articles[from]! } : { intro: null, wikipedia: inLanguage(articles, languages) }
}

export const asOverview = (entity: Entity, languages: readonly string[]): EntityOverview => ({
  ...asName(entity, languages),
  photo: entity.picture ? { url: pictureUrl(entity.picture, 960), page: `https://commons.wikimedia.org/wiki/File:${encodeURIComponent(entity.picture)}` } : null,
  ...articleFor(entity, languages),
})

type NotedPage = EntityStory & { items: string[] }
const PAGE_COLUMNS = { url: entityPages.url, title: entityPages.title, description: entityPages.description, image: entityPages.image, people: entityPages.people, items: entityPages.items }

/** Those of these with a confirmed account. */
async function haveAccounts(items: readonly string[]): Promise<Set<string>> {
  if (!items.length) return new Set()
  const rows = await db.selectDistinct({ item: entityAccounts.item }).from(entityAccounts).where(inArray(entityAccounts.item, [...items]))
  return new Set(rows.flatMap(({ item }) => item ?? []))
}

async function newsOf(pages: readonly NotedPage[], about: string | null, languages: readonly string[]): Promise<EntityNews> {
  const times = new Map<string, number>()
  for (const { items } of pages) for (const item of items) times.set(item, (times.get(item) ?? 0) + 1)
  const [known, withAccount] = await Promise.all([keptEntities([...times.keys()]), haveAccounts([...times.keys()])])
  // Of those named as often, first the ones here on the social web, then the best known.
  const first = ([a, timesA]: [string, number], [b, timesB]: [string, number]) =>
    timesB - timesA || Number(withAccount.has(b)) - Number(withAccount.has(a)) || (known.get(b)?.links ?? 0) - (known.get(a)?.links ?? 0)
  const subjects = pages.map(({ items }) => items.flatMap(item => (known.has(item) ? [{ item, country: known.get(item)!.country }] : [])))
  return {
    stories: await byStory(pages.map(({ items: _items, ...story }) => ({ ...story, coverage: [] })), subjects),
    others: [...times].sort(first).flatMap(([item]) => (item !== about && known.get(item)?.kind ? [asName(known.get(item)!, languages)] : [])).slice(0, MAX_OTHERS),
  }
}

/** How many pages of the last days named this. */
export async function timesInNews(item: string): Promise<number> {
  return db.$count(entityPages, and(sql`${entityPages.items} @> ARRAY[${item}]::text[]`, gt(entityPages.seenAt, recent(KEEP_PAGES_DAYS))))
}

/** People lately in the news whose accounts haven't been looked for, or too long ago. */
export async function peopleWithoutAccounts(asked: (item: string) => boolean, most: number): Promise<Entity[]> {
  const rows = await db.select().from(entities).where(and(
    inArray(entities.kind, ['person', 'organization']),
    sql`EXISTS (SELECT 1 FROM ${entityPages} WHERE ${entityPages.items} @> ARRAY[${entities.item}]::text[])`,
    sql`NOT EXISTS (SELECT 1 FROM ${entityAccounts} WHERE ${entityAccounts.item} = ${entities.item})`,
  )).orderBy(desc(entities.links)).limit(500)
  return (rows as Entity[]).filter(({ item }) => !asked(item)).slice(0, most)
}

/** Not a page of a server that was blocked or limited after it was kept. */
const here = ({ url }: { url: string }) => !serverStanding(url)

/**
 * An entity that headlines in Paper named in the last days, with those pages, newest first, or one whose account is
 * confirmed; null for any other.
 */
export async function entityPage(id: string, languages: readonly string[]): Promise<{ page: EntityOverview & EntityNews, entity: Entity } | null> {
  const [[entity], named] = await Promise.all([
    db.select().from(entities).where(eq(entities.item, id)).limit(1),
    db.select(PAGE_COLUMNS).from(entityPages).where(and(sql`${entityPages.items} @> ARRAY[${id}]::text[]`, gt(entityPages.seenAt, recent(KEEP_PAGES_DAYS))))
      .orderBy(desc(entityPages.seenAt), desc(entityPages.people)).limit(MAX_STORIES),
  ])
  const pages = named.filter(here)
  if (!entity?.kind || (!pages.length && !(await haveAccounts([id])).has(id))) return null
  return { entity: entity as Entity, page: { ...asOverview(entity as Entity, languages), ...await newsOf(pages, id, languages) } }
}

const TREND_DAYS = 3
const TREND_PAGES = 500
const wordsOf = (text: string) => text.normalize('NFKC').toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean)

/** Whether a text has these words one after the other, also where a hashtag joins them: "Super Bowl" for "superbowl". Exported for tests. */
export function says(text: string, trend: string): boolean {
  const wanted = wordsOf(trend).join('')
  if (wanted.length < 2) return false
  // Without spaces between words, as in Japanese, the name is only found inside them.
  if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(wanted)) return wordsOf(text).join('').includes(wanted)
  const words = wordsOf(text)
  const named = wordsOf(trend)
  return words.some((_, from) => {
    if (named.every((word, at) => words[from + at] === word)) return true
    let joined = words[from]!
    // "A gain" isn't "again": only words of two signs or more are joined, and numbers.
    for (let at = from + 1; at < words.length && joined.length < wanted.length && joined.length > 1 && (words[at]!.length > 1 || /^\p{N}$/u.test(words[at]!)); at += 1) joined += words[at]
    return joined === wanted
  })
}

/**
 * What a trend is about, from the pages that trend beside it: those whose headline says it, or names the entity called
 * so. Without such a page nothing says who is meant, so there is no overview; nor when two entities in them are called so.
 */
export async function trendNews(name: string, languages: readonly string[]): Promise<{ about: EntityOverview | null } & EntityNews> {
  const pages = (await db.select(PAGE_COLUMNS).from(entityPages).where(gt(entityPages.seenAt, recent(TREND_DAYS)))
    .orderBy(desc(entityPages.people), desc(entityPages.seenAt)).limit(TREND_PAGES)).filter(here)
  const known = await keptEntities([...new Set(pages.flatMap(({ items }) => items))])
  const trend = wordsOf(name).join('')
  const called = [...known.values()].filter(({ kind, names }) => kind && trend && Object.values(names).some(label => wordsOf(label).join('') === trend))
  const about = called.length === 1 ? called[0]! : null
  const those = pages.filter(({ title, items }) => says(title, name) || (about && items.includes(about.item))).slice(0, MAX_STORIES)
  return { about: about && asOverview(about, languages), ...await newsOf(those, about?.item ?? null, languages) }
}
