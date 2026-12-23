import { expect, test } from 'bun:test'
import { hashtagsOfRecord, storedSeq } from './AtBridgeIngestionService'

test('sequence numbers an integer column cannot hold are left out, not an error', () => {
  expect([storedSeq(7), storedSeq(2_147_483_647), storedSeq(2_147_483_648), storedSeq(28_000_000_000), storedSeq(Number.NaN)])
    .toEqual([7, 2_147_483_647, null, null, null])
})

test("a post's hashtags are those in its text and those beside it, once each", () => {
  const facets = [{ index: { byteStart: 0, byteEnd: 6 }, features: [{ $type: 'app.bsky.richtext.facet#tag', tag: 'Tides' }] }]
  expect(hashtagsOfRecord({ facets, tags: ['tides', 'Moon', 4, 'two words'] })).toEqual(['#tides', '#moon'])
  expect(hashtagsOfRecord(undefined)).toEqual([])
})
