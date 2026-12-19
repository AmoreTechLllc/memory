<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useAuthStore } from '@/stores/authStore'
import { buildApiHeaders, getApiBaseUrl } from '@/controller/http'

type Federation = 'connected' | 'partial' | 'offline' | 'unknown'

// Server-wide figures from GET /admin/overview (admins only; the API checks the role).
interface AdminOverview {
  generatedAt: string
  accounts: { total: number, withAtprotoDid: number, activeLast30Days: number }
  posts: { local: number }
  activitypub: { actors: number, posts: number }
  atproto: { identities: number, posts: number, records: number }
  sidecar: {
    reachable: boolean
    status: 'ok' | 'degraded' | 'unreachable' | 'not_configured'
    federation: { activitypub: Federation, atproto: Federation }
  }
}

const auth = useAuthStore()
const overview = ref<AdminOverview | null>(null)
const loading = ref(false)
const loadError = ref('')

const HEALTH_LABEL: Record<AdminOverview['sidecar']['status'], string> = {
  ok: 'Good', degraded: 'Degraded', unreachable: 'Unreachable', not_configured: 'Not set up',
}
const FEDERATION_LABEL: Record<Federation, string> = {
  connected: 'Connected', partial: 'Partial', offline: 'Offline', unknown: 'Unknown',
}

const health = computed(() => overview.value ? HEALTH_LABEL[overview.value.sidecar.status] : null)

const healthClass = computed(() => {
  const status = overview.value?.sidecar.status
  if (!status) return 'text-gray-300'
  if (status === 'ok') return 'text-green-500'
  if (status === 'degraded') return 'text-yellow-500'
  return 'text-red-500'
})

function federationClass(value: Federation | undefined) {
  if (!value || value === 'unknown') return 'text-gray-300'
  if (value === 'connected') return 'text-green-500'
  if (value === 'partial') return 'text-yellow-500'
  return 'text-red-500'
}

// Both protocols are shown the same way, side by side.
const protocols = computed(() => [
  { id: 'activitypub', label: 'ActivityPub federation', note: 'Incoming and outgoing delivery', value: overview.value?.sidecar.federation.activitypub },
  { id: 'atproto', label: 'ATProto federation', note: 'XRPC server and repositories', value: overview.value?.sidecar.federation.atproto },
] as const)

const generatedAt = computed(() => overview.value
  ? new Date(overview.value.generatedAt).toLocaleString()
  : '')

const cards = computed(() => {
  const o = overview.value
  return [
    { label: 'Accounts', value: o?.accounts.total, note: 'Signed up to Memory' },
    { label: 'Active accounts', value: o?.accounts.activeLast30Days, note: 'Posted in the last 30 days' },
    { label: 'DIDs picked up', value: o?.accounts.withAtprotoDid, note: 'Accounts whose ATProto DID Memory has from the Pod' },
    { label: 'Posts', value: o?.posts.local, note: 'Written in Memory, published on both protocols', about: true },
    { label: 'ActivityPub actors', value: o?.activitypub.actors, note: 'Actors Memory holds', about: true },
    { label: 'ActivityPub posts', value: o?.activitypub.posts, note: 'Posts Memory holds from other servers', about: true },
    { label: 'ATProto identities', value: o?.atproto.identities, note: 'DIDs Memory holds', about: true },
    { label: 'ATProto posts', value: o?.atproto.posts, note: 'Posts Memory holds from the network', about: true },
    { label: 'ATProto records', value: o?.atproto.records, note: 'Likes, reposts and other records Memory holds', about: true },
  ]
})

async function load() {
  if (!auth.isAdmin) return
  loading.value = true
  loadError.value = ''
  try {
    const response = await fetch(`${getApiBaseUrl()}/admin/overview`, {
      headers: buildApiHeaders({ authToken: auth.token || undefined }),
    })
    if (!response.ok) {
      loadError.value = response.status === 403
        ? 'Your account no longer has admin access.'
        : `The overview could not be loaded (HTTP ${response.status}).`
      return
    }
    overview.value = await response.json() as AdminOverview
  } catch (error) {
    console.warn('[DashboardOverview] Failed to load the overview:', error)
    loadError.value = 'The overview could not be loaded.'
  } finally {
    loading.value = false
  }
}

onMounted(load)
</script>

<template>
  <div class="flex flex-col h-full">
    <!-- ── Page header ──────────────────────────────────────────────────────── -->
    <header class="flex items-center justify-between border-b border-gray-100 px-6 py-4">
      <div class="flex items-center gap-2">
        <h1 class="text-subHeader font-semibold text-gray-800">Server Overview</h1>
        <span class="text-[10px] font-bold bg-purple-100 text-purple-700 px-2 py-0.5 rounded-full uppercase tracking-wider">
          Admin
        </span>
      </div>
      <div class="flex items-center gap-3">
        <span v-if="generatedAt" class="text-[11px] text-gray-400">As of {{ generatedAt }}</span>
        <button
          class="text-[11px] font-medium text-gray-500 bg-gray-50 rounded-lg px-3 py-1.5 hover:bg-gray-100 transition-colors disabled:opacity-50"
          :disabled="loading"
          @click="load"
        >
          Refresh
        </button>
      </div>
    </header>

    <!-- ── Scrollable body ──────────────────────────────────────────────────── -->
    <div class="flex-1 overflow-y-auto px-6 py-5 space-y-5">
      <p v-if="loadError" class="rounded-xl bg-red-50 px-4 py-3 text-[12px] text-red-600">{{ loadError }}</p>

      <!-- ── Sidecar health ─────────────────────────────────────────────────── -->
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div class="rounded-2xl border border-gray-100 bg-white px-4 py-3.5 shadow-sm">
          <p class="mb-1 text-caption font-medium text-gray-400">Federation sidecar</p>
          <p v-if="loading && !overview" class="h-7 w-16 bg-gray-100 rounded animate-pulse"></p>
          <p v-else class="text-h2 font-bold leading-none" :class="healthClass">{{ health ?? '—' }}</p>
          <p class="text-[10px] text-gray-300 mt-0.5">The sidecar's /health, read by the API</p>
        </div>
        <div v-for="protocol in protocols" :key="protocol.id" class="rounded-2xl border border-gray-100 bg-white px-4 py-3.5 shadow-sm">
          <p class="mb-1 text-caption font-medium text-gray-400">{{ protocol.label }}</p>
          <p v-if="loading && !overview" class="h-7 w-20 bg-gray-100 rounded animate-pulse"></p>
          <p v-else class="text-[18px] font-bold leading-none" :class="federationClass(protocol.value)">{{ protocol.value ? FEDERATION_LABEL[protocol.value] : '—' }}</p>
          <p class="text-[10px] text-gray-300 mt-0.5">{{ protocol.note }}</p>
        </div>
      </div>

      <!-- ── Figures ───────────────────────────────────────────────────────── -->
      <div class="grid grid-cols-2 md:grid-cols-4 gap-3">
        <div
          v-for="card in cards"
          :key="card.label"
          class="rounded-2xl border border-gray-100 bg-white px-4 py-3.5 shadow-sm"
        >
          <p class="mb-1 text-caption font-medium text-gray-400">{{ card.label }}</p>
          <p v-if="loading && !overview" class="h-7 w-12 bg-gray-100 rounded animate-pulse"></p>
          <p v-else class="text-h2 font-bold leading-none text-gray-800">{{ card.value === undefined ? '—' : `${'about' in card && card.about ? '≈ ' : ''}${card.value.toLocaleString()}` }}</p>
          <p class="text-[10px] text-gray-300 mt-0.5">{{ card.note }}{{ 'about' in card && card.about ? ' (Postgres estimate)' : '' }}</p>
        </div>
      </div>
    </div>
  </div>
</template>
