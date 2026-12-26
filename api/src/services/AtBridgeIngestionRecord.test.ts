import { expect, test } from 'bun:test'
import { extractRecordCanonicalUrl, extractRecordContent, hashtagsOfRecord, shouldProjectToFeed, storedSeq } from './AtBridgeIngestionService'

test('sequence numbers an integer column cannot hold are left out, not an error', () => {
  expect([storedSeq(7), storedSeq(2_147_483_647), storedSeq(2_147_483_648), storedSeq(28_000_000_000), storedSeq(Number.NaN)])
    .toEqual([7, 2_147_483_647, null, null, null])
})

test("a post's hashtags are those in its text and those beside it, once each", () => {
  const facets = [{ index: { byteStart: 0, byteEnd: 6 }, features: [{ $type: 'app.bsky.richtext.facet#tag', tag: 'Tides' }] }]
  expect(hashtagsOfRecord({ facets, tags: ['tides', 'Moon', 4, 'two words'] })).toEqual(['#tides', '#moon'])
  expect(hashtagsOfRecord(undefined)).toEqual([])
})

test('a Standard.site article is kept with its words and its page, a publication is no post', () => {
  const article = { title: 'Tides', description: 'Short', textContent: 'All of it', site: 'https://news.example.com/blog', path: '/tides', content: { $type: 'app.example.blocks' } }
  expect(shouldProjectToFeed('site.standard.document', article)).toBe(true)
  expect(shouldProjectToFeed('site.standard.publication', { name: 'News', url: 'https://news.example.com', description: 'x' })).toBe(false)
  expect(extractRecordContent(article)).toBe('All of it')
  expect(extractRecordContent({ title: 'Tides', site: article.site })).toBe('Tides')
  const long = extractRecordContent({ ...article, textContent: 'é'.repeat(900_000) })!
  expect([long.length, long.endsWith('…')]).toEqual([50_000, true])
  expect(extractRecordCanonicalUrl(article)).toBe('https://news.example.com/blog/tides')
  expect(extractRecordCanonicalUrl({ ...article, site: 'at://did:plc:abc/site.standard.publication/self' })).toBeNull()
})
