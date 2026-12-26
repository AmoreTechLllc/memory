import { describe, expect, it, mock } from 'bun:test'
import { attachAtprotoPostMedia, attachPostMedia, markLocalRowsWithMedia } from './atBridge'
import { applyViewerWarningFlags } from './atBridgeViewerProjection'

const media = new Map([[7, [{ type: 'image' as const, url: 'https://media.example/7.avif' }]]])
const loadLocalPostMedia = mock(async () => media)

describe('media of Memory posts before warnings', () => {
  it('marks a Memory post with media so a blur filter warns on it, and hands the read on', async () => {
    const rows = [
      { id: 7, source: 'activitypods', authorId: 3, hasMedia: false, content: 'spoiler photo', authorWebId: 'https://pods.example/users/a', hashtags: [], title: null, summary: null, atUri: null, objectUri: 'https://pods.example/posts/7' },
      { id: 8, source: 'activitypods', authorId: 3, hasMedia: false, content: 'spoiler text', authorWebId: 'https://pods.example/users/a', hashtags: [], title: null, summary: null, atUri: null, objectUri: 'https://pods.example/posts/8' },
    ] as never[]
    const marked = await markLocalRowsWithMedia(rows, loadLocalPostMedia as never)
    expect((marked.rows as Array<{ hasMedia: boolean }>).map(row => row.hasMedia)).toEqual([true, false])
    const warned = applyViewerWarningFlags(marked.rows as never[], {
      hiddenSubjectKeys: new Set(),
      filters: [{ terms: ['spoiler'], action: 'blur', matchType: 'word', includeHashtagVariants: true }],
      sensitiveMediaAction: 'off',
      atprotoLabelerAction: 'off',
      hasEnabledAtprotoLabelers: false,
    } as never) as Array<{ moderationWarning?: unknown }>
    expect(warned[0].moderationWarning).toBeTruthy()
    expect(warned[1].moderationWarning ?? null).toBeNull()
    const items = await attachPostMedia([{ id: 7, source: 'activitypods', authorId: 3 }] as never[], marked.media)
    expect((items[0] as { media?: unknown[] }).media).toHaveLength(1)
  })
})

describe('media of Bluesky posts', () => {
  const cid = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
  const authorDid = 'did:plc:ewvi7nxzyoun6zhxrhs64oiz'
  const embeds = { $type: 'app.bsky.embed.video', video: { ref: { $link: cid } } }
  const items = [
    { id: 1, source: 'atproto', atUri: 'at://a/1', hasMedia: true },
    { id: 2, source: 'atproto', atUri: 'at://a/2', hasMedia: false },
    { id: 1, source: 'activitypods', atUri: null, hasMedia: true },
  ] as never[]

  it('goes on the posts that have some, reading only Bluesky posts', async () => {
    const read = mock(async (_uris: string[]) => [{ atUri: 'at://a/1', authorDid, embeds }])
    const found = await attachAtprotoPostMedia(items, read) as Array<{ media?: Array<{ type: string }> }>
    expect(read.mock.calls).toEqual([[['at://a/1', 'at://a/2']]])
    expect(found.map(item => item.media?.map(({ type }) => type))).toEqual([['video'], undefined, undefined])
  })

  it('brings the link preview and the links in the text, also without media', async () => {
    const post = { id: 2, source: 'atproto', atUri: 'at://a/2', hasMedia: false, content: 'See #art' }
    const [found] = await attachAtprotoPostMedia([post] as never[], async () => [{
      atUri: 'at://a/2', authorDid,
      embeds: { $type: 'app.bsky.embed.external', external: { uri: 'https://a.example/x', title: 'X', description: '' } },
      facets: [{ index: { byteStart: 4, byteEnd: 8 }, features: [{ $type: 'app.bsky.richtext.facet#tag', tag: 'art' }] }],
    }])
    expect(found).toEqual({
      ...post, linkCard: { url: 'https://a.example/x', title: 'X' }, textLinks: [{ start: 4, end: 8, type: 'tag', value: 'art' }],
    } as never)
  })

  it('leaves the page as it is when the read fails', async () => {
    expect(await attachAtprotoPostMedia(items, async () => { throw new Error('down') })).toEqual(items)
  })
})
