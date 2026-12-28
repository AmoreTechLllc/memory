import { expect, test } from 'bun:test'
import { mainMeanings, readFound, readTitles } from './wikipediaNames'

const page = (title: string, item: string, more = {}) => ({ title, pageprops: { wikibase_item: item, ...more } })

test('a title leads to an item by its redirect, and a list of meanings to none', () => {
  const answer = { query: {
    normalized: [{ from: 'trump', to: 'Trump' }], redirects: [{ from: 'Trump', to: 'Donald Trump' }, { from: 'Loop', to: 'Loop' }],
    pages: [page('Donald Trump', 'Q22686'), page('Target', 'Q1', { disambiguation: '' }), { title: 'Nobody', missing: true }, page('Odd', 'nonsense')],
  } }
  expect([...readTitles(answer, ['trump', 'Trump', 'Target', 'Nobody', 'Odd', 'Loop'])!]).toEqual([['trump', 'Q22686'], ['Trump', 'Q22686']])
  expect(readTitles({ error: {} }, ['Trump'])).toBeNull()
  expect(readTitles(null, ['Trump'])).toBeNull()
})

test('found articles come best first, and finding none is an answer', () => {
  expect(readFound({ query: { pages: [{ ...page('B', 'Q2'), index: 2 }, { ...page('A', 'Q1'), index: 1 }] } })).toEqual(['Q1', 'Q2'])
  expect(readFound({ batchcomplete: true })).toEqual([])
  expect(readFound({ error: { code: 'maxlag' } })).toBeNull()
})

test('a name has a main meaning only when the Wikipedias that know it agree', async () => {
  const known: Record<string, Record<string, string>> = { en: { Japan: 'Q17', Apple: 'Q89' }, fr: { Japan: 'Q17', Apple: 'Q312' }, de: { Rover: 'Q5' } }
  const asked: string[] = []
  const found = await mainMeanings(['Japan', 'Apple', 'Rover', 'A|B', 'Nobody'], ['en', 'fr', 'de'], async (language, titles) => {
    asked.push(...titles)
    return new Map(titles.flatMap(title => known[language]![title] ? [[title, known[language]![title]!] as [string, string]] : []))
  }, 0)
  expect([...found]).toEqual([['Japan', 'Q17'], ['Rover', 'Q5']])
  expect(asked).not.toContain('A|B')
})

test('one Wikipedia may differ when three others, with the English one, agree; Wikidata counts as one more', async () => {
  // As the six Wikipedias and Wikidata had it on 2026-12-28.
  const known: Record<string, Record<string, string>> = {
    en: { Trump: 'Q22686', Japan: 'Q17', China: 'Q148', Apple: 'Q89', Lula: 'Q37181', Texas: 'Q1439' },
    es: { Trump: 'Q22686', Japan: 'Q174933', China: 'Q148', Apple: 'Q312', Lula: 'Q37181', Texas: 'Q1439' },
    fr: { Apple: 'Q312', Lula: 'Q37181', Texas: 'Q1439' },
    de: { Trump: 'Q22686', Japan: 'Q17', China: 'Q29520', Apple: 'Q312', Merz: 'Q566257' },
    pt: { Trump: 'Q22686', China: 'Q148', Apple: 'Q312', Lula: 'Q81900', Merz: 'Q1922216' },
    ja: { Japan: 'Q17', Apple: 'Q312', Rover: 'Q9' },
  }
  const found = await mainMeanings(['Trump', 'Japan', 'China', 'Apple', 'Lula', 'Merz', 'Texas', 'Rover'], Object.keys(known), async (language, titles) =>
    new Map(titles.flatMap(title => known[language]![title] ? [[title, known[language]![title]!] as [string, string]] : [])), 0, new Map([['Trump', 'Q47883'], ['Texas', 'Q1439'], ['Rover', 'Q5']]))
  expect(Object.fromEntries(found)).toEqual({ Trump: 'Q22686', Japan: 'Q17', China: 'Q148', Lula: 'Q37181', Texas: 'Q1439' })
})
