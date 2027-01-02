import { expect, test } from 'bun:test'
import { withoutPostContent, withPostContent } from './postRecord'

const record = { $type: 'app.bsky.feed.post', text: 'Tides', facets: [{ index: { byteStart: 0, byteEnd: 5 } }], embed: { $type: 'app.bsky.embed.images' }, bridgyOriginalUrl: 'https://social.example/1', reply: { parent: { uri: 'at://x' } } }

test('a post record is kept without what at_posts holds, and comes back the same', () => {
  const kept = withoutPostContent(record, 'Tides')
  expect(kept).toEqual({ $type: record.$type, bridgyOriginalUrl: record.bridgyOriginalUrl, reply: record.reply })
  expect(withPostContent(kept, { content: 'Tides', facets: record.facets, embeds: record.embed })).toEqual(record)
  const plain = { $type: record.$type, text: '' }
  expect(withPostContent(withoutPostContent(plain, ''), { content: '', facets: null, embeds: null })).toEqual(plain)
})

test('anything that would not come back the same stays whole', () => {
  for (const other of [{ ...record, text: ' ' }, { text: 'Tides' }, { ...record, embed: null }, { $type: record.$type }]) expect(withoutPostContent(other, 'Tides')).toBe(other)
  expect(withoutPostContent(null, '')).toBeNull()
  const canonical = { $type: record.$type, _ingestContract: 'CanonicalIntent' }
  expect(withPostContent(canonical, { content: 'Tides', facets: null, embeds: null })).toBe(canonical)
  expect(withPostContent(record, { content: 'Edited', facets: null, embeds: null })).toBe(record)
})
