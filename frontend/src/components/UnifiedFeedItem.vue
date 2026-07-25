<script setup lang="ts">
import { ref, computed, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from '@/i18n'
import HashtagText from './HashtagText.vue'
import PostEmbedCard from './PostEmbedCard.vue'
import PostLinkPreview from './PostLinkPreview.vue'
import PostMediaCarousel from './PostMediaCarousel.vue'
import PostPoll from './PostPoll.vue'
import ThreadSummary from './ThreadSummary.vue'
import type { EmbeddedPost } from './PostEmbedCard.vue'
import type { LinkPreviewData } from './PostLinkPreview.vue'
import type { CarouselMediaItem } from './PostMediaCarousel.vue'
import InlineReplyComposer from './InlineReplyComposer.vue'
import MoreActionsSheet from './MoreActionsSheet.vue'
import type { UnifiedFeedItem } from '@/stores/atBridgeStore'
import { useAuthStore } from '@/stores/authStore'
import { usePostsStore } from '@/stores/postsStore'
import { useAtBridgeStore } from '@/stores/atBridgeStore'
import { useFollow } from '@/composables/useFollow'
import { extractFirstHttpUrl, fetchLinkPreview } from '@/composables/useLinkPreview'
import { useReply, type ReplyPolicyResolution, type ReplySubmissionResult } from '@/composables/useReply'
import PostMetadataRow from '@/features/feed/PostMetadataRow.vue'
import { resolvePostSourceMetadata } from '@/features/feed/postSourceMetadata'

const props = withDefaults(
  defineProps<{
    item: UnifiedFeedItem
    inReplyToName?: string
    isThreadView?: boolean
  }>(),
  {
    inReplyToName: undefined,
    isThreadView: false
  }
)

const emit = defineEmits<{
  hashtagClick: [hashtag: string]
  repostToggle: [item: UnifiedFeedItem]
}>()

const { follow, isFollowing } = useFollow()
const { resolvePolicy, submitReply, replyError, isResolving, isSubmitting } = useReply()
const authStore = useAuthStore()
const postsStore = usePostsStore()
const atBridgeStore = useAtBridgeStore()
const router = useRouter()
const { t, formatRelativeTime: formatLocalizedRelativeTime } = useI18n()
const isReplying = ref(false)
const isMoreActionsOpen = ref(false)
const replyPolicy = ref<ReplyPolicyResolution | null>(null)
const replyComposer = ref<InstanceType<typeof InlineReplyComposer> | null>(null)
const isRepostProcessing = ref(false)
const fetchedLinkPreview = ref<LinkPreviewData | null>(null)
const previewRequestId = ref(0)

const authorHandle = computed(() => {
  try {
    const url = new URL(props.item.authorWebId)
    const parts = url.pathname.split('/').filter(Boolean)
    return parts[parts.length - 1] || 'username'
  } catch {
    return 'username'
  }
})

const federationDomain = computed(() => {
  try {
    const url = new URL(props.item.authorProviderEndpoint || props.item.authorWebId)
    return url.hostname
  } catch {
    return 'federation.social'
  }
})

const replyCount = computed(() => (props.item as any).replyCount ?? 0)
const likeCount = computed(() => (props.item as any).likeCount ?? 0)

function formatCount(val: number | undefined | null): string {
  if (val === undefined || val === null) return '0'
  if (val >= 1000) {
    return (val / 1000).toFixed(1).replace(/\.0$/, '') + 'k'
  }
  return String(val)
}

const repostGroup = computed(() => props.item.repostGroup ?? null)
const localRepostCount = ref((props.item as any).repostCount ?? (repostGroup.value?.count ?? 0))
const localViewerHasReposted = ref(props.item.viewerHasReposted || repostGroup.value?.viewerHasReposted === true)
const repostCountText = computed(() => formatCount(localRepostCount.value))
const viewerHasReposted = computed(() => localViewerHasReposted.value)

const repostLabel = computed(() => (viewerHasReposted.value ? t('feed.reposts.reposted') : t('feed.reposts.action')))
const repostSummary = computed(() => {
  const group = repostGroup.value
  if (group && group.count > 0 && group.actors.length > 0) {
    const names = group.actors.map(actor => actor.displayName)
    if (group.count === 1) {
      return t('feed.reposts.byOne', { name: names[0] })
    }

    if (group.count === 2 && names.length >= 2) {
      return t('feed.reposts.byTwo', { first: names[0], second: names[1] })
    }

    const visibleNames = names.slice(0, 2).join(', ')
    const remainingCount = Math.max(1, group.count - Math.min(2, names.length))
    return t('feed.reposts.byMany', { names: visibleNames, count: remainingCount })
  }

  if (viewerHasReposted.value) {
    return 'Boosted by you'
  }
  return null
})

const quotedEmbed = computed<EmbeddedPost | null>(() => {
  const q = resolveQuotedPost(props.item)
  if (!q) return null
  let domain = q.source === 'atproto' ? 'atproto' : 'activitypods'
  try {
    domain = new URL(q.authorProviderEndpoint).hostname
  } catch {
    /* ignore */
  }

  const normalizedMedia = normalizeQuotedMedia(q)
  const linkPreview = normalizeQuotedLinkPreview(q)

  return {
    id: q.id,
    authorName: q.authorName,
    avatarInitials: getInitials(q.authorName),
    federationDomain: domain,
    timeAgo: formatRelativeTime(q.createdAt),
    content: q.content,
    media: normalizedMedia,
    linkPreview
  }
})

function stripMarkup(value: string | null | undefined): string | null {
  if (typeof value !== 'string' || value.trim().length === 0) return null
  const stripped = value
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return stripped.length > 0 ? stripped : null
}

const isArticle = computed(() => props.item.postType === 'article')
const articleTitle = computed(() => stripMarkup(props.item.title))
const articleSummary = computed(() => stripMarkup(props.item.summary))
const articleUrl = computed(() => {
  const candidate = props.item.canonicalUrl ?? props.item.objectUri ?? null
  if (!candidate) return null
  try {
    const parsed = new URL(candidate)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : null
  } catch {
    return null
  }
})

const threadRootUri = computed(() => {
  // For thread summaries, use the reply root URI if available, otherwise use the item's own URI
  if (props.item.type === 'thread_summary') {
    return (
      props.item.replyRootUri || props.item.objectUri || props.item.atUri || `${props.item.source}:${props.item.id}`
    )
  }
  return null
})

function normalizeMainLinkPreview(value: unknown): LinkPreviewData | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (typeof record.url !== 'string' || typeof record.title !== 'string') return null

  const preview: LinkPreviewData = {
    url: record.url,
    title: record.title
  }

  if (typeof record.description === 'string') preview.description = record.description
  if (typeof record.image === 'string') preview.image = record.image
  if (typeof record.domain === 'string') preview.domain = record.domain
  if (typeof record.authorName === 'string') preview.authorName = record.authorName
  if (typeof record.authorUrl === 'string') preview.authorUrl = record.authorUrl
  if (Array.isArray(record.authors)) preview.authors = record.authors as LinkPreviewData['authors']

  return preview
}

const inlineLinkPreview = computed(() => normalizeMainLinkPreview(props.item.linkPreview))
const inlinePreviewUrlCandidate = computed(() => {
  if (inlineLinkPreview.value || isArticle.value) return null
  return extractFirstHttpUrl(props.item.content)
})

const resolvedLinkPreview = computed(() => inlineLinkPreview.value ?? fetchedLinkPreview.value)

watch(
  inlinePreviewUrlCandidate,
  async url => {
    if (!url) {
      fetchedLinkPreview.value = null
      return
    }

    const requestId = ++previewRequestId.value
    const preview = await fetchLinkPreview(url, authStore.token)
    if (requestId !== previewRequestId.value) return
    fetchedLinkPreview.value = preview
  },
  { immediate: true }
)

interface NormalizedQuotedPost {
  id: number
  authorName: string
  authorProviderEndpoint: string
  content: string
  createdAt: string | null
  source: 'activitypods' | 'atproto'
  media?: Array<{
    type?: string
    url?: string
    alt?: string
    attribution?: string
    poster?: string
    filename?: string
    duration?: number
  }>
  linkPreview?: {
    url?: string
    title?: string
    description?: string
    image?: string
    domain?: string
    authorName?: string
    authorUrl?: string
    authors?: Array<{
      name: string
      url: string
      handle?: string
      verified?: boolean
      verificationState?: 'verified' | 'claimed'
      verificationReason?: string
      account?: {
        acct: string
        uri?: string
        url?: string
        displayName?: string
        avatarUrl?: string
        attributionDomains?: string[]
      } | null
    }>
  }
}

function resolveQuotedPost(item: UnifiedFeedItem): NormalizedQuotedPost | null {
  const raw =
    (item as unknown as Record<string, unknown>).quotedPost ??
    (item as unknown as Record<string, unknown>).quoted_post ??
    (item as unknown as Record<string, unknown>).quotePost ??
    (item as unknown as Record<string, unknown>).quote
  if (!raw || typeof raw !== 'object') return null

  const source = normalizeSource((raw as Record<string, unknown>).source, item.source)
  const id = normalizeNumber((raw as Record<string, unknown>).id) ?? item.id
  const authorName =
    normalizeString((raw as Record<string, unknown>).authorName) ??
    normalizeString((raw as Record<string, unknown>).author_name) ??
    t('common.labels.unknown')
  const authorProviderEndpoint =
    normalizeString((raw as Record<string, unknown>).authorProviderEndpoint) ??
    normalizeString((raw as Record<string, unknown>).author_provider_endpoint) ??
    ''
  const content =
    normalizeString((raw as Record<string, unknown>).content) ??
    normalizeString((raw as Record<string, unknown>).text) ??
    ''
  const createdAt =
    normalizeString((raw as Record<string, unknown>).createdAt) ??
    normalizeString((raw as Record<string, unknown>).created_at) ??
    null

  const media = ((raw as Record<string, unknown>).media ??
    (raw as Record<string, unknown>).attachments ??
    undefined) as NormalizedQuotedPost['media']
  const linkPreview = ((raw as Record<string, unknown>).linkPreview ??
    (raw as Record<string, unknown>).link_preview ??
    (raw as Record<string, unknown>).preview ??
    undefined) as NormalizedQuotedPost['linkPreview']

  return {
    id,
    authorName,
    authorProviderEndpoint,
    content,
    createdAt,
    source,
    media,
    linkPreview
  }
}

function normalizeQuotedMedia(quoted: NormalizedQuotedPost): CarouselMediaItem[] {
  const items = Array.isArray(quoted.media) ? quoted.media : []
  const normalized: CarouselMediaItem[] = []
  for (const item of items) {
    if (!item?.url || typeof item.url !== 'string') continue
    normalized.push({
      type: normalizeMediaType(item.type),
      url: item.url,
      alt: item.alt,
      attribution: item.attribution,
      poster: item.poster,
      filename: item.filename,
      duration: item.duration
    })
  }
  return normalized
}

function normalizeQuotedLinkPreview(quoted: NormalizedQuotedPost): LinkPreviewData | undefined {
  const preview = quoted.linkPreview
  if (!preview || typeof preview.url !== 'string' || typeof preview.title !== 'string') {
    return undefined
  }

  return {
    url: preview.url,
    title: preview.title,
    description: preview.description,
    image: preview.image,
    domain: preview.domain,
    authorName: preview.authorName,
    authorUrl: preview.authorUrl,
    authors: preview.authors
  }
}

function normalizeString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null
}

function normalizeNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function normalizeSource(value: unknown, fallback: UnifiedFeedItem['source']): 'activitypods' | 'atproto' {
  return value === 'activitypods' || value === 'atproto' ? value : fallback
}

function normalizeMediaType(type: string | undefined): CarouselMediaItem['type'] {
  if (type === 'gif' || type === 'video' || type === 'audio') return type
  return 'image'
}

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/)
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase()
  return name.slice(0, 2).toUpperCase()
}

function formatRelativeTime(dateStr: string | null): string {
  if (!dateStr) return ''
  return formatLocalizedRelativeTime(dateStr)
}

const localReplyCount = ref((props.item as any).replyCount ?? 0)
const localLikeCount = ref((props.item as any).likeCount ?? 0)
const viewerHasLiked = ref((props.item as any).viewerHasLiked || false)

const replyCountText = computed(() => formatCount(localReplyCount.value))
const likeCountText = computed(() => formatCount(localLikeCount.value))

watch(
  () => props.item,
  (newItem) => {
    if (newItem) {
      viewerHasLiked.value = (newItem as any).viewerHasLiked || false
      localLikeCount.value = (newItem as any).likeCount ?? 0
      localReplyCount.value = (newItem as any).replyCount ?? 0
      localViewerHasReposted.value = (newItem as any).viewerHasReposted || (newItem.repostGroup?.viewerHasReposted === true)
      localRepostCount.value = (newItem as any).repostCount ?? (newItem.repostGroup?.count ?? 0)
    }
  },
  { immediate: true, deep: true }
)

async function openReplyComposer() {
  isReplying.value = true
  const targetUri = props.item.objectUri || props.item.atUri || String(props.item.id)
  replyPolicy.value = await resolvePolicy(targetUri)
}

function closeReplyComposer() {
  isReplying.value = false
}

function navigateToThread() {
  const threadId = props.item.objectUri || props.item.atUri || String(props.item.id)
  router.push({ name: 'thread', params: { id: threadId } })
}

async function onLikeClick() {
  const targetUri = props.item.objectUri || props.item.atUri || String(props.item.id)
  const isLiked = viewerHasLiked.value
  viewerHasLiked.value = !isLiked
  localLikeCount.value += !isLiked ? 1 : -1
  await postsStore.toggleLike(targetUri, isLiked, atBridgeStore.feedSource)
}

async function onReplySubmit(content: string) {
  const parentUri = props.item.objectUri || props.item.atUri || String(props.item.id)
  localReplyCount.value += 1
  isReplying.value = false
  await postsStore.createReply(parentUri, content, atBridgeStore.feedSource)
}

async function onRepostClick() {
  if (isRepostProcessing.value) return
  isRepostProcessing.value = true
  const isReposted = localViewerHasReposted.value
  localViewerHasReposted.value = !isReposted
  localRepostCount.value += !isReposted ? 1 : -1
  emit('repostToggle', props.item)

  try {
    await atBridgeStore.toggleRepost(props.item)
  } catch (err) {
    console.error('Failed to toggle repost:', err)
  } finally {
    isRepostProcessing.value = false
  }
}
</script>

<template>
  <div
    class="flex flex-col gap-3.5 transition-colors duration-200"
    :class="isThreadView ? 'bg-transparent border-none p-1 sm:p-2' : 'rounded-[28px] sm:rounded-[32px] bg-[#f6f5f2] p-5 sm:p-6 shadow-xs border border-black/[0.03] hover:border-black/[0.06]'"
  >
    <!-- Repost Header Banner -->
    <div v-if="repostSummary" class="bg-[#ede9f7] rounded-[14px] px-4 py-2.5 flex items-center justify-between text-xs font-semibold text-indigo-600">
      <span class="min-w-0 truncate">{{ repostSummary }}</span>
      <svg
        class="h-3.5 w-3.5 text-indigo-600 shrink-0"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2.5"
        stroke-linecap="round"
        stroke-linejoin="round"
      >
        <path d="M17 1l4 4-4 4M3 11V9a4 4 0 014-4h14M7 23l-4-4 4-4M21 13v2a4 4 0 01-4 4H3" />
      </svg>
    </div>

    <!-- Tappable area → thread view -->
    <div class="cursor-pointer" @click="navigateToThread">
      <!-- Header: avatar · author info · timestamp -->
      <div class="flex items-start gap-3 sm:gap-3.5">
        <!-- Avatar -->
        <div
          class="flex h-10 w-10 sm:h-11 sm:w-11 shrink-0 select-none items-center justify-center rounded-full bg-red-600 overflow-hidden shadow-xs mt-0.5"
        >
          <img
            v-if="item.authorAvatar"
            :src="item.authorAvatar"
            alt=""
            class="h-full w-full object-cover rounded-full"
          >
        </div>

        <!-- Name + meta -->
        <div class="min-w-0 flex-1 flex flex-col justify-start leading-none">
          <div class="flex items-center gap-1.5 flex-wrap leading-none">
            <span class="text-base sm:text-[17px] text-zinc-900 truncate font-bold leading-none">{{ item.authorName }}</span>
            
            <!-- Trio of badges from mockup -->
            <!-- Badge 1: Blue Verified Check -->
            <span class="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full bg-[#1d9bf0]">
              <svg class="h-2 w-2 text-white" viewBox="0 0 20 20" fill="currentColor">
                <path fill-rule="evenodd" d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z" clip-rule="evenodd" />
              </svg>
            </span>
            <!-- Badge 2: Purple Verified Rosette Check -->
            <span class="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full bg-[#6366f1]">
              <svg class="h-2 w-2 text-white" viewBox="0 0 20 20" fill="currentColor">
                <path fill-rule="evenodd" d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z" clip-rule="evenodd" />
              </svg>
            </span>
            <!-- Badge 3: Purple Lightning Bolt -->
            <span class="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full bg-[#c084fc] text-white">
              <svg class="h-2 w-2" viewBox="0 0 24 24" fill="currentColor">
                <path d="M13 10V3L4 14h7v7l9-11h-7z" />
              </svg>
            </span>
          </div>
          
          <!-- Federation handle and green node connection info -->
          <div class="flex items-center gap-1 text-[13px] sm:text-sm text-[#8e8e93] select-none flex-wrap font-normal leading-none mt-1">
            <span>@{{ authorHandle }}</span>
            <!-- Green Node Connection Icon -->
            <span class="inline-flex items-center text-[#22c55e] shrink-0 font-bold text-xs leading-none mx-0.5">☍</span>
            <span class="text-[#22c55e] font-medium truncate">@{{ federationDomain }}</span>
          </div>

          <!-- Answering to line (matching design image) -->
          <div v-if="inReplyToName || (item as any).inReplyToName || item.replyParentUri" class="text-[13px] sm:text-sm text-[#8e8e93] font-normal leading-none mt-1.5">
            Answering to <span class="font-bold text-[#5865f2]">{{ inReplyToName || (item as any).inReplyToName || 'author' }}</span>
          </div>
        </div>

        <!-- Timestamp on far right -->
        <span class="text-sm text-[#8e8e93] shrink-0 font-normal select-none self-start mt-0.5">
          {{ formatRelativeTime(item.createdAt) }}
        </span>
      </div>

      <!-- Contextual suggestion pills -->
      <div class="flex flex-wrap gap-2 mt-2.5 select-none">
        <span
          v-if="(item as any).hashtags && (item as any).hashtags.length > 0"
          class="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-[#e0f2fe] text-[#0369a1]"
        >
          Because you follow <span class="font-bold">#{{ (item as any).hashtags[0] }}</span>
        </span>
        <span
          v-if="(item.replyParentUri || item.type === 'thread_summary') && !isThreadView && !inReplyToName"
          class="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-[#f5f3ff] text-[#6d28d9]"
        >
          Responding to <span class="font-bold">{{ (item as any).inReplyToName || 'Display Name' }}</span>
        </span>
      </div>

      <div v-if="isArticle" class="mt-3 flex flex-col gap-2.5">
        <div class="flex items-center gap-2">
          <span
            class="inline-flex items-center rounded-full px-2.5 py-1 text-[11px] font-semibold uppercase tracking-[0.08em]"
            style="background: color-mix(in srgb, var(--color-accent) 12%, transparent); color: var(--color-accent)"
          >
            {{ t('feed.article.badge') }}
          </span>
        </div>

        <h2 v-if="articleTitle" class="text-dark text-xl font-bold leading-tight">
          {{ articleTitle }}
        </h2>

        <p v-if="articleSummary" class="text-dark-50 text-sm leading-relaxed">
          {{ articleSummary }}
        </p>

        <HashtagText
          class="text-[#18181b] line-clamp-6 text-base sm:text-lg leading-relaxed font-normal"
          :text="item.content"
          @hashtag-click="emit('hashtagClick', $event)"
        />

        <div v-if="articleUrl" @click.stop>
          <a
            :href="articleUrl"
            target="_blank"
            rel="noopener noreferrer"
            class="text-footnote inline-flex items-center gap-2 rounded-full px-3 py-1.5 font-semibold transition-opacity hover:opacity-80"
            style="background: color-mix(in srgb, var(--color-accent) 10%, transparent); color: var(--color-accent)"
          >
            {{ t('feed.article.open') }}
            <svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M7 17L17 7M8 7h9v9" />
            </svg>
          </a>
        </div>
      </div>

      <HashtagText
        v-else
        class="text-[#18181b] mt-3.5 mb-1 text-base sm:text-lg leading-relaxed font-normal"
        :text="item.content"
        @hashtag-click="emit('hashtagClick', $event)"
      />

      <div v-if="resolvedLinkPreview" class="mt-3" @click.stop>
        <PostLinkPreview :preview="resolvedLinkPreview" />
      </div>

      <div v-if="Array.isArray(item.media) && item.media.length > 0" class="mt-3" @click.stop>
        <PostMediaCarousel :items="item.media" />
      </div>

      <!-- Poll (FEP-9967) -->
      <div v-if="item.poll" class="mt-3" @click.stop>
        <PostPoll :poll="item.poll" :poll-uri="item.objectUri" />
      </div>

      <!-- Embedded / quote post -->
      <div v-if="quotedEmbed" class="mt-3" @click.stop>
        <PostEmbedCard :post="quotedEmbed" />
      </div>

      <!-- Thread summary (for thread_summary item type) -->
      <ThreadSummary
        v-if="props.item.type === 'thread_summary' && threadRootUri"
        class="mt-3"
        :item="props.item"
        :root-uri="threadRootUri"
        @hashtag-click="emit('hashtagClick', $event)"
        @click.stop
      />
    </div>
    <!-- end tappable area -->

    <!-- Action bar matching design mockup -->
    <div class="flex items-center gap-2 sm:gap-2.5 pt-2 w-full select-none">
      <!-- Reply/Comment Pill -->
      <button
        class="h-10 px-4 rounded-[18px] bg-[#eae7e1] hover:bg-[#dedbd5] text-[#6e6d68] font-bold text-xs sm:text-sm flex items-center gap-2 transition-all active:scale-95 border-none cursor-pointer"
        @click="openReplyComposer"
      >
        <svg class="w-4.5 h-4.5 fill-[#6e6d68]" viewBox="0 0 24 24">
          <path d="M20 2H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h14l4 4V4c0-1.1-.9-2-2-2z" />
        </svg>
        <span>{{ replyCountText }}</span>
      </button>

      <!-- Repost Pill -->
      <button
        class="h-10 px-4 rounded-[18px] bg-[#eae7e1] hover:bg-[#dedbd5] font-bold text-xs sm:text-sm flex items-center gap-2 transition-all active:scale-95 border-none cursor-pointer"
        :class="viewerHasReposted ? 'text-indigo-600' : 'text-[#6e6d68]'"
        :disabled="isRepostProcessing"
        @click="onRepostClick"
      >
        <svg class="w-4.5 h-4.5 fill-[#6e6d68]" viewBox="0 0 24 24">
          <path d="M19 7h-8v2h8v3l4-4-4-4v3zm-14 10h8v-2H5v-3l-4 4 4 4v-3z" />
        </svg>
        <span>{{ repostCountText }}</span>
      </button>

      <!-- Like Pill -->
      <button
        class="h-10 px-4.5 rounded-[18px] font-bold text-xs sm:text-sm flex items-center gap-2 transition-all active:scale-95 border-none cursor-pointer"
        :class="viewerHasLiked ? 'bg-[#f85959] text-white' : 'bg-[#fce3e3] hover:bg-[#fbd6d6] text-[#f85959]'"
        @click="onLikeClick"
      >
        <svg
          class="w-4.5 h-4.5 shrink-0"
          :class="viewerHasLiked ? 'text-white' : 'text-[#f85959]'"
          viewBox="0 0 24 24"
          fill="currentColor"
        >
          <path d="M11.645 20.91l-.007-.003-.022-.012a15.247 15.247 0 01-.383-.218 25.18 25.18 0 01-4.244-3.17C4.688 15.36 2.25 12.174 2.25 8.25 2.25 5.322 4.714 3 7.688 3A5.5 5.5 0 0112 5.052 5.5 5.5 0 0116.313 3c2.973 0 5.437 2.322 5.437 5.25 0 3.925-2.438 7.111-4.739 9.256a25.175 25.175 0 01-4.244 3.17 15.247 15.247 0 01-.383.219l-.022.012-.007.004-.003.001a.752.752 0 01-.704 0l-.003-.001z" />
        </svg>
        <span>{{ likeCountText }}</span>
      </button>

      <!-- Fediverse / Cross-protocol Sync Pill -->
      <button
        class="h-10 w-14 rounded-[18px] bg-[#eae7e1] hover:bg-[#dedbd5] text-[#6e6d68] flex items-center justify-center transition-all active:scale-95 border-none cursor-pointer"
        :aria-label="t('feed.actions.repost')"
        @click="onRepostClick"
      >
        <svg class="w-5 h-5 text-[#6e6d68]" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <rect x="4" y="4" width="7" height="7" rx="2" />
          <path d="M16 8a4 4 0 0 1 4 4v1" />
          <path d="M20 16a4 4 0 0 1-4 4h-1" />
          <path d="M8 20a4 4 0 0 1-4-4v-1" />
          <circle cx="16" cy="16" r="2.5" />
        </svg>
      </button>

      <!-- More Options Pill (Far Right) -->
      <button
        class="h-10 w-14 rounded-[18px] bg-[#eae7e1] hover:bg-[#dedbd5] text-[#6e6d68] flex items-center justify-center transition-all active:scale-95 border-none cursor-pointer ml-auto"
        :aria-label="t('feed.actions.more')"
        @click="isMoreActionsOpen = true"
      >
        <svg class="w-5 h-5 fill-[#6e6d68]" viewBox="0 0 24 24">
          <circle cx="5" cy="12" r="2" />
          <circle cx="12" cy="12" r="2" />
          <circle cx="19" cy="12" r="2" />
        </svg>
      </button>
    </div>

    <!-- Inline reply composer -->
    <InlineReplyComposer
      v-if="isReplying"
      ref="replyComposer"
      :policy="replyPolicy"
      :is-resolving="isResolving"
      :is-submitting="isSubmitting"
      :error="replyError"
      @submit="onReplySubmit"
      @cancel="closeReplyComposer"
    />

    <!-- More actions bottom sheet -->
    <MoreActionsSheet v-model:opened="isMoreActionsOpen" :item="item" />
  </div>
</template>
