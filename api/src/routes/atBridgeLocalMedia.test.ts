import { describe, expect, it, mock } from 'bun:test'
import { attachLocalPostMedia, markLocalRowsWithMedia } from './atBridge'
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
    const items = await attachLocalPostMedia([{ id: 7, source: 'activitypods', authorId: 3 }] as never[], marked.media)
    expect((items[0] as { media?: unknown[] }).media).toHaveLength(1)
  })
})
