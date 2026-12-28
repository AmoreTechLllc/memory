import { expect, test } from 'bun:test'
import { abbreviates, meantBy, type NamedItem, namePhrases, namesIn, withoutSiteName } from './entityNames'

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

test('what a name means on Wikipedia settles it, and a capital beside an abbreviation doesn\'t hide it', () => {
  const items: Record<string, NamedItem[]> = { Trump: [{ item: 'Q22686', links: 0, main: true }, { item: 'Q1', links: 70 }], US: [{ item: 'Q30', links: 400 }], ChatGPT: [{ item: 'Q2', links: 120 }], Etienne: [{ item: 'Q3', links: 200 }] }
  const of = (headline: string) => namesIn(headline, phrase => items[phrase] ?? [], () => true).map(({ text }) => text)
  expect(of('Why Trump is waiting')).toEqual(['Trump'])
  expect(of('Will Trump wait?')).toEqual([])
  expect(of('Markets fall as Trump waits')).toEqual(['Trump'])
  expect(of('US Democrats Read Your ChatGPT Chats')).toEqual(['US', 'ChatGPT'])
  expect(of('Etienne Schellhorn Resigns')).toEqual([])
  // Every word with a capital: what follows is what the person does, but another name before it still hides it.
  expect(of('Trump Raises Tariffs')).toEqual(['Trump'])
  expect(of('As Markets Fall, Trump Will Speak')).toEqual(['Trump'])
  expect(of('Kevin Trump Raises Money')).toEqual([])
  expect(of('Trump Winery Opens')).toEqual([])
})

test('a name is found as a word of its own, not inside another', () => {
  const us = (phrase: string): NamedItem[] => (phrase === 'US' ? [{ item: 'Q30', links: 400 }] : [])
  expect(namesIn('BUSINESS LEADERS URGE US ACTION', us, () => true)).toEqual([{ text: 'US', start: 22, item: 'Q30' }])
  const nasa = (phrase: string): NamedItem[] => (phrase === 'NASA' ? [{ item: 'Q23548', links: 200 }] : [])
  expect(namesIn('探査機をNASAが公開', nasa, () => true)).toHaveLength(1)
})

test('an abbreviation can be the name itself, and a name nothing settled means nothing', () => {
  expect(abbreviates('IBM', ['IBM'])).toBe(true)
  expect(abbreviates('CV', ['Cape Verde', 'Comando Vermelho'])).toBe(true)
  expect(meantBy('Trump', [{ item: 'Q47883', links: 99, unsettled: true }, { item: 'Q1', links: 8 }])).toBeNull()
})

test("a headline is read without the site's own name at its end, and with everyone else's", () => {
  expect(withoutSiteName("Trump says the U.S. carried out a 'precision strike' on Cuba | CBC News", 'https://www.cbc.ca/news/1')).toBe("Trump says the U.S. carried out a 'precision strike' on Cuba")
  expect(withoutSiteName('Strikes on Cuba - The Guardian', 'https://www.theguardian.com/x')).toBe('Strikes on Cuba')
  expect(withoutSiteName('Strikes on Cuba | AP News', 'https://apnews.com/x')).toBe('Strikes on Cuba')
  expect(withoutSiteName('Canada - Cuba talks resume - CBC News', 'https://www.cbc.ca/news/1')).toBe('Canada - Cuba talks resume')
  for (const [headline, url] of [
    ["Trump will talk to Cuba - live updates", 'https://www.bbc.com/x'], ['The media fight | CBC News', 'https://example.org/x'],
    ['CBC News', 'https://cbc.ca/'], ['Who won: Canada - Cuba', 'https://cbc.ca/x'], ['Cuba | CBC', 'no address'],
  ] as const) expect(withoutSiteName(headline, url)).toBe(headline)
})
