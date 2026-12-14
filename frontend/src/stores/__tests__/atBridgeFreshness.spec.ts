import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { reactive } from 'vue'
import { useAtBridgeStore } from '../atBridgeStore'

const auth = reactive({ token: 'first' })
vi.mock('../authStore', () => ({ useAuthStore: () => auth }))
vi.mock('@/controller/http', () => ({
  getApiBaseUrl: () => 'https://memory.example',
  buildApiHeaders: () => ({}),
}))

const fetchMock = vi.fn<typeof fetch>()
function delayed() {
  let release!: (value: Response) => void
  const pending = new Promise<Response>(resolve => { release = resolve })
  fetchMock.mockReturnValueOnce(pending)
  return (value: unknown) => release(Response.json(value))
}

beforeEach(() => {
  setActivePinia(createPinia())
  sessionStorage.clear()
  auth.token = 'first'
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('ignores an older page after a filter refresh even when fetch ignores cancellation', async () => {
  const store = useAtBridgeStore()
  const old = delayed()
  const page = store.fetchUnifiedFeed(true)
  const current = delayed()
  const refresh = store.setFeedSource('atproto')
  old([{ id: 1 }])
  await page
  expect(store.isLoading).toBe(true)
  expect(store.unifiedFeed).toEqual([])
  current([{ id: 2 }])
  await refresh
  expect(store.unifiedFeed).toEqual([{ id: 2 }])
  expect(store.isLoading).toBe(false)
})

it('invalidates old thread storage and in-flight responses when switching accounts', async () => {
  const key = 'memory.threadContextCache.v1'
  sessionStorage.setItem(key, '{"old":{}}')
  const store = useAtBridgeStore()
  expect(sessionStorage.getItem(key)).toBeNull()
  const old = delayed()
  const pending = store.fetchThreadContext('post')
  auth.token = 'second'
  old({ root: { id: 1 }, items: [] })
  expect(await pending).toBeNull()
  expect(store.threadContextCache).toEqual({})
  expect(store.error).toBeNull()
})

it('does not fall back to withdrawn thread content or retry a 404', async () => {
  const store = useAtBridgeStore()
  fetchMock.mockResolvedValueOnce(Response.json({ root: { id: 3 }, items: [] }))
  await store.fetchThreadContext('post')
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }))
  expect(await store.fetchThreadContext('post', { forceRefresh: true })).toBeNull()
  expect(fetchMock).toHaveBeenCalledTimes(2)
  expect(store.threadContextCache).toEqual({})
})

it('never replays an ambiguous write on a 503', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const store = useAtBridgeStore()
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }))
  expect(await store.deleteStory('https://memory.example/story')).toBe(false)
  expect(fetchMock).toHaveBeenCalledTimes(1)
})

it('clears cached thread bodies during a full feed refresh', async () => {
  const store = useAtBridgeStore()
  fetchMock.mockResolvedValueOnce(Response.json({ root: { id: 4 }, items: [] }))
  await store.fetchThreadContext('post')
  expect(Object.keys(store.threadContextCache)).toHaveLength(1)
  fetchMock.mockResolvedValueOnce(Response.json([]))
  await store.fetchUnifiedFeed()
  expect(store.threadContextCache).toEqual({})
})

it('only serves static GETs from the service worker cache', async () => {
  const { isStaticRequest } = await import('../../staticCache')
  const origin = 'https://memory.example'
  const files = new Set([origin + '/', origin + '/icons/logo.png'])
  const eligible = (path: string, init?: RequestInit) =>
    isStaticRequest(new Request(new URL(path, origin).href, init), origin, files)
  expect(eligible('/')).toBe(true)
  expect(eligible('/icons/logo.png')).toBe(true)
  expect(eligible('/assets/runtime.wasm')).toBe(true)
  for (const url of ['/api/at/feed', '/at/thread', '/posts', '/custom/feed', 'https://other.example/assets/app.js']) {
    expect(eligible(url)).toBe(false)
  }
  expect(eligible('/', { headers: { auth: 'fixture' } })).toBe(false)
  expect(eligible('/', { cache: 'no-store' })).toBe(false)
  expect(eligible('/', { method: 'POST' })).toBe(false)
})

it('discards mutation failures arriving after a switch to another account', async () => {
  const store = useAtBridgeStore()
  const item = {
    id: 1, content: 'fixture', postType: 'note', createdAt: null, isPublic: true, authorId: null,
    authorName: 'Fixture', authorWebId: 'https://social.example/user', authorProviderEndpoint: 'https://social.example',
    source: 'activitypods', objectUri: 'https://social.example/post', atUri: null,
  } as const
  const pending = Array.from({ length: 4 }, () => delayed())
  const writes = [
    store.toggleRepost(item), store.moderateAuthor(item, 'mute'),
    store.createStory({ mediaAttachmentId: 'fixture', alt: 'description' }), store.deleteStory('fixture'),
  ]
  auth.token = 'second'
  fetchMock.mockResolvedValueOnce(Response.json([{ id: 10 }]))
  await store.fetchUnifiedFeed()
  for (const release of pending) release({ ok: true })
  expect(await Promise.all(writes)).toEqual([false, false, null, false])
  expect(store.unifiedFeed).toEqual([{ id: 10 }])
  expect(store.error).toBeNull()
  expect(store.storiesError).toBeNull()
  expect(store.moderationRevision).toBe(0)
  expect(fetchMock).toHaveBeenCalledTimes(5)
})
