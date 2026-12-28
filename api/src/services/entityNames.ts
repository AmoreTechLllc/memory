/**
 * The names in a headline, without a language model: phrases written like names, to be looked up as the exact names of
 * well known Wikidata items (services/entities.ts), and which item a phrase means.
 *
 * A wrong name misleads and a missing one doesn't, so a phrase is only linked when one item is much better known than
 * every other thing called the same. Two people with one name stay unlinked.
 */

/** Words inside names that aren't written with a capital: "Museum of Modern Art", "Ursula von der Leyen". */
const SMALL = new Set('de la le les los las el du des da do dos das di del della van von der den of the and y e et und zu bin al for in to'.split(' '))
const MAX_WORDS = 5
const MAX_LETTERS = 60
const MAX_HEADLINE = 300
const MAX_PHRASES = 80

const CAPITAL = /^[\p{Lu}\p{Lt}\p{Lo}\p{N}]/u
const LETTER = /\p{L}/u
const JAPANESE = /[\p{Script=Hiragana}\p{Script=Katakana}]/u

/**
 * A headline without the site's own name at its end ("… | CBC News" on cbc.ca), which is who tells the story and not
 * whom it is about. Only the end is cut, so places in the rest stay right.
 */
export function withoutSiteName(headline: string, url: string): string {
  const end = /\s+[|–—-]\s+((?:(?!\s-\s)[^|–—]){2,40})$/u.exec(headline)
  if (!end?.index) return headline
  let host: string
  try { host = new URL(url).hostname.toLowerCase().replace(/^www\./, '') } catch { return headline }
  const letters = (text: string) => text.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
  const name = letters(end[1]!.replace(/^the\s+/i, '').replace(/\s+news$/i, ''))
  const labels = host.split('.').slice(0, -1).map(letters)
  return name.length > 1 && labels.some(label => label === name || label === `the${name}` || label === `${name}news`) ? headline.slice(0, end.index) : headline
}

/** Every phrase of a headline that could be a name. */
export function namePhrases(headline: string): string[] {
  const text = headline.slice(0, MAX_HEADLINE).normalize('NFC')
  const found = new Set<string>()
  const add = (phrase: string) => {
    if ([...phrase].length > 1 && phrase.length <= MAX_LETTERS && found.size < MAX_PHRASES) found.add(phrase)
  }
  if (JAPANESE.test(text)) {
    // Japanese has no spaces: runs of katakana or Latin letters are names as they are, runs of kanji hold some.
    for (const [run] of text.matchAll(/[\p{Script=Katakana}ー・]{3,}|[A-Za-z][A-Za-z .&-]+[A-Za-z]/gu)) add(run.replace(/^[・ ]+|[・ ]+$/g, ''))
    for (const [run] of text.matchAll(/[\p{Script=Han}々ヶ]{2,}/gu)) {
      const letters = [...run]
      for (let size = Math.min(6, letters.length); size > 1; size -= 1) {
        for (let at = 0; at + size <= letters.length; at += 1) add(letters.slice(at, at + size).join(''))
      }
    }
    return [...found]
  }
  for (const piece of text.split(/[^\p{L}\p{M}\p{N}\s'’.&-]+|\s[-–—]\s|\.\s/u)) {
    const words = piece.split(/\s+/).map(word => word.replace(/^['’.-]+|['’.-]+$/g, '').replace(/['’]s$/i, '')).filter(Boolean)
    for (let size = Math.min(MAX_WORDS, words.length); size > 0; size -= 1) {
      for (let at = 0; at + size <= words.length; at += 1) {
        const phrase = words.slice(at, at + size)
        const inside = phrase.every(word => CAPITAL.test(word) || SMALL.has(word.toLowerCase()))
        if (inside && CAPITAL.test(phrase[0]!) && CAPITAL.test(phrase[size - 1]!) && LETTER.test(phrase.join('')) && !(size === 1 && SMALL.has(phrase[0]!.toLowerCase()))) add(phrase.join(' '))
      }
    }
  }
  return [...found]
}

/** An item called so, and how many Wikipedias and sister projects have a page about it. */
export interface NamedItem {
  item: string
  links: number
  /** What the name means on Wikipedia, where Wikidata alone doesn't settle it. */
  main?: true
  /** Set where nothing settles what the name means, so that a headline isn't linked by it. */
  unsettled?: true
}

/** A name of several words, or of three signs in Japanese, says more than one word does. */
const JAPANESE_SIGN = /\p{Script=Han}|\p{Script=Katakana}/u
const several = (phrase: string) => (JAPANESE_SIGN.test(phrase) ? [...phrase].length > 2 : phrase.includes(' '))
const LEAST_LINKS = { several: 10, one: 60 }
/** Whether something is known well enough for a headline to mean it by this name. */
export const knownEnough = (phrase: string, links: number) => links >= LEAST_LINKS[several(phrase) ? 'several' : 'one']
const CLEARLY = 3

/** The item a phrase means; null when none is well known enough, or another could be meant. */
export function meantBy(phrase: string, items: readonly NamedItem[]): string | null {
  const main = items.find(item => item.main)
  if (main) return main.item
  if (items.some(item => item.unsettled)) return null
  const [best, next] = [...items].sort((a, b) => b.links - a.links)
  if (!best || !knownEnough(phrase, best.links)) return null
  return best.links >= CLEARLY * (next?.links ?? 1) ? best.item : null
}

/** A name in a headline, where it stands and what it means. */
export interface FoundName { text: string, start: number, item: string }

/** Written with a capital at the start of a headline, or in one that capitalises everything, and never part of a name. */
const NOT_NAMES = new Set(('why how what when where who is are was were as after before if with without from by at on over under and or but not to '
  + 'pourquoi comment quand après avant avec sans chez por qué cómo cuándo después antes con sin según '
  + 'warum wie wann nach vor mit ohne bei como quando depois antes com sem').split(' '))

/**
 * What English headlines say someone does. Where every word has a capital, one of these after a name is no surname:
 * "Trump Raises Tariffs". Any other word there may be one, so the name is left out rather than linked to someone else.
 */
const HEADLINE_VERBS = new Set(('accepts accuses adds admits agrees announces approves asks attacks backs bans beats becomes begins blames blasts blocks '
  + 'buys calls cancels claims confirms considers continues criticizes criticises cuts declares defeats defends delays demands denies dies drops eliminates '
  + 'ends endorses expands expects explains extends faces fails fires gets gives goes has hints hires hits holds imposes insists invites joins '
  + 'keeps kills launches leads leaves loses makes meets moves names needs nominates offers opens opposes orders outlines overturns pardons pauses picks plans pledges '
  + 'postpones praises presses promises proposes pulls pushes raises reaches refuses rejects releases removes replaces reportedly resigns responds returns '
  + 'reveals reverses rules says seeks sees sells sends sets shares shows signs slams speaks stops sues suggests suspends takes talks targets teases tells threatens '
  + 'touts tries unveils urges vetoes visits vows wants warns weighs welcomes wins withdraws won will would could should can may might must').split(' '))

/** Whether a word is part of a longer name nobody knows: "Etienne" in "Etienne Schellhorn" isn't Saint Etienne. */
const insideName = (text: string, start: number, end: number) => {
  const before = /(?:^|\s)([\p{Lu}\p{Lt}][\p{L}\p{M}'’.-]*)[ -]$/u.exec(text.slice(0, start))?.[1]
  const after = /^[ -]([\p{Lu}\p{Lt}][\p{L}\p{M}'’.-]*)/u.exec(text.slice(end))?.[1]
  const partOfName = (word: string | undefined) => !!word && !NOT_NAMES.has(word.toLowerCase())
  return partOfName(before) || (partOfName(after) && !HEADLINE_VERBS.has(after!.toLowerCase()))
}

/** "US" or "ChatGPT": nobody is called so, so a capital beside it doesn't make it part of a person's name. */
const neverInName = (phrase: string) => isAbbreviation(phrase) || /\p{Ll}\p{Lu}{2}/u.test(phrase)

/** "CV" can be a country's code or a gang: an abbreviation is only a name when its letters are those of the name, or it is the name. */
export function abbreviates(short: string, names: readonly string[]): boolean {
  const letters = short.replace(/[^\p{L}]/gu, '').toLowerCase()
  return names.some(name => {
    if (name.replace(/[^\p{L}]/gu, '').toLowerCase() === letters) return true
    const words = name.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
    return [words, words.filter(word => !SMALL.has(word) && word !== 'für')].some(kept => kept.map(word => word[0]).join('') === letters)
  })
}
/** Whether a phrase ends inside a longer word, as "US" does in "BUSINESS". Japanese has no spaces to tell. */
const insideWord = (text: string, start: number, end: number) => {
  const letter = (sign: string | undefined) => !!sign && /[\p{L}\p{M}\p{N}]/u.test(sign) && !JAPANESE_SIGN.test(sign) && !JAPANESE.test(sign)
  return (letter(text[start - 1]) && letter(text[start])) || (letter(text[end - 1]) && letter(text[end]))
}

export const isAbbreviation = (phrase: string) => /^[\p{Lu}.]{2,5}$/u.test(phrase)

/**
 * The names of a headline in its order. A longer name takes its place whole, known or not: in "Paris Hilton" there is no
 * Paris, and "Georgia Tech" isn't about Georgia. `items` gives what is known to be called so.
 */
export function namesIn(headline: string, items: (phrase: string) => readonly NamedItem[], fit: (item: string, phrase: string) => boolean): FoundName[] {
  const text = headline.slice(0, MAX_HEADLINE).normalize('NFC')
  const taken: [number, number][] = []
  const names: FoundName[] = []
  for (const phrase of namePhrases(text).sort((a, b) => b.length - a.length)) {
    const called = items(phrase)
    if (!called.length) continue
    const item = meantBy(phrase, called)
    for (let start = text.indexOf(phrase); start >= 0; start = text.indexOf(phrase, start + 1)) {
      const end = start + phrase.length
      if (insideWord(text, start, end) || taken.some(([from, to]) => start < to && end > from)) continue
      taken.push([start, end])
      if (!phrase.includes(' ') && !JAPANESE_SIGN.test(phrase) && !neverInName(phrase) && insideName(text, start, end)) continue
      if (item && fit(item, phrase) && !names.some(name => name.item === item)) names.push({ text: phrase, start, item })
    }
  }
  return names.sort((a, b) => a.start - b.start)
}
