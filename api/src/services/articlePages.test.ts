import { expect, test } from 'bun:test'
import { articlePage } from './articlePages'

const DID = 'did:plc:abcdefghijklmnopqrstuvwx'
const DOC = `at://${DID}/site.standard.document/3k`
const PUB = `at://${DID}/site.standard.publication/self`
const page = (records: Record<string, any>, uri = DOC) => articlePage(uri, async (did, collection, rkey) => records[`at://${did}/${collection}/${rkey}`] ?? null)

test('an article\'s page is its publication\'s address with its path', async () => {
  expect(await page({ [DOC]: { site: PUB, path: '/tides' }, [PUB]: { url: 'https://news.example.com/blog/' } })).toBe('https://news.example.com/blog/tides')
  expect(await page({ [DOC]: { site: 'https://news.example.com', path: 'tides' } })).toBe('https://news.example.com/tides')
})

test('without a web address there is none', async () => {
  expect(await page({ [DOC]: { site: PUB, path: '/tides' } })).toBeNull()
  expect(await page({ [DOC]: { site: PUB, path: '/tides' }, [PUB]: { url: 'javascript:alert(1)' } })).toBeNull()
  expect(await page({ [DOC]: { path: '/tides' } })).toBeNull()
  expect(await page({}, `at://${DID}/app.bsky.feed.post/3k`)).toBeNull()
})
