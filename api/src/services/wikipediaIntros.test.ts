import { expect, test } from 'bun:test'
import { firstParagraph, readIntros, titleOf } from './wikipediaIntros'

test('a title comes from an address on that Wikipedia only', () => {
  expect(titleOf('en', 'https://en.wikipedia.org/wiki/Ana_Beltr%C3%A1n')).toBe('Ana Beltrán')
  expect(titleOf('fr', 'https://en.wikipedia.org/wiki/Ana')).toBeNull()
  expect(titleOf('en', 'https://en.wikipedia.org/wiki/A%7CB')).toBeNull()
  expect(titleOf('en', 'https://en.wikipedia.org/wiki/%E0%A4%A')).toBeNull()
})

test('only the first paragraph is kept, without empty brackets, and a very long one ends at a word', () => {
  expect(firstParagraph('\n Ana Beltrán ( ; born 1 May 1999) is a footballer  ().\nShe began in Vigo.')).toBe('Ana Beltrán (born 1 May 1999) is a footballer.')
  expect(firstParagraph(' \n')).toBeNull()
  const long = firstParagraph('word '.repeat(400))!
  expect(long.length).toBeLessThanOrEqual(1_201)
  expect(long.endsWith('word…')).toBe(true)
})

test('paragraphs go by the item their article is about, and errors are no answer', () => {
  const pages = [{ title: 'Ana', extract: 'Ana is a footballer.', pageprops: { wikibase_item: 'Q42' } }, { title: 'Gone', missing: true }, { title: 'No item', extract: 'Text.' }]
  expect(readIntros({ query: { pages } })).toEqual(new Map([['Q42', 'Ana is a footballer.']]))
  expect(readIntros({ error: { code: 'maxlag' } })).toBeNull()
})
