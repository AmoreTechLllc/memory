<script setup lang="ts">
import { ref, onMounted } from 'vue'
import { useRoute } from 'vue-router'
import UnifiedFeedItemComponent from '@/components/UnifiedFeedItem.vue'
import { useAtBridgeStore, type UnifiedFeedItem } from '@/stores/atBridgeStore'

const route = useRoute()
const store = useAtBridgeStore()

const loading = ref(true)
const error = ref<string | null>(null)
const rootItem = ref<UnifiedFeedItem | null>(null)
const replyItems = ref<UnifiedFeedItem[]>([])

onMounted(async () => {
  const rootUri = Array.isArray(route.params.id) ? route.params.id[0] : route.params.id
  if (!rootUri) {
    error.value = 'No thread URI provided.'
    loading.value = false
    return
  }
  try {
    const ctx = await store.fetchThreadContext(rootUri)
    if (!ctx || !ctx.root) {
      error.value = 'Thread not found.'
    } else {
      rootItem.value = ctx.root
      replyItems.value = ctx.items || []
    }
  } catch {
    error.value = 'Failed to load thread.'
  } finally {
    loading.value = false
  }
})
</script>

<template>
  <div class="pb-16 max-w-xl mx-auto px-3 sm:px-4 flex flex-col gap-4 bg-[#faf8f5] min-h-screen">
    <!-- Loading state -->
    <div v-if="loading" class="flex items-center justify-center py-20 text-zinc-400 text-sm font-medium">
      Loading thread…
    </div>

    <!-- Error state -->
    <div v-else-if="error" class="rounded-[24px] bg-white p-6 text-center text-sm text-red-500 shadow-sm border border-red-100">
      {{ error }}
    </div>

    <template v-else-if="rootItem">
      <!-- Thread Tree Container -->
      <div class="relative pl-7 sm:pl-9 flex flex-col gap-6 pt-3">
        <!-- Outer continuous 100% vertical line running down the entire thread without any gaps -->
        <div class="absolute left-3 sm:left-4 top-7 bottom-8 w-[2.5px] bg-[#e6e2d9] z-0 pointer-events-none" />

        <!-- Root Post Item -->
        <div class="relative z-10">
          <UnifiedFeedItemComponent
            :item="rootItem"
            :is-thread-view="true"
          />
        </div>

        <!-- Replies List -->
        <div
          v-for="replyItem in replyItems"
          :key="replyItem.id"
          class="relative z-10"
        >
          <!-- Curved branch arc curving off the vertical line directly into the avatar -->
          <svg
            class="absolute -left-4 sm:-left-5 top-1.5 w-5 sm:w-6 h-6 overflow-visible pointer-events-none z-0"
            viewBox="0 0 24 24"
            fill="none"
          >
            <path d="M 0 0 Q 0 16 18 16" stroke="#e6e2d9" stroke-width="2.5" fill="none" stroke-linecap="round" />
          </svg>

          <UnifiedFeedItemComponent
            :item="replyItem"
            :is-thread-view="true"
            :in-reply-to-name="rootItem.authorName"
          />
        </div>
      </div>
    </template>
  </div>
</template>
