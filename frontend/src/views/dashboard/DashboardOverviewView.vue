<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
import { useAuthStore } from '@/stores/authStore'

const auth = useAuthStore()

// ── Search ────────────────────────────────────────────────────────────────────
const search = ref('')

// ── Stats (fetched live from sidecar /health, /at/status, /metrics) ───────────
// null = loading/not yet fetched; real values are always written from the API.
const stats = ref({
  totalPods: null as number | null,         // totalAtIdentities from /at/status
  activePods: null as number | null,         // unique authorWebId from /at/feed
  totalAtPosts: null as number | null,       // totalAtPosts from /at/status
  systemHealth: null as 'Good' | 'Degraded' | 'Critical' | null,
  federationStatus: null as 'Connected' | 'Partial' | 'Offline' | null,
})

const isFetchingMetrics = ref(false)

// ── Sparkline helper ──────────────────────────────────────────────────────────
function makePath(points: number[], w = 240, h = 60): string {
  if (points.length < 2) return ''
  const min = Math.min(...points)
  const max = Math.max(...points)
  const range = max - min || 1
  const xs = points.map((_, i) => (i / (points.length - 1)) * w)
  const ys = points.map(v => h - ((v - min) / range) * (h * 0.85) - h * 0.05)
  return xs.map((x, i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${ys[i].toFixed(1)}`).join(' ')
}

function makeArea(points: number[], w = 240, h = 60): string {
  const path = makePath(points, w, h)
  if (!path) return ''
  const lastX = w
  return `${path} L${lastX},${h} L0,${h} Z`
}

// ── Bandwidth data ────────────────────────────────────────────────────────────
const bandwidthPoints = ref([28, 35, 42, 38, 55, 62, 58, 70, 67, 72, 65, 78, 80, 74, 67])
const bandwidthCurrent = computed(() => bandwidthPoints.value[bandwidthPoints.value.length - 1])
const bandwidthAvg = computed(() => Math.round(bandwidthPoints.value.reduce((a, b) => a + b, 0) / bandwidthPoints.value.length))

const bandwidthPods = ref([
  { name: 'Pooooood', pct: 89, status: 'green' },
  { name: 'Pody45',   pct: 20, status: 'green' },
  { name: 'DenPod',   pct: 0,  status: 'orange' },
  { name: '58Pod',    pct: 14, status: 'green' },
  { name: 'PoddyPod', pct: 6,  status: 'green' },
])
const bandwidthAlertEnabled = ref(false)
const bandwidthAlertThreshold = 85

// ── Storage data ──────────────────────────────────────────────────────────────
const storagePoints = ref([30, 38, 42, 50, 55, 60, 58, 65, 70, 68, 75, 80, 85, 88, 93])
const storageUsed = ref('1.12TB')
const storageTotal = ref('1.2TB')

const storagePods = ref([
  { name: 'Pooooood',        size: '29GB',  status: 'green' },
  { name: 'DenPod',          size: '18.3GB', status: 'orange' },
  { name: '58Pod',           size: '9.2GB', status: 'green' },
  { name: 'Server Software', size: '983MB', status: 'green' },
  { name: 'PoddyPod',        size: '598MB', status: 'green' },
])
const storageAlertEnabled = ref(false)
const storageAlertThreshold = '950GB'

// Pod status dot color
function statusColor(s: string) {
  if (s === 'green')  return 'bg-green-400'
  if (s === 'orange') return 'bg-orange-400'
  return 'bg-red-400'
}

// Health badge colors — handles null (loading) gracefully
const healthClass = computed(() => {
  const h = stats.value.systemHealth
  if (!h) return 'text-gray-300'
  if (h === 'Good') return 'text-green-500'
  if (h === 'Degraded') return 'text-yellow-500'
  return 'text-red-500'
})

const fedClass = computed(() => {
  const f = stats.value.federationStatus
  if (!f) return 'text-gray-300'
  if (f === 'Connected') return 'text-green-500'
  if (f === 'Partial') return 'text-yellow-500'
  return 'text-red-500'
})

onMounted(async () => {
  if (!auth.isAdmin) return

  isFetchingMetrics.value = true
  try {
    // 1. Fetch sidecar health status
    const healthRes = await fetch('/at/health').catch(() => fetch('/health')).catch(() => null)
    if (healthRes && healthRes.ok) {
      const healthData = await healthRes.json()
      stats.value.systemHealth = healthData.status === 'ok' ? 'Good' : 'Degraded'
      
      const caps = Array.isArray(healthData.capabilities) ? healthData.capabilities : []
      const ingress = caps.find((c: any) => c.id === 'ap.federation.ingress')?.status === 'enabled'
      const egress = caps.find((c: any) => c.id === 'ap.federation.egress')?.status === 'enabled'
      
      if (ingress && egress) {
        stats.value.federationStatus = 'Connected'
      } else if (ingress || egress) {
        stats.value.federationStatus = 'Partial'
      } else {
        stats.value.federationStatus = 'Offline'
      }
    }

    // 2. Fetch AT status → totalAtIdentities is the real registered pod/identity count
    const statusRes = await fetch('/at/status', {
      headers: { 'Authorization': `Bearer ${auth.token}` }
    }).catch(() => null)

    if (statusRes && statusRes.ok) {
      const statusData = await statusRes.json()
      if (statusData.stats) {
        // Always write — even if 0, that's the real value
        stats.value.totalPods = typeof statusData.stats.totalAtIdentities === 'number'
          ? statusData.stats.totalAtIdentities
          : null
        stats.value.totalAtPosts = typeof statusData.stats.totalAtPosts === 'number'
          ? statusData.stats.totalAtPosts
          : null
      }
    }

    // 3. Fetch feed items → unique authors = currently active pods/users
    const feedRes = await fetch('/at/feed?limit=100&offset=0', {
      headers: { 'Authorization': `Bearer ${auth.token}` }
    }).catch(() => null)

    if (feedRes && feedRes.ok) {
      const feedData = await feedRes.json()
      const items = Array.isArray(feedData.items) ? feedData.items : []
      const uniqueAuthors = new Set(items.map((i: any) => i.authorWebId).filter(Boolean))
      // Always write the real count — even if 0
      stats.value.activePods = uniqueAuthors.size
    }
  } catch (err) {
    console.warn('[DashboardOverview] Failed to fetch server metrics:', err)
  } finally {
    isFetchingMetrics.value = false
  }
})
</script>

<template>
  <div class="flex flex-col h-full">
    <!-- ── Page header ──────────────────────────────────────────────────────── -->
    <header class="flex items-center justify-between border-b border-gray-100 px-6 py-4">
      <div class="flex items-center gap-2">
        <h1 class="text-subHeader font-semibold text-gray-800">Server Overview</h1>
        <span class="text-[10px] font-bold bg-purple-100 text-purple-700 px-2 py-0.5 rounded-full uppercase tracking-wider">
          Staff Admin Access
        </span>
      </div>
      <div class="flex items-center gap-3">
        <!-- Time range -->
        <button class="flex items-center gap-1.5 text-[11px] font-medium text-gray-500 bg-gray-50 rounded-lg px-3 py-1.5 hover:bg-gray-100 transition-colors">
          Last 24h
          <svg class="w-3 h-3 opacity-50" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.07 4.93a10 10 0 010 14.14M4.93 4.93a10 10 0 000 14.14"/></svg>
        </button>
        <!-- Search -->
        <div class="flex w-44 items-center gap-2 rounded-lg border border-gray-100 bg-gray-50 px-3 py-1.5 text-[11px] text-gray-400">
          <svg class="w-3 h-3 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
          <input v-model="search" placeholder="Search" class="bg-transparent outline-none w-full placeholder-gray-300 text-gray-700" />
        </div>
      </div>
    </header>

    <!-- ── Scrollable body ──────────────────────────────────────────────────── -->
    <div class="flex-1 overflow-y-auto px-6 py-5 space-y-5">

      <!-- ── Stat cards row ────────────────────────────────────────────────── -->
      <div class="grid grid-cols-2 md:grid-cols-5 gap-3">

        <!-- Registered Identities (totalAtIdentities from /at/status) -->
        <div class="rounded-2xl border border-gray-100 bg-white px-4 py-3.5 shadow-sm">
          <p class="mb-1 text-caption font-medium text-gray-400">Registered Identities</p>
          <p v-if="isFetchingMetrics" class="h-7 w-12 bg-gray-100 rounded animate-pulse"></p>
          <p v-else class="text-h2 font-bold leading-none text-gray-800">
            {{ stats.totalPods ?? '—' }}
          </p>
          <p class="text-[10px] text-gray-300 mt-0.5">AT Protocol DIDs</p>
        </div>

        <!-- Active in Feed (unique authors from /at/feed) -->
        <div class="rounded-2xl border border-gray-100 bg-white px-4 py-3.5 shadow-sm">
          <p class="mb-1 text-caption font-medium text-gray-400">Active in Feed</p>
          <p v-if="isFetchingMetrics" class="h-7 w-12 bg-gray-100 rounded animate-pulse"></p>
          <p v-else class="text-h2 font-bold leading-none text-gray-800">
            {{ stats.activePods ?? '—' }}
          </p>
          <p class="text-[10px] text-gray-300 mt-0.5">Unique authors (last 100)</p>
        </div>

        <!-- System Health (from /health) -->
        <div class="rounded-2xl border border-gray-100 bg-white px-4 py-3.5 shadow-sm">
          <p class="mb-1 text-caption font-medium text-gray-400">System Health</p>
          <p v-if="isFetchingMetrics" class="h-7 w-16 bg-gray-100 rounded animate-pulse"></p>
          <p v-else class="text-h2 font-bold leading-none" :class="healthClass">
            {{ stats.systemHealth ?? '—' }}
          </p>
          <p class="text-[10px] text-gray-300 mt-0.5">Live from /health</p>
        </div>

        <!-- Federation Status (from /health capabilities) -->
        <div class="rounded-2xl border border-gray-100 bg-white px-4 py-3.5 shadow-sm">
          <p class="mb-1 text-caption font-medium text-gray-400">Federation Status</p>
          <p v-if="isFetchingMetrics" class="h-7 w-20 bg-gray-100 rounded animate-pulse"></p>
          <p v-else class="text-[18px] font-bold leading-none" :class="fedClass">
            {{ stats.federationStatus ?? '—' }}
          </p>
          <p class="text-[10px] text-gray-300 mt-0.5">AP ingress + egress</p>
        </div>

        <!-- Total AT Posts (from /at/status) -->
        <div class="rounded-2xl border border-gray-100 bg-white px-4 py-3.5 shadow-sm col-span-2 md:col-span-1">
          <p class="mb-1 text-caption font-medium text-gray-400">Total AT Posts</p>
          <p v-if="isFetchingMetrics" class="h-7 w-10 bg-gray-100 rounded animate-pulse"></p>
          <p v-else class="text-h2 font-bold leading-none text-indigo-500">
            {{ stats.totalAtPosts ?? '—' }}
          </p>
          <p class="text-[10px] text-gray-300 mt-0.5">Live from /at/status</p>
        </div>

      </div>

      <!-- ── Chart panels row ──────────────────────────────────────────────── -->
      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">

        <!-- Bandwidth panel -->
        <div class="rounded-2xl border border-gray-100 bg-white shadow-sm overflow-hidden">
          <div class="px-4 pt-4 pb-0">
            <div class="flex items-start justify-between mb-1">
              <div>
                <p class="text-[11px] font-medium text-gray-400">Bandwidth</p>
                <p class="text-h2 font-bold text-gray-800 leading-tight">
                  {{ bandwidthCurrent }}%
                  <span class="text-[12px] font-normal text-gray-400 ml-1">Avg: {{ bandwidthAvg }}%</span>
                </p>
              </div>
              <button class="flex items-center gap-1 text-caption text-gray-400 bg-gray-50 rounded-lg px-2 py-1 hover:bg-gray-100 transition-colors">
                Last 24h
                <svg class="w-2.5 h-2.5 opacity-50" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/></svg>
              </button>
            </div>
          </div>

          <!-- Sparkline chart -->
          <div class="relative h-16 px-0">
            <!-- Y-axis labels -->
            <div class="absolute left-4 top-0 bottom-0 flex flex-col justify-between py-1 text-caption2 text-gray-300 pointer-events-none">
              <span>100%</span>
              <span>80%</span>
              <span>50%</span>
            </div>
            <!-- X-axis labels -->
            <div class="absolute bottom-0 left-0 right-0 flex justify-between px-4 text-caption2 text-gray-300 pointer-events-none pb-0.5">
              <span>24h ago</span>
              <span>Last hour</span>
              <span>Now</span>
            </div>
            <svg class="w-full h-full" preserveAspectRatio="none" viewBox="0 0 240 60">
              <defs>
                <linearGradient id="bwGrad" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stop-color="var(--color-accent)" stop-opacity="0.3"/>
                  <stop offset="100%" stop-color="var(--color-accent)" stop-opacity="0"/>
                </linearGradient>
              </defs>
              <path :d="makeArea(bandwidthPoints)" fill="url(#bwGrad)" />
              <path :d="makePath(bandwidthPoints)" fill="none" stroke="var(--color-accent)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
          </div>

          <!-- Pod list -->
          <div class="px-4 pb-1 space-y-1 mt-1">
            <div v-for="pod in bandwidthPods" :key="pod.name" class="flex items-center justify-between">
              <div class="flex items-center gap-1.5">
                <span class="w-2 h-2 rounded-full shrink-0" :class="statusColor(pod.status)"></span>
                <span class="text-[11px] text-gray-600">{{ pod.name }}</span>
              </div>
              <div class="flex items-center gap-1.5">
                <span class="text-[11px] font-semibold text-gray-500">{{ pod.pct }}%</span>
                <!-- Squiggle trend icon -->
                <svg class="w-4 h-3 text-gray-300" viewBox="0 0 16 12" fill="none" stroke="currentColor" stroke-width="1.5">
                  <path d="M1 6 Q4 2 8 6 Q12 10 15 6" stroke-linecap="round"/>
                </svg>
              </div>
            </div>
          </div>

          <!-- Alert row -->
          <div class="mx-4 mb-3 mt-2 flex items-center justify-between rounded-xl bg-gray-50 px-3 py-2">
            <div class="flex items-center gap-2">
              <svg class="w-3.5 h-3.5 text-gray-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/>
                <line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>
              </svg>
              <span class="text-[11px] font-medium text-gray-500">Alert</span>
            </div>
            <div class="flex items-center gap-2">
              <!-- Toggle -->
              <button
                class="w-8 h-4 rounded-full transition-colors relative shrink-0"
                :class="bandwidthAlertEnabled ? 'bg-accent' : 'bg-gray-200'"
                @click="bandwidthAlertEnabled = !bandwidthAlertEnabled"
              >
                <span
                  class="absolute top-0.5 w-3 h-3 rounded-full bg-white shadow transition-all"
                  :class="bandwidthAlertEnabled ? 'left-4.5' : 'left-0.5'"
                ></span>
              </button>
              <span class="text-[11px] font-semibold text-gray-400">{{ bandwidthAlertThreshold }}%</span>
            </div>
          </div>
        </div>

        <!-- Storage panel -->
        <div class="rounded-2xl border border-gray-100 bg-white shadow-sm overflow-hidden">
          <div class="px-4 pt-4 pb-0">
            <div class="flex items-start justify-between mb-1">
              <div>
                <p class="text-[11px] font-medium text-gray-400">Storage</p>
                <p class="text-h2 font-bold text-gray-800 leading-tight">
                  {{ storageUsed }}/{{ storageTotal }}
                </p>
              </div>
              <button class="flex items-center gap-1 text-caption text-gray-400 bg-gray-50 rounded-lg px-2 py-1 hover:bg-gray-100 transition-colors">
                Last month
                <svg class="w-2.5 h-2.5 opacity-50" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/></svg>
              </button>
            </div>
          </div>

          <!-- Sparkline chart -->
          <div class="relative h-16 px-0">
            <div class="absolute left-4 top-0 bottom-0 flex flex-col justify-between py-1 text-caption2 text-gray-300 pointer-events-none">
              <span>100%</span>
              <span>80%</span>
              <span>50%</span>
            </div>
            <div class="absolute bottom-0 left-0 right-0 flex justify-between px-4 text-caption2 text-gray-300 pointer-events-none pb-0.5">
              <span>30d ago</span>
              <span>Yesterday</span>
              <span>Now</span>
            </div>
            <svg class="w-full h-full" preserveAspectRatio="none" viewBox="0 0 240 60">
              <defs>
                <linearGradient id="stGrad" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stop-color="var(--color-accent)" stop-opacity="0.25"/>
                  <stop offset="100%" stop-color="var(--color-accent)" stop-opacity="0"/>
                </linearGradient>
              </defs>
              <path :d="makeArea(storagePoints)" fill="url(#stGrad)" />
              <path :d="makePath(storagePoints)" fill="none" stroke="var(--color-accent)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
          </div>

          <!-- Pod list -->
          <div class="px-4 pb-1 space-y-1 mt-1">
            <div v-for="pod in storagePods" :key="pod.name" class="flex items-center justify-between">
              <div class="flex items-center gap-1.5">
                <span class="w-2 h-2 rounded-full shrink-0" :class="statusColor(pod.status)"></span>
                <span class="text-[11px] text-gray-600">{{ pod.name }}</span>
              </div>
              <div class="flex items-center gap-1.5">
                <span class="text-[11px] font-semibold" style="color: var(--color-accent)">{{ pod.size }}</span>
                <svg class="w-4 h-3 text-gray-300" viewBox="0 0 16 12" fill="none" stroke="currentColor" stroke-width="1.5">
                  <path d="M1 6 Q4 2 8 6 Q12 10 15 6" stroke-linecap="round"/>
                </svg>
              </div>
            </div>
          </div>

          <!-- Alert row -->
          <div class="mx-4 mb-3 mt-2 flex items-center justify-between rounded-xl bg-gray-50 px-3 py-2">
            <div class="flex items-center gap-2">
              <svg class="w-3.5 h-3.5 text-gray-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/>
                <line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>
              </svg>
              <span class="text-[11px] font-medium text-gray-500">Alert</span>
            </div>
            <div class="flex items-center gap-2">
              <button
                class="w-8 h-4 rounded-full transition-colors relative shrink-0"
                :class="storageAlertEnabled ? 'bg-accent' : 'bg-gray-200'"
                @click="storageAlertEnabled = !storageAlertEnabled"
              >
                <span
                  class="absolute top-0.5 w-3 h-3 rounded-full bg-white shadow transition-all"
                  :class="storageAlertEnabled ? 'left-4.5' : 'left-0.5'"
                ></span>
              </button>
              <span class="text-[11px] font-semibold text-gray-400">{{ storageAlertThreshold }}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
