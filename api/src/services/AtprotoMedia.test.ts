import { describe, expect, it } from 'bun:test'
import { atprotoCaptionLanguages, atprotoFeedMedia, atprotoLinkCard, atprotoTextLinks, atprotoGif, documentCover } from './AtprotoMedia'

const did = 'did:plc:ewvi7nxzyoun6zhxrhs64oiz'
const cid = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
const blob = (link: unknown = cid) => ({ $type: 'blob', ref: { $link: link }, mimeType: 'x/y', size: 1 })
const watch = `https://video.bsky.app/watch/did%3Aplc%3Aewvi7nxzyoun6zhxrhs64oiz/${cid}`
const picture = `https://cdn.bsky.app/img/feed_fullsize/plain/${did}/${cid}`
const videoEmbed = { $type: 'app.bsky.embed.video', video: blob(), alt: ' Tide ', aspectRatio: { width: 9, height: 16 } }

describe('Bluesky media for the feed', () => {
  it('reads pictures, from images and galleries', () => {
    const entry = { image: blob(), alt: 'A cat', aspectRatio: { width: 4, height: 3 } }
    const expected = [{ type: 'image', url: picture, alt: 'A cat', width: 4, height: 3 }]
    expect(atprotoFeedMedia(did, { $type: 'app.bsky.embed.images', images: [entry] })).toEqual(expected as never)
    expect(atprotoFeedMedia(did, { $type: 'app.bsky.embed.gallery', items: [entry] })).toEqual(expected as never)
  })

  it('reads a video with its still image, and one its author shows as a GIF', () => {
    expect(atprotoFeedMedia(did, videoEmbed)).toEqual([{ type: 'video', url: `${watch}/playlist.m3u8`, poster: `${watch}/thumbnail.jpg`, alt: 'Tide', width: 9, height: 16 }])
    expect(atprotoFeedMedia(did, { ...videoEmbed, presentation: 'gif' })[0]?.type).toBe('gif')
  })

  it("reads a quote post's own media, not the quoted post's", () => {
    const quote = { $type: 'app.bsky.embed.recordWithMedia', record: { record: { uri: 'at://x' } }, media: videoEmbed }
    expect(atprotoFeedMedia(did, quote)).toHaveLength(1)
    expect(atprotoFeedMedia(did, { $type: 'app.bsky.embed.record', record: { uri: 'at://x' } })).toEqual([])
  })

  it("reads a Standard.site article's cover", () => {
    const cover = { ...blob(), mimeType: 'image/png' }
    expect(documentCover(did, { coverImage: cover })).toBe(picture)
    expect(documentCover(did, { coverImage: { ...cover, mimeType: 'image/svg+xml' } })).toBeNull()
    expect(documentCover('https://a.example/ada', { coverImage: cover })).toBeNull()
    expect(documentCover(did, {})).toBeNull()
  })

  it("reads the sidecar's attachments", () => {
    expect(atprotoFeedMedia(did, [
      { attachmentId: '1', mediaType: 'image/jpeg', blobCid: cid, alt: 'A cat', width: 4, height: 3 },
      { attachmentId: '2', mediaType: 'video/mp4', cid, presentation: 'gif' },
      { attachmentId: '3', mediaType: 'image/png', blobCid: cid, role: 'avatar' },
      { attachmentId: '4', mediaType: 'application/pdf', blobCid: cid },
    ])).toEqual([
      { type: 'image', url: picture, alt: 'A cat', width: 4, height: 3 },
      { type: 'gif', url: `${watch}/playlist.m3u8`, poster: `${watch}/thumbnail.jpg` },
    ])
  })

  it('makes no address from an identifier that is not one', () => {
    for (const bad of ['../../etc', `${cid}/../x`, `${cid}?a=b`, 7, null]) {
      expect(atprotoFeedMedia(did, { ...videoEmbed, video: blob(bad) })).toEqual([])
      expect(atprotoFeedMedia(did, [{ mediaType: 'image/png', blobCid: bad }])).toEqual([])
    }
    for (const bad of ['https://evil.example', 'did:plc:short', 'did:web:a.example/../b', '']) {
      expect(atprotoFeedMedia(bad, videoEmbed)).toEqual([])
    }
    for (const bad of [null, 'text', 3, {}, [null, 'x'], { $type: 'app.bsky.embed.images', images: 'x' }]) {
      expect(atprotoFeedMedia(did, bad)).toEqual([])
    }
  })
})

describe('link preview of a Bluesky post', () => {
  const author = 'did:plc:ewvi7nxzyoun6zhxrhs64oiz'
  const image = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
  const card = (over = {}) => ({ $type: 'app.bsky.embed.external', external: { uri: 'https://a.example/x', title: ' A page ', description: 'About', thumb: { ref: { $link: image } }, ...over } })
  const expected = { url: 'https://a.example/x', title: 'A page', description: 'About', image: `https://cdn.bsky.app/img/feed_thumbnail/plain/${author}/${image}` }

  it('is read alone and beside a quoted post', () => {
    expect(atprotoLinkCard(author, card())).toEqual(expected)
    expect(atprotoLinkCard(author, { $type: 'app.bsky.embed.recordWithMedia', media: card() })).toEqual(expected)
  })

  it('goes by the site when it has no title, and leaves out what is missing', () => {
    expect(atprotoLinkCard(author, card({ title: '', description: undefined, thumb: undefined }))).toEqual({ url: 'https://a.example/x', title: 'a.example' })
  })

  it('is left out for anything but a web address, and for other embeds', () => {
    for (const uri of ['javascript:alert(1)', 'https://a:b@a.example', 'nothing', 5]) expect(atprotoLinkCard(author, card({ uri }))).toBeNull()
    for (const embed of [null, 'x', [], { $type: 'app.bsky.embed.images' }]) expect(atprotoLinkCard(author, embed)).toBeNull()
  })
})

describe('links in the text of a Bluesky post', () => {
  const facet = (byteStart: unknown, byteEnd: unknown, feature: object) => ({ index: { byteStart, byteEnd }, features: [feature] })
  const tag = { $type: 'app.bsky.richtext.facet#tag', tag: 'été' }

  it('are placed by characters, though Bluesky counts bytes', () => {
    const text = '👋🏽 #été a.example/lo… @ada'
    const at = (part: string) => [Buffer.byteLength(text.slice(0, text.indexOf(part))), Buffer.byteLength(text.slice(0, text.indexOf(part) + part.length))] as const
    const links = atprotoTextLinks(text, [
      facet(...at('@ada'), { $type: 'app.bsky.richtext.facet#mention', did: 'did:plc:ewvi7nxzyoun6zhxrhs64oiz' }),
      facet(...at('#été'), tag),
      facet(...at('a.example/lo…'), { $type: 'app.bsky.richtext.facet#link', uri: 'https://a.example/long' }),
    ])
    expect(links.map(link => [text.slice(link.start, link.end), link.type, link.value])).toEqual([
      ['#été', 'tag', 'été'], ['a.example/lo…', 'link', 'https://a.example/long'], ['@ada', 'mention', 'did:plc:ewvi7nxzyoun6zhxrhs64oiz'],
    ])
  })

  it('leaves out what is outside the text, inside a character, overlapping or not a web address', () => {
    expect(atprotoTextLinks('é #a', [
      facet(1, 4, tag), facet(0, 99, tag), facet(3, 3, tag), facet('0', 2, tag), null, { index: null },
      facet(3, 5, tag), facet(4, 5, tag), facet(0, 2, { $type: 'app.bsky.richtext.facet#link', uri: 'javascript:alert(1)' }),
    ])).toEqual([{ start: 2, end: 4, type: 'tag', value: 'été' }])
    expect(atprotoTextLinks('a', 'nothing')).toEqual([])
  })
})

describe('a GIF from Bluesky’s GIF picker', () => {
  const gif = (external: object) => atprotoGif({ $type: 'app.bsky.embed.external', external })
  const uri = 'https://media.tenor.com/abcAAAAC/cat-wave.gif?hh=280&ww=498'

  it('is the moving file, with its size and its description', () => {
    const expected = { type: 'gif', url: 'https://media.tenor.com/abcAAAAC/cat-wave.gif', alt: 'A cat waves', width: 498, height: 280 }
    expect(gif({ uri, title: 'Cat', description: 'Alt: A cat waves' })).toEqual(expected as never)
    expect(gif({ uri, title: 'Cat', description: 'ALT: A cat waves' })).toEqual(expected as never)
    expect(gif({ uri: 'https://static.klipy.com/ii/1/2.gif', title: 'Cat', description: '' })).toEqual({ type: 'gif', url: 'https://static.klipy.com/ii/1/2.gif', alt: 'Cat' })
    expect(atprotoGif({ $type: 'app.bsky.embed.recordWithMedia', media: { $type: 'app.bsky.embed.external', external: { uri, description: 'Alt: A cat waves' } } })).toEqual(expected as never)
  })

  it('is nothing else: another site’s file, a page about a GIF, or no web address', () => {
    for (const other of ['https://a.example/x.gif', 'https://eviltenor.com/x.gif', 'https://tenor.com/view/cat-1', 'http://media.tenor.com/x.gif', 5]) {
      expect(gif({ uri: other })).toBeNull()
    }
    for (const embed of [null, 'x', { $type: 'app.bsky.embed.images' }]) expect(atprotoGif(embed)).toBeNull()
  })
})

it('the languages of a video\'s captions', () => {
  const video = { $type: 'app.bsky.embed.video', captions: [{ lang: 'en', file: {} }, { lang: 'pt-BR' }, { lang: 'en' }, { lang: '<b>' }, null] }
  expect(atprotoCaptionLanguages(video)).toEqual(['en', 'pt-BR'])
  expect(atprotoCaptionLanguages({ $type: 'app.bsky.embed.recordWithMedia', media: video })).toEqual(['en', 'pt-BR'])
  expect(atprotoCaptionLanguages({ $type: 'app.bsky.embed.images', captions: [{ lang: 'en' }] })).toEqual([])
  expect(atprotoCaptionLanguages(null)).toEqual([])
})
