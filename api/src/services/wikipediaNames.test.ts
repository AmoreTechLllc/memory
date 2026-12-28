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
