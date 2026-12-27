import { expect, test } from 'bun:test'
import { frontPageHost, parseCsv, readSiteAccounts } from './siteAccounts'

const Q = 'http://www.wikidata.org/entity/'
const HEAD = 'item,site,bluesky,mastodon,kind\r\n'
const row = (item: string, site: string, bluesky = '', mastodon = '', kind = '') => `${Q}${item},${site},${bluesky},${mastodon},${kind && Q + kind}\r\n`

test('only a site\'s front page stands for the site', () => {
  expect(frontPageHost('https://www.News.example/')).toBe('news.example')
  expect(frontPageHost('http://news.example')).toBe('news.example')
  for (const address of ['https://news.example/shows/tonight', 'https://news.example:8080/', 'https://user@news.example/', 'ftp://news.example/', 'https://localhost/', 'news']) {
    expect(frontPageHost(address)).toBeNull()
  }
})

test('quoted values are read, and an answer cut off inside one is refused', () => {
  expect(parseCsv('a,"b, ""c""\nd"\r\ne,f\r\n')).toEqual([['a', 'b, "c"\nd'], ['e', 'f']])
  for (const cut of ['a,"b', 'a,b\r\nc,', 'a,b\nc']) expect(parseCsv(cut)).toBeNull()
})

test('rows become one entry per site and item, without people, shows and values that are no accounts', () => {
  expect(readSiteAccounts(HEAD
    + row('Q1', 'https://www.news.example/', 'News.example', 'News@Social.example', 'Q11032')
    + row('Q1', 'https://www.news.example/', 'news.example', '@second@social.example', 'Q1110794')
    + row('Q2', 'https://news.example/', 'reporter.example', '', 'Q5')
    + row('Q3', 'https://news.example/', 'tonight.example', '', 'Q15416')
    + row('Q4', 'https://news.example/tonight', 'other.example')
    + row('Q5000', 'https://bad.example/', 'not a handle', 'nor this')
    + 'nonsense,,,,\r\n')).toEqual([
    { item: 'Q1', host: 'news.example', kinds: ['Q11032', 'Q1110794'], bluesky: ['news.example'], mastodon: ['News@social.example', 'second@social.example'] },
  ])
  expect(readSiteAccounts('<html>busy</html>')).toBeNull()
  expect(readSiteAccounts(`${HEAD}${row('Q1', 'https://a.example/', 'a.example')}nonsense\r\n`)).toBeNull()
  const many = Array.from({ length: 9 }, (_, i) => row('Q1', 'https://a.example/', `a${i}.example`)).join('')
  expect(readSiteAccounts(HEAD + many)?.[0]?.bluesky).toHaveLength(6)
})
