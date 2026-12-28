import { expect, test } from 'bun:test'
import { abbreviates, meantBy, type NamedItem, namePhrases, namesIn } from './entityNames'

const known: Record<string, NamedItem[]> = {
  'Paris': [{ item: 'Q90', links: 367 }, { item: 'Q1', links: 80 }], 'Paris Hilton': [{ item: 'Q47899', links: 90 }],
  'Etienne': [{ item: 'Q161775', links: 75 }], 'Nvidia': [{ item: 'Q182477', links: 87 }],
  'Ursula von der Leyen': [{ item: 'Q60772', links: 120 }], 'John Smith': [{ item: 'Q2', links: 40 }, { item: 'Q3', links: 30 }],
  'Makoto Shinkai': [{ item: 'Q712', links: 55 }], '新海誠': [{ item: 'Q712', links: 55 }], 'Small Town': [{ item: 'Q4', links: 6 }],
}
const names = (headline: string) => namesIn(headline, phrase => known[phrase] ?? [], () => true).map(({ text, start, item }) => [text, start, item])

test('phrases written like names are looked up, small words inside them included', () => {
  expect(namePhrases('Ursula von der Leyen meets chip makers')).toContain('Ursula von der Leyen')
  expect(namePhrases('Ursula von der Leyen meets chip makers')).not.toContain('von der')
  expect(namePhrases('OpenAI’s win')).toEqual(['OpenAI'])
  expect(namePhrases('新海誠監督の映画')).toContain('新海誠')
  expect(namePhrases('3 dead')).toEqual([])
})

test('a longer name takes its place whole, and part of an unknown name is none', () => {
  expect(names('Paris Hilton lands in Paris')).toEqual([['Paris Hilton', 0, 'Q47899'], ['Paris', 22, 'Q90']])
  expect(names('Coupe : Etienne Schellhorn, avant le choc')).toEqual([])
  expect(names('Minister defends Nvidia deal, Nvidia says')).toEqual([['Nvidia', 17, 'Q182477']])
  expect(names('新海誠監督の映画')).toEqual([['新海誠', 0, 'Q712']])
})

test('nothing is linked when two could be meant, or hardly anyone knows it', () => {
  expect(names('John Smith wins')).toEqual([])
  expect(names('Fire in Small Town')).toEqual([])
  expect(meantBy('Paris', known['Paris']!)).toBe('Q90')
  expect(meantBy('Paris', [])).toBeNull()
})

test('an abbreviation has the letters of the name', () => {
  expect(abbreviates('ONU', ['United Nations', 'Organización de las Naciones Unidas'])).toBe(true)
  expect(abbreviates('AfD', ['Alternative für Deutschland'])).toBe(true)
  expect(abbreviates('ISL', ['Iceland', 'Islandia'])).toBe(false)
})
