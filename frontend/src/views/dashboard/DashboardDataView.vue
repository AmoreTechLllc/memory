<script setup lang="ts">
/**
 * DashboardDataView
 *
 * Your own data, from Memory's API:
 *   GET /me/data/posts       → the posts you wrote in Memory
 *   GET /me/data/at-records  → your ATProto records, read from your own repository on your PDS
 *   GET /me/data/export      → your Pod provider's own export: a zip of your data and files, no private keys
 */
import { computed, onMounted, ref } from 'vue'
import { useAuthStore } from '@/stores/authStore'
import { buildApiHeaders, getApiBaseUrl } from '@/controller/http'

type DataTab = 'posts' | 'at-records'

interface MyPost {
  id: number
  objectUri: string | null
  canonicalUrl: string | null
  postType: 'note' | 'article'
  name: string | null
  summary: string | null
  contentPreview: string
  isPublic: boolean
  hashtags: string[]
  createdAt: string | null
  mediaCount: number
}

interface MyAtRecord {
  uri: string
  cid: string
  collection: string
  rkey: string
  value: unknown
}

interface RecordsPage {
  did: string | null
  pds: string | null
  collections: string[]
  collection: string | null
  items: MyAtRecord[]
  cursor: string | null
}

interface Page<T> { items: T[], nextBefore: number | null }

const auth = useAuthStore()
const tab = ref<DataTab>('posts')

const myPosts = ref<MyPost[]>([])
const postsNext = ref<number | null>(null)
const postsLoading = ref(false)
const postsError = ref('')

const atRecords = ref<MyAtRecord[]>([])
const atCursor = ref<string | null>(null)
const collections = ref<string[]>([])
const atLoading = ref(false)
const atError = ref('')
const atDid = ref<string | null>(null)
const collectionFilter = ref('')
const expandedRecord = ref<string | null>(null)

const exporting = ref(false)
const exportError = ref('')

const search = ref('')

function headers() {
  return buildApiHeaders({ authToken: auth.token || undefined })
}

async function getJson<T>(path: string): Promise<T> {
  const response = await fetch(`${getApiBaseUrl()}${path}`, { headers: headers() })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return await response.json() as T
}

async function loadPosts(more = false) {
  postsLoading.value = true
  postsError.value = ''
  try {
    const before = more && postsNext.value ? `&before=${postsNext.value}` : ''
    const page = await getJson<Page<MyPost>>(`/me/data/posts?limit=50${before}`)
    myPosts.value = more ? [...myPosts.value, ...page.items] : page.items
    postsNext.value = page.nextBefore
  } catch (error) {
    postsError.value = `Your posts could not be loaded (${error instanceof Error ? error.message : String(error)}).`
  } finally {
    postsLoading.value = false
  }
}

async function loadAtRecords(more = false) {
  atLoading.value = true
  atError.value = ''
  try {
    const params = new URLSearchParams({ limit: '50' })
    if (more && atCursor.value) params.set('cursor', atCursor.value)
    if (collectionFilter.value) params.set('collection', collectionFilter.value)
    const page = await getJson<RecordsPage>(`/me/data/at-records?${params}`)
    atDid.value = page.did
    collections.value = page.collections
    if (page.collection) collectionFilter.value = page.collection
    atRecords.value = more ? [...atRecords.value, ...page.items] : page.items
    atCursor.value = page.cursor
  } catch (error) {
    atError.value = `Your ATProto records could not be loaded (${error instanceof Error ? error.message : String(error)}).`
  } finally {
    atLoading.value = false
  }
}

async function exportPod() {
  exporting.value = true
  exportError.value = ''
  try {
    const response = await fetch(`${getApiBaseUrl()}/me/data/export`, { headers: headers() })
    if (!response.ok) {
      exportError.value = response.status === 409
        ? 'Sign in again so Memory can reach your Pod, then try the export again.'
        : `The export did not finish (HTTP ${response.status}).`
      return
    }
    const blob = await response.blob()
    const match = /filename="([^"]+)"/.exec(response.headers.get('content-disposition') ?? '')
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = match?.[1] ?? 'pod-export.zip'
    document.body.appendChild(link)
    link.click()
    link.remove()
    URL.revokeObjectURL(url)
  } catch (error) {
    exportError.value = `The export did not finish (${error instanceof Error ? error.message : String(error)}).`
  } finally {
    exporting.value = false
  }
}

const filteredPosts = computed(() => {
  const term = search.value.trim().toLowerCase()
  if (!term) return myPosts.value
  return myPosts.value.filter(post =>
    post.contentPreview.toLowerCase().includes(term)
    || (post.name ?? '').toLowerCase().includes(term)
    || (post.objectUri ?? '').toLowerCase().includes(term))
})

function formatDate(value: string | null) {
  return value ? new Date(value).toLocaleString() : '—'
}

function recordDate(value: unknown) {
  const createdAt = (value as { createdAt?: unknown } | null)?.createdAt
  return typeof createdAt === 'string' ? formatDate(createdAt) : '—'
}

function recordJson(record: unknown) {
  return JSON.stringify(record, null, 2)
}

function selectCollection(value: string) {
  collectionFilter.value = value
  void loadAtRecords()
}

onMounted(() => {
  void loadPosts()
  void loadAtRecords()
})
</script>

<template>
  <div class="flex flex-col h-full">
    <!-- ── Page header ──────────────────────────────────────────────────────── -->
    <header class="flex flex-wrap items-center justify-between gap-3 border-b border-gray-100 px-6 py-4">
      <h1 class="text-subHeader font-semibold text-gray-800">Data Explorer</h1>
      <div class="flex items-center gap-3">
        <div v-if="tab === 'posts'" class="flex w-44 items-center gap-2 rounded-lg border border-gray-100 bg-gray-50 px-3 py-1.5 text-[11px] text-gray-400">
          <input v-model="search" placeholder="Search your posts" class="bg-transparent outline-none w-full placeholder-gray-300 text-gray-700" />
        </div>
        <button
          class="text-[11px] font-semibold text-white bg-gray-800 rounded-lg px-3 py-1.5 hover:bg-gray-700 transition-colors disabled:opacity-50"
          :disabled="exporting"
          @click="exportPod"
        >
          {{ exporting ? 'Exporting…' : 'Export my Pod' }}
        </button>
      </div>
    </header>

    <div class="flex gap-1 border-b border-gray-100 px-6">
      <button
        v-for="option in [{ id: 'posts', label: 'Posts' }, { id: 'at-records', label: 'ATProto records' }] as const"
        :key="option.id"
        class="px-3 py-2 text-[12px] font-medium border-b-2 transition-colors"
        :class="tab === option.id ? 'border-gray-800 text-gray-800' : 'border-transparent text-gray-400 hover:text-gray-600'"
        @click="tab = option.id"
      >
        {{ option.label }}
      </button>
    </div>

    <div class="flex-1 overflow-y-auto px-6 py-5 space-y-3">
      <p v-if="exportError" class="rounded-xl bg-red-50 px-4 py-3 text-[12px] text-red-600">{{ exportError }}</p>

      <!-- ── Posts ─────────────────────────────────────────────────────────── -->
      <template v-if="tab === 'posts'">
        <p v-if="postsError" class="rounded-xl bg-red-50 px-4 py-3 text-[12px] text-red-600">{{ postsError }}</p>
        <p v-else-if="!postsLoading && filteredPosts.length === 0" class="text-[12px] text-gray-400">No posts yet.</p>
        <div
          v-for="post in filteredPosts"
          :key="post.id"
          class="rounded-2xl border border-gray-100 bg-white px-4 py-3 shadow-sm"
        >
          <div class="flex items-center justify-between gap-2 text-[10px] text-gray-400">
            <span class="font-semibold uppercase">{{ post.postType === 'article' ? 'Article' : 'Note' }} · {{ post.isPublic ? 'Public' : 'Private' }}</span>
            <span>{{ formatDate(post.createdAt) }}</span>
          </div>
          <p v-if="post.name" class="mt-1 text-[13px] font-semibold text-gray-800">{{ post.name }}</p>
          <p class="mt-1 text-[12px] text-gray-600">{{ post.contentPreview }}</p>
          <div class="mt-1.5 flex flex-wrap items-center gap-2 text-[10px] text-gray-400">
            <span v-if="post.mediaCount">{{ post.mediaCount }} media</span>
            <span v-for="tag in post.hashtags" :key="tag">#{{ tag }}</span>
            <a v-if="post.objectUri" :href="post.objectUri" target="_blank" rel="noopener noreferrer" class="truncate max-w-full underline">{{ post.objectUri }}</a>
          </div>
        </div>
        <button
          v-if="postsNext"
          class="text-[11px] font-medium text-gray-500 bg-gray-50 rounded-lg px-3 py-1.5 hover:bg-gray-100 disabled:opacity-50"
          :disabled="postsLoading"
          @click="loadPosts(true)"
        >
          Load more
        </button>
        <p v-if="postsLoading" class="text-[11px] text-gray-400">Loading…</p>
      </template>

      <!-- ── ATProto records ───────────────────────────────────────────────── -->
      <template v-else>
        <p v-if="atError" class="rounded-xl bg-red-50 px-4 py-3 text-[12px] text-red-600">{{ atError }}</p>
        <p v-else-if="!atLoading && !atDid" class="text-[12px] text-gray-400">Your account has no ATProto identity yet.</p>
        <template v-else>
          <div class="flex flex-wrap items-center gap-2 text-[11px]">
            <span class="text-gray-400">{{ atDid }}</span>
            <select
              :value="collectionFilter"
              class="rounded-lg border border-gray-100 bg-gray-50 px-2 py-1 text-gray-600"
              @change="selectCollection(($event.target as HTMLSelectElement).value)"
            >
              <option v-for="collection in collections" :key="collection" :value="collection">{{ collection }}</option>
            </select>
          </div>
          <p v-if="!atLoading && atRecords.length === 0" class="text-[12px] text-gray-400">No records.</p>
          <div
            v-for="record in atRecords"
            :key="record.uri"
            class="rounded-2xl border border-gray-100 bg-white px-4 py-3 shadow-sm"
          >
            <button class="w-full text-left" @click="expandedRecord = expandedRecord === record.uri ? null : record.uri">
              <div class="flex items-center justify-between gap-2 text-[10px] text-gray-400">
                <span class="font-semibold">{{ record.collection }}</span>
                <span>{{ recordDate(record.value) }}</span>
              </div>
              <p class="mt-1 truncate text-[11px] text-gray-600">{{ record.uri }}</p>
            </button>
            <pre v-if="expandedRecord === record.uri" class="mt-2 max-h-64 overflow-auto rounded-lg bg-gray-50 p-2 text-[10px] text-gray-600">{{ recordJson(record.value) }}</pre>
          </div>
          <button
            v-if="atCursor"
            class="text-[11px] font-medium text-gray-500 bg-gray-50 rounded-lg px-3 py-1.5 hover:bg-gray-100 disabled:opacity-50"
            :disabled="atLoading"
            @click="loadAtRecords(true)"
          >
            Load more
          </button>
        </template>
        <p v-if="atLoading" class="text-[11px] text-gray-400">Loading…</p>
      </template>
    </div>
  </div>
</template>
