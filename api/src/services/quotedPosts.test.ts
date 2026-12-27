import { expect, test } from 'bun:test'
import { quotedAtUri, sharedFeedUri, withoutQuoteLine } from './quotedPosts'

const uri = 'at://did:plc:abc/app.bsky.feed.post/3k'

test('a Bluesky post quotes a post, alone or beside media; a feed, list or starter pack is no quote', () => {
  expect(quotedAtUri({ $type: 'app.bsky.embed.record', record: { uri, cid: 'x' } })).toBe(uri)
  expect(quotedAtUri({ $type: 'app.bsky.embed.recordWithMedia', record: { record: { uri, cid: 'x' } }, media: {} })).toBe(uri)
  for (const other of ['at://did:plc:abc/app.bsky.feed.generator/cats', 'https://a.example/1', 4]) {
    expect(quotedAtUri({ $type: 'app.bsky.embed.record', record: { uri: other } })).toBeNull()
  }
  for (const embed of [null, [], {}, { $type: 'app.bsky.embed.images' }]) expect(quotedAtUri(embed)).toBeNull()
})

test('a Bluesky post can share a feed, alone or beside media', () => {
  const feed = 'at://did:plc:abc/app.bsky.feed.generator/cats'
  expect(sharedFeedUri({ $type: 'app.bsky.embed.record', record: { uri: feed, cid: 'x' } })).toBe(feed)
  expect(sharedFeedUri({ $type: 'app.bsky.embed.recordWithMedia', record: { record: { uri: feed, cid: 'x' } }, media: {} })).toBe(feed)
  for (const other of [uri, 'at://did:plc:abc/app.bsky.graph.list/cats', `${feed}?x`, null]) {
    expect(sharedFeedUri({ $type: 'app.bsky.embed.record', record: { uri: other } })).toBeNull()
  }
  for (const embed of [null, [], {}, { $type: 'app.bsky.embed.external', record: { uri: feed } }]) expect(sharedFeedUri(embed)).toBeNull()
})

test('takes out the line other servers add for apps without quotes, and nothing else', () => {
  expect(withoutQuoteLine('<p class="quote-inline">RE: <a href="https://a.example/1">a.example/1</a></p><p>Look</p>')).toBe('<p>Look</p>')
  expect(withoutQuoteLine('<p>Look<span class="x quote-inline"><br><br>RE: <a href="https://a.example/1">1</a></span></p>')).toBe('<p>Look</p>')
  expect(withoutQuoteLine('<p>RE: <a href="https://a.example/1">1</a></p>')).toBe('<p>RE: <a href="https://a.example/1">1</a></p>')
})
