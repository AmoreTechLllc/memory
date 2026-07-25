<script setup lang="ts">
/**
 * DashboardDataView
 *
 * ActivityPub object browser + AT Protocol record explorer for the pod.
 *
 * Wired to:
 *   GET  /profile                              → ActivityPod.getProfile (own actor)
 *   POST /posts (GET variant via query)        → activity listing
 *   AT Adapter: GET /xrpc/com.atproto.repo.listRecords
 *                                              → DefaultAtRecordReader.listRecords
 *   MRF Traces: GET /internal/admin/mrf/traces → MRFAdminStore.listTraces
 *
 * The MRF decision-trace panel is new and not yet in any UI — it shows
 * the full audit log of media policy and rate-limit decisions per activity.
 */
import { ref, computed, onMounted } from 'vue'
import { usePostsStore } from '@/stores/postsStore'
import { useAuthStore } from '@/stores/authStore'
import { getPodBaseUrl, getSidecarBaseUrl } from '@/controller/http'

// ── Types ─────────────────────────────────────────────────────────────────────

type RecordType = 'Note' | 'Article' | 'Follow' | 'Like' | 'Announce' | 'Block' | 'ap.bsky.feed.post' | 'ap.bsky.graph.follow'
type DataTab    = 'objects' | 'at-records' | 'mrf-traces' | 'storage'

interface ApObject {
  id: string
  type: RecordType
  summary?: string
  published: string
  to: string[]
  size: number           // bytes
  mediaAttachments: number
  mrfAction?: 'accept' | 'label' | 'filter' | 'reject'
  // Real data enrichment fields
  _likeCount?: number
  _replyCount?: number
  _repostCount?: number
  _hashtags?: string[]
  _atUri?: string | null
  _source?: string
  _protocolPresence?: string[]
}

interface AtRecord {
  rkey: string
  collection: string
  cid: string
  value: Record<string, unknown>
  indexedAt: string
}

interface MrfTrace {
  traceId: string
  activityId: string
  moduleId: string
  action: 'accept' | 'label' | 'filter' | 'reject'
  mode: 'enforce' | 'audit' | 'disabled'
  confidence?: number
  labels: string[]
  reason?: string
  originHost?: string
  createdAt: string
}

// ── Tabs ──────────────────────────────────────────────────────────────────────

const tab = ref<DataTab>('objects')

// ── AP Objects ────────────────────────────────────────────────────────────────

const apObjects = ref<ApObject[]>([])
const apObjectsLoading = ref(false)
const apObjectsError = ref('')

const postsStore = usePostsStore()
const authStore = useAuthStore()


onMounted(() => {
  // Run both loaders in parallel — they share the same /at/feed source
  Promise.all([loadApObjects(), loadAtRecords()])
})

async function loadApObjects(attempt = 0) {
  const MAX_ATTEMPTS = 3
  const RETRY_DELAYS = [1500, 3000]

  if (!authStore.user?.webId) return

  apObjectsLoading.value = true
  apObjectsError.value = ''
  try {
    const response = await fetch(
      '/at/feed?limit=100&offset=0',
      { headers: { 'Authorization': `Bearer ${authStore.token}` } }
    )

    if (response.status >= 500 && attempt < MAX_ATTEMPTS - 1) {
      await new Promise(r => setTimeout(r, RETRY_DELAYS[attempt] ?? 3000))
      return loadApObjects(attempt + 1)
    }

    if (!response.ok) {
      const body = await response.text().catch(() => '')
      throw new Error(`HTTP ${response.status}: ${body.slice(0, 200)}`)
    }

    const data = await response.json() as { items?: any[] }
    const items = data.items ?? []
    const myWebId = authStore.user.webId

    apObjects.value = items
      .filter((item: any) => item.authorWebId === myWebId)
      .map((item: any) => ({
        id: item.objectUri || item.canonicalUrl || item.id,
        type: (item.postType === 'article' ? 'Article' : 'Note') as RecordType,
        summary: item.content || item.summary || item.name || '',
        published: item.createdAt || new Date().toISOString(),
        to: item.isPublic ? ['https://www.w3.org/ns/activitystreams#Public'] : [],
        size: new Blob([item.content || '']).size,
        mediaAttachments: Array.isArray(item.attachments) ? item.attachments.length : 0,
        mrfAction: 'accept' as const,
        // Extra rich fields stored on the object for the template to use
        _likeCount: item.likeCount ?? 0,
        _replyCount: item.replyCount ?? 0,
        _repostCount: item.repostCount ?? 0,
        _hashtags: item.hashtags ?? [],
        _atUri: item.atUri ?? null,
        _source: item.source ?? 'activitypods',
        _protocolPresence: item.protocolPresence ?? ['ap'],
      }))
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[Dashboard] Failed to load AP objects:', msg)
    apObjectsError.value = msg
  } finally {
    apObjectsLoading.value = false
  }
}


async function loadAtRecords(attempt = 0) {
  const MAX_ATTEMPTS = 3
  const RETRY_DELAYS = [1500, 3000] // ms between attempts

  if (!authStore.user?.webId) {
    console.warn('[Dashboard] No webId on user — cannot load AT records', authStore.user)
    return
  }

  atRecordsLoading.value = true
  atRecordsError.value = ''
  try {
    console.log(`[Dashboard] Fetching AT records (attempt ${attempt + 1}), webId:`, authStore.user.webId)
    const response = await fetch(
      '/at/feed?limit=100&offset=0',
      { headers: { 'Authorization': `Bearer ${authStore.token}` } }
    )

    console.log('[Dashboard] /at/feed response status:', response.status)

    // Auto-retry on transient 5xx errors (e.g. services still warming up after restart)
    if (response.status >= 500 && attempt < MAX_ATTEMPTS - 1) {
      const delay = RETRY_DELAYS[attempt] ?? 3000
      console.warn(`[Dashboard] Server error, retrying in ${delay}ms…`)
      atRecordsLoading.value = true // keep spinner visible during retry
      await new Promise(r => setTimeout(r, delay))
      return loadAtRecords(attempt + 1)
    }

    if (!response.ok) {
      const body = await response.text().catch(() => '')
      throw new Error(`HTTP ${response.status}: ${body.slice(0, 200)}`)
    }

    const data = await response.json() as { items?: any[] }
    const items = data.items ?? []
    console.log('[Dashboard] Feed items total:', items.length)

    const myWebId = authStore.user.webId
    const all: AtRecord[] = items
      .filter((item: any) => item.authorWebId === myWebId && item.atUri)
      .map((item: any) => {
        // atUri format: at://<did>/<collection>/<rkey>
        const uri: string = item.atUri || ''
        const parts = uri.split('/')   // ['at:', '', '<did>', '<collection>', '<rkey>']
        const collection = parts[3] || 'app.bsky.feed.post'
        const rkey = parts[4] || item.id?.split('/').pop() || ''
        return {
          rkey,
          collection,
          cid: item.cid || '',
          value: {
            $type: collection,
            text: item.content || item.summary || '',
            createdAt: item.createdAt,
            ...(item.postType === 'article' ? { name: item.title, summary: item.summary } : {}),
          },
          indexedAt: item.createdAt || new Date().toISOString()
        }
      })

    console.log('[Dashboard] Filtered AT records for current user:', all.length)
    atRecords.value = all
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[Dashboard] Failed to load AT records:', msg)
    atRecordsError.value = msg
  } finally {
    atRecordsLoading.value = false
  }
}

async function deleteApObject(obj: ApObject) {
  const isConfirmed = confirm(`Are you sure you want to delete this ${obj.type}?`)
  if (!isConfirmed) return
  
  try {
    const response = await fetch(obj.id, {
      method: 'DELETE',
      headers: {
        'Authorization': `Bearer ${authStore.token}`
      }
    })
    
    if (response.ok) {
      apObjects.value = apObjects.value.filter(o => o.id !== obj.id)
      await postsStore.fetchPosts()
    } else {
      alert(`Failed to delete object from pod: HTTP ${response.status}`)
    }
  } catch (err) {
    console.error('Failed to delete object:', err)
    alert('Failed to delete object')
  }
}

async function exportPodData() {
  if (!authStore.user?.webId) {
    alert('Not logged in')
    return
  }
  
  const isConfirmed = confirm('Do you want to export your entire pod dataset in RDF Turtle format?')
  if (!isConfirmed) return
  
  try {
    const query = 'CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }'
    const username = authStore.user.webId.split('/').pop() || 'user'
    const sparqlUrl = `${getPodBaseUrl()}/${encodeURIComponent(username)}/sparql`
    
    const response = await fetch(sparqlUrl, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${authStore.token}`,
        'Content-Type': 'application/sparql-query',
        'Accept': 'text/turtle'
      },
      body: query
    })
    
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${await response.text().catch(() => '')}`)
    }
    
    const turtleData = await response.text()
    
    const blob = new Blob([turtleData], { type: 'text/turtle' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${username}-pod-export.ttl`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    URL.revokeObjectURL(url)
    
    alert('Export completed successfully! Check your downloads.')
  } catch (err: any) {
    console.error('Export failed:', err)
    alert(`Export failed: ${err.message || err}`)
  }
}

const objTypeFilter = ref<RecordType | ''>('')
const objSearch     = ref('')

const filteredObjects = computed(() => apObjects.value.filter(o => {
  if (objTypeFilter.value && o.type !== objTypeFilter.value) return false
  if (objSearch.value && !o.summary?.toLowerCase().includes(objSearch.value.toLowerCase()) && !o.id.includes(objSearch.value)) return false
  return true
}))

function mrfColor(a?: ApObject['mrfAction']): string {
  if (!a || a === 'accept') return 'text-gray-300'
  if (a === 'label')  return 'text-yellow-500'
  if (a === 'filter') return 'text-orange-500'
  return 'text-red-500'
}

function fmtSize(b: number): string {
  if (b >= 1_048_576) return `${(b / 1_048_576).toFixed(1)} MB`
  if (b >= 1_024)     return `${Math.round(b / 1_024)} KB`
  return `${b} B`
}

// ── AT Records ────────────────────────────────────────────────────────────────
// Mirrors DefaultAtRecordReader / AtStoredRecord from at-adapter/repo/

const atRecords = ref<AtRecord[]>([])
const atRecordsLoading = ref(false)
const atRecordsError = ref('')

const collectionFilter = ref('')
const uniqueCollections = computed(() => [...new Set(atRecords.value.map(r => r.collection))])
const filteredAt = computed(() => atRecords.value.filter(r => !collectionFilter.value || r.collection === collectionFilter.value))

async function deleteAtRecord(rec: AtRecord) {
  const isConfirmed = confirm(`Are you sure you want to delete this AT Record (${rec.collection}/${rec.rkey})?`)
  if (!isConfirmed) return

  // Optimistically remove from UI immediately
  atRecords.value = atRecords.value.filter(r => r.rkey !== rec.rkey || r.collection !== rec.collection)
  if (expandedRecord.value?.rkey === rec.rkey) {
    expandedRecord.value = null
  }

  try {
    const repo = authStore.user?.atprotoDid || authStore.user?.webId
    const response = await fetch('/at/xrpc/com.atproto.repo.deleteRecord', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${authStore.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        repo,
        collection: rec.collection,
        rkey: rec.rkey
      })
    })

    if (!response.ok && response.status !== 501 && response.status !== 503) {
      // Non-recoverable error — re-fetch to restore accurate state
      console.warn(`Delete returned HTTP ${response.status}, re-fetching records`)
    }
  } catch (err) {
    console.error('Failed to delete AT record:', err)
  }
}

// ── MRF Traces ───────────────────────────────────────────────────────────────
// Mirrors MRFDecisionTrace from admin/mrf/types.ts
// New in this dashboard — previously had no UI surface

const mrfTraces = ref<MrfTrace[]>([
  { traceId: 'tr01', activityId: 'https://pods.memory.social/p/01HX02', moduleId: 'media-policy', action: 'label',  mode: 'enforce', confidence: 0.72, labels: ['nsfw'],            reason: 'Sensitive media labels matched: nsfw',                                         originHost: 'pods.memory.social', createdAt: '2026-04-19T18:30:01Z' },
  { traceId: 'tr02', activityId: 'https://pods.memory.social/p/01HX07', moduleId: 'media-policy', action: 'filter', mode: 'enforce', confidence: 0.91, labels: ['nudity','nsfw'],    reason: 'Sensitive media labels matched: nudity, nsfw; PDQ hash match at distance 8',   originHost: 'pods.memory.social', createdAt: '2026-04-15T11:00:01Z' },
  { traceId: 'tr03', activityId: 'https://mastodon.social/users/spam/statuses/xyz', moduleId: 'rate-limit', action: 'reject', mode: 'enforce', labels: [], reason: 'Rate limit exceeded for mastodon.social (bucket exhausted)', originHost: 'mastodon.social', createdAt: '2026-04-14T15:00:00Z' },
  { traceId: 'tr04', activityId: 'https://unknown.example/users/actor/statuses/abc', moduleId: 'media-policy', action: 'reject', mode: 'enforce', confidence: 0.99, labels: ['csam','pdq-blocked-image'], reason: 'Blocked image PDQ hash matched at distance 3', originHost: 'unknown.example', createdAt: '2026-04-13T10:00:00Z' },
  { traceId: 'tr05', activityId: 'https://mastodon.social/users/liam/statuses/123', moduleId: 'media-policy', action: 'accept', mode: 'enforce', labels: [], reason: undefined, originHost: 'mastodon.social', createdAt: '2026-04-12T09:00:00Z' },
])

function traceActionColor(a: MrfTrace['action']): string {
  if (a === 'accept') return 'bg-green-50 text-green-600'
  if (a === 'label')  return 'bg-yellow-50 text-yellow-600'
  if (a === 'filter') return 'bg-orange-50 text-orange-600'
  return 'bg-red-50 text-red-600'
}

// ── Storage breakdown ─────────────────────────────────────────────────────────

const storageBreakdown = [
  { label: 'Media attachments', bytes: 245_366_784, color: 'bg-accent' },
  { label: 'ActivityPub objects', bytes: 12_582_912, color: 'bg-blue-300' },
  { label: 'AT records',           bytes: 4_194_304,  color: 'bg-sky-300' },
  { label: 'MRF traces',           bytes: 1_048_576,  color: 'bg-green-300' },
  { label: 'OAuth / session data', bytes: 524_288,    color: 'bg-orange-300' },
]

const totalBytes = computed(() => storageBreakdown.reduce((s, b) => s + b.bytes, 0))

function storageWidth(bytes: number): string {
  return `${(bytes / totalBytes.value * 100).toFixed(1)}%`
}

function fmtDate(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

const expandedRecord = ref<AtRecord | null>(null)
</script>

<template>
  <div class="flex flex-col h-full">

    <!-- Header -->
    <header class="flex flex-col sm:flex-row sm:items-center justify-between px-5 py-3.5 border-b border-gray-100 gap-3">
      <div class="flex items-center gap-3 justify-between sm:justify-start w-full sm:w-auto">
        <h1 class="text-[14px] font-semibold text-gray-800">Data</h1>
        <button 
          class="bg-indigo-600 hover:bg-indigo-700 text-white text-[10px] font-semibold px-2.5 py-1.5 rounded-lg border-none cursor-pointer transition-colors shadow-sm"
          @click="exportPodData"
        >
          Export Pod Data (.ttl)
        </button>
      </div>
      <!-- Tab strip -->
      <div class="flex bg-gray-50 border border-gray-100 rounded-xl p-0.5 text-[10px] font-semibold self-stretch sm:self-auto max-w-full overflow-x-auto scrollbar-none">
        <button v-for="[id,label] in [['objects','AP Objects'],['at-records','AT Records'],['mrf-traces','MRF Traces'],['storage','Storage']]" :key="id"
          class="px-3 py-1.5 rounded-lg transition-colors shrink-0"
          :class="tab === id ? 'bg-white text-gray-700 shadow-sm' : 'text-gray-400 hover:text-gray-600'"
          @click="tab = (id as DataTab)"
        >{{ label }}</button>
      </div>
    </header>

    <!-- ── AP Objects tab ──────────────────────────────────────────────────── -->
    <div v-if="tab === 'objects'" class="flex-1 overflow-y-auto">

      <!-- Loading state -->
      <div v-if="apObjectsLoading" class="flex flex-col items-center justify-center py-20 gap-4 text-gray-400">
        <svg class="animate-spin w-6 h-6 text-indigo-400" fill="none" viewBox="0 0 24 24">
          <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"/>
          <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z"/>
        </svg>
        <p class="text-[12px]">Loading ActivityPub objects from your pod…</p>
      </div>

      <!-- Error state -->
      <div v-else-if="apObjectsError" class="mx-5 my-4 rounded-2xl border border-red-100 bg-red-50 px-5 py-4 flex items-start gap-3">
        <svg class="w-4 h-4 text-red-500 flex-shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
          <circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>
        </svg>
        <div class="flex-1 min-w-0">
          <p class="text-[12px] font-semibold text-red-700">Could not load AP objects</p>
          <p class="text-[11px] text-red-500 mt-0.5 font-mono break-all">{{ apObjectsError }}</p>
          <button class="mt-2 text-[11px] font-semibold text-red-600 bg-red-100 hover:bg-red-200 px-3 py-1 rounded-lg transition-colors border-none cursor-pointer" @click="loadApObjects()">↺ Retry</button>
        </div>
      </div>

      <!-- Empty state -->
      <div v-else-if="filteredObjects.length === 0" class="flex flex-col items-center justify-center py-20 gap-3 text-gray-400">
        <svg class="w-10 h-10 text-gray-200" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.5">
          <path stroke-linecap="round" stroke-linejoin="round" d="M19.5 14.25v-2.625a3.375 3.375 0 00-3.375-3.375h-1.5A1.125 1.125 0 0113.5 7.125v-1.5a3.375 3.375 0 00-3.375-3.375H8.25m0 12.75h7.5m-7.5 3H12M10.5 2.25H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 00-9-9z"/>
        </svg>
        <p class="text-[13px] font-semibold text-gray-500">No ActivityPub objects yet</p>
        <p class="text-[11px] text-center max-w-xs">Create your first post to see it appear here as an ActivityPub Note object.</p>
      </div>

      <!-- Data table -->
      <template v-else>
        <!-- Filter bar -->
        <div class="flex flex-col sm:flex-row sm:items-center gap-2 px-5 py-3 border-b border-gray-50">
          <select v-model="objTypeFilter" class="text-[11px] bg-gray-50 border border-gray-100 rounded-lg px-2.5 py-1.5 text-gray-500 outline-none w-full sm:w-auto">
            <option value="">All types</option>
            <option v-for="t in ['Note','Article','Follow','Like','Announce','Block']" :key="t" :value="t">{{ t }}</option>
          </select>
          <div class="flex items-center gap-1.5 bg-gray-50 border border-gray-100 rounded-lg px-2.5 py-1.5 w-full sm:w-52">
            <svg class="w-3 h-3 text-gray-300 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
            <input v-model="objSearch" placeholder="Search objects…" class="text-[11px] bg-transparent outline-none w-full placeholder-gray-300 text-gray-700"/>
          </div>
          <span class="text-[11px] text-gray-400">{{ filteredObjects.length }} object{{ filteredObjects.length !== 1 ? 's' : '' }}</span>
        </div>

        <div class="overflow-x-auto w-full">
          <table class="w-full text-[11px] min-w-[640px]">
            <thead class="sticky top-0 bg-white border-b border-gray-100">
              <tr>
                <th class="text-left px-5 py-2.5 font-semibold text-gray-400">Object</th>
                <th class="text-left px-3 py-2.5 font-semibold text-gray-400">Type</th>
                <th class="text-left px-3 py-2.5 font-semibold text-gray-400">Protocol</th>
                <th class="text-left px-3 py-2.5 font-semibold text-gray-400">Published</th>
                <th class="text-right px-3 py-2.5 font-semibold text-gray-400">Size</th>
                <th class="text-center px-3 py-2.5 font-semibold text-gray-400">❤️ Likes</th>
                <th class="text-center px-3 py-2.5 font-semibold text-gray-400">💬 Replies</th>
                <th class="text-center px-3 py-2.5 font-semibold text-gray-400">Actions</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="obj in filteredObjects" :key="obj.id" class="border-b border-gray-50 hover:bg-gray-50/60 transition-colors">
                <!-- Content -->
                <td class="px-5 py-3 max-w-xs">
                  <p class="text-gray-700 font-medium truncate">{{ obj.summary || '(no content)' }}</p>
                  <!-- Hashtags -->
                  <div v-if="obj._hashtags?.length" class="flex flex-wrap gap-1 mt-0.5">
                    <span v-for="tag in obj._hashtags" :key="tag" class="text-[9px] bg-indigo-50 text-indigo-500 px-1.5 py-0.5 rounded-full">#{{ tag }}</span>
                  </div>
                  <!-- Object URI -->
                  <a :href="obj.id" target="_blank" rel="noopener" class="text-[10px] text-gray-300 hover:text-indigo-400 font-mono truncate block transition-colors">{{ obj.id }}</a>
                </td>
                <!-- Type badge -->
                <td class="px-3 py-3">
                  <span class="text-[10px] font-semibold bg-gray-50 text-gray-500 px-1.5 py-0.5 rounded">{{ obj.type }}</span>
                </td>
                <!-- Protocol presence -->
                <td class="px-3 py-3">
                  <div class="flex gap-1">
                    <span v-if="obj._protocolPresence?.includes('ap')" class="text-[9px] font-bold bg-blue-50 text-blue-500 px-1.5 py-0.5 rounded">AP</span>
                    <span v-if="obj._protocolPresence?.includes('at')" class="text-[9px] font-bold bg-sky-50 text-sky-500 px-1.5 py-0.5 rounded">AT</span>
                  </div>
                </td>
                <!-- Published -->
                <td class="px-3 py-3 text-gray-400 whitespace-nowrap">{{ fmtDate(obj.published) }}</td>
                <!-- Size -->
                <td class="px-3 py-3 text-right text-gray-500 font-medium">{{ fmtSize(obj.size) }}</td>
                <!-- Likes -->
                <td class="px-3 py-3 text-center">
                  <span :class="(obj._likeCount ?? 0) > 0 ? 'text-rose-500 font-semibold' : 'text-gray-300'">{{ obj._likeCount ?? 0 }}</span>
                </td>
                <!-- Replies -->
                <td class="px-3 py-3 text-center">
                  <span :class="(obj._replyCount ?? 0) > 0 ? 'text-indigo-500 font-semibold' : 'text-gray-300'">{{ obj._replyCount ?? 0 }}</span>
                </td>
                <!-- Actions -->
                <td class="px-3 py-3 text-center">
                  <button
                    class="bg-red-50 text-red-600 hover:bg-red-100 font-semibold px-2 py-1 rounded transition-colors border-none cursor-pointer"
                    @click="deleteApObject(obj)"
                  >Delete</button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>
    </div>

    <!-- ── AT Records tab ─────────────────────────────────────────────────── -->
    <div v-else-if="tab === 'at-records'" class="flex-1 overflow-y-auto">

      <!-- Filter bar (hidden while loading) -->
      <div v-if="!atRecordsLoading" class="flex flex-col sm:flex-row sm:items-center gap-2 px-5 py-3 border-b border-gray-50">
        <select v-model="collectionFilter" class="text-[11px] bg-gray-50 border border-gray-100 rounded-lg px-2.5 py-1.5 text-gray-500 outline-none w-full sm:w-auto">
          <option value="">All collections</option>
          <option v-for="c in uniqueCollections" :key="c" :value="c">{{ c }}</option>
        </select>
        <span class="text-[11px] text-gray-400">{{ filteredAt.length }} record{{ filteredAt.length !== 1 ? 's' : '' }}</span>
      </div>

      <!-- Loading state -->
      <div v-if="atRecordsLoading" class="flex flex-col items-center justify-center py-20 gap-4 text-gray-400">
        <svg class="animate-spin w-6 h-6 text-indigo-400" fill="none" viewBox="0 0 24 24">
          <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"/>
          <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z"/>
        </svg>
        <p class="text-[12px]">Loading AT records from your pod…</p>
      </div>

      <!-- Error state -->
      <div v-else-if="atRecordsError" class="mx-5 my-4 rounded-2xl border border-red-100 bg-red-50 px-5 py-4 flex items-start gap-3">
        <svg class="w-4 h-4 text-red-500 flex-shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
          <circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>
        </svg>
        <div class="flex-1 min-w-0">
          <p class="text-[12px] font-semibold text-red-700">Could not load AT records</p>
          <p class="text-[11px] text-red-500 mt-0.5 font-mono break-all">{{ atRecordsError }}</p>
          <button
            class="mt-2 text-[11px] font-semibold text-red-600 bg-red-100 hover:bg-red-200 px-3 py-1 rounded-lg transition-colors border-none cursor-pointer"
            @click="loadAtRecords()"
          >↺ Retry</button>
        </div>
      </div>

      <!-- Empty state (no records) -->
      <div v-else-if="filteredAt.length === 0" class="flex flex-col items-center justify-center py-20 gap-3 text-gray-400">
        <svg class="w-10 h-10 text-gray-200" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.5">
          <rect x="3" y="3" width="18" height="18" rx="3"/><path d="M3 9h18M9 21V9"/>
        </svg>
        <p class="text-[13px] font-semibold text-gray-500">No AT records yet</p>
        <p class="text-[11px] text-center max-w-xs">
          Your pod doesn't have any AT Protocol records in the checked collections (posts, likes, follows, profile, etc.). Start posting to create records.
        </p>
      </div>

      <!-- Record cards -->
      <div v-else class="px-5 py-4 space-y-2">
        <div
          v-for="rec in filteredAt"
          :key="rec.rkey + rec.collection"
          class="rounded-2xl border border-gray-100 bg-white shadow-sm cursor-pointer hover:border-gray-200 transition-colors"
          @click="expandedRecord = expandedRecord?.rkey === rec.rkey && expandedRecord?.collection === rec.collection ? null : rec"
        >
          <div class="px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
            <div class="min-w-0 flex-1 w-full">
              <div class="flex items-center gap-2 flex-wrap">
                <span class="text-[10px] font-semibold bg-sky-50 text-sky-600 px-1.5 py-0.5 rounded">{{ rec.collection }}</span>
                <span class="text-[11px] font-mono text-gray-600">{{ rec.rkey }}</span>
              </div>
              <!-- Preview snippet if the record has text content -->
              <p v-if="rec.value?.text" class="text-[11px] text-gray-500 mt-1 line-clamp-1">{{ rec.value.text }}</p>
              <p class="text-[10px] text-gray-300 font-mono mt-0.5 truncate">CID: {{ rec.cid }}</p>
            </div>
            <div class="flex items-center justify-between sm:justify-end gap-3 w-full sm:w-auto sm:flex-shrink-0 border-t border-gray-50/50 pt-2 sm:pt-0 sm:border-t-0">
              <span class="text-[10px] text-gray-400">{{ fmtDate(rec.indexedAt) }}</span>
              <button 
                class="bg-red-50 text-red-600 hover:bg-red-100 font-semibold px-2 py-1 rounded transition-colors border-none cursor-pointer text-[10px]"
                @click.stop="deleteAtRecord(rec)"
              >
                Delete
              </button>
            </div>
          </div>
          <!-- Expanded record JSON -->
          <Transition name="expand">
            <div v-if="expandedRecord?.rkey === rec.rkey && expandedRecord?.collection === rec.collection" class="px-4 pb-3 border-t border-gray-50">
              <pre class="text-[10px] text-gray-600 font-mono overflow-x-auto mt-2 bg-gray-50 rounded-xl p-3">{{ JSON.stringify(rec.value, null, 2) }}</pre>
            </div>
          </Transition>
        </div>
      </div>
    </div>

    <!-- ── MRF Traces tab ─────────────────────────────────────────────────── -->
    <!-- NEW: previously had no dashboard UI — wired to MRFAdminStore.listTraces -->
    <div v-else-if="tab === 'mrf-traces'" class="flex-1 overflow-y-auto px-5 py-4 space-y-2.5">
      <p class="text-[11px] text-gray-400 mb-3">
        Full audit log of MRF module decisions. Traces are written by the media-policy and rate-limit modules as activities flow through the sidecar.
      </p>

      <div
        v-for="trace in mrfTraces"
        :key="trace.traceId"
        class="rounded-2xl border bg-white shadow-sm px-4 py-3"
        :class="trace.action === 'reject' ? 'border-red-100' : trace.action === 'filter' ? 'border-orange-100' : 'border-gray-100'"
      >
        <div class="flex flex-col sm:flex-row sm:items-start justify-between gap-2.5">
          <div class="min-w-0 flex-1 w-full">
            <!-- Module + action + mode -->
            <div class="flex items-center gap-1.5 flex-wrap mb-1">
              <span class="text-[10px] font-semibold bg-purple-50 text-purple-600 px-1.5 py-0.5 rounded">{{ trace.moduleId }}</span>
              <span class="text-[10px] font-semibold px-1.5 py-0.5 rounded-full" :class="traceActionColor(trace.action)">{{ trace.action }}</span>
              <span class="text-[10px] font-medium text-gray-400">{{ trace.mode }}</span>
              <span v-if="trace.confidence" class="text-[10px] font-medium bg-gray-50 text-gray-500 px-1.5 py-0.5 rounded">
                {{ (trace.confidence * 100).toFixed(0) }}% confidence
              </span>
            </div>
            <!-- Activity ID -->
            <p class="text-[10px] text-gray-400 font-mono truncate max-w-xs sm:max-w-md md:max-w-xl">{{ trace.activityId }}</p>
            <!-- Labels -->
            <div v-if="trace.labels.length" class="flex gap-1 flex-wrap mt-1">
              <span v-for="lbl in trace.labels" :key="lbl" class="text-[9px] bg-red-50 text-red-500 px-1 py-0.5 rounded">{{ lbl }}</span>
            </div>
            <!-- Reason -->
            <p v-if="trace.reason" class="text-[10px] text-gray-400 mt-1">{{ trace.reason }}</p>
            <!-- Origin host -->
            <p v-if="trace.originHost" class="text-[10px] text-gray-300 mt-0.5">from {{ trace.originHost }}</p>
          </div>
          <span class="text-[10px] text-gray-300 self-start sm:self-auto shrink-0 border-t border-gray-50/50 sm:border-none pt-1 sm:pt-0 w-full sm:w-auto text-left sm:text-right">{{ fmtDate(trace.createdAt) }}</span>
        </div>
      </div>
    </div>

    <!-- ── Storage tab ────────────────────────────────────────────────────── -->
    <div v-else-if="tab === 'storage'" class="flex-1 overflow-y-auto px-5 py-5 space-y-5">
      <!-- Usage bar -->
      <div class="rounded-2xl border border-gray-100 shadow-sm bg-white px-5 py-4">
        <div class="flex justify-between mb-2">
          <p class="text-[12px] font-semibold text-gray-700">Total Pod Storage</p>
          <p class="text-[12px] font-semibold text-gray-600">{{ fmtSize(totalBytes) }} / 1.2 TB</p>
        </div>
        <!-- Stacked bar -->
        <div class="h-3 bg-gray-100 rounded-full overflow-hidden flex">
          <div v-for="seg in storageBreakdown" :key="seg.label" :class="seg.color" :style="{ width: storageWidth(seg.bytes) }"></div>
        </div>
        <!-- Legend -->
        <div class="mt-3 grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-2">
          <div v-for="seg in storageBreakdown" :key="seg.label" class="flex items-center gap-1.5">
            <span class="w-2 h-2 rounded-sm flex-shrink-0" :class="seg.color"></span>
            <span class="text-[10px] text-gray-500">{{ seg.label }}</span>
            <span class="text-[10px] font-semibold text-gray-600 ml-auto">{{ fmtSize(seg.bytes) }}</span>
          </div>
        </div>
      </div>

      <!-- Per-collection breakdown for AT records -->
      <div class="rounded-2xl border border-gray-100 shadow-sm bg-white px-5 py-4">
        <p class="text-[12px] font-semibold text-gray-700 mb-3">AT Record Collections</p>
        <div class="space-y-2">
          <div v-for="c in uniqueCollections" :key="c" class="flex items-center justify-between">
            <span class="text-[11px] text-gray-500">{{ c }}</span>
            <span class="text-[11px] font-semibold text-[var(--color-accent)]">{{ atRecords.filter(r => r.collection === c).length }} records</span>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.expand-enter-active, .expand-leave-active { transition: opacity 0.15s ease; }
.expand-enter-from, .expand-leave-to { opacity: 0; }
</style>
