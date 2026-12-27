import { describe, it, expect, vi } from 'vitest'
import { shallowMount } from '@vue/test-utils'
import { defineComponent, type PropType } from 'vue'
import UnifiedFeedItem from './UnifiedFeedItem.vue'
import type { UnifiedFeedItem as UnifiedFeedItemModel } from '@/stores/atBridgeStore'
import type { EmbeddedPost } from './PostEmbedCard.vue'

vi.mock('vue-router', () => ({
  useRouter: () => ({
    push: vi.fn(),
  }),
}))

vi.mock('@/composables/useFollow', () => ({
  useFollow: () => ({
    follow: vi.fn(),
    isFollowing: vi.fn(() => false),
  }),
}))

vi.mock('@/composables/useReply', () => ({
  useReply: () => ({
    resolvePolicy: vi.fn(async () => null),
    submitReply: vi.fn(async () => null),
    replyError: null,
    isResolving: false,
    isSubmitting: false,
  }),
}))

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
}))

const PostEmbedCardStub = defineComponent({
  name: 'PostEmbedCard',
  props: {
    post: {
      type: Object as PropType<EmbeddedPost>,
      required: true,
    },
  },
  template: `
    <div data-testid="quote-card">
      <div data-testid="quote-content">{{ post.content }}</div>
      <div data-testid="quote-has-preview">{{ Boolean(post.linkPreview) }}</div>
      <div data-testid="quote-media-count">{{ post.media?.length ?? 0 }}</div>
      <div data-testid="quote-preview-title">{{ post.linkPreview?.title ?? '' }}</div>
    </div>
  `,
})

function buildBaseItem(): UnifiedFeedItemModel {
  return {
    id: 1,
    content: 'Root post',
    postType: 'note',
    title: null,
    summary: null,
    canonicalUrl: null,
    createdAt: '2026-04-10T10:00:00.000Z',
    isPublic: true,
    authorId: 1,
    authorName: 'Root Author',
    authorWebId: 'https://pods.example/users/root',
    authorProviderEndpoint: 'https://pods.example',
    source: 'activitypods',
    atUri: null,
    objectUri: 'https://pods.example/objects/1',
  }
}

function mountWithItem(item: UnifiedFeedItemModel) {
  return shallowMount(UnifiedFeedItem, {
    props: { item },
    global: {
      stubs: {
        HashtagText: true,
        InlineReplyComposer: true,
        MoreActionsSheet: true,
        PostEmbedCard: PostEmbedCardStub,
      },
    },
  })
}

describe('UnifiedFeedItem quote rendering', () => {
  it('renders quote-only posts', () => {
    const item: UnifiedFeedItemModel = {
      ...buildBaseItem(),
      quotedPost: {
        id: 2,
        authorName: 'Quoted Author',
        authorWebId: 'https://pods.example/users/quoted',
        authorProviderEndpoint: 'https://pods.example',
        content: 'Quoted text body',
        createdAt: '2026-04-10T09:00:00.000Z',
        source: 'activitypods',
      },
    }

    const wrapper = mountWithItem(item)

    expect(wrapper.find('[data-testid="quote-card"]').exists()).toBe(true)
    expect(wrapper.get('[data-testid="quote-content"]').text()).toContain('Quoted text body')
    expect(wrapper.get('[data-testid="quote-has-preview"]').text()).toBe('false')
    expect(wrapper.get('[data-testid="quote-media-count"]').text()).toBe('0')
  })

  it('renders quote posts with link preview', () => {
    const item: UnifiedFeedItemModel = {
      ...buildBaseItem(),
      quotedPost: {
        id: 2,
        authorName: 'Quoted Author',
        authorWebId: 'https://pods.example/users/quoted',
        authorProviderEndpoint: 'https://pods.example',
        content: 'Quoted with preview',
        createdAt: '2026-04-10T09:00:00.000Z',
        source: 'activitypods',
        linkPreview: {
          url: 'https://example.org/article',
          title: 'Example Article',
          description: 'A short summary',
          image: 'https://example.org/image.png',
          domain: 'example.org',
        },
      },
    }

    const wrapper = mountWithItem(item)

    expect(wrapper.find('[data-testid="quote-card"]').exists()).toBe(true)
    expect(wrapper.get('[data-testid="quote-has-preview"]').text()).toBe('true')
    expect(wrapper.get('[data-testid="quote-preview-title"]').text()).toBe('Example Article')
  })

  it('renders quote posts with media', () => {
    const item: UnifiedFeedItemModel = {
      ...buildBaseItem(),
      quotedPost: {
        id: 2,
        authorName: 'Quoted Author',
        authorWebId: 'https://pods.example/users/quoted',
        authorProviderEndpoint: 'https://pods.example',
        content: 'Quoted with media',
        createdAt: '2026-04-10T09:00:00.000Z',
        source: 'activitypods',
        media: [
          {
            type: 'image',
            url: 'https://cdn.example.org/media/1.jpg',
            alt: 'Image one',
          },
          {
            type: 'video',
            url: 'https://cdn.example.org/media/2.mp4',
          },
        ],
      },
    }

    const wrapper = mountWithItem(item)

    expect(wrapper.find('[data-testid="quote-card"]').exists()).toBe(true)
    expect(wrapper.get('[data-testid="quote-media-count"]').text()).toBe('2')
  })

  it('renders the quoted post a feed sends, and only the warning of one that has one', () => {
    const post = { id: 2, authorName: 'Quoted Author', authorProviderEndpoint: 'https://pods.example', content: 'Quoted text body', createdAt: '2026-04-10T09:00:00.000Z', source: 'activitypods', media: [{ type: 'image', url: 'https://cdn.example.org/media/1.jpg' }] }
    const shown = (quoted: unknown) => mountWithItem({ ...buildBaseItem(), quoted } as unknown as UnifiedFeedItemModel)
    const uri = 'https://pods.example/notes/2'

    const plain = shown({ uri, post: { ...post, contentSafety: { sensitive: false, contentWarning: null }, moderation: { action: 'none', reasons: [] } } })
    expect(plain.get('[data-testid="quote-content"]').text()).toContain('Quoted text body')
    expect(plain.get('[data-testid="quote-media-count"]').text()).toBe('1')

    const warned = shown({ uri, post: { ...post, contentSafety: { sensitive: true, contentWarning: 'Spiders' } } })
    expect(warned.get('[data-testid="quote-content"]').text()).toBe('Spiders')
    expect(warned.get('[data-testid="quote-media-count"]').text()).toBe('0')

    for (const covered of [{ contentSafety: { sensitive: true, contentWarning: null } }, { moderation: { action: 'blur', reasons: [] } }]) {
      const card = shown({ uri, post: { ...post, ...covered } })
      expect(card.get('[data-testid="quote-content"]').text()).not.toContain('Quoted text body')
      expect(card.get('[data-testid="quote-media-count"]').text()).toBe('0')
    }

    expect(shown({ uri, post: null }).find('[data-testid="quote-card"]').exists()).toBe(false)
  })
})
