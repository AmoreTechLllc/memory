/**
 * What a word in a feed means: "Cloud" is a character, what is in the sky, or other people's computers. Wikidata knows
 * the things called so and what goes with each: the other characters and places of the same game, its series, its other
 * names. A post that says "Cloud" is taken for the character when one of those is in it too.
 *
 * Wikidata gets the word and the others in the same feed, as single names and never who asks. What it answers is kept,
 * so that a feed goes on working while it can't be asked. Nobody waits long for it: a feed that is read before the answer
 * is there shows every post with the word, and the next time only those that mean it.
 */
import { and, eq, lt } from 'drizzle-orm'
import { db } from '../db/client'
import { wordMeanings } from '../db/atBridgeSchema'
import type { ApiLocale } from '../i18n'
import { type Ask, askNow, itemOf, LANGUAGES, literal, namesQuery, NOTHING, PREFIXES } from './entities'
import { becauseOf, type FeedEntry, type FeedRules, type MatchedPost, type Members, saysWord, shownTexts, tagOf, UNSPACED, wordsIn } from './ownFeeds'
import { parseCsv } from './siteAccounts'
import { mayAskWikidata } from './wikidata'

/** `linked`: goes with something else in the feed, as Cloud Strife does with Final Fantasy VII. */
export interface Meaning { id: string, name: string, description: string | null, linked: boolean }
/** `small`: called so with a small letter, as what isn't a name is. */
interface Called { item: string, links: number, small: boolean }

const MOST_ITEMS = 12
const MOST_MEANINGS = 6
const MOST_BESIDE = 10
const KEEP_DAYS = 30
/** A meaning in any feed that is still read is asked for again long before this. */
const FORGET_DAYS = 90
/** New meanings one account's feeds may have looked up in an hour, how many are looked up at once, and how long a reader waits. */
const MOST_NEW = 40
const MOST_AT_ONCE = 6
const WAIT_MS = 2_500
/** The same for what a word can mean, asked for while a feed is made; each word added there is a new question. */
const MOST_FINDS = 120
const MOST_FINDING = 12
const KEEP_FOUND_MS = 60 * 60_000
const MOST_KEPT = 500
/** In a work with more characters than this, such as a game where those of many others meet, they don't say which is meant. */
const MOST_IN_A_WORK = 40
const MOST_AROUND = 150
const MOST_NAMES = 800
/** Someone from a story with at least so many others: a post that means them nearly always names another. */
const ENOUGH_OTHERS = 3

const rowsOf = (csv: string | null, head: string): string[][] => {
  const [first, ...rows] = parseCsv(csv ?? '') ?? []
  if (first?.join() !== head) throw new Error('the answer about meanings was cut off or something else')
  return rows
}
const those = (name: string, items: readonly string[]) => `VALUES ?${name} { ${items.map(item => `wd:${item}`).join(' ')} }`
const union = (parts: readonly string[]) => parts.map(part => `{ ${part} }`).join('\n  UNION ')

/** Wikidata tells "Cloud" from "cloud", and people write either. */
const spellings = (word: string) => [...new Set([word, word.toLowerCase(), word.toLowerCase().replace(/(^|\s)\p{L}/gu, letter => letter.toUpperCase())])]
/** A word as Wikidata has it: "#Cloud" is asked for as "Cloud". */
const bare = (word: string) => word.normalize('NFC').replace(/\s+/g, ' ').trim().replace(/^[#＃]+ ?/, '')
/** "Final Fantasy" and "#finalfantasy" are one entry of a feed. */
const sameKey = (word: string) => tagOf(word)?.replace(/^#/, '') ?? word.toLowerCase()
/** What is kept goes by how the word is written: Wikidata finds nothing called "finalfantasy". */
const keyOf = (word: string) => bare(word).toLowerCase().slice(0, 128)

/** Which of the first items go with which of the others: a character with its game or series, a product with its maker. */
const TIES = ['P1441', 'P674', 'P179', 'P1080', 'P8345', 'P361', 'P527', 'P178', 'P176', 'P123', 'P50', 'P57', 'P175', 'P161'].map(property => `wdt:${property}`).join('|')
const tiesQuery = (items: readonly string[], others: readonly string[]) => `${PREFIXES}SELECT DISTINCT ?a WHERE {
  ${union([
    `${those('a', items)} ?a ${TIES} ?b . ${those('b', others)}`,
    `${those('b', others)} ?b ${TIES} ?a . ${those('a', items)}`,
    `${those('a', items)} ?a wdt:P1441 ?work . ?work wdt:P179 ?b . ${those('b', others)}`,
    `${those('a', items)} ?a wdt:P1441 ?work . ?work wdt:P179 ?series . ${those('b', others)} ?b wdt:P179 ?series .`,
    `${those('a', items)} ?a wdt:P1441 ?work . ${those('b', others)} ?b wdt:P1441 ?work .`,
  ])}
}`

const spoken = (value: string, languages: readonly string[] = LANGUAGES) => `FILTER(${languages.map(language => `LANG(?${value}) = "${language}"`).join(' || ')})`
const aboutQuery = (items: readonly string[]) => `${PREFIXES}SELECT DISTINCT ?item ?fact ?value (LANG(?value) AS ?language) WHERE {
  ${union([
    `${those('item', items)} ?item wdt:P31 ?value BIND("kind" AS ?fact)`,
    `${those('item', items)} ?item rdfs:label ?value ${spoken('value')} BIND("name" AS ?fact)`,
    `${those('item', items)} ?item schema:description ?value ${spoken('value')} BIND("description" AS ?fact)`,
  ])}
}`

/** The works each item is in, or it itself, with who and what else is in them, and the series they belong to. */
const aroundQuery = (items: readonly string[]) => `${PREFIXES}SELECT DISTINCT ?item ?work ?of ?how WHERE {
  ${union([
    `${those('item', items)} ?item wdt:P1441 ?work . ?of wdt:P1441 ?work . BIND("in" AS ?how)`,
    `${those('item', items)} ?item wdt:P1441 ?work . ?work wdt:P674 ?of . BIND("in" AS ?how)`,
    `${those('item', items)} ?item wdt:P1441 ?work . BIND(?work AS ?of) BIND("work" AS ?how)`,
    `${those('item', items)} ?item wdt:P1441 ?work . ?work wdt:P179 ?of . BIND("work" AS ?how)`,
    `${those('item', items)} BIND(?item AS ?work) ?of wdt:P1441 ?item . BIND("in" AS ?how)`,
    `${those('item', items)} BIND(?item AS ?work) ?item wdt:P674 ?of . BIND("in" AS ?how)`,
    ...['P179', 'P361', 'P527', 'P176', 'P178', 'P1056', 'P175', 'P50', 'P57'].map(property => `${those('item', items)} BIND(?item AS ?work) ?item wdt:${property} ?of . BIND("work" AS ?how)`),
    `${those('item', items)} BIND(?item AS ?work) BIND(?item AS ?of) BIND("self" AS ?how)`,
  ])}
} LIMIT 6000`

const NAMED_IN = ['en', 'es', 'fr', 'de', 'pt', 'ja', 'mul']
const namesOfQuery = (items: readonly string[]) => `${PREFIXES}SELECT DISTINCT ?of ?name WHERE {
  ${union(['rdfs:label', 'skos:altLabel'].map(property => `${those('of', items)} ?of ${property} ?name ${spoken('name', NAMED_IN)}`))}
}`

/** Everything known enough that is called one of these words, the best known first. */
async function calledSo(words: readonly string[], ask: Ask): Promise<Map<string, Called[]>> {
  const spelled = new Map(words.map(word => [word, spellings(word)]))
  const found = new Map<string, Called[]>()
  for (const [name = '', uri, count] of rowsOf(await ask(namesQuery([...new Set([...spelled.values()].flat())])), 'name,item,links')) {
    const item = itemOf(uri)
    if (item) found.set(name, [...found.get(name) ?? [], { item, links: Number(count) || 0, small: name === name.toLowerCase() }])
  }
  return new Map([...spelled].map(([word, names]) => {
    const items = new Map<string, Called>()
    for (const called of names.flatMap(name => found.get(name) ?? [])) items.set(called.item, { ...called, small: called.small || items.get(called.item)?.small === true })
    return [word, [...items.values()].sort((a, b) => b.links - a.links).slice(0, MOST_ITEMS)]
  }))
}

interface Known { meanings: (Pick<Meaning, 'id' | 'linked'> & { names: Record<string, string>, descriptions: Record<string, string> })[] }
const lately = new Map<string, { at: number, found: Promise<Known> }>()

async function look(word: string, beside: readonly string[], ask: Ask): Promise<Known> {
  const called = await calledSo([word, ...beside], ask)
  const items = (called.get(word) ?? []).map(({ item }) => item)
  if (!items.length) return { meanings: [] }
  // Of the others only what each means most likely: the least known "Final Fantasy VII" says nothing.
  const others = [...new Set(beside.flatMap(other => (called.get(other) ?? []).slice(0, 3).map(({ item }) => item)))].filter(item => !items.includes(item))
  const linked = new Set(others.length ? rowsOf(await ask(tiesQuery(items, others)), 'a').map(([uri]) => itemOf(uri)) : [])
  const facts = new Map(items.map(item => [item, { kinds: new Set<string | null>(), names: {} as Record<string, string>, descriptions: {} as Record<string, string> }]))
  for (const [uri, fact, value = '', language = ''] of rowsOf(await ask(aboutQuery(items)), 'item,fact,value,language')) {
    const about = facts.get(itemOf(uri) ?? '')
    if (fact === 'kind') about?.kinds.add(itemOf(value))
    else if (about) about[fact === 'name' ? 'names' : 'descriptions'][language] = value.slice(0, 200)
  }
  const meanings = items.flatMap(item => {
    const { kinds, names, descriptions } = facts.get(item)!
    if (!Object.keys(names).length || [...kinds].some(kind => kind && NOTHING.has(kind))) return []
    return [{ id: item, linked: linked.has(item), names, descriptions }]
  })
  return { meanings: [...meanings.filter(({ linked }) => linked), ...meanings.filter(({ linked }) => !linked)].slice(0, MOST_MEANINGS) }
}

/** Lets each account do something this many times an hour. */
function perHour(most: number): (who: string) => boolean {
  const uses = new Map<string, { since: number, count: number }>()
  return (who) => {
    const now = Date.now()
    const before = uses.get(who)
    const hour = before && now - before.since < 60 * 60_000 ? before : { since: now, count: 0 }
    if (hour.count >= most) return false
    hour.count++
    uses.delete(who)
    uses.set(who, hour)
    if (uses.size > 10_000) uses.delete(uses.keys().next().value!)
    return true
  }
}
const mayFind = perHour(MOST_FINDS)
let finding = 0

function lookKept(word: string, beside: readonly string[], who: string, ask: Ask): Promise<Known> {
  const key = JSON.stringify([word, [...beside].sort()])
  const before = lately.get(key)
  if (before && Date.now() - before.at < KEEP_FOUND_MS) return before.found
  // The questions share one line with those about accounts and Explore, which has to go on moving.
  if (finding >= MOST_FINDING || !mayFind(who)) return Promise.reject(new Error('too many meanings are being looked up'))
  finding++
  const found = look(word, beside, ask).finally(() => { finding-- })
  lately.delete(key)
  lately.set(key, { at: Date.now(), found })
  if (lately.size > MOST_KEPT) lately.delete(lately.keys().next().value!)
  found.catch(() => { if (lately.get(key)?.found === found) lately.delete(key) })
  return found
}

/**
 * What a word can mean, what goes with the feed's other words first. Empty when it is nothing Wikidata knows, or can't be
 * asked: the word then means whatever it means in each post. Fails when `who`, or everybody together, looks up too many.
 */
export async function findMeanings(word: string, beside: readonly string[], locale: ApiLocale, who: string, ask: Ask = askNow): Promise<Meaning[]> {
  if (ask === askNow && !mayAskWikidata()) return []
  const { meanings } = await lookKept(bare(word), beside.filter(other => sameKey(other) !== sameKey(word)).map(bare).slice(0, MOST_BESIDE), who, ask)
  const said = (texts: Record<string, string>) => texts[locale] ?? texts.mul ?? texts.en ?? Object.values(texts)[0]
  return meanings.map(({ id, linked, names, descriptions }) => ({ id, name: said(names)!, description: descriptions[locale] ?? descriptions.en ?? null, linked }))
}

// ---- Which posts say the word and mean this

export interface Evidence { withIt: string[], withOthers: string[], needed: boolean, capital: boolean }

/** Titles that come before a name, and are no name. */
const TITLES = new Set(['professor', 'captain', 'doctor', 'king', 'queen', 'lord', 'lady', 'prince', 'princess', 'master', 'black', 'dark', 'the', 'great', 'mister', 'miss', 'saint', 'little', 'young', 'gold', 'red', 'blue', 'white', 'green'])
const LEAST_LETTERS = 4
/** Letters and digits, as no everyday word has: "FF7", "9S". */
const MIXED = /^(?=.*\p{L})(?=.*\p{N})/u
const ITEMS_AT_ONCE = 300

/** Whether a name says something: not the word itself, and not so short that it is in any text. */
function tells(name: string, word: string): boolean {
  const key = wordsIn(name).join('').toLowerCase()
  return key !== wordsIn(word).join('').toLowerCase() && name.length <= 80 && (UNSPACED.test(key) || MIXED.test(key) ? key.length > 1 : key.length >= LEAST_LETTERS)
}

/** Asks for the names that go with an item, and with the other things called so. An item that isn't called so is refused. Exported for tests. */
export async function askEvidence(asked: string, item: string, ask: Ask): Promise<Evidence> {
  const word = bare(asked)
  const called = (await calledSo([word], ask)).get(word) ?? []
  if (!called.some(one => one.item === item)) throw new Error('no such meaning of the word')
  const items = called.map(one => one.item)
  const works = new Map<string, { item: string, of: Set<string>, in: Set<string> }>()
  for (const row of rowsOf(await ask(aroundQuery(items)), 'item,work,of,how')) {
    const [of, work, around] = [itemOf(row[0]), itemOf(row[1]), itemOf(row[2])]
    if (!of || !work || !around) continue
    const key = `${of} ${work}`
    const known = works.get(key) ?? { item: of, of: new Set<string>(), in: new Set<string>() }
    works.set(key, known)
    known[row[3] === 'in' ? 'in' : 'of'].add(around)
  }
  const around = new Map(items.map(one => [one, { all: new Set([one]), people: new Set([one]) }]))
  // The smallest first: what says most is what few things share.
  for (const work of [...works.values()].sort((a, b) => a.in.size - b.in.size)) {
    const { all, people } = around.get(work.item)!
    if (work.in.size > MOST_IN_A_WORK) continue
    for (const one of [...work.of, ...work.in]) if (all.size < MOST_AROUND) all.add(one)
    for (const one of work.in) if (all.has(one)) people.add(one)
  }
  const wanted = [...new Set([...around.values()].flatMap(({ all }) => [...all]))]
  const names = new Map<string, Set<string>>()
  for (let at = 0; at < wanted.length; at += ITEMS_AT_ONCE) {
    for (const [uri, name = ''] of rowsOf(await ask(namesOfQuery(wanted.slice(at, at + ITEMS_AT_ONCE))), 'of,name')) {
      const of = itemOf(uri)
      if (of) names.set(of, (names.get(of) ?? new Set()).add(name.normalize('NFC')))
    }
  }
  const own = around.get(item)!
  const withIt = new Set([...own.all].flatMap(one => [...names.get(one) ?? []]))
  // People say "Tifa" for Tifa Lockhart.
  for (const one of own.people) {
    for (const name of names.get(one) ?? []) {
      const [first, last, more] = name.split(' ')
      if (last && !more && /^\p{Lu}\p{L}+$/u.test(first!) && !TITLES.has(first!.toLowerCase())) withIt.add(first!)
    }
  }
  const telling = [...withIt].filter(name => tells(name, word)).slice(0, MOST_NAMES)
  const mine = new Set(telling.map(name => name.toLowerCase()))
  const others = new Set(items.filter(one => one !== item).flatMap(one => [...around.get(one)!.all]).filter(one => !own.all.has(one)).flatMap(one => [...names.get(one) ?? []]))
  return {
    needed: own.people.size > ENOUGH_OTHERS,
    capital: called.some(({ small }) => small) && !called.some(one => one.item === item && one.small),
    withIt: telling,
    withOthers: [...others].filter(name => tells(name, word) && !mine.has(name.toLowerCase())).slice(0, MOST_NAMES),
  }
}

const asking = new Map<string, Promise<Evidence | null>>()
const said = new Map<string, number>()

interface Looked { evidence: Evidence | null, /** Being looked up, so there is more to know in a moment. */ pending: boolean }

const mayLookUp = perHour(MOST_NEW)

function lookUp(word: string, item: string, id: string, ask: Ask): Promise<Evidence | null> {
  const now = askEvidence(word, item, ask).then(async evidence => {
    const [key, values] = [keyOf(word), { ...evidence, readAt: new Date() }]
    await db.insert(wordMeanings).values({ word: key, item, ...values }).onConflictDoUpdate({ target: [wordMeanings.word, wordMeanings.item], set: values })
    await db.delete(wordMeanings).where(lt(wordMeanings.readAt, new Date(Date.now() - FORGET_DAYS * 86_400_000)))
    return evidence
  }).catch(error => {
    said.set(id, Date.now())
    if (said.size > MOST_KEPT) said.delete(said.keys().next().value!)
    console.warn('[feeds] what goes with a meaning could not be read:', error instanceof Error ? error.message : error)
    return null
  }).finally(() => asking.delete(id))
  asking.set(id, now)
  return now
}

/** What is kept, asked for again behind the reader after a month. What isn't kept yet is waited for, but not for long. */
async function evidenceFor(word: string, item: string, who: string, ask: Ask, waitMs: number): Promise<Looked> {
  const key = keyOf(word)
  const [row = null] = await db.select().from(wordMeanings).where(and(eq(wordMeanings.word, key), eq(wordMeanings.item, item)))
  if (row && Date.now() - row.readAt.getTime() < KEEP_DAYS * 86_400_000) return { evidence: row, pending: false }
  const id = `${key} ${item}`
  let now = asking.get(id)
  if (!now) {
    if ((ask === askNow && !mayAskWikidata()) || Date.now() - (said.get(id) ?? 0) < KEEP_FOUND_MS) return { evidence: row, pending: false }
    if (asking.size >= MOST_AT_ONCE) return { evidence: row, pending: !row }
    if (!mayLookUp(who)) return { evidence: row, pending: false }
    now = lookUp(word, item, id, ask)
  }
  if (row) return { evidence: row, pending: false }
  return Promise.race([now.then(evidence => ({ evidence, pending: false })), Bun.sleep(waitMs).then(() => ({ evidence: null, pending: true }))])
}

/**
 * For each word of a feed that means one thing, by its entry; one that isn't known is missing. `pending`: some are being
 * looked up. `who`: whose feed it is, as each account may only have so many new ones looked up.
 */
export async function evidenceIn(include: readonly FeedEntry[], who: string, ask: Ask = askNow, waitMs = WAIT_MS): Promise<{ evidence: Map<FeedEntry, Evidence>, pending: boolean }> {
  const words = include.flatMap(entry => entry.type === 'word' && entry.about ? [{ entry, item: entry.about.id }] : [])
  const found = await Promise.all(words.map(({ entry, item }) => evidenceFor(entry.value, item, who, ask, waitMs)))
  return {
    evidence: new Map(words.flatMap(({ entry }, index) => found[index]!.evidence ? [[entry, found[index]!.evidence!] as const] : [])),
    pending: found.some(({ pending }) => pending),
  }
}

/** Finds any of these names in a text. A short name of one word has to be written as one, "Rude" and not "rude", unless nothing in the text is. */
function finder(names: readonly string[]) {
  const [single, phrases, unspaced] = [new Set<string>(), new Set<string>(), new Set<string>()]
  const tags = new Set<string>()
  for (const name of names) {
    const parts = wordsIn(name).map(part => part.toLowerCase())
    tags.add(parts.join(''))
    if (UNSPACED.test(name)) unspaced.add(parts.join(''))
    else if (parts.length === 1) single.add(parts[0]!)
    else phrases.add(` ${parts.join(' ')} `)
  }
  return (text: string, hashtags: readonly string[]): boolean => {
    if (hashtags.some(tag => tags.has(wordsIn(tag).join('').toLowerCase()))) return true
    const words = wordsIn(text)
    const small = !/\p{Lu}/u.test(text)
    // "#FinalFantasyVII" is one word in the text.
    if (words.some(word => (small || word.length > LEAST_LETTERS || /^\p{Lu}/u.test(word) || (word.length > 2 && MIXED.test(word))) && (single.has(word.toLowerCase()) || (word.length > 6 && tags.has(word.toLowerCase()))))) return true
    const lower = ` ${words.join(' ').toLowerCase()} `
    if ([...phrases].some(phrase => lower.includes(phrase))) return true
    const joined = unspaced.size ? words.join('') : ''
    return [...unspaced].some(name => joined.includes(name))
  }
}

/** Whether a text that has capitals writes a word only without: "an apple a day" is not about the company. */
const writtenSmall = (word: string) => (text: string): boolean => {
  const [first = ''] = wordsIn(word)
  const written = wordsIn(text).filter(other => other.toLowerCase() === first.toLowerCase())
  return written.length > 0 && written.every(other => other === other.toLowerCase()) && /\p{Lu}/u.test(text)
}

/**
 * Which word of the feed a post says without meaning what it stands for there, when that is all the post is there for;
 * null for a post that fits. Someone from a story needs something of that story beside them; anything else only must not
 * have what goes with another meaning, or be written as one.
 */
export function meansOther({ include, together }: Pick<FeedRules, 'include' | 'together'>, evidence: ReadonlyMap<FeedEntry, Evidence>, members?: Members): (post: MatchedPost, communities?: ReadonlySet<string>) => FeedEntry | null {
  if (!evidence.size) return () => null
  // What else a post can be there for: a word that means whatever it means, or whose post it is. Not the latter in a feed
  // that asks for both at once, where every post is by one of its people.
  const elsewhere = becauseOf(include.filter(entry => !evidence.has(entry) && (!together || entry.type === 'word')), members)
  const checks = [...evidence].flatMap(([entry, { withIt, withOthers, needed, capital }]) => entry.type !== 'word' ? [] : [{
    entry,
    needed,
    small: capital ? writtenSmall(entry.value) : () => false,
    fits: finder([...withIt, ...include.flatMap(other => other.type === 'word' && other !== entry ? other.value : [])]),
    other: finder(withOthers),
  }])
  return (post, communities) => {
    if (elsewhere(post, communities)) return null
    const said = checks.filter(({ entry }) => saysWord(post, entry.value))
    if (!said.length) return null
    const { text, hashtags } = shownTexts(post)
    const fit = said.some(({ needed, small, fits, other }) => fits(text, hashtags) || (!needed && !small(text) && !other(text, hashtags)))
    return fit ? null : said[0]!.entry
  }
}
