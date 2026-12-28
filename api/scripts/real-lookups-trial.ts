/** One-off: Paper's own lookups against the real Wikidata and Wikipedia, with headlines and public names only. */
import { called, describe, lookUp, lookUpIntros, namesOf, notePages, entityPage } from '../src/services/entities'
import { namePhrases } from '../src/services/entityNames'
import { findArticles } from '../src/services/wikipediaNames'
import { plainName, signalsOf } from '../src/services/knownAccounts'

const headlines = [
  'Trump Raises Tariffs on Steel Imports', 'Trump raises tariffs again', 'US Democrats Read Your ChatGPT Chats',
  'Robert Eggers returns with Werwulf', 'Emmanuel Macron meets Friedrich Merz in Berlin', 'Japan and China agree on new trade talks',
  'Artemis launch delayed again', 'Apple pie wins the county fair', 'India and Israel sign trade deal', 'Merz warns of cuts', 'Texas governor vetoes bill', 'Obama speaks in Chicago', 'Lula visits China',
  'Kyiv hit by overnight strikes, Zelensky says', 'Timnit Gebru on the limits of large models', 'Kevin Trump Raises Money for School',
  'Paris Hilton lands in Paris', 'Apple Unveils New iPhone', 'NASA delays Artemis launch', 'Lula recebe Macron em Brasília', '新海誠監督の新作映画が公開',
]
const timed = async <T>(what: string, work: () => Promise<T>) => {
  const from = Date.now()
  try { const done = await work(); console.log(`OK   ${what} ${Date.now() - from} ms`); return done }
  catch (error) { console.log(`FAIL ${what} ${Date.now() - from} ms`, error instanceof Error ? error.message : error); return null }
}
const phrases = [...new Set(headlines.flatMap(namePhrases))]
console.log('phrases', phrases.length)
await timed('names', () => lookUp(phrases))
const named = await namesOf(headlines)
headlines.forEach((title, at) => console.log(title, '=>', named[at]!.map(({ found, entity }) => `${found.text} = ${entity.item} ${entity.names.en ?? entity.names.mul} (${entity.kind})`).join('; ') || '-'))
await notePages(headlines.map((title, at) => ({ url: `https://news.example/${at}`, title, description: null, image: null, people: 5, items: named[at]!.map(({ entity }) => entity.item) })))
const read = await timed('first paragraphs', () => lookUpIntros())
console.log('articles', read)
for (const name of ['Timnit Gebru', 'Dr. Timnit Gebru (she/her)', 'Robert Eggers']) {
  const items = await timed(`called ${name}`, () => called(plainName(name))) ?? []
  const found = await timed(`describe ${items.join()}`, () => describe(items)) ?? new Map()
  for (const entity of found.values()) console.log(JSON.stringify({ item: entity.item, kind: entity.kind, name: entity.names.en, site: entity.site, bluesky: entity.bluesky, mastodon: entity.mastodon, profiles: entity.profiles, tieSites: entity.tieSites, tieNames: entity.tieNames.slice(0, 6), links: entity.links }))
  // A stand-in for a verified profile, to see whether the real facts are enough; nobody's profile is read.
  for (const entity of found.values()) console.log('stand-in signals', signalsOf(entity, { did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa', handle: 'example.bsky.social', displayName: name, description: entity.tieNames[0] ?? '', verification: { verifiedStatus: 'valid' } }))
}
console.log('articles that say "Timnit Gebru"', await timed('search', () => findArticles('Timnit Gebru')))
const macron = named.flat().find(({ entity }) => entity.names.en?.includes('Macron'))?.entity.item
if (macron) { const page = await entityPage(macron, ['en']); console.log('page', JSON.stringify({ ...page?.page, intro: `${page?.page.intro?.length ?? 0} letters` })) }
process.exit(0)
