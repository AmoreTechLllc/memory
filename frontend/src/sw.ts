/// <reference lib="webworker" />
/// <reference no-default-lib="true" />

declare const self: ServiceWorkerGlobalScope

// vite-plugin-pwa (injectManifest strategy) replaces this token at build time
// with an array of all hashed build assets for cache-busting.
// IMPORTANT: __WB_MANIFEST must appear exactly once in the compiled output.
declare const __WB_MANIFEST: Array<{ url: string; revision: string | null }>

interface SyncEvent extends ExtendableEvent {
  readonly tag: string
}

import { isStaticRequest } from './staticCache'

const CACHE = 'memory-v4'

// Shown when a page navigation fails because the device is offline.
const OFFLINE_PAGE = '/offline.html'

// Merge build-time injected asset URLs with the required shell entries.
// Deduplicate so '/' and '/index.html' don't appear twice if already in the manifest.
const PRECACHE_URLS = [...new Set(['/', '/index.html', OFFLINE_PAGE, ...__WB_MANIFEST.map(e => e.url)])]

// ---------------------------------------------------------------------------
// Install — precache shell + all hashed build assets
// ---------------------------------------------------------------------------

self.addEventListener('install', event => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then(cache => cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting()),
  )
})

// ---------------------------------------------------------------------------
// Activate — prune stale caches and claim clients immediately
// ---------------------------------------------------------------------------

self.addEventListener('activate', event => {
  event.waitUntil(
    caches
      .keys()
      .then(keys => Promise.all(keys.filter(k => /^memory-v\d+$/.test(k) && k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim()),
  )
})

// ---------------------------------------------------------------------------
// Fetch — network-only for API, stale-while-revalidate for static assets
// ---------------------------------------------------------------------------

const assets = new Set(PRECACHE_URLS.map(path => new URL(path, self.location.href).href))

self.addEventListener('fetch', event => {
  const request = event.request
  if (!isStaticRequest(request, self.location.origin, assets)) {
    // Page navigations still go to the network; only when that fails do we
    // show the precached offline page. Nothing from the response is cached.
    if (request.mode === 'navigate' && request.method === 'GET') {
      event.respondWith(
        fetch(request).catch(async () => (await caches.match(OFFLINE_PAGE)) ?? Response.error()),
      )
    }
    return
  }

  const cache = caches.open(CACHE)
  const cached = cache.then(store => store.match(request)).catch(() => undefined)
  const network = fetch(request)
  // Clone before returning the network response, and keep revalidation alive
  // even when an offline cache hit satisfies the navigation immediately.
  event.waitUntil(network.then(async response => {
    if (!response.ok || response.redirected || response.status === 206 ||
        /no-store|private/i.test(response.headers.get('cache-control') ?? '')) return
    const copy = response.clone()
    await (await cache).put(request, copy)
  }).catch(() => undefined))
  event.respondWith(cached.then(hit => hit ?? network))
})

// ---------------------------------------------------------------------------
// Message — relay TRIGGER_SYNC to all open clients
// ---------------------------------------------------------------------------

self.addEventListener('message', event => {
  if ((event as ExtendableMessageEvent).data?.type === 'TRIGGER_SYNC') {
    self.clients
      .matchAll({ includeUncontrolled: true, type: 'window' })
      .then(clients => clients.forEach(c => c.postMessage({ type: 'SYNC_NOW' })))
  }
})

// ---------------------------------------------------------------------------
// Background Sync — flush pending writes when connectivity resumes
// ---------------------------------------------------------------------------

self.addEventListener('sync', event => {
  const syncEvent = event as SyncEvent
  if (syncEvent.tag === 'flush-pending-writes') {
    syncEvent.waitUntil(
      self.clients
        .matchAll({ includeUncontrolled: true, type: 'window' })
        .then(clients => clients.forEach(c => c.postMessage({ type: 'SYNC_NOW' }))),
    )
  }
})
