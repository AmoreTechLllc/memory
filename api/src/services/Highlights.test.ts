import { beforeEach, expect, setSystemTime, test } from 'bun:test'
import { entriesOf, firstPageIn, forgetHighlights, highlightsFor, mixKinds, pageKey, scoreOf, sharedPage, withEpisodes, withPopularity, type SharedPost } from './Highlights'
import type { LinkPreviewResult } from './LinkPreviewService'
import { toEpisode, type PlatformEpisode } from './Podcasts'
import type { Topics } from './readerTopics'
import { setServerBlocks } from './serverBlocks'

beforeEach(forgetHighlights)

let made = 0
// One time for all, or a millisecond between two posts decides which comes first.
const HOUR_AGO = Date.now() - 3_600_000
const post = (extra: Partial<SharedPost> = {}): SharedPost => {
  const id = ++made
  return { uri: `https://a.example/${id}`, author: `https://a.example/users/${id}`, at: HOUR_AGO, reactions: 5, ...extra }
}
const link = (url: string, extra: Partial<SharedPost> = {}) => post({ link: { url }, ...extra })
const video = (extra: Partial<SharedPost> = {}) => post({ video: { poster: 'https://a.example/still.jpg' }, ...extra })
const page = (url: string, extra: Partial<LinkPreviewResult> = {}): LinkPreviewResult =>
  ({ url, title: `Title of ${url}`, image: 'https://a.example/picture.jpg', domain: new URL(url).hostname, ...extra })

const show = (posts: SharedPost[], options: { followed?: string[], hidden?: string[], hiddenReposters?: ReadonlySet<string>, languages?: string[], item?: object, episodes?: PlatformEpisode[], unknownBlocks?: boolean, read?: (url: string) => Promise<LinkPreviewResult>, topics?: Topics, reposters?: Map<string, string[]>, fetchStill?: (url: string) => Promise<unknown> } = {}) => highlightsFor({
  topics: options.topics,
  hiddenReposters: options.hiddenReposters,
  followed: new Set(options.followed ?? []), languages: options.languages ?? [], limit: 20,
  hidden: options.unknownBlocks ? null : new Set(options.hidden ?? []),
  posts: async uris => posts.filter(({ uri }) => uris.includes(uri) && !options.hidden?.includes(uri)).map(({ uri, author }) => ({ objectUri: uri, authorWebId: author, ...options.item })),
}, { load: async () => posts, episodes: async () => options.episodes ?? [], read: options.read ?? (async url => page(url)), reposters: async () => options.reposters ?? new Map(), fetchStill: options.fetchStill ?? (async () => undefined) })

test('addresses are kept to the page: no tracking, no GIFs, no posts, profiles or hashtags', () => {
  expect(sharedPage('https://news.example/a?utm_source=x&id=3&fbclid=1#top')).toBe('https://news.example/a?id=3')
  for (const url of [
    'https://media.tenor.com/abc/x.gif', 'https://mastodon.example/@ada/113', 'https://mastodon.example/users/ada/statuses/1', 'https://mastodon.example/tags/art',
    'https://bsky.app/profile/ada.example/post/3k', 'http://127.0.0.1/', 'https://user:pass@a.example/', 'javascript:alert(1)', null,
  ]) expect([url, sharedPage(url)]).toEqual([url, null])
  expect(sharedPage('https://www.youtube.com/@channel')).not.toBeNull()
})

test('one page is one entry however its address is written', () => {
  expect(pageKey('https://www.news.example/a/?b=2&a=1')).toBe(pageKey('https://news.example/a?a=1&b=2'))
  expect(new Set(['https://youtu.be/abc123xyz', 'https://www.youtube.com/watch?v=abc123xyz&t=4', 'https://m.youtube.com/shorts/abc123xyz'].map(pageKey)).size).toBe(1)
})

test('the page a fediverse post leads to, past its mentions and hashtags', () => {
  expect(firstPageIn('<p><a href="https://m.example/@bo" class="u-url mention">@bo</a> <a href="https://m.example/x" rel="tag">#x</a> '
    + '<a href="https://news.example/a?b=1&amp;c=2" rel="nofollow">news</a></p>')).toBe('https://news.example/a?b=1&c=2')
  expect(firstPageIn('Read https://news.example/a.')).toBe('https://news.example/a')
  expect(firstPageIn('<p>Nothing</p>')).toBeNull()
})

test('people count once each, and age takes away', () => {
  const now = Date.now()
  const [one] = entriesOf([link('https://n.example/a', { author: 'x' }), link('https://n.example/a', { author: 'x' })])
  const [two] = entriesOf([link('https://n.example/a'), link('https://n.example/a')])
  expect(scoreOf(two!, now)).toBeGreaterThan(scoreOf(one!, now))
  expect(scoreOf(two!, now + 86_400_000)).toBeLessThan(scoreOf(two!, now) / 2)
})

test('kinds take turns, the best first', () => {
  const kinds = (['link', 'link', 'link', 'video', 'podcast', 'video'] as const).map((kind, n) => ({ kind, n }))
  expect(mixKinds(kinds).map(({ n }) => n)).toEqual([0, 3, 4, 1, 5, 2])
})

test('videos, links and podcasts, each with a post the reader may see', async () => {
  const shared = [link('https://news.example/a', { reactions: 50 }), link('https://www.news.example/a/')]
  const episode = link('https://podcasts.apple.com/us/podcast/x/id1?i=2')
  const clip = video()
  const read = async (url: string) => page(url, url.includes('apple') ? { facts: { kind: 'podcast', show: 'X', audio: 'https://a.example/2.mp3', durationSeconds: 60 } } : { facts: { kind: 'article' } })
  const found = await show([...shared, episode, clip], { read, hidden: [shared[0]!.uri] })
  expect(found.map(({ kind, people, item }) => [kind, people, item!.objectUri])).toEqual([['link', 2, shared[1]!.uri], ['podcast', 1, episode.uri], ['video', 1, clip.uri]])
  expect(found[0]).toMatchObject({ url: 'https://news.example/a', site: 'news.example', article: true, audio: null })
  expect(found[1]).toMatchObject({ show: 'X', audio: 'https://a.example/2.mp3', durationSeconds: 60 })
  expect(found[2]).toMatchObject({ url: null, title: null, site: null, image: 'https://a.example/still.jpg' })
  // All its posts hidden: the entry is too.
  expect((await show([...shared, episode, clip], { read, hidden: shared.map(({ uri }) => uri) })).map(({ kind }) => kind)).toEqual(['podcast', 'video'])
})

test('nothing for adults, without a picture, or that needs a warning', async () => {
  const posts = [link('https://adult.example/a'), link('https://bare.example/a'), link('https://down.example/a')]
  const read = async (url: string) => {
    if (url.includes('down')) throw new Error('refused')
    return page(url, url.includes('adult') ? { facts: { adult: true } } : { image: undefined })
  }
  expect(await show(posts, { read })).toEqual([])
  forgetHighlights()
  expect(await show([video()], { item: { moderation: { action: 'cover' } } })).toEqual([])
  expect(await show([video()], { item: { contentSafety: { sensitive: true } } })).toEqual([])
})

test('what people the reader follows shared goes first, and strangers\' unnoticed posts only fill up', async () => {
  const unnoticed = Array.from({ length: 9 }, () => video({ reactions: 0 }))
  const friend = video({ reactions: 0 })
  const popular = video({ reactions: 20 })
  const found = await show([...unnoticed, friend, popular], { followed: [friend.author] })
  expect(found).toHaveLength(5)
  expect(found.slice(0, 2).map(({ item }) => item!.objectUri).sort()).toEqual([friend.uri, popular.uri].sort())
  expect(found.find(({ item }) => item!.objectUri === friend.uri)!.followed).toBe(true)
})

test('one entry for each person and two for each site', async () => {
  const mine = [video({ author: 'x' }), video({ author: 'x' })]
  const site = ['a', 'b', 'c'].map(path => link(`https://news.example/${path}`))
  expect((await show([...mine, ...site])).map(({ kind }) => kind).sort()).toEqual(['link', 'link', 'video'])
})

test('pages in a language the reader reads come first', async () => {
  const posts = [link('https://de.example/a', { reactions: 9 }), link('https://en.example/a', { reactions: 5 })]
  const read = async (url: string) => page(url, { facts: { language: url.slice(8, 10) } })
  expect((await show(posts, { read, languages: ['en'] })).map(({ site }) => site)).toEqual(['en.example', 'de.example'])
})

test('posts popular on their own network count as noticed', () => {
  const [first, second, other] = [video({ reactions: 0 }), video({ reactions: 900 }), video({ reactions: 0 })]
  expect(withPopularity([first!, second!, other!], [second!.uri, first!.uri]).map(({ reactions }) => reactions)).toEqual([49, 900, 0])
})

const episode = (name: string, extra: Partial<PlatformEpisode> = {}): PlatformEpisode => ({
  platform: 'castopod', url: `https://pods.example/@${name}/episodes/1`, title: `${name} speaks`, description: null, image: 'https://pods.example/cover.jpg',
  audio: 'https://pods.example/1.mp3', durationSeconds: 1800, publishedAt: '2026-12-20T08:00:00.000Z', show: name,
  account: { id: `https://pods.example/@${name}`, handle: `@${name}@pods.example` }, langs: ['en'], ...extra,
})

test('episodes of the podcast platforms need no post, and no page of theirs is read', async () => {
  const asked: string[] = []
  const shown = await show([link('https://news.example/a')], { episodes: [episode('tides')], read: async (url) => { asked.push(url); return page(url) } })
  expect(asked).toEqual(['https://news.example/a'])
  expect(shown.find(({ kind }) => kind === 'podcast')).toMatchObject({
    title: 'tides speaks', show: 'tides', audio: 'https://pods.example/1.mp3', durationSeconds: 1800, people: 0, followed: false, item: null,
    source: { platform: 'castopod', account: { id: 'https://pods.example/@tides' } },
  })
})

test('an episode someone shares too is one entry, with its post', async () => {
  const both = withEpisodes(entriesOf([link('https://pods.example/@tides/episodes/1')]), [episode('tides'), episode('ebb')])
  expect(both.map(({ title, posts }) => [title, posts.length])).toEqual([['tides speaks', 1], ['ebb speaks', 0]])
  const [shown] = await show([link('https://pods.example/@tides/episodes/1')], { episodes: [episode('tides')] })
  expect(shown).toMatchObject({ title: 'tides speaks', people: 1, source: { platform: 'castopod' } })
  expect(shown!.item).not.toBeNull()
})

test('episodes keep the platforms\' order, in the reader\'s languages, one for each show and two for each site', async () => {
  const episodes = [
    episode('fr', { langs: ['fr'], url: 'https://fr.example/1' }), episode('a', { url: 'https://one.example/1' }), episode('b', { url: 'https://one.example/2' }),
    episode('c', { url: 'https://one.example/3' }), episode('A', { url: 'https://two.example/1' }), episode('d', { url: 'https://two.example/2' }),
  ]
  expect((await show([], { languages: ['en'], episodes })).map(({ show }) => show)).toEqual(['a', 'b', 'd', 'fr'])
})

test('episodes of accounts the reader hides are left out, and of all accounts when that can\'t be told', async () => {
  const episodes = [episode('a'), episode('b'), episode('c', { platform: 'truefans', account: null, url: 'https://truefans.fm/c/1' })]
  expect((await show([], { episodes, hidden: ['https://pods.example/@a'] })).map(({ show }) => show)).toEqual(['b', 'c'])
  expect((await show([], { episodes, unknownBlocks: true })).map(({ show }) => show)).toEqual(['c'])
})

test('without the podcast platforms the rest is still there', async () => {
  const shown = await highlightsFor({ followed: new Set(), hidden: new Set(), languages: [], limit: 5, posts: async uris => uris.map(uri => ({ objectUri: uri, authorWebId: uri })) },
    { load: async () => [link('https://news.example/a')], episodes: async () => { throw new Error('down') }, read: async url => page(url) })
  expect(shown).toHaveLength(1)
})

test('an episode from the sidecar is kept only when it can be shown', () => {
  expect(toEpisode(episode('a'))).toEqual(episode('a'))
  for (const broken of [null, { ...episode('a'), url: 'http://127.0.0.1/' }, { ...episode('a'), image: null }, { ...episode('a'), platform: 'other' }, { ...episode('a'), publishedAt: 'soon' }]) expect(toEpisode(broken)).toBeNull()
  expect(toEpisode({ ...episode('a'), audio: 'javascript:alert(1)', langs: ['en', 4] })).toMatchObject({ audio: null, langs: ['en'] })
})

const author = (name: string, extra: object = {}) => ({ uri: `https://b.example/users/${name}`, did: null, handle: `@${name}@b.example`, name, avatarUrl: null, locked: false, ...extra })

test('a page says who made it, whoever shares it, and its author\'s own post is shown before others\'', async () => {
  const url = 'https://blog.example/story'
  const bob = author('bob', { other: { ...author('bob'), uri: null, did: 'did:plc:bob' } })
  const posts = [link(url, { reactions: 90 }), link(url, { author: 'did:plc:bob', reactions: 1, link: { url, article: true } }), link('https://news.example/1')]
  const read = async (address: string) => page(address, address === url ? { authors: [bob] } : { authorName: 'Jane Doe' })
  const shown = await show(posts, { read })
  expect(shown.find(entry => entry.url === url)).toMatchObject({ article: true, authors: [bob], item: { authorWebId: 'did:plc:bob' } })
  expect(shown.find(entry => entry.url !== url)).toMatchObject({ article: false, authors: [], authorName: 'Jane Doe' })
  // One by someone the reader hides isn't shown by way of others.
  expect((await show(posts, { read, hidden: ['did:plc:bob'] })).map(entry => entry.url)).toEqual(['https://news.example/1'])
  expect((await show(posts, { read, unknownBlocks: true })).find(entry => entry.url === url)!.authors).toEqual([])
})

test('authors that are confirmed only after the page was read are asked for again, later and a few times', async () => {
  const start = Date.now()
  const followed = post().author
  const reader = { followed: [followed] }
  /** The authors shown at each of these minutes, when they are confirmed at the given read. */
  const over = async (minutes: number[], confirmedAt: number) => {
    forgetHighlights()
    let reads = 0
    const read = async (address: string) => page(address, ++reads >= confirmedAt ? { authors: [author('bob')] } : {})
    const posts = [link('https://blog.example/late', { author: followed })]
    const shown: number[] = []
    for (const minute of minutes) {
      setSystemTime(start + minute * 60_000)
      shown.push((await show(posts, { read, ...reader }))[0]!.authors.length)
      await Bun.sleep(5)
    }
    return { shown, reads }
  }
  try {
    // Not at once, while they may still be looked up.
    expect(await over([0, 0, 0.5], 2)).toEqual({ shown: [0, 0, 0], reads: 1 })
    expect(await over([0, 2, 2, 4], 2)).toEqual({ shown: [0, 0, 1, 1], reads: 2 })
    // One that is late again gets another.
    expect(await over([0, 2, 4, 4], 3)).toEqual({ shown: [0, 0, 0, 1], reads: 3 })
    expect(await over([0, 2, 4, 6, 8, 10], 9)).toEqual({ shown: [0, 0, 0, 0, 0, 0], reads: 3 })
  } finally {
    setSystemTime()
  }
})

test('an article gets the cover its author gave it, or the picture of the post that is the article', async () => {
  const cover = 'https://cdn.bsky.app/img/feed_fullsize/plain/did:plc:bob/cover'
  const bob = author('bob', { did: 'did:plc:bob' })
  const written = (url: string) => link(url, { author: 'did:plc:bob', link: { url, article: true, image: cover } })
  const read = async (url: string) => page(url, url.includes('bare') ? { image: undefined } : url.includes('bob') ? { authors: [bob] } : {})
  const image = async (posts: SharedPost[], item?: object) => {
    forgetHighlights()
    return (await show(posts, { read, item }))[0]?.image
  }
  expect(await image([written('https://bob.example/a')])).toBe(cover)
  // Someone else's record can't replace a page's own picture, only fill in when it has none.
  expect(await image([written('https://news.example/a')])).toBe('https://a.example/picture.jpg')
  expect(await image([written('https://bare.example/a')])).toBe(cover)

  const own = (url: string) => link(url, { link: { url, article: true, title: 'T' } })
  const media = [{ type: 'video', url: 'https://a.example/v.mp4' }, { type: 'image', url: 'https://a.example/text.jpg' }]
  expect(await image([own('https://bare.example/b')], { media })).toBe('https://a.example/text.jpg')
  // A post that only links to a page doesn't lend it a picture.
  expect(await image([link('https://bare.example/c', { link: { url: 'https://bare.example/c', title: 'T' } })], { media })).toBeUndefined()
  expect(await image([own('https://bare.example/d')], { media: [] })).toBeUndefined()
})

test('an article keeps its picture whoever\'s post is shown, unless the reader may not see it', async () => {
  const url = 'https://bare.example/e'
  const article = link(url, { reactions: 0, link: { url, article: true, title: 'T' } })
  // Enough others with more reactions that the article itself is not among the posts tried.
  const sharers = Array.from({ length: 8 }, () => link(url, { reactions: 50 }))
  const shown = async (hidden: string[]) => {
    forgetHighlights()
    return highlightsFor({
      followed: new Set([sharers[0]!.author]), languages: [], limit: 5, hidden: new Set(),
      posts: async uris => [article, ...sharers].filter(({ uri }) => uris.includes(uri) && !hidden.includes(uri))
        .map(({ uri, author }) => ({ objectUri: uri, authorWebId: author, ...(uri === article.uri ? { media: [{ type: 'image', url: 'https://a.example/own.jpg' }] } : {}) })),
    }, { load: async () => [article, ...sharers], episodes: async () => [], reposters: async () => new Map(), read: async address => page(address, { image: undefined }) })
  }
  expect(await shown([])).toMatchObject([{ image: 'https://a.example/own.jpg', item: { objectUri: sharers[0]!.uri } }])
  expect(await shown([article.uri])).toEqual([])
})

test('videos about what the reader is interested in come first, and say why', async () => {
  const plain = video({ reactions: 20 })
  const tagged = video({ hashtags: ['#Tides'], reactions: 5 })
  const linked = link('https://youtu.be/abcdefghijk', { reactions: 5 })
  const quiet = video({ text: 'The tides are out', reactions: 1 })
  const posts = [plain, tagged, linked, quiet, ...Array.from({ length: 6 }, () => link(`https://n${++made}.example/a`))]
  const read = async (url: string) => page(url, url.includes('youtu') ? { facts: { kind: 'video', keywords: ['Machine Learning'] } } : {})
  const videos = async (topics?: Topics) => {
    forgetHighlights()
    return (await show(posts, { topics, read })).filter(({ kind }) => kind === 'video').map(({ item, topic }) => [item!.objectUri, topic])
  }
  expect(await videos()).toEqual([[plain.uri, null], [tagged.uri, null], [linked.uri, null]])
  expect(await videos({ own: new Set(['tides']), interests: [['ai', 'machinelearning']] })).toEqual([[tagged.uri, 'tides'], [plain.uri, null], [linked.uri, 'machinelearning'], [quiet.uri, 'tides']])
})

test('who the reader follows reposted a video, unless they hide them', async () => {
  const clip = video({ reactions: 1 })
  const reposters = new Map([[clip.uri, ['bo', 'stranger', 'ada']]])
  const many = Array.from({ length: 6 }, () => link(`https://n${++made}.example/a`))
  const found = async (options: object) => {
    forgetHighlights()
    return (await show([clip, ...many], { reposters, ...options })).find(({ kind }) => kind === 'video')
  }
  expect(await found({ followed: ['ada', 'bo'] })).toMatchObject({ repostedBy: ['bo', 'ada'], followed: false })
  expect(await found({ followed: ['ada', 'bo'], hidden: ['bo'] })).toMatchObject({ repostedBy: ['ada'] })
  // Only their reposts are hidden.
  expect(await found({ followed: ['ada', 'bo'], hiddenReposters: new Set(['bo']) })).toMatchObject({ repostedBy: ['ada'] })
  // Nobody they follow, or not known whom they hide: then it is a video that hardly anyone noticed.
  expect(await found({})).toBeUndefined()
  expect(await found({ followed: ['ada'], unknownBlocks: true })).toBeUndefined()
})

test('a fediverse video has the larger still of the file that plays, and its captions', async () => {
  const clip = video({ video: { poster: null } })
  const file = { type: 'video', url: 'https://m.example/media/proxy/s/u', poster: 'https://m.example/media/proxy/s/u?variant=thumbnail', captions: [{ language: 'en' }] }
  const found = async (media: object[]) => {
    forgetHighlights()
    return show([clip], { item: { media } })
  }
  expect(await found([file])).toMatchObject([{ kind: 'video', image: 'https://m.example/media/proxy/s/u?variant=preview', captions: ['en'], url: null }])
  // Not known here, or a GIF: nothing to play there.
  expect(await found([])).toEqual([])
  expect(await found([{ ...file, presentation: 'gif' }])).toEqual([])
})

test('a video in a language the reader doesn\'t read comes last', async () => {
  const [french, english] = [video({ language: 'fr', reactions: 9 }), video({ language: 'en', reactions: 5 })]
  expect((await show([french, english], { languages: ['en'] })).map(({ item }) => item!.objectUri)).toEqual([english.uri, french.uri])
})

test('a fediverse video that the media pipeline hasn\'t fetched waits, and is asked for once', async () => {
  const clip = video({ video: { poster: null } })
  const poster = 'https://m.example/media/proxy/s/icon'
  const asked: string[] = []
  const options = { item: { media: [{ type: 'video', url: 'https://m.example/media/proxy/s/u', poster, pending: true }] }, fetchStill: async (url: string) => { asked.push(url); throw new Error('503') } }
  expect(await show([clip], options)).toEqual([])
  expect(await show([clip], options)).toEqual([])
  expect(asked).toEqual(['https://m.example/media/proxy/s/u?variant=thumbnail'])
})

test('a link whose page proves to be a video is matched to the reader too', async () => {
  const clip = link('https://tube.example/w/abc', { reactions: 1, hashtags: ['tides'] })
  const many = Array.from({ length: 6 }, () => link(`https://n${++made}.example/a`))
  const read = async (url: string) => page(url, url.includes('tube.example') ? { facts: { kind: 'video' } } : {})
  const found = await show([clip, ...many], { read, followed: ['ada'], reposters: new Map([[clip.uri, ['ada']]]), topics: { own: new Set(['tides']), interests: [] } })
  expect(found.find(({ kind }) => kind === 'video')).toMatchObject({ topic: 'tides', repostedBy: ['ada'] })
})

test('nothing of a blocked or limited server: no episode, page or author', async () => {
  const shared = ['https://bad.example/a', 'https://news.example/a', 'https://news.example/by-them'].map(url => link(url))
  const episodes = [episode('a', { url: 'https://bad.example/1' }), episode('b', { account: { id: 'https://loud.example/@b', handle: null } }), episode('c', { account: { id: 'did:plc:c', handle: 'c.bad.example.ap.brid.gy' } }), episode('d')]
  const read = async (url: string) => page(url, url.includes('by-them') ? { authors: [{ uri: 'https://bad.example/users/x', did: null, handle: '@x@bad.example', name: 'X', avatarUrl: null, locked: false }] } : {})
  const urls = async () => (await show(shared, { episodes, read })).map(({ url }) => url).sort()
  expect(await urls()).toHaveLength(6)
  setServerBlocks({ domains: [], servers: { rejected: [], suspended: [{ domain: 'bad.example' }], limited: [{ domain: 'loud.example' }], allowed: [] } })
  try {
    // Also from the pool made before the block.
    expect(await urls()).toEqual(['https://news.example/a', 'https://pods.example/@d/episodes/1'])
  } finally {
    setServerBlocks(null)
  }
})
