<script setup lang="ts">
import { useAuthStore } from '@/stores/authStore'
import MemoryButton from '@/components/MemoryButton.vue'
import MemoryInput from '@/components/MemoryInput.vue'
import { useI18n } from '@/i18n'
import { computed, ref } from 'vue'

const authStore = useAuthStore()
const { t } = useI18n()

const username = ref('')
const password = ref('')
const isRequesting = ref(false)

const formIsValid = computed(() => {
  return username.value.trim().length > 0 && password.value.length > 0
})

async function submitForm() {
  if (!formIsValid.value) return
  isRequesting.value = true
  await authStore.signin(username.value, password.value)
  isRequesting.value = false
}

const logoutRetryLabel = computed(() => {
  if (authStore.logoutBlockedMode === 'device-reset') {
    return t('logout.action.deviceReset')
  }
  return t('signin.retrySecureLogout')
})
</script>

<template>
  <form @submit.prevent="submitForm" class="flex flex-col gap-4">
    <p class="text-footnote text-dark/70">
      {{ t('signin.description') }}
    </p>
    <p v-if="authStore.authError" class="text-footnote text-danger">
      {{ authStore.authError }}
    </p>

    <template v-if="authStore.logoutBlocked">
      <MemoryButton
        class="w-full bg-accent text-white"
        @click="authStore.retrySecureLogout()"
      >
        {{ logoutRetryLabel }}
      </MemoryButton>
    </template>
    <template v-else>
      <MemoryInput
        v-model="username"
        label="Username"
        placeholder="Enter your username"
      />
      <MemoryInput
        v-model="password"
        type="password"
        label="Password"
        placeholder="Enter your password"
      />
      <MemoryButton
        type="submit"
        :loading="isRequesting"
        :disabled="!formIsValid"
        class="mb-(--padding-large) w-full bg-accent text-white"
      >
        Sign In
      </MemoryButton>
    </template>
  </form>
</template>

