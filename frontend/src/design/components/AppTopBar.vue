<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { kNavbar, kNavbarBackLink } from 'konsta/vue'
import { useI18n } from '@/i18n'
import { useLargeTitle } from '@/composables/useLargeTitle'
import { useAtBridgeStore, type FeedSource } from '@/stores/atBridgeStore'

const route = useRoute()
const router = useRouter()
const { t } = useI18n()
const { largeTitleVisible } = useLargeTitle()
const atBridgeStore = useAtBridgeStore()

const AUTH_ROUTES = new Set(['signin', 'signup', 'welcome', 'experience', 'auth-callback'])
const ROOT_ROUTES = new Set(['home', 'explore', 'messages', 'notifications', 'profile'])

const show     = computed(() => !AUTH_ROUTES.has(String(route.name)))
const showBack = computed(() => !ROOT_ROUTES.has(String(route.name)) && show.value)

// On the Home route, suppress the inline navbar title while the large title
// in HomeView is still visible (IntersectionObserver drives largeTitleVisible).
const title = computed(() => {
  if (route.name === 'home') return largeTitleVisible.value ? '' : 'memory.'
  const key = typeof route.meta.titleKey === 'string' ? route.meta.titleKey : 'app.name'
  return t(key)
})

// ── Dropdown Filter State ──────────────────────────────────────────────────
const isDropdownOpen = ref(false)

const feedSources = [
  { value: 'all', label: 'Global' },
  { value: 'activitypods', label: 'ActivityPods' },
  { value: 'atproto', label: 'ATProto' },
] as const

const currentSourceLabel = computed(() => {
  const source = atBridgeStore.feedSource
  const match = feedSources.find(s => s.value === source)
  return match ? match.label : 'Global'
})

function selectSource(source: FeedSource) {
  atBridgeStore.setFeedSource(source)
  isDropdownOpen.value = false
}

function closeDropdown() {
  isDropdownOpen.value = false
}

onMounted(() => {
  window.addEventListener('click', closeDropdown)
})

onUnmounted(() => {
  window.removeEventListener('click', closeDropdown)
})
</script>

<template>
  <div v-if="show && route.name === 'home'" class="flex justify-center px-4 py-3 bg-background border-none h-16 shrink-0 relative z-30 select-none">
    <div class="max-w-[600px] w-full flex items-center justify-between">
      <!-- Bell Button -->
      <button class="flex items-center justify-center w-10 h-10 rounded-full bg-[#e3dfda] hover:bg-[#dcd8d3] text-zinc-800 border-none transition-colors" @click="router.push('/notifications')">
        <!-- Bell Icon -->
        <svg class="w-5 h-5 text-zinc-800" viewBox="0 0 24 24" fill="currentColor">
          <path d="M12 22c1.1 0 2-.9 2-2h-4c0 1.1.89 2 2 2zm6-6v-5c0-3.07-1.64-5.64-4.5-6.32V4c0-.83-.67-1.5-1.5-1.5s-1.5.67-1.5 1.5v.68C7.63 4.36 6 6.92 6 10v5l-2 2v1h16v-1l-2-2z"/>
        </svg>
      </button>

      <!-- Title -->
      <h1 class="text-2xl font-serif font-black text-zinc-800 tracking-tight" style="font-family: Butler, Georgia, serif; line-height: 1;">memory.</h1>

      <!-- Global Dropdown Button -->
      <div class="relative">
        <button
          class="flex items-center gap-1.5 h-10 px-5 bg-[#e3dfda] hover:bg-[#dcd8d3] text-zinc-800 text-[13px] font-semibold rounded-full border-none transition-colors select-none"
          @click.stop="isDropdownOpen = !isDropdownOpen"
        >
          <span>{{ currentSourceLabel }}</span>
          <svg class="w-3.5 h-3.5 text-zinc-600 transition-transform duration-200" :class="{ 'rotate-180': isDropdownOpen }" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="6 9 12 15 18 9"></polyline>
          </svg>
        </button>

        <!-- Dropdown Menu (Glassmorphism popover) -->
        <Transition name="dropdown-fade">
          <div
            v-if="isDropdownOpen"
            class="absolute top-12 right-0 w-44 bg-white/90 backdrop-blur-md border border-zinc-200/50 rounded-[20px] shadow-lg shadow-zinc-200/40 py-1.5 z-50 flex flex-col"
            @click.stop
          >
            <button
              v-for="s in feedSources"
              :key="s.value"
              class="w-full text-left px-5 py-2.5 text-[13px] font-medium transition-colors border-none bg-transparent"
              :class="atBridgeStore.feedSource === s.value ? 'text-[#6942c5] bg-[#f3effa]/50 font-bold' : 'text-zinc-700 hover:bg-zinc-100/50'"
              @click="selectSource(s.value)"
            >
              {{ s.label }}
            </button>
          </div>
        </Transition>
      </div>
    </div>
  </div>
  <kNavbar v-else-if="show">
    <template v-if="showBack" #left>
      <kNavbarBackLink component="button" @click="router.back()" />
    </template>
    <template #title>
      <Transition name="topbar-title">
        <span :key="title" class="topbar-title-text">{{ title }}</span>
      </Transition>
    </template>
  </kNavbar>
</template>

<style scoped>
.topbar-title-enter-active,
.topbar-title-leave-active {
  transition: opacity 180ms ease;
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
}
.topbar-title-enter-from,
.topbar-title-leave-to {
  opacity: 0;
}

/* Dropdown Animation */
.dropdown-fade-enter-active,
.dropdown-fade-leave-active {
  transition: opacity 120ms ease, transform 120ms ease;
}
.dropdown-fade-enter-from,
.dropdown-fade-leave-to {
  opacity: 0;
  transform: translateY(-6px);
}
</style>
