<script setup lang="ts">
import { computed } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { kTabbar, kTabbarLink } from 'konsta/vue'
import { useI18n } from '@/i18n'
import { useNotificationsStore } from '@/stores/notificationsStore'
import { useHaptics, ImpactStyle } from '@/composables/useHaptics'
import AppIcon from '@/components/AppIcon.vue'
import type { AppIconName } from '@/components/AppIcon.types'

const route = useRoute()
const router = useRouter()
const { t } = useI18n()
const notificationsStore = useNotificationsStore()
const { impact } = useHaptics()

const HIDDEN_ROUTES = new Set(['signin', 'signup', 'welcome', 'experience', 'auth-callback'])
const show = computed(() => !HIDDEN_ROUTES.has(String(route.name)))

interface NavItem { name: string; route: string; label: string; icon: AppIconName }

const items = computed<NavItem[]>(() => [
  { name: 'home',          route: '/',              label: t('nav.home'),          icon: 'home'          },
  { name: 'explore',       route: '/explore',       label: t('nav.explore'),       icon: 'explore'       },
  { name: 'messages',      route: '/messages',      label: t('nav.messages'),      icon: 'messages'      },
  { name: 'notifications', route: '/notifications', label: t('nav.notifications'), icon: 'notifications' },
  { name: 'profile',       route: '/profile',       label: t('nav.profile'),       icon: 'profile'       },
])

function isActive(item: NavItem): boolean {
  if (item.name === 'home') return route.path === '/'
  return route.path.startsWith(item.route)
}

function navigate(item: NavItem) {
  impact(ImpactStyle.Light)
  router.push(item.route).catch(() => {})
}
</script>

<template>
  <nav
    v-if="show"
    class="flex justify-center bg-surface/30 backdrop-blur-lg py-2.5 px-4 safe-area-inset-bottom h-16 w-full border-none"
  >
    <div class="max-w-[600px] w-full h-full flex items-center justify-around">
      <button
        v-for="item in items"
        :key="item.name"
        type="button"
        class="relative flex items-center justify-center py-2 transition-transform duration-200 active:scale-95 select-none focus:outline-none focus:ring-0 border-none bg-transparent"
        :class="[item.name === 'profile' ? 'w-10' : 'w-16']"
        :aria-label="item.label"
        @click="navigate(item)"
      >
        <!-- Background pill for active item -->
        <span
          v-if="isActive(item) && item.name !== 'profile'"
          class="absolute inset-0 bg-accent/15 rounded-[20px] h-10 w-16 my-auto"
        />

        <!-- Icon content -->
        <span class="relative z-10 flex items-center justify-center">
          <!-- 5th Tab: Solid red circle -->
          <span
            v-if="item.name === 'profile'"
            class="w-6 h-6 rounded-full transition-transform duration-200"
            :class="[isActive(item) ? 'bg-red-600 scale-110' : 'bg-red-500 hover:bg-red-600']"
          />
          
          <!-- Standard tab: AppIcon -->
          <AppIcon
            v-else
            :name="`${item.icon}-filled` as any"
            :size="24"
            :color="isActive(item) ? 'var(--color-accent)' : 'var(--color-label-secondary)'"
          />

          <!-- Notification badge for notifications tab -->
          <span
            v-if="item.name === 'notifications' && notificationsStore.totalUnreadCount > 0"
            class="absolute -top-1.5 -right-2 flex items-center justify-center rounded-full bg-red-500 text-white font-bold leading-none z-20"
            style="min-width: 16px; height: 16px; font-size: 10px; padding: 0 3px;"
            aria-hidden="true"
          >{{ notificationsStore.totalUnreadCount > 99 ? '99+' : notificationsStore.totalUnreadCount }}</span>
        </span>
      </button>
    </div>
  </nav>
</template>
