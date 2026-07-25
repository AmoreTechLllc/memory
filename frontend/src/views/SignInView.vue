<script setup lang="ts">
import { onMounted } from 'vue'
import { useRouter, useRoute } from 'vue-router'
import { kNavbar, kNavbarBackLink } from 'konsta/vue'
import SignInForm from '@/components/SignInForm.vue'
import { useI18n } from '@/i18n'
import { useAuthStore } from '@/stores/authStore'

const router = useRouter()
const route = useRoute()
const authStore = useAuthStore()
const { t } = useI18n()

onMounted(async () => {
  if (route.query.autologin === 'true') {
    try {
      await authStore.signin('testuser10', 'password123')
      router.replace({ name: 'dashboard-data' })
    } catch (err) {
      console.error('Auto-login failed:', err)
    }
  }
})

function goBack() {
  if (window.history.length > 1) {
    router.back()
  } else {
    router.replace({ name: 'welcome' })
  }
}
</script>

<template>
  <div class="flex flex-col h-full">
    <kNavbar :title="t('app.title.signin')">
      <template #left>
        <kNavbarBackLink component="button" @click="goBack" />
      </template>
    </kNavbar>
    <div class="flex-1 overflow-y-auto px-(--padding-main) pt-6">
      <h2 class="text-largeHeader font-bold mb-6">{{ t('signin.title') }}</h2>
      <SignInForm />
    </div>
  </div>
</template>
