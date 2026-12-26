import { expect, test } from 'bun:test'
import { atPostRecord, atPostSource, AtPostTooLongError, editedAtPostRecord } from './atPostRecord'
import { ownRecord } from './AtprotoRepoReader'

const createdAt = '2026-12-26T05:00:00.000Z'
const written = (text: string, extra: Record<string, unknown> = {}) => ({ $type: 'app.bsky.feed.post', text, createdAt, ...extra })
const bytes = (value: string) => Buffer.byteLength(value)
const facet = (text: string, words: string, feature: Record<string, unknown>) =>
  ({ index: { byteStart: bytes(text.slice(0, text.indexOf(words))), byteEnd: bytes(text.slice(0, text.indexOf(words) + words.length)) }, features: [feature] })

test('an edit changes the words and keeps the rest of the post', () => {
  const kept = { reply: { root: { uri: 'at://a', cid: 'b' }, parent: { uri: 'at://a', cid: 'b' } }, embed: { $type: 'app.bsky.embed.images', images: [] }, langs: ['en'], labels: { values: [] } }
  const record = editedAtPostRecord(written('Old #cats', { ...kept, facets: [facet('Old #cats', '#cats', { $type: 'app.bsky.richtext.facet#tag', tag: 'cats' })] }), { text: 'New #dogs' })
  expect(record).toMatchObject({ ...kept, text: 'New #dogs', createdAt })
  expect(record.facets).toEqual([facet('New #dogs', '#dogs', { $type: 'app.bsky.richtext.facet#tag', tag: 'dogs' })])
  expect(editedAtPostRecord(record, { text: 'plain' })).not.toHaveProperty('facets')
})

test('a shortened address and a mention stay links on the same words, wherever they move', () => {
  const link = { $type: 'app.bsky.richtext.facet#link', uri: 'https://example.org/a/very/long' }
  const mention = { $type: 'app.bsky.richtext.facet#mention', did: 'did:plc:bob' }
  const before = 'é @bob.example see example.org/a/ve...'
  const after = '🎉 Now: @bob.example, example.org/a/ve... #x'
  const record = editedAtPostRecord(written(before, { facets: [facet(before, '@bob.example', mention), facet(before, 'example.org/a/ve...', link)] }), { text: after })
  expect(record.facets).toEqual([facet(after, '@bob.example', mention), facet(after, 'example.org/a/ve...', link), facet(after, '#x', { $type: 'app.bsky.richtext.facet#tag', tag: 'x' })])
  expect(editedAtPostRecord(written(before, { facets: [{ index: { byteStart: 1, byteEnd: 9000 } }, null, 'x'] }), { text: 'fine' })).not.toHaveProperty('facets')
})

test('a link whose words look like an address keeps where it leads, until those words change', () => {
  const link = { $type: 'app.bsky.richtext.facet#link', uri: 'https://example.org/short/and/long' }
  const before = 'see https://example.org/short...'
  const edit = (text: string) => editedAtPostRecord(written(before, { facets: [facet(before, 'https://example.org/short...', link)] }), { text }).facets
  expect(edit('now see https://example.org/short... ok')).toEqual([facet('now see https://example.org/short... ok', 'https://example.org/short...', link)])
  const plain = 'https://example.org/x'
  const longer = editedAtPostRecord(written(plain, { facets: [facet(plain, plain, { ...link, uri: plain })] }), { text: `${plain}yz` })
  expect(longer.facets).toEqual([facet(`${plain}yz`, `${plain}yz`, { ...link, uri: `${plain}yz` })])
})

test('a content warning reads back without its line, and can be changed or taken off', () => {
  const record = atPostRecord({ text: 'Body', createdAt: new Date(createdAt), contentWarning: 'spiders' })
  expect(atPostSource(record)).toEqual({ text: 'Body', contentWarning: 'spiders' })
  expect(atPostSource(editedAtPostRecord(record, { text: 'Body 2', contentWarning: 'snakes' }))).toEqual({ text: 'Body 2', contentWarning: 'snakes' })
  const plain = editedAtPostRecord(record, { text: 'Body', contentWarning: null })
  expect(plain).not.toHaveProperty('activitypodsContentWarning')
  expect(plain.text).toBe('Body')
  // Someone's own "CW:" line, written in a Bluesky app, is part of what they wrote.
  expect(atPostSource(written('CW: x\n\ny'))).toEqual({ text: 'CW: x\n\ny', contentWarning: null })
  expect(() => editedAtPostRecord(record, { text: 'a'.repeat(301) })).toThrow(AtPostTooLongError)
})

test('a post is marked sensitive by its own labels, and only when asked', () => {
  const labels = (...values: string[]) => ({ $type: 'com.atproto.label.defs#selfLabels', values: values.map(val => ({ val })) })
  const edited = (extra: Record<string, unknown>, sensitive?: boolean | null) => editedAtPostRecord(written('x', extra), { text: 'y', sensitive }).labels
  expect(edited({ labels: labels('porn', '!no-unauthenticated') })).toEqual(labels('porn', '!no-unauthenticated'))
  expect(edited({ labels: labels('porn') }, true)).toEqual(labels('porn'))
  expect(edited({}, true)).toEqual(labels('graphic-media'))
  expect(edited({ labels: labels('porn', '!no-unauthenticated') }, false)).toEqual(labels('!no-unauthenticated'))
  expect(edited({ labels: labels('nudity') }, false)).toBeUndefined()
})

test('a record is read from the account\'s own repository', async () => {
  const asked: string[] = []
  const did = `did:plc:${'a'.repeat(24)}`
  const doc = { service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example' }] }
  const read = (answer: unknown) => ownRecord(did, 'app.bsky.feed.post', 'p1', async (url) => { asked.push(url); return answer }, async () => doc)
  expect(await read({ value: { text: 'x' } })).toEqual({ text: 'x' })
  expect(asked).toEqual([`https://pds.example/xrpc/com.atproto.repo.getRecord?repo=${encodeURIComponent(did)}&collection=app.bsky.feed.post&rkey=p1`])
  await expect(read({ value: null })).rejects.toThrow('did not give')
})
