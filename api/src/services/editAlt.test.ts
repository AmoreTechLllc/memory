import { expect, test } from 'bun:test'
import { atprotoGif } from './AtprotoMedia'
import { recordMedia, withRecordAlts } from './editAlt'

const DID = 'did:plc:abcdefghijklmnopqrstuvwx'
const GIF = 'https://static.klipy.com/ii/a/cat.gif'
const card = (external: object = {}) => ({
  $type: 'app.bsky.embed.external',
  external: { uri: `${GIF}?hh=200&ww=300`, title: 'A cat', description: 'Alt: A cat', ...external },
})
const reply = (embed: object) => ({ $type: 'app.bsky.feed.post', text: 'hi', embed })

test('a GIF that a Bluesky post links to can be described again, alone or beside a quote', () => {
  const quote = { $type: 'app.bsky.embed.recordWithMedia', record: { record: { uri: 'at://x' } }, media: card() }
  for (const [record, own] of [[reply(card()), (r: any) => r.embed], [reply(quote), (r: any) => r.embed.media]] as const) {
    expect(recordMedia(DID, record)).toEqual([{ id: GIF, type: 'gif', alt: 'A cat', media: { type: 'gif', url: GIF, alt: 'A cat', width: 300, height: 200 } }])
    const edited = withRecordAlts(record, [{ id: GIF, alt: ' A cat asleep ' }])
    expect(own(edited)).toEqual(card({ title: 'A cat asleep', description: 'Alt: A cat asleep' }))
    expect(recordMedia(DID, edited)[0]!.alt).toBe('A cat asleep')
  }
})

test('a description taken off a GIF stays off, and the same words change nothing', () => {
  const record = reply(card())
  expect(withRecordAlts(record, [{ id: GIF, alt: 'A cat' }])).toBe(record)
  const bare = withRecordAlts(record, [{ id: GIF, alt: '' }])
  expect(bare.embed).toEqual(card({ title: 'GIF', description: '' }))
  expect(atprotoGif(bare.embed)).toEqual({ type: 'gif', url: GIF, width: 300, height: 200 })
  expect(recordMedia(DID, bare)[0]!.alt).toBe('')
})

test('an ordinary link is no file to describe, and a GIF of another site is shown by nothing here', () => {
  expect(recordMedia(DID, reply(card({ uri: 'https://example.com/page' })))).toEqual([])
  expect(recordMedia(DID, reply(card({ uri: 'https://media.tenor.com/x/cat.gif' })))).toMatchObject([{ type: 'gif', media: null }])
})
