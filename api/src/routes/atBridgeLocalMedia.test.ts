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

  it('goes on the posts that have some, reading only those', async () => {
    const read = mock(async (_uris: string[]) => [{ atUri: 'at://a/1', authorDid, embeds }])
    const found = await attachAtprotoPostMedia(items, read) as Array<{ media?: Array<{ type: string }> }>
    expect(read.mock.calls).toEqual([[['at://a/1']]])
    expect(found.map(item => item.media?.map(({ type }) => type))).toEqual([['video'], undefined, undefined])
  })

  it('leaves the page as it is when the read fails', async () => {
    expect(await attachAtprotoPostMedia(items, async () => { throw new Error('down') })).toEqual(items)
  })
})
