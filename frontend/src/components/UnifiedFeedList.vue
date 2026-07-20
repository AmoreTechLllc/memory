<script setup lang="ts">
/**
 * UnifiedFeedList — Renders the combined AT Protocol + ActivityPods feed.
 *
 * Features:
 *   - Source filter tabs (All / ActivityPods / AT Protocol)
 *   - TanStack Virtual window-less virtualisation (scrollEl = shared <main>)
 *   - Infinite scroll (load more on button click)
 *   - Scroll position preserved via useScrollRestore
 */
import { computed, inject, nextTick, onMounted, ref, watch, type Ref } from 'vue'
import { useRouter } from 'vue-router'
import { useVirtualizer } from '@tanstack/vue-virtual'
import { useResizeObserver } from '@vueuse/core'
import { useI18n } from '@/i18n'
import { useAtBridgeStore, type FeedSource, type TimelineMode, type UnifiedFeedItem as UnifiedFeedItemModel } from '@/stores/atBridgeStore'
import UnifiedFeedItem from './UnifiedFeedItem.vue'
import TrendingTagsCard from './TrendingTagsCard.vue'
import AppIcon from '@/components/AppIcon.vue'

// Engagement scoring weights — adjust after observing real usage data.
const ENGAGEMENT_WEIGHTS = Object.freeze({
  reply: 3,
  repost: 2,
  quote: 2.5,
  like: 1,
} as const)

const props = defineProps<{ mode?: TimelineMode }>()

const store = useAtBridgeStore()
const router = useRouter()
const { t } = useI18n()
const hashtagInput = ref('')

// Shared scroll container provided by App.vue
const scrollEl = inject<Ref<HTMLElement | null>>('scrollEl')

// Refs for dynamic scrollMargin computation
const feedHeaderRef = ref<HTMLElement | null>(null)
const feedListRef = ref<HTMLElement | null>(null)

// Distance from scroll container top to the virtual list top.
// Must account for the current scrollTop so TanStack Virtual can place items correctly.
const scrollMarginPx = ref(0)

function recomputeScrollMargin() {
  const listEl = feedListRef.value
  const scrollElEl = scrollEl?.value
  if (!listEl || !scrollElEl) return
  scrollMarginPx.value =
    listEl.getBoundingClientRect().top -
    scrollElEl.getBoundingClientRect().top +
    scrollElEl.scrollTop
}

// Recompute whenever header height changes (carousel appears/disappears, etc.)
useResizeObserver(feedHeaderRef, recomputeScrollMargin)

// ── Virtual list ────────────────────────────────────────────────────────────

const virtualizer = useVirtualizer(
  computed(() => ({
    count: store.unifiedFeed.length,
    getScrollElement: () => scrollEl?.value ?? null,
    estimateSize: () => 140,
    overscan: 5,
    scrollMargin: scrollMarginPx.value,
    getItemKey: (index: number) => {
      const item = store.unifiedFeed[index]
      return item ? `${item.source}-${item.id}` : index
    },
    measureElement: (el: Element) => el.getBoundingClientRect().height,
  })),
)

const virtualRows = computed(() => virtualizer.value.getVirtualItems())
const totalSize = computed(() => virtualizer.value.getTotalSize())

// Recompute scrollMargin after feed items load (list ref may shift down
// if error/loading state toggles away and popular carousel appears).
watch(
  () => store.unifiedFeed.length,
  async () => {
    await nextTick()
    recomputeScrollMargin()
  },
)

// ── Feed data ───────────────────────────────────────────────────────────────

interface PopularFeedItem {
  id: string
  uri: string
  source: UnifiedFeedItemModel['source']
  authorName: string
  content: string
  createdAt: string | null
  replies: number
  reposts: number
  quotes: number
  likes: number
  score: number
}

onMounted(async () => {
  if (props.mode) store.timelineMode = props.mode
  await store.fetchUnifiedFeed()
  await nextTick()
  recomputeScrollMargin()
})

const sources: { label: string; value: FeedSource }[] = [
  { label: 'All', value: 'all' },
  { label: 'ActivityPods', value: 'activitypods' },
  { label: 'AT Protocol', value: 'atproto' },
]

const timelineModes: { label: string; value: TimelineMode }[] = [
  { label: 'Balanced', value: 'balanced' },
  { label: 'Chronological', value: 'chronological' },
]

watch(
  () => store.hashtagFilter,
  value => {
    hashtagInput.value = value
  },
  { immediate: true },
)

async function applyHashtagFilter(): Promise<void> {
  const normalized = hashtagInput.value.trim()
  await store.setHashtagFilter(normalized)
}

async function clearHashtagFilter(): Promise<void> {
  hashtagInput.value = ''
  await store.clearHashtagFilter()
}

async function onHashtagClick(hashtag: string): Promise<void> {
  hashtagInput.value = hashtag
  await store.setHashtagFilter(hashtag)
}

async function onRepostToggle(item: UnifiedFeedItemModel): Promise<void> {
  await store.toggleRepost(item)
}

function toNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function getQuoteCount(item: UnifiedFeedItemModel): number {
  const explicit = toNumber((item as unknown as Record<string, unknown>).quoteCount)
  if (explicit > 0) return explicit
  return item.quotedPost ? 1 : 0
}

function getLikeCount(item: UnifiedFeedItemModel): number {
  return toNumber((item as unknown as Record<string, unknown>).likeCount)
}

function getReplyCount(item: UnifiedFeedItemModel): number {
  return toNumber(item.threadReplyCount)
}

function getRepostCount(item: UnifiedFeedItemModel): number {
  return toNumber(item.repostCount)
}

function engagementScore(item: UnifiedFeedItemModel): number {
  const replies = getReplyCount(item)
  const reposts = getRepostCount(item)
  const quotes = getQuoteCount(item)
  const likes = getLikeCount(item)
  return (
    replies * ENGAGEMENT_WEIGHTS.reply +
    reposts * ENGAGEMENT_WEIGHTS.repost +
    quotes * ENGAGEMENT_WEIGHTS.quote +
    likes * ENGAGEMENT_WEIGHTS.like
  )
}

const popularPosts = computed<PopularFeedItem[]>(() => {
  const ranked = store.unifiedFeed
    .filter(item => item.type !== 'thread_summary')
    .map(item => {
      const replies = getReplyCount(item)
      const reposts = getRepostCount(item)
      const quotes = getQuoteCount(item)
      const likes = getLikeCount(item)
      const uri = item.atUri ?? item.objectUri ?? ''
      return {
        id: `${item.source}-${item.id}`,
        uri,
        source: item.source,
        authorName: item.authorName,
        content: item.content,
        createdAt: item.createdAt,
        replies,
        reposts,
        quotes,
        likes,
        score: engagementScore(item),
      }
    })
    .filter(item => item.uri.length > 0)
    .filter(item => item.score > 0)
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score
      const aTs = a.createdAt ? Date.parse(a.createdAt) : 0
      const bTs = b.createdAt ? Date.parse(b.createdAt) : 0
      return bTs - aTs
    })

  return ranked.slice(0, 8)
})

const showPopularCarousel = computed(() => popularPosts.value.length >= 3)

function navigateToPost(item: PopularFeedItem): void {
  void router.push({ name: 'thread', params: { id: item.uri } })
}

function toPopularLabel(item: PopularFeedItem): string {
  const metrics = [
    `${item.replies}R`,
    `${item.reposts}RP`,
    `${item.quotes}Q`,
    `${item.likes}L`,
  ]
  return metrics.join(' · ')
}
</script>

<template>
  <div class="UnifiedFeedList flex flex-col gap-(--gap-default) py-(--gap-default) w-full min-w-0">

    <!-- All non-feed header content — height changes trigger scrollMargin recomputation -->
    <div ref="feedHeaderRef" class="flex flex-col gap-(--gap-default)">

      <!-- Controls row: source chips -->
      <div v-if="props.mode !== 'chronological'" class="flex items-center gap-2 flex-wrap">
        <button
          v-for="src in sources"
          :key="src.value"
          class="rounded-full px-3.5 py-1 text-footnote font-semibold transition-colors"
          :class="store.feedSource === src.value
            ? 'text-white'
            : 'bg-white text-dark-50 hover:bg-dark-10 shadow-sm'"
          :style="store.feedSource === src.value ? 'background: var(--color-accent);' : ''"
          @click="store.setFeedSource(src.value)"
        >
          {{ src.label }}
        </button>
      </div>

      <!-- Timeline mode chips (hidden when controlled by parent) -->
      <div v-if="!props.mode" class="flex gap-2">
        <button
          v-for="m in timelineModes"
          :key="m.value"
          class="rounded-full px-3.5 py-1 text-footnote font-semibold transition-colors"
          :class="store.timelineMode === m.value
            ? 'text-white'
            : 'bg-white text-dark-50 hover:bg-dark-10 shadow-sm'"
          :style="store.timelineMode === m.value ? 'background: var(--color-accent);' : ''"
          @click="store.setTimelineMode(m.value)"
        >
          {{ m.label }}
        </button>
      </div>

      <!-- Hashtag filter -->
      <form v-if="props.mode !== 'chronological'" class="flex gap-2" @submit.prevent="applyHashtagFilter">
        <input
          v-model="hashtagInput"
          type="text"
          placeholder="#hashtag"
          class="flex-1 rounded-full bg-white shadow-sm border-none px-4 py-2 text-footnote text-dark placeholder-dark-20 outline-none focus:ring-2 focus:ring-indigo-300"
        />
        <button
          class="rounded-full px-4 py-2 text-footnote font-semibold text-white transition-opacity hover:opacity-85"
          style="background: var(--color-accent);"
          type="submit"
        >
          Filter
        </button>
        <button
          v-if="store.hashtagFilter"
          class="rounded-full px-4 py-2 text-footnote font-semibold bg-white shadow-sm text-dark-50 hover:bg-dark-10 transition-colors"
          type="button"
          @click="clearHashtagFilter"
        >
          Clear
        </button>
      </form>

      <!-- Loading state -->
      <div
        v-if="store.isLoading && store.unifiedFeed.length === 0"
        class="rounded-default bg-white shadow-sm flex flex-col items-center gap-3 py-14 text-center"
      >
        <AppIcon name="loader" :size="28" color="color-mix(in srgb, var(--color-accent) 50%, transparent)" class="animate-spin" />
        <p class="text-footnote text-dark-50">Loading feed…</p>
      </div>

      <!-- Error state -->
      <div v-else-if="store.error" class="rounded-default bg-white shadow-sm p-(--padding-main)">
        <p class="text-footnote text-red-500 font-medium">{{ store.error }}</p>
      </div>

      <!-- Empty state -->
      <div
        v-else-if="!store.isLoading && store.unifiedFeed.length === 0"
        class="rounded-default bg-white shadow-sm flex flex-col items-center gap-4 py-16 px-8 text-center"
      >
        <div class="w-16 h-16 rounded-full flex items-center justify-center" style="background: color-mix(in srgb, var(--color-accent) 8%, transparent);">
          <AppIcon name="messages" :size="28" color="var(--color-accent)" />
        </div>

        <div class="flex flex-col gap-1.5">
          <p class="text-subHeader font-bold text-dark">
            <template v-if="store.hashtagFilter">No posts for #{{ store.hashtagFilter }}</template>
            <template v-else-if="store.feedSource === 'atproto'">No AT Protocol posts yet</template>
            <template v-else-if="store.feedSource === 'activitypods'">No ActivityPods posts yet</template>
            <template v-else>Nothing here yet</template>
          </p>
          <p class="text-footnote text-dark-50 max-w-65 leading-relaxed">
            <template v-if="store.hashtagFilter">Try a different hashtag or clear the filter.</template>
            <template v-else>Posts from your federated network will appear as they arrive.</template>
          </p>
        </div>

        <button
          v-if="store.hashtagFilter"
          class="rounded-full px-4 py-2 text-footnote font-semibold text-white transition-opacity hover:opacity-85"
          style="background: var(--color-accent);"
          @click="store.clearHashtagFilter()"
        >
          Clear filter
        </button>
      </div>

      <!-- Popular posts carousel (current feed scope) -->
      <section
        v-if="showPopularCarousel && props.mode !== 'chronological'"
        class="rounded-default bg-white shadow-sm p-4 flex flex-col gap-3"
      >
        <div class="flex items-center justify-between">
          <div class="flex flex-col">
            <h3 class="text-subHeader font-bold text-dark">{{ t('feed.popular.heading') }}</h3>
            <p class="text-footnote text-dark-50">{{ t('feed.popular.subtitle') }}</p>
          </div>
        </div>

        <div class="overflow-x-auto">
          <div class="flex gap-3 pb-1 min-w-max">
            <article
              v-for="item in popularPosts"
              :key="item.id"
              class="w-65 rounded-xl border border-dark-10 bg-white p-3 flex flex-col gap-2 cursor-pointer hover:border-indigo-300 transition-colors"
              role="button"
              :aria-label="item.authorName"
              tabindex="0"
              @click="navigateToPost(item)"
              @keydown.enter="navigateToPost(item)"
              @keydown.space.prevent="navigateToPost(item)"
            >
              <div class="flex items-center justify-between gap-2">
                <p class="text-footnote font-semibold text-dark truncate">{{ item.authorName }}</p>
                <span
                  class="inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold"
                  :class="item.source === 'atproto' ? 'bg-indigo-50 text-indigo-600' : 'bg-emerald-50 text-emerald-600'"
                >
                  {{ item.source === 'atproto' ? 'AT' : 'AP' }}
                </span>
              </div>

              <p class="text-sm text-dark leading-relaxed line-clamp-3">{{ item.content }}</p>

              <div class="flex items-center justify-between">
                <span class="text-[11px] text-dark-50">{{ toPopularLabel(item) }}</span>
                <span
                  class="rounded-full px-2 py-0.5 text-[11px] font-semibold"
                  style="background: color-mix(in srgb, var(--color-accent) 12%, transparent); color: var(--color-accent);"
                >
                  Score {{ item.score.toFixed(1) }}
                </span>
              </div>
            </article>
          </div>
        </div>
      </section>

    </div>
    <!-- /feedHeaderRef -->

    <!-- Virtual feed list -->
    <div
      v-if="store.unifiedFeed.length > 0"
      ref="feedListRef"
      class="relative w-full min-w-0"
      :style="{ height: `${totalSize}px` }"
    >
      <div
        v-for="vRow in virtualRows"
        :key="String(vRow.key)"
        :data-index="vRow.index"
        :ref="el => el && virtualizer.measureElement(el as Element)"
        class="absolute top-0 left-0 w-full pb-(--gap-default)"
        :style="{ transform: `translateY(${vRow.start - scrollMarginPx}px)` }"
      >
        <UnifiedFeedItem
          :item="store.unifiedFeed[vRow.index]!"
          @hashtag-click="onHashtagClick"
          @repost-toggle="onRepostToggle"
        />
        <TrendingTagsCard
          v-if="props.mode === 'chronological' && vRow.index === 0"
          class="mt-(--gap-default)"
        />
      </div>
    </div>

    <!-- Load more -->
    <div v-if="store.unifiedFeed.length > 0" class="flex justify-center py-2">
      <button
        class="rounded-full px-5 py-2 text-footnote font-semibold transition-opacity hover:opacity-80"
        style="background: color-mix(in srgb, var(--color-accent) 10%, transparent); color: var(--color-accent);"
        :disabled="store.isLoading"
        @click="store.fetchUnifiedFeed(true)"
      >
        {{ store.isLoading ? 'Loading…' : 'Load more' }}
      </button>
    </div>
  </div>
</template>
