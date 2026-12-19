<script setup lang="ts">
/**
 * EditPostSheet - edits the text of one of the user's own posts.
 *
 * The edit goes to the user's Pod as an ActivityPub Update. The Pod keeps the
 * post's earlier versions in its edit history, so the sheet says so.
 */

import { computed, ref, watch } from 'vue'
import { useI18n } from '@/i18n'
import { useAtBridgeStore, type UnifiedFeedItem } from '@/stores/atBridgeStore'
import { AppSheet, AppTextArea } from '@/design/semantic'

const MAX_NOTE_LENGTH = 500

const props = defineProps<{ item: UnifiedFeedItem; opened: boolean }>()
const emit = defineEmits<{ 'update:opened': [value: boolean] }>()

const { t } = useI18n()
const atBridgeStore = useAtBridgeStore()
const draft = ref('')
const saving = ref(false)
const errorMessage = ref<string | null>(null)

const maxLength = computed(() => (props.item.postType === 'article' ? undefined : MAX_NOTE_LENGTH))
const unchanged = computed(() => draft.value.trim() === props.item.content.trim())
const canSave = computed(() => !saving.value && draft.value.trim().length > 0 && !unchanged.value)

watch(
  () => props.opened,
  opened => {
    if (opened) {
      draft.value = props.item.content
      errorMessage.value = null
    }
  },
  { immediate: true },
)

function close() {
  if (saving.value) return
  emit('update:opened', false)
}

async function save() {
  if (!draft.value.trim()) {
    errorMessage.value = t('editPost.empty')
    return
  }
  if (!canSave.value) return
  saving.value = true
  errorMessage.value = null
  try {
    const ok = await atBridgeStore.editPost(props.item, draft.value)
    if (ok) {
      emit('update:opened', false)
    } else {
      errorMessage.value = t('editPost.failed')
    }
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <AppSheet :opened="opened" @update:opened="value => { if (!value) close() }">
    <form class="px-6 pt-2 pb-4 flex flex-col gap-3" @submit.prevent="save">
      <div>
        <p class="edit-title">{{ t('editPost.title') }}</p>
        <p class="edit-description">{{ t('editPost.description') }}</p>
      </div>
      <AppTextArea
        v-model="draft"
        :disabled="saving"
        :maxlength="maxLength"
        :show-counter="maxLength !== undefined"
        :min-rows="3"
        :max-rows="12"
        auto-resize
        :label="t('editPost.title')"
      />
      <p v-if="errorMessage" class="edit-error" role="alert">{{ errorMessage }}</p>
      <div class="flex justify-end gap-2">
        <button type="button" class="edit-button" :disabled="saving" @click="close">
          {{ t('editPost.cancel') }}
        </button>
        <button type="submit" class="edit-button edit-button-primary" :disabled="!canSave">
          {{ saving ? t('editPost.saving') : t('editPost.save') }}
        </button>
      </div>
    </form>
  </AppSheet>
</template>

<style scoped>
.edit-title {
  font-family: var(--font-family);
  font-size: var(--text-size-h2);
  font-weight: 700;
  color: var(--color-dark, #000);
}

.edit-description {
  font-family: var(--font-family);
  font-size: var(--text-size-footnote);
  color: var(--color-dark-50, #6b7280);
  margin-top: 2px;
}

.edit-error {
  font-size: var(--text-size-footnote);
  font-weight: 500;
  color: #dc2626;
}

.edit-button {
  border-radius: 9999px;
  padding: 8px 18px;
  font-weight: 600;
  background: var(--color-dark-10, #f3f4f6);
  color: var(--color-dark, #000);
}

.edit-button-primary {
  background: var(--color-primary, #5b5bf0);
  color: #fff;
}

.edit-button:disabled {
  opacity: 0.5;
}
</style>
