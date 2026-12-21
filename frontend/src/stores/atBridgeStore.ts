/**
 * AT Protocol Bridge — Frontend Pinia Store
 *
 * Manages AT Protocol federated content state in the memory UI.
 *
 * State:
 *   - atPosts: AT Protocol posts from the federated firehose
 *   - unifiedFeed: Combined AT + ActivityPods posts
 *   - firehoseStatus: Ingestion health per source relay
 *   - feedSource: Active filter ('all' | 'activitypods' | 'atproto')
 *
 * Design principles:
 *   - Mirrors the postsStore API for drop-in composability.
 *   - Errors are handled gracefully and surfaced to the UI.
 *   - Pagination is supported for all feed types.
 */

import { defineStore } from 'pinia'
import { ref, computed, watch } from 'vue'
import { buildApiHeaders, getApiBaseUrl } from '@/controller/http'
import { useAuthStore } from './authStore'
import type { CarouselMediaItem } from '@/components/PostMediaCarousel.vue'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AtPost {
  id: number
  authorDid: string
  rkey: string
  atUri: string
  cid: string | null
  content: string
  isPublic: boolean
  facets: unknown | null
  embeds: unknown | null
  replyParentUri: string | null
  createdAt: string | null
  ingestedAt: string | null
  sourceRelay: string | null
  authorHandle: string | null
}

export interface QuotedPost {
  id: number
  authorName: string
  authorWebId: string
  authorProviderEndpoint: string
  content: string
  createdAt: string | null
  source: 'activitypods' | 'atproto'
  media?: Array<{
    type?: 'image' | 'gif' | 'video' | 'audio' | string
    url: string
    alt?: string
    attribution?: string
    poster?: string
    filename?: string
    duration?: number
  }>
  linkPreview?: {
    url: string
    title: string
    description?: string
    image?: string
    domain?: string
    authorName?: string
    authorUrl?: string
    authors?: Array<{
      name: string
      url: string
      handle?: string
      verified?: boolean
      verificationState?: 'verified' | 'claimed'
      verificationReason?: string
      account?: {
        acct: string
        uri?: string
        url?: string
        displayName?: string
        avatarUrl?: string
        attributionDomains?: string[]
      } | null
    }>
  }
}

/** FEP-9967: poll option as returned by the API. */
export interface FeedPollOption {
  name: string
  voteCount: number
}

/** FEP-9967: poll data attached to a Question item in the unified feed. */
export interface FeedPoll {
  /** 'oneOf' = single choice, 'anyOf' = multiple choice. */
  mode: 'oneOf' | 'anyOf'
  options: FeedPollOption[]
  /** ISO 8601 end time; absent = no expiry. */
  endTime?: string | null
  /** Total unique voters (Mastodon extension). */
  votersCount?: number | null
  /** Whether the current user has already voted. */
  voted?: boolean
  /** Option name(s) the current user voted for (if voted). */
  votedOptions?: string[]
}

export interface RepostActor {
  actorId: string
  displayName: string
  sourceProtocol: 'activitypub' | 'atproto' | 'canonical'
  boostedAt: string
  repostUri: string
}

export interface RepostGroup {
  subjectUri: string
  count: number
  boostedAt: string
  actors: RepostActor[]
  actorLimitExceeded: boolean
  viewerHasReposted: boolean
}

export interface UnifiedFeedItem {
  id: number
  content: string
  postType: 'note' | 'article'
  title?: string | null
  summary?: string | null
  canonicalUrl?: string | null
  createdAt: string | null
  isPublic: boolean
  authorId: number | null
  authorName: string
  authorWebId: string
  authorProviderEndpoint: string
  authorAvatar?: string | null
  source: 'activitypods' | 'atproto'
  atUri: string | null
  objectUri: string | null
  replyParentUri?: string | null
  replyRootUri?: string | null
  type?: 'post' | 'thread_summary'
  threadReplyCount?: number | null
  threadParticipantCount?: number | null
  threadLastActivityAt?: string | null
  threadParentAuthorId?: string | null
  threadRootAuthorId?: string | null
  repostGroup?: RepostGroup | null
  repostCount?: number | null
  viewerHasReposted?: boolean
  likeCount?: number | null
  quoteCount?: number | null
  quotedPost?: QuotedPost
  linkPreview?: QuotedPost['linkPreview']
  media?: CarouselMediaItem[]
  /** Present when this feed item is a poll (FEP-9967 Question object). */
  poll?: FeedPoll | null
}

export interface ThreadContextResponse {
  rootUri: string
  root: UnifiedFeedItem | null
  items: UnifiedFeedItem[]
  nextCursor: string | null
  hasMore: boolean
  replyCount: number
  participantCount: number
  lastActivityAt: string | null
}

type ViewerModerationAction = 'block' | 'mute'

interface ViewerModerationResponse {
  ok: boolean
  action: ViewerModerationAction
  subjectCanonicalId: string
  subjectProtocol: string
}

interface RepostResponse {
  ok: boolean
  subjectUri: string
  repostUri: string
  reposted: boolean
  nativeAnnounced?: boolean
}

export interface FirehoseStatus {
  sourceId: string
  sourceType: string
  committedSeq: number | null
  hotSeq: number | null
  isConnected: boolean
  lastEventAt: string | null
}

export type FeedSource = 'all' | 'activitypods' | 'atproto'
export type TimelineMode = 'balanced' | 'chronological' | 'following'

export interface AtRecordSummary {
  title: string | null
  text: string | null
  subjectUri: string | null
  replyParentUri: string | null
  replyRootUri: string | null
  tags: string[]
  languages: string[]
  hasMedia: boolean
}

export interface AtRecord {
  id: number
  authorDid: string
  collection: string
  lexiconFamily: 'bsky' | 'standard.site' | 'other'
  recordType: string
  rkey: string
  atUri: string
  cid: string | null
  operation: string
  isActive: boolean
  createdAt: string | null
  ingestedAt: string | null
  sourceRelay: string | null
  firehoseSeq: number | null
  summary: AtRecordSummary
  record?: Record<string, unknown> | null
}

export interface StoryLink {
  uri: string
  title?: string
}

export interface StoryMediaView {
  kind: 'image' | 'video'
  mimeType: string
  alt: string
  url: string | null
  cid: string | null
  aspectRatio: { width: number; height: number } | null
  durationMs: number | null
}

export interface StoryItem {
  uri: string
  cid: string | null
  media: StoryMediaView
  text: string | null
  links: StoryLink[]
  createdAt: string
  expiresAt: string
  expiresInSeconds: number
  visibility: 'public' | 'unlisted'
  seen: boolean
  viewerCanDelete: boolean
}

export interface StoryGroup {
  actor: {
    did: string
    handle: string | null
    displayName: string | null
    avatarUrl: string | null
    isViewer: boolean
  }
  latestAt: string
  seen: boolean
  items: StoryItem[]
}

export interface CreateStoryInput {
  mediaAttachmentId: string
  alt: string
  text?: string
  links?: StoryLink[]
  visibility?: 'public' | 'unlisted'
  expiresAt?: string
  idempotencyKey?: string
}

interface ProtocolWeights {
  activitypods: number
  atproto: number
}

interface ThreadCacheEntry {
  value: ThreadContextResponse
  cachedAt: number
}

const API_TIMEOUT_MS = 30000
const API_MAX_RETRIES = 2
const API_RETRY_BASE_MS = 180
const THREAD_CACHE_TTL_MS = 60_000
const THREAD_CACHE_STORAGE_KEY = 'memory.threadContextCache.v1'

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export const useAtBridgeStore = defineStore('atBridge', () => {
  const authStore = useAuthStore()

  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------

  const atPosts = ref<AtPost[]>([])
  const atRecords = ref<AtRecord[]>([])
  const unifiedFeed = ref<UnifiedFeedItem[]>([])
  const storyGroups = ref<StoryGroup[]>([])
  const firehoseStatus = ref<{
    sources: FirehoseStatus[]
    stats: { totalAtPosts: number; totalAtIdentities: number; totalAtRecords: number }
  }>({ sources: [], stats: { totalAtPosts: 0, totalAtIdentities: 0, totalAtRecords: 0 } })

  const feedSource = ref<FeedSource>('all')
  const timelineMode = ref<TimelineMode>('balanced')
  const protocolWeights = ref<ProtocolWeights>({ activitypods: 50, atproto: 50 })
  const hashtagFilter = ref('')
  const isLoadingAt = ref(false)
  const isLoadingFeed = ref(false)
  const isLoading = computed(() => isLoadingAt.value || isLoadingFeed.value)
  let session = new AbortController()
  let feedRequest: AbortController | undefined
  const threadRequests = new Map<string, AbortController>()
  const isStoriesLoading = ref(false)
  const error = ref<string | null>(null)
  const storiesError = ref<string | null>(null)
  const threadContextCache = ref<Record<string, ThreadCacheEntry>>({})
  const moderationRevision = ref(0)

  // Pagination
  const unifiedFeedOffset = ref(0)
  const atPostsOffset = ref(0)
  const atRecordsOffset = ref(0)
  const PAGE_SIZE = 20

  // -------------------------------------------------------------------------
  // Computed
  // -------------------------------------------------------------------------

  const hasAtContent = computed(() => atPosts.value.length > 0)
  const hasStories = computed(() => storyGroups.value.some(group => group.items.length > 0))
  const isFirehoseConnected = computed(() =>
    firehoseStatus.value.sources.some(s => s.isConnected),
  )

  // -------------------------------------------------------------------------
  // API helpers
  // -------------------------------------------------------------------------

  function getApiBase(): string {
    return getApiBaseUrl()
  }

  function getHeaders(headers?: HeadersInit): HeadersInit {
    return buildApiHeaders({
      authToken: authStore.token || undefined,
      includeJsonContentType: true,
      headers
    })
  }

  function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms))
  }

  function getThreadCacheKey(rootUri: string, limit: number, cursor?: string): string {
    return JSON.stringify([rootUri, limit, cursor])
  }

  function getCachedThreadContext(rootUri: string, limit: number, cursor?: string): ThreadContextResponse | null {
    const key = getThreadCacheKey(rootUri, limit, cursor)
    const entry = threadContextCache.value[key]
    if (!entry) return null
    if (Date.now() - entry.cachedAt > THREAD_CACHE_TTL_MS) {
      delete threadContextCache.value[key]
      return null
    }
    return entry.value
  }

  function setCachedThreadContext(rootUri: string, limit: number, cursor: string | undefined, value: ThreadContextResponse): void {
    const key = getThreadCacheKey(rootUri, limit, cursor)
    threadContextCache.value[key] = { value, cachedAt: Date.now() }
    const keys = Object.keys(threadContextCache.value)
    if (keys.length > 32) delete threadContextCache.value[keys[0]]
  }

  function clearThreadCache(): void {
    for (const request of threadRequests.values()) request.abort()
    threadRequests.clear()
    threadContextCache.value = {}
    try {
      sessionStorage.removeItem(THREAD_CACHE_STORAGE_KEY)
    } catch {
      // Ignore storage failures.
    }
  }

  async function apiFetch<T>(path: string, options?: RequestInit): Promise<T> {
    const scope = session.signal
    const caller = options?.signal
    const headers = getHeaders(options?.headers)
    const maxRetries = (options?.method ?? 'GET').toUpperCase() === 'GET' ? API_MAX_RETRIES : 0
    for (let attempt = 0; ; attempt++) {
      scope.throwIfAborted()
      caller?.throwIfAborted()
      const controller = new AbortController()
      const abort = () => controller.abort()
      scope.addEventListener('abort', abort)
      caller?.addEventListener('abort', abort)
      const timeout = setTimeout(abort, API_TIMEOUT_MS)
      let retryable = true
      try {
        const response = await fetch(`${getApiBase()}${path}`, {
          ...options, cache: 'no-store', signal: controller.signal, headers,
        })
        if (!response.ok) {
          retryable = response.status >= 500 || response.status === 408
          const text = await response.text().catch(() => 'Unknown error')
          throw new Error(`API error ${response.status}: ${text}`)
        }
        retryable = false
        const payload = await response.json() as T
        controller.signal.throwIfAborted()
        return payload
      } catch (err) {
        if (scope.aborted || caller?.aborted || !retryable || attempt >= maxRetries) throw err
      } finally {
        clearTimeout(timeout)
        scope.removeEventListener('abort', abort)
        caller?.removeEventListener('abort', abort)
      }
      await sleep(API_RETRY_BASE_MS * (2 ** attempt) + Math.floor(Math.random() * 60))
    }
  }

  // -------------------------------------------------------------------------
  // Actions
  // -------------------------------------------------------------------------

  /**
   * Fetch the unified feed (AT + ActivityPods).
   * Appends to existing items for infinite scroll.
   */
  async function fetchUnifiedFeed(append = false): Promise<void> {
    if (append && feedRequest) return
    if (!append) {
      feedRequest?.abort()
      clearThreadCache()
    }
    const request = new AbortController()
    feedRequest = request
    isLoadingFeed.value = true
    error.value = null

    try {
      const offset = append ? unifiedFeedOffset.value : 0
      const sourceParam = feedSource.value !== 'all' ? `&source=${feedSource.value}` : ''
      const hashtagParam = hashtagFilter.value ? `&hashtag=${encodeURIComponent(hashtagFilter.value)}` : ''
      const modeParam = `&mode=${timelineMode.value}`
      const weightsParam = `&apWeight=${protocolWeights.value.activitypods}&atWeight=${protocolWeights.value.atproto}`
      const viewershipParam = '&excludeViewed=true'

      const items = await apiFetch<UnifiedFeedItem[]>(
        `/at/feed?limit=${PAGE_SIZE}&offset=${offset}${sourceParam}${hashtagParam}${modeParam}${weightsParam}${viewershipParam}`,
        { signal: request.signal },
      )
      if (request !== feedRequest) return

      if (append) {
        unifiedFeed.value.push(...items)
      } else {
        unifiedFeed.value = items
        unifiedFeedOffset.value = 0
      }

      unifiedFeedOffset.value = offset + items.length
    } catch (err) {
      if (request !== feedRequest) return
      error.value = err instanceof Error ? err.message : 'Failed to fetch unified feed'
      console.error('[AtBridgeStore] fetchUnifiedFeed error:', err)
    } finally {
      if (request === feedRequest) {
        feedRequest = undefined
        isLoadingFeed.value = false
      }
    }
  }

  /**
   * Fetch AT Protocol posts only.
   */
  async function fetchAtPosts(append = false): Promise<void> {
    if (isLoadingAt.value) return
    const owner = session
    isLoadingAt.value = true
    error.value = null

    try {
      const offset = append ? atPostsOffset.value : 0
      const posts = await apiFetch<AtPost[]>(
        `/at/posts?limit=${PAGE_SIZE}&offset=${offset}`,
      )

      if (append) {
        atPosts.value.push(...posts)
      } else {
        atPosts.value = posts
        atPostsOffset.value = 0
      }

      atPostsOffset.value = offset + posts.length
    } catch (err) {
      if (owner !== session) return
      error.value = err instanceof Error ? err.message : 'Failed to fetch AT posts'
      console.error('[AtBridgeStore] fetchAtPosts error:', err)
    } finally {
      if (owner === session) isLoadingAt.value = false
    }
  }

  /**
   * Fetch supported lexicon records (Bluesky + standard.site).
   */
  async function fetchAtRecords(
    append = false,
    params?: {
      collection?: string
      did?: string
      family?: 'all' | 'bsky' | 'standard.site'
      recordType?: string
      search?: string
      includeRaw?: boolean
    },
  ): Promise<void> {
    if (isLoadingAt.value) return
    const owner = session
    isLoadingAt.value = true
    error.value = null

    try {
      const offset = append ? atRecordsOffset.value : 0
      const query = new URLSearchParams({
        limit: String(PAGE_SIZE),
        offset: String(offset),
      })

      if (params?.collection) query.set('collection', params.collection)
      if (params?.did) query.set('did', params.did)
      if (params?.family) query.set('family', params.family)
      if (params?.recordType) query.set('recordType', params.recordType)
      if (params?.search) query.set('search', params.search)
      if (typeof params?.includeRaw === 'boolean') query.set('includeRaw', String(params.includeRaw))

      const records = await apiFetch<AtRecord[]>(`/at/records?${query.toString()}`)

      if (append) {
        atRecords.value.push(...records)
      } else {
        atRecords.value = records
        atRecordsOffset.value = 0
      }

      atRecordsOffset.value = offset + records.length
    } catch (err) {
      if (owner !== session) return
      error.value = err instanceof Error ? err.message : 'Failed to fetch AT records'
      console.error('[AtBridgeStore] fetchAtRecords error:', err)
    } finally {
      if (owner === session) isLoadingAt.value = false
    }
  }

  /**
   * Fetch firehose ingestion health status.
   */
  async function fetchFirehoseStatus(): Promise<void> {
    try {
      const status = await apiFetch<typeof firehoseStatus.value>('/at/status')
      firehoseStatus.value = status
    } catch (err) {
      console.error('[AtBridgeStore] fetchFirehoseStatus error:', err)
    }
  }

  async function fetchStories(mode: 'following' | 'all' = 'following'): Promise<void> {
    if (isStoriesLoading.value) return
    const owner = session

    isStoriesLoading.value = true
    storiesError.value = null

    try {
      const payload = await apiFetch<{ groups: StoryGroup[] }>(
        `/at/stories?mode=${mode}&limit=30`,
      )
      storyGroups.value = payload.groups
    } catch (err) {
      if (owner !== session) return
      storiesError.value = err instanceof Error ? err.message : 'Failed to fetch stories'
      console.error('[AtBridgeStore] fetchStories error:', err)
    } finally {
      if (owner === session) isStoriesLoading.value = false
    }
  }

  async function createStory(input: CreateStoryInput): Promise<StoryItem | null> {
    storiesError.value = null

    const owner = session
    try {
      const response = await apiFetch<{ story: StoryItem | null }>('/at/stories', {
        method: 'POST',
        body: JSON.stringify(input),
      })
      if (owner !== session) return null
      await fetchStories()
      if (owner !== session) return null
      return response.story
    } catch (err) {
      if (owner !== session) return null
      storiesError.value = err instanceof Error ? err.message : 'Failed to create story'
      console.error('[AtBridgeStore] createStory error:', err)
      return null
    }
  }

  async function deleteStory(uri: string): Promise<boolean> {
    storiesError.value = null

    const owner = session
    try {
      await apiFetch<{ ok: boolean }>(`/at/stories?uri=${encodeURIComponent(uri)}`, {
        method: 'DELETE',
      })
      if (owner !== session) return false
      for (const group of storyGroups.value) {
        group.items = group.items.filter(item => item.uri !== uri)
      }
      storyGroups.value = storyGroups.value.filter(group => group.items.length > 0)
      await fetchStories()
      if (owner !== session) return false
      return true
    } catch (err) {
      if (owner !== session) return false
      storiesError.value = err instanceof Error ? err.message : 'Failed to delete story'
      console.error('[AtBridgeStore] deleteStory error:', err)
      return false
    }
  }

  async function markStoriesViewed(uris: string[]): Promise<void> {
    const uniqueUris = [...new Set(uris.filter(Boolean))]
    if (uniqueUris.length === 0) return

    for (const group of storyGroups.value) {
      for (const item of group.items) {
        if (uniqueUris.includes(item.uri)) item.seen = true
      }
      group.seen = group.items.every(item => item.seen)
    }

    try {
      await apiFetch<{ ok: boolean; recorded: number }>('/at/stories/viewed', {
        method: 'POST',
        body: JSON.stringify({ uris: uniqueUris }),
      })
    } catch (err) {
      console.warn('[AtBridgeStore] markStoriesViewed warning:', err)
    }
  }

  /**
   * Fetch paginated thread context using cache-first semantics.
   */
  async function fetchThreadContext(
    rootUri: string,
    options?: { limit?: number; cursor?: string; forceRefresh?: boolean },
  ): Promise<ThreadContextResponse | null> {
    const normalizedRootUri = rootUri.trim()
    if (!normalizedRootUri) return null

    const limit = Math.min(50, Math.max(1, options?.limit ?? PAGE_SIZE))
    const cursor = options?.cursor
    const forceRefresh = options?.forceRefresh === true

    const key = getThreadCacheKey(normalizedRootUri, limit, cursor)
    if (forceRefresh) delete threadContextCache.value[key]
    if (!forceRefresh) {
      const cached = getCachedThreadContext(normalizedRootUri, limit, cursor)
      if (cached) return cached
    }

    threadRequests.get(key)?.abort()
    const request = new AbortController()
    threadRequests.set(key, request)
    try {
      const query = new URLSearchParams({
        rootUri: normalizedRootUri,
        limit: String(limit),
      })
      if (cursor) query.set('cursor', cursor)

      const payload = await apiFetch<ThreadContextResponse>(`/at/thread?${query.toString()}`, { signal: request.signal })
      if (threadRequests.get(key) !== request) return null
      setCachedThreadContext(normalizedRootUri, limit, cursor, payload)
      return payload
    } catch (err) {
      if (threadRequests.get(key) !== request) return null
      error.value = err instanceof Error ? err.message : 'Failed to fetch thread context'
      return null
    } finally {
      if (threadRequests.get(key) === request) threadRequests.delete(key)
    }
  }

  async function moderateAuthor(item: UnifiedFeedItem, action: ViewerModerationAction): Promise<boolean> {
    const owner = session
    try {
      await apiFetch<ViewerModerationResponse>('/at/moderation/author', {
        method: 'POST',
        body: JSON.stringify({
          action,
          source: item.source,
          authorWebId: item.authorWebId,
          atUri: item.atUri,
        }),
      })

      if (owner !== session) return false
      clearThreadCache()
      moderationRevision.value += 1
      await fetchUnifiedFeed(false)
      return owner === session
    } catch (err) {
      if (owner !== session) return false
      error.value = err instanceof Error ? err.message : `Failed to ${action} author`
      console.error(`[AtBridgeStore] moderateAuthor(${action}) error:`, err)
      return false
    }
  }

  /** True for a post the signed-in user published through Memory, the only posts Memory can edit. */
  function canEditPost(item: UnifiedFeedItem): boolean {
    if (item.source !== 'activitypods' || item.type === 'thread_summary' || !item.objectUri) return false
    // Only posts stored by Memory carry an authorId; remote ActivityPub posts have none.
    if (item.authorId == null) return false
    const currentUser = authStore.user
    if (!currentUser) return false
    if (currentUser.id != null && Number(item.authorId) === Number(currentUser.id)) return true
    return Boolean(currentUser.webId) && item.authorWebId === currentUser.webId
  }

  /** Edits one of the user's own posts on their Pod and updates it in the feed. */
  async function editPost(item: UnifiedFeedItem, content: string): Promise<boolean> {
    if (!canEditPost(item)) return false
    const owner = session
    try {
      const updated = await apiFetch<{ content: string; hashtags?: string[] }>(`/posts/${encodeURIComponent(String(item.id))}`, {
        method: 'PATCH',
        body: JSON.stringify({ content }),
      })
      if (owner !== session) return false
      // The edited item may live outside the feed, in an expanded thread the component holds,
      // so update it directly as well as every feed copy.
      item.content = updated.content
      for (const candidate of unifiedFeed.value) {
        if (candidate.source === 'activitypods' && candidate.objectUri === item.objectUri) {
          candidate.content = updated.content
        }
      }
      clearThreadCache()
      return true
    } catch (err) {
      if (owner !== session) return false
      error.value = err instanceof Error ? err.message : 'Failed to edit post'
      console.error('[AtBridgeStore] editPost error:', err)
      return false
    }
  }

  function getRepostTarget(item: UnifiedFeedItem): { atUri?: string; objectUri?: string } | null {
    if (item.atUri) return { atUri: item.atUri }
    if (item.objectUri) return { objectUri: item.objectUri }
    return null
  }

  function viewerDisplayName(): string {
    const currentUser = authStore.user
    return currentUser?.name || currentUser?.webId || 'You'
  }

  function viewerActorId(): string {
    const currentUser = authStore.user
    return currentUser?.atprotoDid || currentUser?.webId || 'viewer'
  }

  function applyLocalRepostState(item: UnifiedFeedItem, response: RepostResponse): void {
    const index = unifiedFeed.value.findIndex(candidate =>
      (item.atUri && candidate.atUri === item.atUri)
      || (item.objectUri && candidate.objectUri === item.objectUri)
      || candidate.id === item.id,
    )
    if (index < 0) return

    const current = unifiedFeed.value[index]
    const currentGroup = current.repostGroup
    const existingActors = currentGroup?.actors ?? []
    const actorId = viewerActorId()

    if (!response.reposted) {
      const actors = existingActors.filter(actor => actor.actorId !== actorId)
      const nextCount = Math.max(0, (currentGroup?.count ?? current.repostCount ?? 1) - 1)
      unifiedFeed.value[index] = {
        ...current,
        repostGroup: currentGroup
          ? {
              ...currentGroup,
              count: nextCount,
              actors,
              viewerHasReposted: false,
              actorLimitExceeded: nextCount > actors.length,
            }
          : null,
        repostCount: nextCount,
        viewerHasReposted: false,
      }
      return
    }

    const viewerActor: RepostActor = {
      actorId,
      displayName: viewerDisplayName(),
      sourceProtocol: current.source === 'atproto' ? 'atproto' : 'activitypub',
      boostedAt: new Date().toISOString(),
      repostUri: response.repostUri,
    }
    const actors = [viewerActor, ...existingActors.filter(actor => actor.actorId !== actorId)].slice(0, 3)
    const nextCount = currentGroup?.viewerHasReposted
      ? currentGroup.count
      : (currentGroup?.count ?? current.repostCount ?? 0) + 1

    unifiedFeed.value[index] = {
      ...current,
      repostGroup: {
        subjectUri: response.subjectUri,
        count: nextCount,
        boostedAt: viewerActor.boostedAt,
        actors,
        actorLimitExceeded: nextCount > actors.length,
        viewerHasReposted: true,
      },
      repostCount: nextCount,
      viewerHasReposted: true,
    }
  }

  async function toggleRepost(item: UnifiedFeedItem): Promise<boolean> {
    const target = getRepostTarget(item)
    if (!target) {
      error.value = 'This item cannot be reposted yet'
      return false
    }

    const isReposted = item.viewerHasReposted || item.repostGroup?.viewerHasReposted
    const path = isReposted ? '/at/reposts/remove' : '/at/reposts'

    const owner = session
    try {
      const response = await apiFetch<RepostResponse>(path, {
        method: 'POST',
        body: JSON.stringify(target),
      })
      if (owner !== session) return false
      applyLocalRepostState(item, response)
      return true
    } catch (err) {
      if (owner !== session) return false
      error.value = err instanceof Error ? err.message : 'Unable to update repost'
      console.error('[AtBridgeStore] toggleRepost error:', err)
      return false
    }
  }

  /**
   * Subscribe to a new AT firehose source.
   */
  async function subscribeToSource(
    sourceId: string,
    url: string,
    sourceType: 'relay' | 'pds' = 'relay',
  ): Promise<{ success: boolean; message: string }> {
    try {
      const result = await apiFetch<{ success: boolean; message: string; sourceId: string }>(
        '/at/subscribe',
        {
          method: 'POST',
          body: JSON.stringify({ sourceId, url, sourceType }),
        },
      )
      await fetchFirehoseStatus()
      return result
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to subscribe to source'
      console.error('[AtBridgeStore] subscribeToSource error:', err)
      return { success: false, message }
    }
  }

  /**
   * Set the active feed source filter and refresh the unified feed.
   */
  async function setFeedSource(source: FeedSource): Promise<void> {
    feedSource.value = source
    await fetchUnifiedFeed(false)
  }

  async function setTimelineMode(mode: TimelineMode): Promise<void> {
    timelineMode.value = mode
    await fetchUnifiedFeed(false)
  }

  async function setProtocolWeights(activitypods: number, atproto: number): Promise<void> {
    const ap = Math.min(99, Math.max(1, Math.round(activitypods)))
    const at = Math.min(99, Math.max(1, Math.round(atproto)))
    protocolWeights.value = { activitypods: ap, atproto: at }
    await fetchUnifiedFeed(false)
  }

  async function setHashtagFilter(hashtag: string): Promise<void> {
    hashtagFilter.value = hashtag
    await fetchUnifiedFeed(false)
  }

  async function clearHashtagFilter(): Promise<void> {
    if (!hashtagFilter.value) return
    hashtagFilter.value = ''
    await fetchUnifiedFeed(false)
  }

  /**
   * Reset all state (e.g. on logout).
   */
  function reset(): void {
    session.abort()
    session = new AbortController()
    feedRequest = undefined
    isLoadingFeed.value = false
    isLoadingAt.value = false
    isStoriesLoading.value = false
    atPosts.value = []
    atRecords.value = []
    unifiedFeed.value = []
    storyGroups.value = []
    firehoseStatus.value = { sources: [], stats: { totalAtPosts: 0, totalAtIdentities: 0, totalAtRecords: 0 } }
    feedSource.value = 'all'
    timelineMode.value = 'balanced'
    protocolWeights.value = { activitypods: 50, atproto: 50 }
    hashtagFilter.value = ''
    error.value = null
    storiesError.value = null
    clearThreadCache()
    moderationRevision.value = 0
    unifiedFeedOffset.value = 0
    atPostsOffset.value = 0
    atRecordsOffset.value = 0
  }

  // Retire the old, unscoped browser cache. Keep thread bodies in memory only.
  clearThreadCache()
  watch(() => authStore.token, reset, { flush: 'sync' })

  return {
    // State
    atPosts,
    atRecords,
    unifiedFeed,
    storyGroups,
    firehoseStatus,
    feedSource,
    timelineMode,
    protocolWeights,
    hashtagFilter,
    isLoading,
    isStoriesLoading,
    error,
    storiesError,
    threadContextCache,
    moderationRevision,

    // Computed
    hasAtContent,
    hasStories,
    isFirehoseConnected,

    // Actions
    fetchUnifiedFeed,
    fetchAtPosts,
    fetchAtRecords,
    fetchFirehoseStatus,
    fetchStories,
    createStory,
    deleteStory,
    markStoriesViewed,
    fetchThreadContext,
    moderateAuthor,
    canEditPost,
    editPost,
    toggleRepost,
    subscribeToSource,
    setFeedSource,
    setTimelineMode,
    setProtocolWeights,
    setHashtagFilter,
    clearHashtagFilter,
    reset,
  }
})
