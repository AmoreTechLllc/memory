<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from '@/i18n'
import { usePostsStore } from '@/stores/postsStore'
import { useAtBridgeStore } from '@/stores/atBridgeStore'
import { useAuthStore } from '@/stores/authStore'
import GifPicker from './GifPicker.vue'
import PostLinkPreview from './PostLinkPreview.vue'
import PostAdvancedSettings from './PostAdvancedSettings.vue'
import { getEmbedUrl, type KlipyGif } from '@/composables/useKlipy'
import { extractFirstHttpUrl, fetchLinkPreview } from '@/composables/useLinkPreview'
import type { LinkPreviewData } from './PostLinkPreview.vue'
import type { CreatePoll, MediaAttachmentInput } from '@/types'
import { parseHashtagInput } from '@/utils/hashtags'

const postsStore = usePostsStore()
const atBridgeStore = useAtBridgeStore()
const authStore = useAuthStore()
const { t } = useI18n()

const NOTE_CHAR_LIMIT = 500
const ARTICLE_CHAR_LIMIT = 10_000
const ARTICLE_TITLE_LIMIT = 160
const ARTICLE_SUMMARY_LIMIT = 500

const postType = ref<'note' | 'article'>('note')
const content = ref('')
const articleTitle = ref('')
const articleSummary = ref('')
const showPoll = ref(false)
/** FEP-9967: list of poll option labels entered by the user */
const pollOptions = ref<string[]>(['', ''])
/** FEP-9967: 'oneOf' = single choice, 'anyOf' = multiple choice */
const pollMode = ref<'oneOf' | 'anyOf'>('oneOf')
/** FEP-9967: optional end time (ISO string or empty) */
const pollEndTime = ref('')
const showFormatting = ref(false)
const showGifPicker = ref(false)
const selectedGif = ref<KlipyGif | null>(null)
const selectedMediaAttachments = ref<MediaAttachmentInput[]>([])
const mediaInput = ref<HTMLInputElement | null>(null)
const isUploadingMedia = ref(false)
const mediaUploadError = ref('')
const outOfBandHashtags = ref('')
const composerLinkPreview = ref<LinkPreviewData | null>(null)
const previewRequestId = ref(0)

const currentCharLimit = computed(() => (postType.value === 'article' ? ARTICLE_CHAR_LIMIT : NOTE_CHAR_LIMIT))
const charCount = computed(() => content.value.length)
const isOverLimit = computed(() => charCount.value > currentCharLimit.value)
const isArticleTitleOverLimit = computed(() => articleTitle.value.length > ARTICLE_TITLE_LIMIT)
const isArticleSummaryOverLimit = computed(() => articleSummary.value.length > ARTICLE_SUMMARY_LIMIT)
const isArticleMetaValid = computed(() => !isArticleTitleOverLimit.value && !isArticleSummaryOverLimit.value)

/** Validate poll: need at least 2 non-empty unique option names */
const isPollValid = computed(() => {
  if (!showPoll.value) return true
  const names = pollOptions.value.map(o => o.trim()).filter(Boolean)
  return names.length >= 2 && new Set(names).size === names.length
})

const canPost = computed(
  () =>
    (content.value.trim().length > 0 ||
      selectedMediaAttachments.value.length > 0 ||
      (postType.value === 'note' && selectedGif.value !== null)) &&
    selectedMediaAttachments.value.every(attachment => !attachment.state || attachment.state === 'uploaded' || attachment.state === 'ready') &&
    !isOverLimit.value &&
    !isUploadingMedia.value &&
    isPollValid.value &&
    isArticleMetaValid.value
)

function onGifSelect(gif: KlipyGif) {
  selectedGif.value = gif
  showGifPicker.value = false
}

function openMediaPicker() {
  mediaUploadError.value = ''
  mediaInput.value?.click()
}

async function onMediaInputChange(event: Event) {
  const input = event.target as HTMLInputElement | null
  const files = Array.from(input?.files || [])
  if (!files.length) return

  isUploadingMedia.value = true
  mediaUploadError.value = ''
  try {
    for (const file of files) {
      if (selectedMediaAttachments.value.length >= 8) break
      const previewUrl = URL.createObjectURL(file)
      const uploaded = await postsStore.uploadMedia(file)
      if (!uploaded) {
        URL.revokeObjectURL(previewUrl)
        mediaUploadError.value = t('composer.media.uploadFailed')
        continue
      }
      if (!selectedMediaAttachments.value.some(attachment => attachment.url === uploaded.url)) {
        selectedMediaAttachments.value.push({ ...uploaded, previewUrl })
      } else {
        URL.revokeObjectURL(previewUrl)
      }
    }
  } finally {
    isUploadingMedia.value = false
    if (input) input.value = ''
  }
}

async function removeMediaAttachment(index: number) {
  const [removed] = selectedMediaAttachments.value.splice(index, 1)
  if (removed?.id) await postsStore.deleteMediaUpload(removed.id)
  if (removed?.previewUrl) URL.revokeObjectURL(removed.previewUrl)
}

function clearMediaAttachments() {
  for (const attachment of selectedMediaAttachments.value) {
    if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl)
  }
  selectedMediaAttachments.value = []
}

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/)
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase()
  return name.slice(0, 2).toUpperCase()
}

const displayName = computed(() => authStore.user?.name ?? t('composer.displayNameFallback'))
const characterCountLabel = computed(() =>
  t('composer.characterCount', { count: charCount.value, limit: currentCharLimit.value })
)
const articleTitleCountLabel = computed(() =>
  t('composer.article.titleCount', { count: articleTitle.value.length, limit: ARTICLE_TITLE_LIMIT })
)
const articleSummaryCountLabel = computed(() =>
  t('composer.article.summaryCount', { count: articleSummary.value.length, limit: ARTICLE_SUMMARY_LIMIT })
)
const composerPlaceholder = computed(() =>
  postType.value === 'article' ? t('composer.article.bodyPlaceholder') : t('composer.placeholder')
)
const extraHashtagsPlaceholder = computed(() => t('composer.hashtags.placeholder'))
const pollEndTimePlaceholder = computed(() => t('composer.poll.endTimePlaceholder'))

function pollOptionPlaceholder(index: number): string {
  return t('composer.poll.optionPlaceholder', { index })
}

const extractedComposerUrl = computed(() => extractFirstHttpUrl(content.value))

watch(
  extractedComposerUrl,
  async nextUrl => {
    if (!nextUrl) {
      composerLinkPreview.value = null
      return
    }

    const requestId = ++previewRequestId.value
    const preview = await fetchLinkPreview(nextUrl, authStore.token)
    if (requestId !== previewRequestId.value) return
    composerLinkPreview.value = preview
  },
  { immediate: true }
)

function applyFormat(type: 'bold' | 'italic' | 'underline') {
  const textarea = document.getElementById('composer-textarea') as HTMLTextAreaElement | null
  if (!textarea) return
  const start = textarea.selectionStart
  const end = textarea.selectionEnd
  const selected = content.value.slice(start, end)
  if (!selected) return
  const markers: Record<string, string> = { bold: '**', italic: '_', underline: '__' }
  const m = markers[type]
  content.value = content.value.slice(0, start) + m + selected + m + content.value.slice(end)
}

function togglePoll() {
  if (postType.value === 'article') return
  showPoll.value = !showPoll.value
  if (!showPoll.value) {
    pollOptions.value = ['', '']
    pollMode.value = 'oneOf'
    pollEndTime.value = ''
  }
}

function setPostType(nextType: 'note' | 'article') {
  postType.value = nextType
  if (nextType === 'article') {
    showPoll.value = false
    pollOptions.value = ['', '']
    pollMode.value = 'oneOf'
    pollEndTime.value = ''
    showGifPicker.value = false
    selectedGif.value = null
  }
}

function addPollOption() {
  if (pollOptions.value.length < 8) {
    pollOptions.value.push('')
  }
}

function removePollOption(index: number) {
  if (pollOptions.value.length > 2) {
    pollOptions.value.splice(index, 1)
  }
}

async function createPost() {
  if (!canPost.value) return
  let finalContent = content.value
  if (postType.value === 'note' && selectedGif.value) {
    const gifUrl = getEmbedUrl(selectedGif.value)
    finalContent = finalContent.trim() ? `${finalContent.trim()}\n${gifUrl}` : gifUrl
  }

  let poll: CreatePoll | null = null
  if (showPoll.value && isPollValid.value) {
    poll = {
      mode: pollMode.value,
      options: pollOptions.value.map(o => o.trim()).filter(Boolean).map(name => ({ name })),
      endTime: pollEndTime.value ? new Date(pollEndTime.value).toISOString() : null,
    }
  }

  const activeTarget = (atBridgeStore.feedSource === 'activitypods' || atBridgeStore.feedSource === 'atproto')
    ? atBridgeStore.feedSource
    : 'all'

  const created = await postsStore.createPost({
    content: content.value,
    hashtags: parseHashtagInput(outOfBandHashtags.value),
    poll,
    attachments: selectedMediaAttachments.value.map(({ previewUrl: _previewUrl, ...attachment }) => attachment),
    postType: postType.value,
    targetProtocol: activeTarget,
    name: postType.value === 'article' ? articleTitle.value.trim() || null : null,
    summary: postType.value === 'article' ? articleSummary.value.trim() || null : null
  })
  if (!created) return

  // Optimistically prepend the new post so it appears immediately in the feed
  // without waiting for the OpenSearch/Kafka indexing pipeline to catch up.
  const userWebId = authStore.user?.webId ?? ''
  const userName = authStore.user?.name ?? userWebId.split('/').pop() ?? 'You'
  const isAtProtoOnly = activeTarget === 'atproto'
  const itemSource = isAtProtoOnly ? 'atproto' : 'activitypods'
  const atUri = (activeTarget === 'atproto' || activeTarget === 'all')
    ? `at://did:plc:${userName}/app.bsky.feed.post/${created.id}`
    : null

  atBridgeStore.prependToFeed({
    id: created.id,
    content: created.content,
    postType: (created.postType ?? 'note') as 'note' | 'article',
    title: (created as any).name ?? null,
    summary: (created as any).summary ?? null,
    canonicalUrl: (created as any).canonicalUrl ?? (created as any).objectUri ?? null,
    createdAt: (created as any).createdAt ?? new Date().toISOString(),
    isPublic: true,
    authorId: (created as any).authorId ?? null,
    authorName: userName,
    authorWebId: userWebId,
    authorProviderEndpoint: (() => {
      try {
        return userWebId ? new URL(userWebId).origin : '';
      } catch {
        return '';
      }
    })(),
    authorAvatar: null,
    source: itemSource,
    atUri: atUri,
    objectUri: (created as any).objectUri ?? null,
    type: 'post',
  })

  content.value = ''
  articleTitle.value = ''
  articleSummary.value = ''
  postType.value = 'note'
  pollOptions.value = ['', '']
  pollMode.value = 'oneOf'
  pollEndTime.value = ''
  selectedGif.value = null
  clearMediaAttachments()
  mediaUploadError.value = ''
  outOfBandHashtags.value = ''
  composerLinkPreview.value = null
  showPoll.value = false
  showFormatting.value = false
  showGifPicker.value = false
}
</script>

<template>
  <div class="flex flex-col gap-2 w-full min-w-0">
    <form @submit.prevent="createPost" class="flex items-center gap-3 w-full min-w-0">
      <!-- Input box -->
      <div class="flex-1 min-w-0 bg-white rounded-[20px] px-5 py-3.5 shadow-sm">
        <input
          v-model="content"
          type="text"
          class="w-full bg-transparent border-none outline-none text-[#4a4a4a] text-sm placeholder-[#9c9c9c]"
          placeholder="Whats on your mind?"
        />
      </div>

    <!-- Submit button (Paper airplane) -->
    <button
      type="submit"
      :disabled="!canPost"
      class="flex items-center justify-center w-14 h-14 rounded-[20px] text-white transition-all active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed shrink-0"
      style="background: var(--color-accent)"
      aria-label="Post"
    >
      <svg class="w-5 h-5 text-white" viewBox="0 0 512 512" fill="currentColor">
        <path d="M473 39.05a24 24 0 0 0-25.5-5.46L47.47 185h-.08a24 24 0 0 0 1 45.16l.41.13 137.3 58.63a16 16 0 0 0 15.54-3.59L422 80a7.07 7.07 0 0 1 10 10L226.66 310.26a16 16 0 0 0-3.59 15.54l58.65 137.38c.06.2.12.38.19.57 3.2 9.27 11.3 15.81 21.09 16.25h1a24.63 24.63 0 0 0 23-15.46L478.39 64.62A24 24 0 0 0 473 39.05"/>
      </svg>
    </button>
  </form>
</div>
</template>
