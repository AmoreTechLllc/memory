import { expect, test } from 'bun:test'
import { becauseOf, type FeedEntry, feedMatch, keptOutBy, type MatchedPost, staysOut, tagOf } from './ownFeeds'

const word = (value: string): FeedEntry => ({ type: 'word', value })
const post = (content: string, more: Partial<MatchedPost> = {}): MatchedPost => ({ content, authorWebId: 'did:plc:someone', ...more })

test('what goes in is looked up as hashtags, words and accounts of both networks', async () => {
  expect(tagOf("Baldur's Gate 3")).toBe('#baldursgate3')
  const match = await feedMatch(
    [word('Final Fantasy'), word('NieR'), { type: 'account', value: 'https://bsky.brid.gy/ap/did:plc:abc' }],
    undefined,
    async (tag, words) => [words.toLowerCase(), tag.slice(1)],
  )
  expect(match).toEqual({
    tags: ['#finalfantasy', '#nier'],
    words: ['final fantasy', 'finalfantasy', 'nier'],
    authorIds: ['https://bsky.brid.gy/ap/did:plc:abc', 'did:plc:abc'],
    communities: [],
  })
})

test('a word keeps out the word, the hashtag and the phrase, and not other words', () => {
  const out = staysOut([word('giveaway'), word('Final Fantasy')])
  for (const text of ['A giveaway!', '<p>GIVEAWAY</p>', '#<span>giveaway</span>', 'final fantasy', 'FinalFantasy', '#final_fantasy', 'Final&nbsp;Fantasy']) expect([text, out(post(text))]).toEqual([text, true])
  for (const text of ['giveaways', 'my final day, a fantasy', 'fantasy final', '']) expect([text, out(post(text))]).toEqual([text, false])
  expect(out(post('Win it', { hashtags: ['#giveaway'] }))).toBe(true)
  expect(out(post('Win it', { hashtags: ['giveaway'] }))).toBe(true)
})

test('what looks like a tag is a word in plain text, and only there', () => {
  const out = staysOut([word('spoilers')])
  const text = 'Game news <spoilers>'
  expect(out(post(text, { source: 'atproto' }))).toBe(true)
  expect(out(post(text, { source: 'activitypods', authorId: 7 }))).toBe(true)
  expect(out(post('Look', { quoted: { post: post(text, { source: 'atproto' }) } }))).toBe(true)
  expect(out(post('<p class="spoilers">Game news</p>', { source: 'activitypods', authorId: null }))).toBe(false)
})

test('it is looked for in everything a post shows', () => {
  const out = staysOut([word('spoilers')])
  expect(out(post('Hm', { summary: 'Spoilers inside' }))).toBe(true)
  expect(out(post('Hm', { media: [{ alt: null }, { alt: 'the spoilers' }] }))).toBe(true)
  expect(out(post('Hm', { linkCard: { url: 'https://x.example', title: 'All spoilers', description: null } }))).toBe(true)
  expect(out(post('Hm', { quoted: { post: post('spoilers') } }))).toBe(true)
  expect(out(post('Hm', { answered: { post: post('spoilers') } }))).toBe(true)
  expect(out(post('Hm', { quoted: { post: null } }))).toBe(false)
})

test('an account stays out on both networks, quoted too', () => {
  const out = staysOut([{ type: 'account', value: 'did:plc:abc' }])
  for (const authorWebId of ['did:plc:abc', 'https://bsky.brid.gy/ap/did:plc:abc']) {
    expect(out(post('Hello', { authorWebId }))).toBe(true)
    expect(out(post('Look', { quoted: { post: post('Hello', { authorWebId }) } }))).toBe(true)
  }
  expect(out(post('Hello'))).toBe(false)
})

test('two letters count in capitals only, and scripts without spaces anywhere', () => {
  expect(staysOut([word('IT')])(post('it is fine'))).toBe(false)
  expect(staysOut([word('it')])(post('Our IT team'))).toBe(true)
  expect(staysOut([word('ネタバレ')])(post('これはネタバレです'))).toBe(true)
  for (const value of ['初音ミク・ライブ', '初音ミク ライブ']) expect(staysOut([word(value)])(post('昨日の初音ミク・ライブです'))).toBe(true)
})

test('says what keeps a post out, in its quote too', () => {
  const [spoilers, enemy] = [word('spoilers'), { type: 'account' as const, value: 'did:plc:abc' }]
  const by = keptOutBy([spoilers, enemy])
  expect(by(post('Look', { quoted: { post: post('spoilers') } }))).toBe(spoilers)
  expect(by(post('Hello', { authorWebId: 'https://bsky.brid.gy/ap/did:plc:abc' }))).toBe(enemy)
  expect(by(post('Hello'))).toBeNull()
})

test('nothing to keep out keeps nothing out', () => {
  expect(staysOut([])(post('anything'))).toBe(false)
})

test('says what a post is there for: the first entry that fits', () => {
  const because = becauseOf([word('NieR'), word('Persona'), { type: 'account', value: 'did:plc:abc' }])
  expect(because(post('Persona and #NieR'))).toEqual(word('NieR'))
  expect(because(post('Hi', { authorWebId: 'did:plc:abc' }))).toEqual({ type: 'account', value: 'did:plc:abc' })
  expect(because(post('Hi'))).toBeNull()
})

test('a hashtag with a dot or joiner inside stays as it is written', () => {
  expect(tagOf('初音ミク・ライブ')).toBe('#初音ミク・ライブ')
  expect(tagOf('paral·lel')).toBe('#paral·lel')
  expect(tagOf('Final Fantasy')).toBe('#finalfantasy')
  expect(tagOf("Baldur's Gate 3")).toBe('#baldursgate3')
})

test('lists and packs stand for everyone in them, as far as they could be read', async () => {
  const list: FeedEntry = { type: 'list', value: 'at://did:plc:maker/app.bsky.graph.list/1' }
  const pack: FeedEntry = { type: 'pack', value: 'https://social.example/collections/7' }
  const members = new Map([[list.value, ['did:plc:ann', 'did:plc:bo']], [pack.value, null]])
  expect(await feedMatch([list, pack], members)).toEqual({ tags: [], words: [], authorIds: ['did:plc:ann', 'did:plc:bo'], communities: [] })
  const because = becauseOf([pack, list], members)
  expect(because(post('Hello', { authorWebId: 'did:plc:bo' }))).toEqual(list)
  expect(because(post('Hello'))).toBeNull()
})
