import { expect, test } from 'bun:test'
import { documentsOf, mergeArticles, type AuthorArticle } from './authorArticles'

const DID = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa'
const PUBLICATION = `at://${DID}/site.standard.publication/self`
const article = (url: string, publishedAt: string | null, more: Partial<AuthorArticle> = {}): AuthorArticle => ({ url, title: 'T', description: null, publishedAt, ...more })

test('a page known from two places is listed once, newest first, and nothing before it is out', () => {
  const now = Date.parse('2026-12-26T12:00:00Z')
  const merged = mergeArticles([
    [article('https://blog.example/a', '2026-12-01T00:00:00.000Z'), article('https://blog.example/b', '2026-12-20T00:00:00.000Z')],
    [article('https://www.blog.example/a/', null, { description: 'About a' }), article('https://blog.example/soon', '2027-01-01T00:00:00.000Z')],
    [article('javascript:alert(1)', null), article('http://127.0.0.1/x', null), article('https://blog.example/untitled', null, { title: '' })],
  ], now)
  expect(merged.map(({ url, description }) => [url, description])).toEqual([['https://blog.example/b', null], ['https://blog.example/a', 'About a']])
  expect(mergeArticles([Array.from({ length: 30 }, (_, i) => article(`https://blog.example/${i}`, null))])).toHaveLength(20)
})

test('Standard.site documents are listed at their publication\'s address, which is read once', async () => {
  let reads = 0
  const found = await documentsOf(DID, {
    record: async () => { reads += 1; return { url: 'https://blog.example/notes' } },
    documents: async function* () {
      yield [
        { rkey: '1', value: { site: PUBLICATION, path: '/one', title: ' One ', description: 'First', publishedAt: '2026-12-01T10:00:00+01:00' } },
        { rkey: '2', value: { site: PUBLICATION, path: '/two', title: 'Two' } },
        { rkey: '3', value: { site: 'https://other.example', path: '/three', title: 'Three' } },
        { rkey: '4', value: { site: PUBLICATION, title: 'No page' } },
        { rkey: '5', value: { site: 'https://blog.example', path: '//evil.example/x', title: 'Stays on its site' } },
      ]
      throw new Error('only the first part is read')
    },
  })
  expect(found.map(({ url, title, publishedAt }) => [url, title, publishedAt])).toEqual([
    ['https://blog.example/notes/one', 'One', '2026-12-01T09:00:00.000Z'],
    ['https://blog.example/notes/two', 'Two', null],
    ['https://other.example/three', 'Three', null],
    ['https://blog.example/evil.example/x', 'Stays on its site', null],
  ])
  expect(reads).toBe(1)
})
