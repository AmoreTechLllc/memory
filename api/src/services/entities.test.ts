import { expect, test } from 'bun:test'
import { articleFor, inLanguage, itemsQuery, namesQuery, readItems, readNames, says } from './entities'

const Q = 'http://www.wikidata.org/entity/'
const facts = (...rows: [string, string, string, string?][]) => 'item,fact,value,language\r\n' + rows.map(([item, fact, value, language = '']) => `${Q}${item},${fact},"${value}",${language}\r\n`).join('')

test('names go into a question in every language, and can\'t end the text they are in', () => {
  const query = namesQuery(['A "b" \\'])
  expect(query).toContain('"A \\"b\\" \\\\"@en')
  expect(query).toContain('@mul')
  expect(itemsQuery(['Q42'])).toContain('wd:Q42')
})

test('names are read best known first, and an answer cut off is refused', () => {
  expect(readNames(`name,item,links\r\nParis,${Q}Q1,80\r\nParis,${Q}Q90,367\r\nParis,${Q}Q90,367\r\nParis,nonsense,900\r\n`)?.get('Paris')).toEqual([{ item: 'Q90', links: 367 }, { item: 'Q1', links: 80 }])
  expect(readNames(`name,item,links\r\nParis,${Q}Q1`)).toBeNull()
  expect(readNames('<html>busy</html>')).toBeNull()
})

test('items are read with what apps show, and addresses are checked', () => {
  const [person] = readItems(facts(
    ['Q42', 'kind', `${Q}Q5`], ['Q42', 'name', 'Ana Beltrán', 'en'], ['Q42', 'description', 'footballer', 'en'],
    ['Q42', 'article', 'https://en.wikipedia.org/wiki/Ana'], ['Q42', 'article', 'https://evil.example/wiki/Ana'],
    ['Q42', 'picture', 'http://commons.wikimedia.org/wiki/Special:FilePath/Ana%20B.jpg'], ['Q42', 'site', 'javascript:alert(1)'],
    ['Q42', 'bluesky', 'ana.example'], ['Q42', 'bluesky', 'not one'], ['Q42', 'mastodon', 'ana@social.example'],
    ['Q42', 'links', '27'], ['Q42', 'tieSite', 'https://institute.example/'], ['Q42', 'tieSite', 'nonsense'], ['Q42', 'profile', 'linkedin.com/in/ana'], ['Q42', 'tieName', 'Example Institute', 'en'],
  ))!
  expect(person).toEqual({
    item: 'Q42', kind: 'person', country: false, names: { en: 'Ana Beltrán' }, descriptions: { en: 'footballer' }, articles: { en: 'https://en.wikipedia.org/wiki/Ana' },
    picture: 'Ana B.jpg', site: null, bluesky: ['ana.example'], mastodon: ['ana@social.example'],
    links: 27, profiles: ['linkedin.com/in/ana'], tieSites: ['https://institute.example/'], tieNames: ['Example Institute'],
  })
})

test('what isn\'t one person, place, group, work or event is no entity', () => {
  const kindOf = (...rows: [string, string, string?][]) => readItems(facts(['Q1', 'name', 'X', 'en'], ...rows.map(([fact, value, language]): [string, string, string, string?] => ['Q1', fact, value, language])))![0]!.kind
  expect(kindOf(['kind', `${Q}Q515`], ['place', ''])).toBe('place')
  expect(kindOf(['kind', `${Q}Q515`], ['place', ''], ['above', `${Q}Q2`])).toBeNull()
  expect(kindOf(['kind', `${Q}Q4167410`], ['work', ''])).toBeNull()
  expect(kindOf(['kind', `${Q}Q8142`])).toBeNull()
  expect(kindOf(['kind', `${Q}Q5`], ['links', '27'], ['died', '1985-12-28T00:00:00Z'])).toBeNull()
  expect(kindOf(['kind', `${Q}Q5`], ['links', '215'], ['died', '1950-01-21T00:00:00Z'])).toBe('person')
})

test('the reader\'s language comes first, then English', () => {
  expect(inLanguage({ en: 'Germany', fr: 'Allemagne' }, ['fr'])).toBe('Allemagne')
  expect(inLanguage({ en: 'Germany', fr: 'Allemagne' }, ['nl'])).toBe('Germany')
  expect(inLanguage({ ja: 'ドイツ' }, ['nl'])).toBe('ドイツ')
  expect(inLanguage({}, ['nl'])).toBeNull()
})

test('a first paragraph always comes with the article it is from', () => {
  const articles = { en: 'https://en.wikipedia.org/wiki/Ana', fr: 'https://fr.wikipedia.org/wiki/Ana' }
  expect(articleFor({ articles, intros: { en: 'Ana is.', fr: 'Ana est.' } }, ['fr'])).toEqual({ intro: 'Ana est.', wikipedia: articles.fr })
  expect(articleFor({ articles, intros: { en: 'Ana is.' } }, ['fr'])).toEqual({ intro: 'Ana is.', wikipedia: articles.en })
  expect(articleFor({ articles, intros: {} }, ['fr'])).toEqual({ intro: null, wikipedia: articles.fr })
  expect(articleFor({ articles: {}, intros: { en: 'Ana is.' } }, ['en'])).toEqual({ intro: null, wikipedia: null })
})

test('a headline says a trend when it has its words, joined or not, and not inside others', () => {
  expect(says('Who plays at the Super Bowl?', 'SuperBowl')).toBe(true)
  expect(says('Tides rise again', 'Tide')).toBe(false)
  expect(says('A gain for all', 'again')).toBe(false)
  expect(says('ウクライナ大統領が会見', '大統領')).toBe(true)
  expect(says('Anything', '#')).toBe(false)
  expect(says('Formula 1 returns to Imola', 'Formula 1')).toBe(true)
  expect(says('Formula 1 returns to Imola', '#Formula1')).toBe(true)
  expect(says('Why vitamin D matters', 'Vitamin D')).toBe(true)
})
