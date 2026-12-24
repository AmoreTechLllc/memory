import { describe, expect, it } from 'bun:test'
import { atprotoFeedMedia } from './AtprotoMedia'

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
