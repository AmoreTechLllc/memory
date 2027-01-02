/**
 * AT Protocol Bridge — API Routes
 *
 * Exposes the AT Protocol federated content to the memory UI.
 *
 * Endpoints:
 *   GET /at/feed          — Unified feed (AT + ActivityPods posts)
 *   GET /at/posts         — AT Protocol posts only
 *   GET /at/identities    — AT Protocol identity cache
 *   GET /at/status        — Firehose ingestion health/cursor status
 *   POST /at/subscribe    — Subscribe to a new AT firehose source (admin)
 *
 * Security notes:
 *   - All read endpoints require authentication.
 *   - The /at/subscribe endpoint requires admin role.
 *   - Input validation is performed on all parameters.
 *   - Source URLs are validated before storage.
 *   - Content is returned as-is; sanitisation is the frontend's responsibility.
 */

import Elysia, { t } from 'elysia'
import { blockersOf, blockOwnerOf, markBlocks, markedBy, withoutBlocked, type BlockedListMembers, type BlockOwner } from '../services/blockMarks'
import { cacheApActorIfStale } from '../services/ApRemoteIngestionService'
import { hashtagSpellings } from '../services/hashtagSpellings'
import { blueskyVideo, CLIP_SECONDS, fediverseTooLong, fediverseVideo } from '../db/clipPosts'
import { popularVideoUris } from '../services/popularVideos'
import { type PostTaste, type ReadablePost, tasteOfPosts } from '../services/postMeanings'
import { matchesHashtag, taggedWith, type HashtagMatch, type PostTable } from '../services/hashtagMatch'
import { COPIED_POST, notCopyOfApPost, notCopyOfAtPost, notEchoOfOwnPost, originalsOfCopies, withCopiesOf, withOriginalAccounts } from '../services/bridgedCopies'
import { maintainInboxSubscription } from '../services/InboxCatchUp'
import { signedIn, signedInGuard } from './elysiaCompat'
import { readOncePerViewer } from '../services/viewerReads'
import { profilesOf, storedProfilesOf, withAuthorProfiles } from '../services/profileDirectory'
import { db, whileWanted } from '../db/client'
import { posts, users } from '../db/schema'
import { atPosts, atIdentities, atFirehoseCursors, unifiedFeedView, atRecords, unifiedFeedCandidatesView, apRemotePosts } from '../db/atBridgeSchema'
import { desc, eq, and, sql, ilike, or, gt, inArray, type SQL } from 'drizzle-orm'
import { isPublicHttpUrl } from '../utils/urlGuards'
import setupPlugin from './setup'
import { extractHashtagsFromFacets, normalizeHashtag } from '../utils/hashtags'
import { mapFeedMetricCounts } from '../utils/feedMetrics'
import { applyFollowedReplyThreadBumps, type ThreadBumpMeta } from '../utils/threadBumps'
import crypto from 'crypto'
import {
  applyViewerThreadMetrics,
  // Decisions are made only through the wrappers below (flagRowsForViewer, filterViewerModeratedRows,
  // rowHiddenForViewer), which take rows prepareRowsForModeration read: these names appear nowhere else here.
  applyViewerWarningFlags as applyViewerWarningFlagsUnprepared,
  buildViewerThreadMetrics,
  filterViewerModeratedRows as filterViewerModeratedRowsUnprepared,
  getPostUri,
  getThreadRootUri,
  groupRepliesByPost,
  hiddenReasonOf,
  hidesAccount,
  isRowHiddenForViewer as isRowHiddenForViewerUnprepared,
  rowAuthorDid,
  type ModerationVisibilityAction,
  type ViewerModerationFilter,
  type FilterContext,
  type ModerationWarning,
  type PublicLabel,
  type HiddenReason,
  type ViewerModerationState,
  type ViewerThreadMetrics,
} from './atBridgeViewerProjection'
import type { ModerationDecision, ViewContext as ModerationViewContext } from '../services/moderationDecision'
import {
  extractRepostSubjectUri,
  groupRepostsBySubject,
  REPOST_RECORD_COLLECTIONS,
  type RepostGroup,
  type RepostRecordInput,
} from '../utils/repostGroups'
import type User from '../decorater/User'
import { hiddenRepostersOrNone } from '../services/hiddenReposts'
import { withPostContent } from '../services/postRecord'
import { bridgedHostSql, leftOutSql, withoutBlockedReposters, withoutBlockedServers } from '../services/serverBlocks'
import { activityId, ENGAGEMENT_CONTRACT, planRepost, type Delivery, type EngagementKind } from '../services/repostDelivery'
import { createAtRecord, deleteRecordsOfSubject, type FindOwnRecords, newTid, ownRecordUri, parseAtRecordUri, postRef } from '../services/atprotoRecords'
import ActivityPod from '../services/ActivityPod'
import { atprotoFeedMedia, atprotoGif, atprotoLinkCard, atprotoTextLinks, type FeedLinkCard, type TextLink } from '../services/AtprotoMedia'
import { loadLocalPostMedia, refreshPendingPostMedia, type FeedMediaItem } from '../services/MediaReadback'
import { attachRemotePostMedia, checkPostMedia, findingsIn, linksFor, shown } from '../services/remotePostMedia'
import { mentionsIn, type ReplyTarget } from '../services/replyTargets'
import { addressOf, quotesOf, takeInQuotedPosts, withoutQuoteLine } from '../services/quotedPosts'
import { followBlocks } from '../services/blockSweep'
import { addSubscribedListMembers, LIST_PROTOCOLS, ListMemberCache, listReadOf, listSubscriptionsOf, type ListRead } from '../services/moderationListMembers'
import { takeInAuthorPosts, takeInTagPosts } from '../services/Discovery'
import { packMembers, StarterPacksError } from '../services/StarterPacks'
import { FIRST_SCREEN } from '../services/Explore'
import { attachOriginCounts, isOwnPost, type CountsOptions, type StatedCounts } from '../services/originCounts'
import { publiclyBlockedBy } from '../services/publicBlocks'
import { readOnceArrived, requestConversationRefresh } from '../services/conversationRefresh'
import { followedHashtags } from '../services/followedHashtags'
import { podFollowedActorIds } from '../services/podFollowing'
import { repoFollows } from '../services/repoFollowing'
import { contentSafetyOf, findingOf, type ContentSafety } from '../services/contentSafety'
import { findLabeler, handleOf, withLabelerProfiles } from '../services/labelerProfiles'
import { labelerDirectory } from '../services/labelerDirectory'
import { labelerDefinitionsCache, queryLabels, type LabelSubject } from '../services/labelLookup'
import {
  ADULT_CONTENT_WEB_ONLY,
  callPodLabels,
  labelersToQuery,
  labelSettingsCache,
  parseLabelSettings,
  PodLabelsError,
  sessionKey,
  viewerLabelSettings,
  wantsAdultContent,
} from '../services/labelPreferences'
import { isStandardSite } from '../services/standardSite'
import { podLabelSettingsUrl } from '../services/podSettingsUrl'
import { podRequest } from '../services/podRequest'
import { readMissingParents } from '../services/threadParents'
import { asAllowed, expectLimits } from '../services/replyLimits'
import { asShown, readContinuation, readThreadTree, type ThreadTree } from '../services/threadTree'
import { apiError } from '../errors'
import { localeFromHeaders } from '../i18n'
import { AppRightMissingError, appRightMissing, rightMissingAnswer } from '../services/appRights'

type UnifiedFeedRow = {
  id: number
  content: string
  hashtags: string[]
  postType: 'note' | 'article'
  title: string | null
  summary: string | null
  canonicalUrl: string | null
  hasMedia?: boolean
  cid?: string | null
  contentSafety?: ContentSafety | null
  moderationWarning?: ModerationWarning | null
  moderation?: ModerationDecision | null
  labels?: PublicLabel[]
  authorLabels?: PublicLabel[]
  authorModeration?: ModerationDecision | null
  createdAt: Date | null
  isPublic: boolean
  authorId: number | null
  authorName: string
  authorWebId: string
  authorProviderEndpoint: string
  authorAvatar: string | null
  source: 'activitypods' | 'atproto'
  atUri: string | null
  objectUri: string | null
  replyParentUri: string | null
  replyRootUri: string | null
  candidateUri?: string | null
  threadParentAuthorId?: string | null
  threadRootAuthorId?: string | null
  threadReplyCount?: number | null
  /** What opening this very post lists (a reply's own answers); threadReplyCount is its whole thread's. */
  replyCount?: number | null
  threadParticipantCount?: number | null
  threadLastActivityAt?: Date | null
  repostGroup?: RepostGroup | null
  repostCount?: number | null
  likeCount?: number | null
  quoteCount?: number | null
  viewerHasReposted?: boolean
  viewerHasLiked?: boolean
  feedSortAt?: Date | null
  /** For You: the followed hashtag (without the #) this post is there for, when nobody the viewer follows brought it. */
  viaHashtag?: string
  /** Clips: the video is popular, so it is shown whatever its length. */
  popularVideo?: boolean
  /** For You and Clips, when the app asks for it: what it orders the posts by on the phone. */
  taste?: PostTaste
}

type FeedItemType = 'post' | 'thread_summary'

type UnifiedFeedResponseItem = Omit<UnifiedFeedRow, 'feedSortAt'> & {
  type: FeedItemType
  /**
   * The post's media. Made in Memory: the processed copy once the Pod has it, else the uploaded file. From Bluesky:
   * its CDN's copy. From the fediverse: our media pipeline's copy.
   */
  media?: FeedMediaItem[]
  /** The author's handle with its @, as the account's own server gives it; null while it isn't known. */
  authorHandle?: string | null
  /** The name the author chose, on either network; null when they set none or it isn't known. */
  authorDisplayName?: string | null
  /** Bluesky posts: the link preview the post carries, and where its text leads. */
  linkCard?: FeedLinkCard
  textLinks?: TextLink[]
  /**
   * The post it quotes, as the viewer sees it: with its own media, warnings and covers. `post` is null when it can't
   * be shown (deleted, hidden by the viewer, not public, or not in Memory yet). One level: a quoted post names no quote.
   */
  quoted?: { uri: string, post: UnifiedFeedResponseItem | null }
  /** The custom feed it shares (GET /feeds/info says what it is). Missing when the viewer hides the feed's maker. */
  sharedFeedUri?: string
  /** On a reply: whom it answers, when Memory has that post and the viewer may see it. */
  replyTo?: ReplyTarget
  /**
   * On a reply shown without its thread: the post it answers, as the viewer sees it (like `quoted`, one level). `post`
   * is null when it can't be shown, and `hidden` says why in words the viewer may know.
   */
  answered?: { uri: string, post: UnifiedFeedResponseItem | null, hidden?: HiddenReason }
}

/** Opening a thread on a post written here asks for at most this many of its answers' branches. */
const MOST_BRANCHES_REFRESHED = 3

type ThreadContextResponse = {
  rootUri: string
  root: UnifiedFeedResponseItem | null
  items: UnifiedFeedResponseItem[]
  /** Older replies of the thread that `items` answer: they come again with their own page. */
  parents: UnifiedFeedResponseItem[]
  continuation: string[] | null
  nextCursor: string | null
  hasMore: boolean
  replyCount: number
  /** True when the replies that the author's limits refuse are left out of it: a larger count from a feed still holds them. */
  replyCountExact: boolean
  participantCount: number
  lastActivityAt: Date | null
}

type FeedCursorPayload = {
  v: 1
  createdAt: string
  id: number
}

type FeedPageResponse = {
  items: UnifiedFeedResponseItem[]
  nextCursor: string | null
  hasMore: boolean
  /** On a profile without posts to show: the account's own server didn't say what it posted. */
  originUnread?: true
}

type TimelineMode = 'chronological' | 'balanced' | 'following' | 'foryou'

type LexiconFamily = 'bsky' | 'standard.site' | 'other'

type AtRecordSummary = {
  title: string | null
  text: string | null
  subjectUri: string | null
  replyParentUri: string | null
  replyRootUri: string | null
  tags: string[]
  languages: string[]
  hasMedia: boolean
}

type AtRecordResponseItem = {
  id: number
  authorDid: string
  collection: string
  lexiconFamily: LexiconFamily
  recordType: string
  rkey: string
  atUri: string
  cid: string | null
  operation: string
  isActive: boolean
  createdAt: Date | null
  ingestedAt: Date | null
  sourceRelay: string | null
  firehoseSeq: number | null
  summary: AtRecordSummary
  record?: Record<string, unknown> | null
}

type ViewershipResolveResponse = {
  viewedObjectIds?: string[]
}

type ViewerModerationAction = 'block' | 'mute'

type DashboardListResponse = {
  data?: Array<Record<string, unknown>>
}

const activityPodsBaseUrl = (process.env.ACTIVITYPODS_URL || '').replace(/\/$/, '')
const activityPodsToken = process.env.ACTIVITYPODS_TOKEN || process.env.INTERNAL_API_TOKEN || ''

function isViewershipIntegrationEnabled(): boolean {
  return activityPodsBaseUrl.length > 0 && activityPodsToken.length > 0
}

const NETWORK_TIMEOUT_MS = 3500
const NETWORK_MAX_RETRIES = 2
const RETRY_BASE_DELAY_MS = 200

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function fetchWithBackoff(url: string, init: RequestInit, timeoutMs = NETWORK_TIMEOUT_MS): Promise<Response> {
  let lastError: unknown = null

  for (let attempt = 0; attempt <= NETWORK_MAX_RETRIES; attempt += 1) {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), timeoutMs)

    try {
      const response = await podRequest(url, { ...init, signal: controller.signal })
      clearTimeout(timeout)

      // Retry transient upstream failures; preserve immediate failure for client errors.
      if (response.status >= 500 && attempt < NETWORK_MAX_RETRIES) {
        const jitter = Math.floor(Math.random() * 75)
        await delay(RETRY_BASE_DELAY_MS * (2 ** attempt) + jitter)
        continue
      }

      return response
    } catch (error) {
      clearTimeout(timeout)
      lastError = error
      if (attempt >= NETWORK_MAX_RETRIES) {
        throw error
      }
      const jitter = Math.floor(Math.random() * 75)
      await delay(RETRY_BASE_DELAY_MS * (2 ** attempt) + jitter)
    }
  }

  throw (lastError instanceof Error ? lastError : new Error('Network request failed'))
}

function normalizeThreadUri(value: string): string | null {
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > 3072) return null
  if (/\s/.test(trimmed)) return null
  return trimmed
}

export function encodeFeedCursor(row: UnifiedFeedRow): string | null {
  const createdAt = row.feedSortAt ?? row.createdAt
  if (!(createdAt instanceof Date) || Number.isNaN(createdAt.getTime())) return null

  const payload: FeedCursorPayload = {
    v: 1,
    createdAt: createdAt.toISOString(),
    id: row.id,
  }

  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

/** The cursor value that asks /feed for its first page in cursor mode. */
export const FEED_CURSOR_START = 'start'

export function decodeFeedCursor(cursor: string | undefined): FeedCursorPayload | null {
  if (!cursor) return null

  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8')
    const parsed = JSON.parse(raw) as Partial<FeedCursorPayload>
    if (parsed?.v !== 1) return null
    if (typeof parsed.createdAt !== 'string') return null

    const parsedId = parsed.id
    if (typeof parsedId !== 'number' || !Number.isFinite(parsedId)) return null

    const date = new Date(parsed.createdAt)
    if (Number.isNaN(date.getTime())) return null

    return {
      v: 1,
      createdAt: date.toISOString(),
      id: Math.floor(parsedId),
    }
  } catch {
    return null
  }
}

function isBeforeFeedCursor(row: UnifiedFeedRow, cursor: FeedCursorPayload): boolean {
  const sortAt = row.feedSortAt ?? row.createdAt
  if (!(sortAt instanceof Date) || Number.isNaN(sortAt.getTime())) return false

  const cursorTime = new Date(cursor.createdAt).getTime()
  const rowTime = sortAt.getTime()

  if (rowTime < cursorTime) return true
  if (rowTime > cursorTime) return false
  return row.id < cursor.id
}

function mapFeedItemType(row: UnifiedFeedRow): FeedItemType {
  if (row.replyParentUri || row.replyRootUri) {
    return 'post'
  }

  const replyCount = typeof row.threadReplyCount === 'number' ? row.threadReplyCount : 0
  return replyCount >= 6 ? 'thread_summary' : 'post'
}

/**
 * Adds the media of posts made in Memory (rows from the posts table, which carry an author id), and starts
 * reading back from their authors' Pods any media not marked processed yet, without waiting for it.
 */
async function attachMemoryPostMedia(
  items: UnifiedFeedResponseItem[],
  preloaded?: Map<number, FeedMediaItem[]> | null,
): Promise<UnifiedFeedResponseItem[]> {
  const localIds = items
    .filter(item => item.source === 'activitypods' && item.authorId != null)
    .map(item => item.id)
  if (localIds.length === 0) return items
  let mediaByPost = preloaded ?? new Map<number, FeedMediaItem[]>()
  if (!preloaded) {
    try {
      mediaByPost = await loadLocalPostMedia(localIds)
    } catch (error) {
      console.warn('[AT Bridge] Local post media unavailable:', error)
      return items
    }
  }
  void refreshPendingPostMedia(localIds)
  return items.map(item => {
    if (item.source !== 'activitypods' || item.authorId == null) return item
    const media = mediaByPost.get(item.id)
    return media && media.length > 0 ? { ...item, hasMedia: true, media } : item
  })
}

/** Adds the pictures, videos, link preview and text links of Bluesky posts, from what is kept with them. A failed read leaves them out. */
export async function attachAtprotoPostMedia(
  items: UnifiedFeedResponseItem[],
  read: (uris: string[]) => Promise<Array<{ atUri: string, authorDid: string, embeds: unknown, facets?: unknown }>> = readAtprotoEmbeds,
): Promise<UnifiedFeedResponseItem[]> {
  const uris = [...new Set(items.flatMap(item => item.source === 'atproto' && item.atUri ? [item.atUri] : []))]
  if (uris.length === 0) return items
  try {
    const kept = new Map((await read(uris)).map(row => [row.atUri, row]))
    const gifs = new Map([...kept].flatMap(([uri, row]) => {
      const gif = atprotoGif(row.embeds)
      return gif ? [[uri, gif] as const] : []
    }))
    // Fetched by our media pipeline, so the GIF site never learns who is reading. Without a link the card stays.
    const links = gifs.size > 0 ? await linksFor([...gifs].map(([uri, gif]) => ({ url: gif.url, account: kept.get(uri)!.authorDid }))) : new Map()
    return items.map(item => {
      const row = item.source === 'atproto' && item.atUri ? kept.get(item.atUri) : undefined
      if (!row) return item
      const gif = gifs.get(row.atUri)
      const playing = gif ? shown(gif, row.authorDid, links) : null
      const media = playing ? [playing] : atprotoFeedMedia(row.authorDid, row.embeds)
      const linkCard = playing ? null : atprotoLinkCard(row.authorDid, row.embeds)
      const textLinks = atprotoTextLinks(item.content ?? '', row.facets)
      return {
        ...item,
        ...(media.length > 0 ? { media } : {}),
        ...(linkCard ? { linkCard } : {}),
        ...(textLinks.length > 0 ? { textLinks } : {}),
      }
    })
  } catch (error) {
    console.warn('[AT Bridge] Bluesky post media unavailable:', error)
    return items
  }
}

const readAtprotoEmbeds = (uris: string[]) => db
  .select({ atUri: atPosts.atUri, authorDid: atPosts.authorDid, embeds: atPosts.embeds, facets: atPosts.facets })
  .from(atPosts)
  .where(inArray(atPosts.atUri, uris))

/** The media of a page of posts that were let through: Memory's own (see attachMemoryPostMedia), Bluesky's and the fediverse's. */
export async function attachPostMedia(
  items: UnifiedFeedResponseItem[],
  preloaded?: Map<number, FeedMediaItem[]> | null,
): Promise<UnifiedFeedResponseItem[]> {
  return attachRemotePostMedia(await attachAtprotoPostMedia(await attachMemoryPostMedia(items, preloaded)))
}

/**
 * Adds the posts these quote, on both networks, under the same decisions as any row (the viewer's blocks, mutes,
 * filters, labels and settings). A failed read leaves the quotes out; it never takes the page down.
 */
export async function attachQuotedPosts(
  page: UnifiedFeedResponseItem[],
  state: ViewerModerationState | null,
  viewerIds: ReadonlySet<string>,
): Promise<UnifiedFeedResponseItem[]> {
  if (page.length === 0) return page
  let items = page
  try {
    const { quotes, feeds } = await quotesOf(page)
    if (feeds.size) {
      items = page.map((item) => {
        const feed = feeds.get(addressOf(item) ?? '')
        const maker = normalizeModerationSubjectKey(parseAtUri(feed ?? '')?.did)
        return feed && maker && !(state && hidesAccount(state, maker)) ? { ...item, sharedFeedUri: feed } : item
      })
    }
    if (quotes.size === 0) return items
    const uris = [...new Set(quotes.values())]
    const found = dedupeFeedRows(await queryFeedCandidates({ fetchLimit: uris.length * 2, uris, viewerIds }))
    const { visible, media } = await moderateFeedRows(found, state)
    const shownPosts = await attachReplyTargets(await attachPostMedia(await withAuthorProfiles(visible.map(mapFeedItemForResponse)), media), state, viewerIds)
    const byUri = new Map(shownPosts.map(post => [addressOf(post), post]))
    if (found.length < uris.length) {
      void takeInQuotedPosts(uris.filter(uri => !found.some(row => addressOf(row) === uri)))
        .catch(error => console.warn('[AT Bridge] Quoted posts could not be asked for:', error instanceof Error ? error.message : error))
    }
    return items.map(item => {
      const uri = quotes.get(addressOf(item) ?? '')
      if (!uri) return item
      const post = byUri.get(uri) ?? null
      return { ...item, ...(post ? { content: withoutQuoteLine(item.content) } : {}), quoted: { uri, post } }
    })
  } catch (error) {
    console.warn('[AT Bridge] Quoted posts unavailable:', error)
    return items
  }
}

/** What an answer to each of these posts says of it, for those the viewer may see. */
export async function replyTargetsOf(
  uris: string[],
  state: ViewerModerationState | null,
  viewerIds: ReadonlySet<string>,
): Promise<Map<string, ReplyTarget>> {
  const found = dedupeFeedRows(await queryFeedCandidates({ fetchLimit: uris.length * 2, uris, viewerIds }))
  const { visible } = await moderateFeedRows(found, state)
  return new Map((await withAuthorProfiles(visible.map(mapFeedItemForResponse)))
    .flatMap(post => [post.atUri, post.objectUri].flatMap(uri => uri ? [[uri, targetOf(uri, post)] as const] : [])))
}

const targetOf = (uri: string, post: UnifiedFeedResponseItem): ReplyTarget => ({
  uri,
  authorId: post.authorWebId,
  authorName: post.authorName,
  authorHandle: post.authorHandle ?? null,
  mentions: post.source === 'activitypods' ? mentionsIn(post.content) : [],
})

/** replyTargetsOf for Activity and Stories, with the viewer's own blocks, mutes, filters and labels. */
export async function visibleReplyTargets(user: any, uris: string[]): Promise<Map<string, ReplyTarget>> {
  return replyTargetsOf(uris, await safeResolveViewerModerationState(user, 'feed', 'notifications'), extractCurrentUserIds(user))
}

/**
 * Adds the posts that the replies among these answer, and by whom they are, for lists that show replies without their
 * thread. A post the viewer hides names nobody and says why it is missing; one Memory doesn't have is asked for. A
 * failed read leaves all of it out; it never takes the page down.
 */
export async function attachAnsweredPosts(
  items: UnifiedFeedResponseItem[],
  state: ViewerModerationState | null,
  viewerIds: ReadonlySet<string>,
): Promise<UnifiedFeedResponseItem[]> {
  const uris = [...new Set(items.flatMap(item => item.replyParentUri ?? []))]
  if (uris.length === 0) return items
  try {
    const found = dedupeFeedRows(await queryFeedCandidates({ fetchLimit: uris.length * 2, uris, viewerIds }))
    const { visible, hidden, media } = await moderateFeedRows(found, state)
    const posts = await attachPostMedia(await withAuthorProfiles(visible.map(mapFeedItemForResponse)), media)
    const byUri = new Map(posts.flatMap(post => [post.atUri, post.objectUri].flatMap(uri => uri ? [[uri, post] as const] : [])))
    const reasons = new Map(hidden.flatMap(row => [row.atUri, row.objectUri].flatMap(uri => uri ? [[uri, hiddenReasonOf(row, state)] as const] : [])))
    const missing = uris.filter(uri => !byUri.has(uri) && !reasons.has(uri))
    if (missing.length) {
      void takeInQuotedPosts(missing)
        .catch(error => console.warn('[AT Bridge] Answered posts could not be asked for:', error instanceof Error ? error.message : error))
    }
    return items.map((item) => {
      const uri = item.replyParentUri
      if (!uri) return item
      const post = byUri.get(uri)
      return post
        ? { ...item, replyTo: targetOf(uri, post), answered: { uri, post } }
        : { ...item, answered: { uri, post: null, hidden: reasons.get(uri) ?? { reason: 'unavailable' as const } } }
    })
  } catch (error) {
    console.warn('[AT Bridge] The posts replies answer are unavailable:', error)
    return items
  }
}

/** Adds only whom the replies among these answer, for a post that is itself shown inside another. */
export async function attachReplyTargets(
  items: UnifiedFeedResponseItem[],
  state: ViewerModerationState | null,
  viewerIds: ReadonlySet<string>,
): Promise<UnifiedFeedResponseItem[]> {
  const uris = [...new Set(items.flatMap(item => item.replyParentUri ?? []))]
  if (uris.length === 0) return items
  try {
    const byUri = await replyTargetsOf(uris, state, viewerIds)
    return items.map((item) => {
      const replyTo = byUri.get(item.replyParentUri ?? '')
      return replyTo ? { ...item, replyTo } : item
    })
  } catch (error) {
    console.warn('[AT Bridge] Whom replies answer is unavailable:', error)
    return items
  }
}

/** The posts these quote and the posts they answer, read side by side. */
async function attachContext(...[items, state, viewerIds]: Parameters<typeof attachQuotedPosts>): Promise<UnifiedFeedResponseItem[]> {
  const [quoting, answering] = await Promise.all([
    attachQuotedPosts(items, state, viewerIds),
    attachAnsweredPosts(items, state, viewerIds),
  ])
  return quoting.map((item, index) => {
    const { replyTo, answered } = answering[index]
    return answered ? { ...item, ...(replyTo ? { replyTo } : {}), answered } : item
  })
}

/**
 * Reads the media of posts made in Memory before warnings are worked out, and marks those rows as having
 * media: their rows come from the posts table with no media flag, so a blur filter would otherwise miss them.
 * The media read is handed on to attachPostMedia; null means it failed and is tried again there.
 */
export async function markLocalRowsWithMedia<T extends UnifiedFeedRow>(
  rows: T[],
  loadMedia: (postIds: number[]) => Promise<Map<number, FeedMediaItem[]>> = loadLocalPostMedia,
): Promise<{ rows: T[]; media: Map<number, FeedMediaItem[]> | null }> {
  const localIds = rows.filter(row => row.source === 'activitypods' && row.authorId != null).map(row => row.id)
  if (localIds.length === 0) return { rows, media: new Map() }
  try {
    const media = await loadMedia(localIds)
    return {
      rows: rows.map(row =>
        row.source === 'activitypods' && row.authorId != null && (media.get(row.id)?.length ?? 0) > 0
          ? { ...row, hasMedia: true }
          : row,
      ),
      media,
    }
  } catch (error) {
    console.warn('[AT Bridge] Local post media unavailable:', error)
    return { rows, media: null }
  }
}

declare const moderationReadyBrand: unique symbol
/**
 * A row prepareRowsForModeration read: its author's safety flags, its CID and whether it has media (Memory's own
 * posts and Bluesky embeds included). The only rows a hide or warn decision is made on in this file, so a path that
 * skips the reads (a repost, a thread anchor, a reply) can't reach a decision.
 */
export type ModerationReadyRow<T extends UnifiedFeedRow = UnifiedFeedRow> = T & { readonly [moderationReadyBrand]: true }

/**
 * What the hide decision reads off a row, read before any row is left out: what its author said about it
 * (sensitive, content warning, self-labels), what our media pipeline found in its media, and whether it has media. Rows from the candidates view carry no
 * media flag for Memory's own posts or for Bluesky posts, so a "hide sensitive media" setting would otherwise
 * miss them. One batched read per table for the whole set, run side by side; the local media read is handed
 * on (null when it failed) for attachPostMedia.
 */
export async function prepareRowsForModeration<T extends UnifiedFeedRow>(
  rows: T[],
  readers: {
    contentSafety?: (rows: T[]) => Promise<T[]>
    atprotoMedia?: (rows: T[]) => Promise<T[]>
    localMedia?: (rows: T[]) => Promise<{ rows: T[]; media: Map<number, FeedMediaItem[]> | null }>
  } = {},
): Promise<{ rows: ModerationReadyRow<T>[]; media: Map<number, FeedMediaItem[]> | null }> {
  if (rows.length === 0) return { rows: [], media: new Map() }
  const [safety, atMedia, local] = await Promise.all([
    (readers.contentSafety ?? attachContentSafety)(rows),
    (readers.atprotoMedia ?? applyAtprotoMediaFlags)(rows).catch(error => {
      console.warn('[AT Bridge] Bluesky media flags unavailable:', error)
      return null
    }),
    (readers.localMedia ?? markLocalRowsWithMedia)(rows),
  ])
  // Each reader keeps the rows in order, so the flags line up by position.
  return {
    rows: safety.map((row, index) => {
      const hasMedia = row.hasMedia === true || atMedia?.[index]?.hasMedia === true || local.rows[index]?.hasMedia === true
      const found = row.source === 'activitypods' && row.authorId != null ? findingOf(local.media?.get(row.id)) : undefined
      if (hasMedia === (row.hasMedia === true) && !found) return row as ModerationReadyRow<T>
      return { ...row, hasMedia, ...(found ? { contentSafety: contentSafetyOf({ ...row.contentSafety, found }) } : {}) } as ModerationReadyRow<T>
    }),
    media: local.media,
  }
}

/** Whether a prepared row is left out for the viewer (see isRowHiddenForViewer). */
function rowHiddenForViewer(row: ModerationReadyRow, state: ViewerModerationState | null, context: ModerationViewContext = 'list'): boolean {
  return isRowHiddenForViewerUnprepared(row, state, context)
}

/** Puts the viewer's decision on prepared rows (see applyViewerWarningFlags). */
function flagRowsForViewer<T extends UnifiedFeedRow>(
  rows: ModerationReadyRow<T>[],
  state: ViewerModerationState | null,
  context: ModerationViewContext = 'list',
): ModerationReadyRow<T>[] {
  return applyViewerWarningFlagsUnprepared(rows, state, context)
}

/** Leaves out the prepared rows the viewer's mutes, blocks, filters, labels and settings hide. */
function filterViewerModeratedRows<T extends UnifiedFeedRow>(
  rows: ModerationReadyRow<T>[],
  state: ViewerModerationState | null,
): { visible: ModerationReadyRow<T>[]; hiddenCount: number } {
  return filterViewerModeratedRowsUnprepared(rows, state)
}

/** Takes the people the viewer hides (or who block them) off each post's list of reposters. */
export function withoutHiddenReposters<T extends UnifiedFeedRow>(rows: T[], state: ViewerModerationState | null): T[] {
  if (!state) return rows
  return rows.map((row) => {
    const group = row.repostGroup
    if (!group) return row
    const actors = group.actors.filter(actor => !hidesAccount(state, actor.actorId.trim().toLowerCase()))
    const removed = group.actors.length - actors.length
    if (!removed) return row
    const count = Math.max(0, group.count - removed)
    if (!actors.length) return { ...row, repostGroup: null, repostCount: count, feedSortAt: row.createdAt }
    const boostedAt = actors.reduce((latest, actor) => (actor.boostedAt > latest ? actor.boostedAt : latest), actors[0].boostedAt)
    const createdAt = row.createdAt ?? new Date(0)
    return { ...row, repostGroup: { ...group, actors, count, boostedAt }, repostCount: count, feedSortAt: boostedAt > createdAt ? boostedAt : createdAt }
  })
}

/**
 * The feed's moderation, whatever brought a row in (the candidate query, a repost, a followed reply's thread
 * anchor): the safety and media reads, then the labels (read by each post's CID, which the safety read fills in),
 * then the decisions. The local media read is handed on for attachPostMedia.
 */
export async function moderateFeedRows(
  rows: UnifiedFeedRow[],
  state: ViewerModerationState | null,
): Promise<{ visible: ModerationReadyRow[]; hidden: ModerationReadyRow[]; flagged: number; media: Map<number, FeedMediaItem[]> | null }> {
  const [{ rows: ready, media }] = await Promise.all([prepareRowsForModeration(rows), attachPublicBlocks(rows, state)])
  const prepared = withoutHiddenReposters(ready, state)
  await attachPageLabels(prepared, state)
  const flagged = flagRowsForViewer(prepared, state)
  const { visible } = filterViewerModeratedRows(flagged, state)
  const shown = new Set(visible)
  return { visible, hidden: flagged.filter(row => !shown.has(row)), flagged: flagged.length, media }
}

/**
 * Remote posts with their origin's counts (the larger of Memory's and the origin's), classified again
 * afterwards: a remote first post can pass the thread-summary threshold only by its origin's reply count.
 */

// A JS array as a Postgres text[]: drizzle spreads an interpolated array into a parenthesised list, which
// `::text[]` can't read ("malformed array literal" once the list has one item).
// A keyword filter as apps send it; the Pod checks the values (actions, contexts and so on).
const filterBody = t.Object({
  pattern: t.String({ minLength: 1, maxLength: 200 }),
  terms: t.Optional(t.Array(t.String({ minLength: 1, maxLength: 200 }), { maxItems: 50 })),
  action: t.Optional(t.String({ maxLength: 20 })),
  matchType: t.Optional(t.String({ maxLength: 20 })),
  includeHashtagVariants: t.Optional(t.Boolean()),
  duration: t.Optional(t.String({ maxLength: 20 })),
  expiresAt: t.Optional(t.Union([t.String({ maxLength: 64 }), t.Null()])),
  enabled: t.Optional(t.Boolean()),
  contexts: t.Optional(t.Array(t.String({ maxLength: 20 }), { maxItems: 10 })),
  scope: t.Optional(t.String({ maxLength: 20 })),
  reach: t.Optional(t.String({ maxLength: 20 })),
  presentation: t.Optional(t.Union([t.String({ maxLength: 20 }), t.Null()])),
  title: t.Optional(t.Union([t.String({ maxLength: 100 }), t.Null()])),
})

const filterWriteResponse = t.Object({ ok: t.Boolean(), filter: t.Union([t.Record(t.String(), t.Unknown()), t.Null()]) })

const moderatedAccountResponse = t.Object({
  id: t.String(),
  subjectCanonicalId: t.String(),
  subjectProtocol: t.String(),
  name: t.Union([t.String(), t.Null()]),
  handle: t.Union([t.String(), t.Null()]),
  avatar: t.Union([t.String(), t.Null()]),
  settingsOnly: t.Boolean(),
  private: t.Boolean(),
  createdAt: t.Union([t.String(), t.Null()]),
})

export function sqlTextArray(values: readonly string[]): SQL {
  return values.length === 0
    ? sql`ARRAY[]::text[]`
    : sql`ARRAY[${sql.join(values.map(value => sql`${value}`), sql`, `)}]::text[]`
}

export async function withOriginCounts(items: UnifiedFeedResponseItem[], options?: CountsOptions): Promise<UnifiedFeedResponseItem[]> {
  const counted = await attachOriginCounts(items, options)
  return counted.map(item => ({ ...item, type: mapFeedItemType(item as UnifiedFeedRow) }))
}

/** The counts step of attachDetails for posts whose replies are still being counted, so that nothing else waits for those. */
export const countsWith = (metrics: Promise<Map<string, ViewerThreadMetrics>>, origin = withOriginCounts): typeof withOriginCounts =>
  async (items, options) => origin(applyViewerThreadMetrics(items, await metrics), options)

type Details = (items: UnifiedFeedResponseItem[]) => Promise<UnifiedFeedResponseItem[]>

/**
 * What posts that were let through are shown with: names and pictures, media, `context` (what they quote or answer) and
 * their origin's counts. Each waits a moment for other servers, so they are read at the same time. Every step gets the
 * posts as they are, keeps their order, and adds fields of its own; only a repost's group is shared (names and the count).
 */
export async function attachDetails(
  items: UnifiedFeedResponseItem[],
  { media, context, counts, names = withAuthorProfiles, files = attachPostMedia, origin = withOriginCounts }: {
    media?: Map<number, FeedMediaItem[]> | null
    context: Details
    counts?: CountsOptions
    names?: Details
    files?: typeof attachPostMedia
    origin?: typeof withOriginCounts
  },
): Promise<UnifiedFeedResponseItem[]> {
  const steps = await Promise.all([names(items), files(items, media), context(items), origin(items, counts)])
  const [, , , counted] = steps
  return items.map((item, index) => {
    const shown = { ...item }
    for (const step of steps) {
      for (const [field, value] of Object.entries(step[index])) {
        if (value !== item[field as keyof typeof item]) Object.assign(shown, { [field]: value })
      }
    }
    // The names come with the group's people, the counts with its total.
    const named = steps[0][index].repostGroup
    const total = counted[index].repostGroup?.count
    return named && total != null ? { ...shown, repostGroup: { ...named, count: total } } : shown
  })
}

function mapFeedItemForResponse(row: UnifiedFeedRow): UnifiedFeedResponseItem {
  const { feedSortAt: _feedSortAt, ...responseRow } = row
  return {
    ...responseRow,
    type: mapFeedItemType(row),
  }
}

function getUserDashboardBaseUrl(user: { endpoint?: string | null }): string | null {
  const endpoint = normalizeString(user.endpoint)
  if (!endpoint) return null
  return endpoint.replace(/\/$/, '')
}

class ViewerModerationLookupError extends Error {
  constructor(container: string, readonly status: number) {
    super(`Viewer moderation lookup failed (${container}): ${status}`)
  }
}

async function fetchViewerDashboardList(
  user: { endpoint?: string | null; token?: string | null },
  container: 'blocks' | 'mutes' | 'filters' | 'preferences' | 'trust-sources',
): Promise<Array<Record<string, unknown>>> {
  const baseUrl = getUserDashboardBaseUrl(user)
  const accessToken = normalizeString(user.token)
  if (!baseUrl || !accessToken) {
    return []
  }

  const response = await fetchWithBackoff(`${baseUrl}/api/dashboard/apps/moderation/${container}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
    },
  })

  if (!response.ok) {
    throw new ViewerModerationLookupError(container, response.status)
  }

  const payload = (await response.json()) as DashboardListResponse
  return Array.isArray(payload.data)
    ? payload.data.filter((value): value is Record<string, unknown> => !!value && typeof value === 'object')
    : []
}

const listMemberCache = new ListMemberCache()

/** A subscribed list's members, as the account's Pod reads them (its own lists, other Pods', or Bluesky's). */
async function fetchViewerListMembers(baseUrl: string, accessToken: string, list: string): Promise<ListRead> {
  const response = await fetchWithBackoff(
    `${baseUrl}/api/dashboard/apps/moderation/lists/members?list=${encodeURIComponent(list)}`,
    { method: 'GET', headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' } },
  )
  if (!response.ok) throw new Error(`List members lookup failed: ${response.status}`)
  return listReadOf(await response.json())
}

function normalizeModerationSubjectKey(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim().toLowerCase() : null
}

const FILTER_CONTEXTS: ReadonlySet<FilterContext> = new Set<FilterContext>([
  'home', 'notifications', 'public', 'feeds', 'thread', 'account', 'search', 'messages',
])

/** A JSON-LD list with one value comes back as that value alone. */
function stringList(value: unknown): string[] {
  const list = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]
  return list.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map(item => item.trim())
}

export function normalizeViewerFilter(value: Record<string, unknown>, now = Date.now()): ViewerModerationFilter | null {
  const action = normalizeString(value.action)?.toLowerCase()
  if (action !== 'hide' && action !== 'warn' && action !== 'filter' && action !== 'blur') {
    return null
  }
  // Paused, or past its end date: the filter is kept on the Pod but applies nowhere.
  if (value.enabled === false || value.enabled === 'false') return null
  const expiresAt = normalizeString(value.expiresAt)
  if (expiresAt) {
    const end = Date.parse(expiresAt)
    if (!Number.isNaN(end) && end <= now) return null
  }

  const rawTerms = stringList(value.terms)
  const fallbackPattern = normalizeString(value.pattern)
  const terms = rawTerms.length > 0 ? rawTerms : (fallbackPattern ? [fallbackPattern] : [])
  if (terms.length === 0) return null

  const matchType = normalizeString(value.matchType)?.toLowerCase() === 'phrase' ? 'phrase' : 'word'
  const contexts = stringList(value.contexts)
    .map(context => context.toLowerCase())
    .filter((context): context is FilterContext => FILTER_CONTEXTS.has(context as FilterContext))
  const presentation = normalizeString(value.presentation)?.toLowerCase()

  return {
    action,
    matchType,
    terms: terms.map(term => term.toLowerCase()),
    includeHashtagVariants: value.includeHashtagVariants !== false,
    contexts: contexts.length > 0 ? contexts : null,
    scope: normalizeString(value.scope)?.toLowerCase() === 'tags' ? 'tags' : 'text',
    presentation: action === 'warn' && (presentation === 'dim' || presentation === 'tag') ? presentation : null,
    title: normalizeString(value.title),
  }
}

function normalizeVisibilityAction(value: unknown, fallback: ModerationVisibilityAction): ModerationVisibilityAction {
  if (value === 'off' || value === 'warn' || value === 'hide') {
    return value
  }
  return fallback
}

function getStringPreference(
  preferences: Array<Record<string, unknown>>,
  category: string,
): string | null {
  for (const item of preferences) {
    if (normalizeString(item.category) !== category) continue
    return normalizeString(item.value)
  }
  return null
}

/** Whom an account hides: its blocks and mutes, one by one and through lists, by actor URI or DID in lower case. */
async function hiddenSubjectsOf(
  blocks: Array<Record<string, unknown>>,
  mutes: Array<Record<string, unknown>>,
  baseUrl: string,
  accessToken: string,
): Promise<{ blocked: Set<string>; muted: Set<string>; blockedLists: BlockedListMembers }> {
  // An app's settings-only entry hides an account without blocking it.
  const enforced = blocks.filter(item => normalizeString(item.enforcement) !== 'settings-only')
  const [blocked, muted] = [new Set<string>(), new Set<string>()]
  for (const item of [...blocks, ...mutes]) {
    if (LIST_PROTOCOLS.has(normalizeString(item.subjectProtocol) ?? '')) continue
    // A person entered as @name@server is known by the actor the Pod found for them.
    for (const id of [item.subjectCanonicalId, item.subjectActorUri, item.subjectDid]) {
      const key = normalizeModerationSubjectKey(id)
      if (key) (enforced.includes(item) ? blocked : muted).add(key)
    }
  }
  // Lists the account mutes or blocks: their members are hidden as single mutes and blocks are.
  const membersOf = async (entries: Array<Record<string, unknown>>) => {
    const keys = new Set<string>()
    const complete = await addSubscribedListMembers(
      keys,
      listSubscriptionsOf(entries),
      baseUrl,
      subscription => fetchViewerListMembers(baseUrl, accessToken, subscription.list),
      listMemberCache,
    )
    return { keys, complete }
  }
  const [blockedLists, otherLists] = await Promise.all([
    membersOf(enforced),
    membersOf([...mutes, ...blocks.filter(item => !enforced.includes(item))]),
  ])
  for (const key of blockedLists.keys) blocked.add(key)
  for (const key of otherLists.keys) muted.add(key)
  return { blocked, muted, blockedLists }
}

/** The people who block the viewer. Without an answer from the database only the viewer's own blocks apply. */
async function readBlockers(viewer: BlockOwner): Promise<Set<string>> {
  try {
    return await blockersOf(viewer)
  } catch (error) {
    console.warn('[AT Bridge] could not read who blocks the viewer:', error instanceof Error ? error.message : error)
    return new Set()
  }
}

/** Whom the viewer hides, and who blocks them, after noting whom the viewer blocks: a block hides both from each other. */
async function hiddenBothWays(
  viewer: BlockOwner,
  blocks: Array<Record<string, unknown>>,
  mutes: Array<Record<string, unknown>>,
  baseUrl: string,
  accessToken: string,
): Promise<{ all: Set<string>; muted: Set<string> }> {
  const [{ blocked, muted }, blockers] = await Promise.all([
    hiddenSubjectsOf(blocks, mutes, baseUrl, accessToken).then(async (answer) => {
      await markBlocks(viewer, blocks, answer.blockedLists).catch((error) => {
        console.warn('[AT Bridge] could not note the viewer\'s blocks:', error instanceof Error ? error.message : error)
      })
      return answer
    }),
    readBlockers(viewer),
  ])
  // The marks also hold the other id of a blocked account that is on Memory, whose post may be shown under either.
  const marked = await markedBy(viewer).catch(() => null)
  const withMarks = (named: Set<string>) => marked?.with(named) ?? named
  const [blockedCopies, mutedCopies] = [withMarks(withCopiesOf([...blocked, ...blockers])), withCopiesOf(muted)]
  return {
    all: withMarks(new Set([...blockedCopies, ...mutedCopies])),
    // Someone with a block between them and the viewer reads as blocked, not as muted.
    muted: new Set([...mutedCopies].filter(key => !blockedCopies.has(key))),
  }
}

/**
 * Notes whom the account blocks now, so people it blocked in its Pod or another app stop seeing it here without it
 * having to open Memory first. With `relist`, the lists it blocks are asked for again too. Answers whether all its
 * blocked lists were read in full; throws when the Pod did not answer.
 */
export async function refreshBlockMarks(
  user: ModerationUser,
  known?: Array<Record<string, unknown>>,
  { relist = false }: { relist?: boolean } = {},
): Promise<boolean> {
  const baseUrl = getUserDashboardBaseUrl(user)
  const accessToken = normalizeString(user.token)
  if (!baseUrl || !accessToken) return true
  const blocks = known ?? await fetchViewerDashboardList(user, 'blocks')
  if (relist) for (const { list } of listSubscriptionsOf(blocks)) listMemberCache.expire(baseUrl, list)
  const { blockedLists } = await hiddenSubjectsOf(blocks, [], baseUrl, accessToken)
  await markBlocks(blockOwnerOf(user), blocks, blockedLists)
  return blockedLists.complete
}

/** refreshBlockMarks after a change made here: a failure is logged, and the next read of the blocks repeats it. */
async function noteBlocks(user: ModerationUser, known?: Array<Record<string, unknown>>): Promise<void> {
  try {
    // A long list newly blocked is still being read: its other members are noted as they come in.
    if (!(await refreshBlockMarks(user, known)) && user.webId) followBlocks([user.webId])
  } catch (error) {
    console.warn('[AT Bridge] could not note the viewer\'s blocks:', error instanceof Error ? error.message : error)
  }
}

type ModerationUser = { endpoint?: string | null; token?: string | null; webId?: string | null; atprotoDid?: string | null }

/**
 * The accounts the viewer blocks or mutes, and those that block the viewer, for screens that list people. Null when
 * the account has not given Memory moderation access on its Pod and nobody blocks it; throws when the Pod did not
 * answer.
 */
export async function resolveHiddenSubjects(user: ModerationUser): Promise<Set<string> | null> {
  const baseUrl = getUserDashboardBaseUrl(user)
  const accessToken = normalizeString(user.token)
  const viewer = blockOwnerOf(user)
  try {
    if (baseUrl && accessToken) {
      const [blocks, mutes] = await Promise.all([fetchViewerDashboardList(user, 'blocks'), fetchViewerDashboardList(user, 'mutes')])
      return (await hiddenBothWays(viewer, blocks, mutes, baseUrl, accessToken)).all
    }
  } catch (error) {
    if (!(error instanceof ViewerModerationLookupError && error.status === 403)) throw error
  }
  const blockers = await readBlockers(viewer)
  return blockers.size ? blockers : null
}

// What each viewer hid when their Pod last answered, kept for when it doesn't: a block must not lapse with the Pod.
const LAST_KNOWN_MS = 24 * 60 * 60_000
const MAX_LAST_KNOWN = 500
const SLOW_POD_MS = 2_000
const lastKnownModeration = new Map<string, { state: ViewerModerationState; at: number }>()

/**
 * The viewer's moderation without their Pod: what it last said (up to a day old), the blocks Memory has noted, and
 * who blocks the viewer. Null when nothing is known.
 */
async function moderationWithoutPod(user: ModerationUser): Promise<ViewerModerationState | null> {
  const viewer = blockOwnerOf(user)
  const viewerKeys = new Set([viewer.webId, viewer.did].map(normalizeModerationSubjectKey).filter((key): key is string => !!key))
  if (!viewerKeys.size) return null
  const kept = lastKnownModeration.get(normalizeModerationSubjectKey(viewer.webId) ?? '')
  const last = kept && Date.now() - kept.at < LAST_KNOWN_MS ? kept.state : null
  try {
    const [blockers, marked] = await Promise.all([blockersOf(viewer), markedBy(viewer)])
    const hiddenSubjectKeys = marked.with(withCopiesOf([...(last?.hiddenSubjectKeys ?? []), ...blockers]))
    // Who blocks them on Bluesky is read anew with each page.
    if (last) return { ...last, hiddenSubjectKeys, publicBlockers: undefined }
    return { hiddenSubjectKeys, filters: [], sensitiveMediaAction: 'warn', expandContentWarnings: false, labelSettings: null, viewerKeys }
  } catch (error) {
    console.warn('[AT Bridge] noted blocks unavailable:', error instanceof Error ? error.message : error)
    return last
  }
}

async function resolveViewerModerationState(
  user: ModerationUser,
): Promise<ViewerModerationState | null> {
  const account = blockOwnerOf(user).webId
  const session = normalizeString(user.token)
  if (!account || !session) return readViewerModerationState(user)
  const state = await readOncePerViewer(account, session, () => readViewerModerationState(user))
  // Each page notes on its own copy who of its authors blocks the viewer.
  return state && { ...state }
}

async function readViewerModerationState(
  user: ModerationUser,
): Promise<ViewerModerationState | null> {
  const baseUrl = getUserDashboardBaseUrl(user)
  const accessToken = normalizeString(user.token)
  if (!baseUrl || !accessToken) {
    return moderationWithoutPod(user)
  }

  // The label settings (labelers, Off / Warn / Hide, adult content, sensitive media, content warnings) come from
  // the Pod's labels route, kept a short while per session; the other reads are the account's mutes, blocks and
  // filters.
  const [blocks, mutes, filters, labelSettings] = await Promise.all([
    fetchViewerDashboardList(user, 'blocks'),
    fetchViewerDashboardList(user, 'mutes'),
    fetchViewerDashboardList(user, 'filters'),
    viewerLabelSettings(user).catch(() => null),
  ])

  const viewer = blockOwnerOf(user)
  const { all: hiddenSubjectKeys, muted: mutedKeys } = await hiddenBothWays(viewer, blocks, mutes, baseUrl, accessToken)

  // A Pod without the labels route (or one that didn't answer in time): the older sensitive-media preference.
  const sensitiveMediaAction = labelSettings
    ? labelSettings.sensitiveMedia
    : normalizeVisibilityAction(
        getStringPreference(await fetchViewerDashboardList(user, 'preferences').catch(() => []), 'sensitive-media-display'),
        'warn',
      )

  const viewerKeys = new Set<string>()
  for (const id of [viewer.webId, viewer.did]) {
    const key = normalizeModerationSubjectKey(id)
    if (key) viewerKeys.add(key)
  }

  const state: ViewerModerationState = {
    hiddenSubjectKeys,
    mutedKeys,
    filters: filters
      .map(filter => normalizeViewerFilter(filter))
      .filter((value): value is ViewerModerationFilter => value !== null),
    sensitiveMediaAction,
    expandContentWarnings: labelSettings?.expandContentWarnings ?? false,
    labelSettings,
    viewerKeys,
  }
  const viewerKey = normalizeModerationSubjectKey(viewer.webId)
  if (viewerKey) {
    lastKnownModeration.delete(viewerKey)
    lastKnownModeration.set(viewerKey, { state, at: Date.now() })
    if (lastKnownModeration.size > MAX_LAST_KNOWN) lastKnownModeration.delete(lastKnownModeration.keys().next().value!)
  }
  return state
}

/**
 * What each row's author said about it (language, sensitive, content warning, self-labels) and its CID, from the tables
 * Memory keeps: Memory's own posts, remote ActivityPub posts and ATProto posts, one query each.
 */
export async function attachContentSafety<T extends UnifiedFeedRow>(rows: T[]): Promise<T[]> {
  const localIds = [...new Set(rows.filter(row => row.source === 'activitypods' && row.authorId != null).map(row => row.id))]
  const remoteUris = [...new Set(rows
    .filter(row => row.source === 'activitypods' && row.authorId == null && row.objectUri)
    .map(row => row.objectUri as string))]
  const atUris = [...new Set(rows.filter(row => row.source === 'atproto' && row.atUri).map(row => row.atUri as string))]
  if (localIds.length === 0 && remoteUris.length === 0 && atUris.length === 0) return rows

  try {
    const [local, remote, at] = await Promise.all([
      localIds.length
        ? db.select({ id: posts.id, language: posts.language, sensitive: posts.sensitive, summary: posts.summary, postType: posts.postType })
            .from(posts).where(inArray(posts.id, localIds))
        : Promise.resolve([]),
      remoteUris.length
        ? db.select({ uri: apRemotePosts.objectUri, language: apRemotePosts.language, sensitive: apRemotePosts.sensitive, summary: apRemotePosts.summary, postType: apRemotePosts.postType, hasMedia: apRemotePosts.hasMedia, author: apRemotePosts.authorWebId, attachments: apRemotePosts.attachments })
            .from(apRemotePosts).where(inArray(apRemotePosts.objectUri, remoteUris))
        : Promise.resolve([]),
      atUris.length
        ? db.select({ uri: atPosts.atUri, cid: atPosts.cid, language: atPosts.language, sensitive: atPosts.sensitive, contentWarning: atPosts.contentWarning, selfLabels: atPosts.selfLabels })
            .from(atPosts).where(inArray(atPosts.atUri, atUris))
        : Promise.resolve([]),
    ])
    // A note's summary is its content warning; an article's is its teaser, unless the article is marked sensitive.
    const warningOf = (value: { summary: string | null, postType: string, sensitive: boolean }) =>
      value.postType === 'note' || value.sensitive ? value.summary : null
    const localById = new Map((local as Array<{ id: number, language: string | null, sensitive: boolean, summary: string | null, postType: string }>)
      .map(row => [row.id, row]))
    const findings = await findingsIn(remote)
    const remoteByUri = new Map((remote as Array<{ uri: string, language: string | null, sensitive: boolean, summary: string | null, postType: string, hasMedia: boolean }>)
      .map(row => [row.uri, row]))
    const atByUri = new Map((at as Array<{ uri: string, cid: string | null, language: string | null, sensitive: boolean, contentWarning: string | null, selfLabels: string[] | null }>)
      .map(row => [row.uri, row]))

    return rows.map(row => {
      if (row.source === 'atproto') {
        const found = row.atUri ? atByUri.get(row.atUri) : undefined
        if (!found) return row
        return {
          ...row,
          cid: found.cid ?? row.cid ?? null,
          language: found.language ?? null,
          contentSafety: contentSafetyOf({ sensitive: found.sensitive, contentWarning: found.contentWarning, selfLabels: found.selfLabels }),
        }
      }
      if (row.authorId != null) {
        const found = localById.get(row.id)
        if (!found) return row
        return { ...row, language: found.language ?? null, contentSafety: contentSafetyOf({ sensitive: found.sensitive, contentWarning: warningOf(found) }) }
      }
      const found = row.objectUri ? remoteByUri.get(row.objectUri) : undefined
      if (!found) return row
      return {
        ...row,
        hasMedia: row.hasMedia === true || found.hasMedia === true,
        language: found.language ?? null,
        contentSafety: contentSafetyOf({ sensitive: found.sensitive, contentWarning: warningOf(found), found: findings.get(found.uri) }),
      }
    })
  } catch (error) {
    console.warn('[AT Bridge] Content safety unavailable:', error)
    return rows
  }
}

/** Notes in the state who among these rows' authors and reposters blocks the viewer on Bluesky, added to those of earlier rows. */
export async function attachPublicBlocks(rows: readonly UnifiedFeedRow[], state: ViewerModerationState | null): Promise<void> {
  const viewerDid = [...state?.viewerKeys ?? []].find(key => key.startsWith('did:'))
  if (!state || !viewerDid) return
  const people = rows.flatMap(row => [rowAuthorDid(row) ?? row.authorWebId, ...(row.repostGroup?.actors ?? []).map(actor => actor.actorId.trim())])
  const blockers = await publiclyBlockedBy(viewerDid, people)
  if (blockers.size) state.publicBlockers = new Set([...state.publicBlockers ?? [], ...withCopiesOf([...blockers].map(id => id.toLowerCase()))])
}

/**
 * Reads, from the viewer's labelers, the labels on these rows' ATProto posts and on their authors, into the
 * state (added to what earlier rows of the same request read). Within the page's wait; what isn't answered is
 * marked unavailable on the rows it concerns.
 */
export async function attachPageLabels(rows: UnifiedFeedRow[], state: ViewerModerationState | null): Promise<void> {
  if (!state || rows.length === 0) return
  const known = state.labelIndex
  const subjects: LabelSubject[] = []
  for (const row of rows) {
    if (row.source !== 'atproto' || !row.atUri) continue
    if (!labelsKnownFor(known, row.atUri)) subjects.push({ uri: row.atUri, cid: row.cid ?? null })
    const did = rowAuthorDid(row)
    if (did && !labelsKnownFor(known, did)) subjects.push({ uri: did })
  }
  if (subjects.length === 0) return
  const labelers = labelersToQuery(state.labelSettings ?? null)
  const [index, definitions] = await Promise.all([
    queryLabels(subjects, labelers),
    // No labelers asked (all turned off): there are no labeler definitions to read.
    state.labelDefinitions || (labelers && labelers.length === 0)
      ? Promise.resolve(null)
      : labelerDefinitionsCache.get(labelers).catch(() => null),
  ])
  if (definitions) state.labelDefinitions = definitions.definitions
  // Another part of the page may have read the first labels meanwhile: its answers stay.
  const read = state.labelIndex
  if (!read) {
    state.labelIndex = index
    return
  }
  for (const [uri, labels] of index.bySubject) read.bySubject.set(uri, labels)
  for (const uri of index.unavailable) read.unavailable.add(uri)
  if (index.checked) {
    read.checked ??= new Set()
    for (const uri of index.checked) read.checked.add(uri)
  }
}

/** Whether this request already asked about the subject (labelled, unlabelled or unavailable). */
function labelsKnownFor(known: ViewerModerationState['labelIndex'], uri: string): boolean {
  return Boolean(known && (known.bySubject.has(uri) || known.unavailable.has(uri) || known.checked?.has(uri)))
}

/**
 * At most this many replies per request have their labels read for thread metrics (reply and participant counts,
 * last activity), newest first: 200 replies are at most 400 subjects (post and author), one label lookup within its
 * usual wait. Replies past the cap are counted without labeler labels (their author's own flags and the viewer's
 * blocks, mutes and filters still apply), and the request logs that the metrics' labels were incomplete.
 */
export const MAX_METRIC_LABEL_ROWS = 200

/**
 * Reads the labels of thread-metric replies the page hasn't already looked up, so a reply a labeler hides isn't
 * counted (the same decision as fetching the replies). Bounded by MAX_METRIC_LABEL_ROWS; fails open like the page's
 * own lookup. Returns whether some replies were left without a lookup.
 */
export async function attachMetricRowLabels(
  rows: readonly UnifiedFeedRow[],
  state: ViewerModerationState | null,
  attach: typeof attachPageLabels = attachPageLabels,
): Promise<{ labelsIncomplete: boolean }> {
  if (!state || rows.length === 0) return { labelsIncomplete: false }
  const known = state.labelIndex
  const needed = rows.filter(row => {
    if (row.source !== 'atproto' || !row.atUri) return false
    const did = rowAuthorDid(row)
    return !labelsKnownFor(known, row.atUri) || Boolean(did && !labelsKnownFor(known, did))
  })
  if (needed.length === 0) return { labelsIncomplete: false }
  try {
    await attach(needed.slice(0, MAX_METRIC_LABEL_ROWS), state)
  } catch (error) {
    console.warn('[AT Bridge] Thread metric labels unavailable:', error)
    return { labelsIncomplete: true }
  }
  return { labelsIncomplete: needed.length > MAX_METRIC_LABEL_ROWS }
}

const LABELER_DID = /^did:[a-z]+:[a-zA-Z0-9._:%-]*[a-zA-Z0-9._-]$/

/** The Pod's Settings page where the owner turns adult content on, or null. */
async function podLabelSettingsUrlFor(user: User): Promise<string | null> {
  try {
    return await podLabelSettingsUrl({ webId: user.getWebId(), token: user.token, endpoint: user.endpoint })
  } catch {
    return null
  }
}

/** The Pod's answer for Paper, kept as this session's settings so the next feed shows a change at once. */
function labelsAnswer(user: User, payload: unknown, settingsUrl: string | null) {
  const settings = parseLabelSettings(payload)
  const key = sessionKey(user)
  if (settings && key) labelSettingsCache.put(key, settings)
  const data = payload && typeof payload === 'object' && (payload as { data?: unknown }).data && typeof (payload as { data?: unknown }).data === 'object'
    ? (payload as { data: Record<string, unknown> }).data
    : (payload as Record<string, unknown> | null) ?? {}
  return { ...data, adultContentChangeable: false, settingsUrl }
}

const ADULT_CONTENT_MESSAGE =
  'Adult content is turned on or off only by you, on your Pod\'s own website (Settings, Content labels and adult content), not in apps.'

function labelsFailure(set: { status?: number | string }, error: unknown, settingsUrl: string | null, doing: 'read' | 'change') {
  if (error instanceof PodLabelsError) {
    if (error.type === ADULT_CONTENT_WEB_ONLY) {
      set.status = 403
      return apiError(ADULT_CONTENT_WEB_ONLY, ADULT_CONTENT_MESSAGE, { settingsUrl })
    }
    if (error.status === 400) {
      const message = error.body && typeof error.body === 'object' && typeof (error.body as { message?: unknown }).message === 'string'
        ? (error.body as { message: string }).message.slice(0, 300)
        : 'The Pod did not accept these label settings'
      set.status = 400
      return apiError(error.type ?? 'INVALID_LABEL_PREFERENCES', message)
    }
    if (error.status === 401 || error.status === 403) {
      set.status = 403
      return apiError('MODERATION_ACCESS_REQUIRED', 'Memory needs the moderation permission on your Pod (Settings, App permissions) for this.', { settingsUrl })
    }
  }
  console.warn(`[AT Bridge] Pod label settings ${doing} failed:`, error instanceof Error ? error.message : String(error))
  set.status = 502
  return apiError('POD_UNAVAILABLE', doing === 'read' ? 'Could not read label settings from your Pod' : 'Your Pod did not take the change. Try again.')
}

/** Handles for Bluesky authors whose name is still their DID; those that can't be read in a moment are left out. */
async function handlesOf(dids: string[]): Promise<Map<string, string>> {
  try {
    const profiles = await profilesOf(dids)
    return new Map([...profiles].flatMap(([did, profile]): Array<[string, string]> => (profile.handle ? [[did, profile.handle.slice(1)]] : [])))
  } catch (error) {
    console.warn('[AT Bridge] could not read handles:', error instanceof Error ? error.message : error)
    return new Map()
  }
}

function canonicalFeedDedupeKey(row: UnifiedFeedRow): string {
  const uri = getPostUri(row)
  return uri ?? `${row.source}:${row.id}`
}

export function dedupeFeedRows<T extends UnifiedFeedRow>(rows: T[]): T[] {
  const byKey = new Map<string, T>()
  for (const row of rows) {
    const key = canonicalFeedDedupeKey(row)
    const existing = byKey.get(key)
    if (!existing) {
      byKey.set(key, row)
      continue
    }
    // Memory's own row for a post (it has an authorId) beats a copy of the same
    // post that came back through ActivityPub, so the author can still act on it.
    const rowIsLocal = row.authorId != null
    const existingIsLocal = existing.authorId != null
    if (rowIsLocal !== existingIsLocal) {
      if (rowIsLocal) byKey.set(key, row)
      continue
    }
    if (feedSortTimestamp(row) > feedSortTimestamp(existing)) {
      byKey.set(key, row)
    }
  }
  return [...byKey.values()]
}

function hasEmbedsMedia(embeds: unknown): boolean {
  if (!embeds) return false
  if (Array.isArray(embeds)) return embeds.length > 0
  if (typeof embeds === 'object') return Object.keys(embeds as Record<string, unknown>).length > 0
  return false
}

async function applyAtprotoMediaFlags<T extends UnifiedFeedRow>(rows: T[]): Promise<T[]> {
  const atUris = [...new Set(
    rows
      // A row already known to have media needs no read.
      .filter(row => row.source === 'atproto' && row.hasMedia !== true && typeof row.atUri === 'string' && row.atUri.length > 0)
      .map(row => row.atUri as string),
  )]

  if (atUris.length === 0) {
    return rows.map(row => ({ ...row, hasMedia: row.hasMedia === true }))
  }

  const atRows = await db
    .select({ atUri: atPosts.atUri, embeds: atPosts.embeds })
    .from(atPosts)
    .where(inArray(atPosts.atUri, atUris))

  const mediaByUri = new Map<string, boolean>()
  for (const row of atRows) {
    mediaByUri.set(row.atUri, hasEmbedsMedia(row.embeds))
  }

  return rows.map(row => {
    if (row.source !== 'atproto') {
      return { ...row, hasMedia: row.hasMedia === true }
    }

    const uri = row.atUri ?? ''
    return {
      ...row,
      hasMedia: row.hasMedia === true || mediaByUri.get(uri) === true,
    }
  })
}

/**
 * Maps a raw node-postgres row (snake_case keys) to the typed UnifiedFeedRow shape.
 */
function mapDbRowToFeedRow(row: Record<string, unknown>): UnifiedFeedRow {
  const metrics = mapFeedMetricCounts(row)
  const parseDate = (v: unknown): Date | null => {
    if (!v) return null
    if (v instanceof Date) return v
    const d = new Date(v as string)
    return isNaN(d.getTime()) ? null : d
  }
  return {
    id: row['id'] as number,
    content: row['content'] as string,
    hashtags: (row['hashtags'] as string[] | null) ?? [],
    postType: row['post_type'] as 'note' | 'article',
    title: row['title'] as string | null,
    summary: row['summary'] as string | null,
    canonicalUrl: row['canonical_url'] as string | null,
    hasMedia: row['has_media'] === true,
    createdAt: parseDate(row['created_at']),
    isPublic: row['is_public'] as boolean,
    authorId: row['author_id'] as number | null,
    authorName: row['author_name'] as string,
    authorWebId: row['author_web_id'] as string,
    authorProviderEndpoint: row['author_provider_endpoint'] as string,
    authorAvatar: (row['author_avatar'] as string | null) ?? null,
    source: row['source'] as 'activitypods' | 'atproto',
    atUri: row['at_uri'] as string | null,
    objectUri: row['object_uri'] as string | null,
    replyParentUri: row['reply_parent_uri'] as string | null,
    replyRootUri: row['reply_root_uri'] as string | null,
    candidateUri: row['candidate_uri'] as string | null,
    threadParentAuthorId: row['thread_parent_author_id'] as string | null,
    threadRootAuthorId: row['thread_root_author_id'] as string | null,
    threadReplyCount: row['thread_reply_count'] as number | null,
    threadParticipantCount: row['thread_participant_count'] as number | null,
    threadLastActivityAt: parseDate(row['thread_last_activity_at']),
    likeCount: metrics.likeCount,
    quoteCount: metrics.quoteCount,
    viewerHasLiked: row['viewer_has_liked'] === true,
  }
}

/** A name that is only the account's address (an actor URL or a DID): something to replace with its real name. */
export function isAddressOnlyName(name: string, actorId: string) {
  return !name || name === actorId || /^https?:\/\//i.test(name) || name.startsWith('did:')
}

/**
 * Gives the reposters shown on a repost their names and pictures from the profile directory, and
 * else the latest post it has from that account. A repost record
 * often carries only the reposter's address, and Paper would otherwise show that address as the name.
 */
type ActorName = { name?: string | null; handle?: string | null; avatar?: string | null }

/**
 * Names and pictures for actors (ATProto DIDs and fediverse actor URIs) from the profile directory, then, for fediverse actors in `fallbackIds` that the cache can't name, the author name on the
 * latest post Memory has from them (indexed by author and time). Throws on a database error.
 */
export async function lookupActorNames(ids: readonly string[], fallbackIds: readonly string[] = [], profiles = profilesOf): Promise<Map<string, ActorName>> {
  const names = new Map<string, ActorName>()
  const unique = [...new Set(ids)]
  const dids = unique.filter(id => id.startsWith('did:'))
  const actorUris = unique.filter(id => /^https?:\/\//i.test(id))
  if (dids.length === 0 && actorUris.length === 0) return names

  for (const [id, profile] of await profiles([...dids, ...actorUris])) {
    names.set(id, { name: profile.name || profile.handle?.replace(/^@/, '').split('@')[0], handle: profile.handle, avatar: profile.avatar })
  }

  const unnamed = fallbackIds.filter(id => /^https?:\/\//i.test(id) && !names.get(id)?.name)
  if (unnamed.length > 0) {
    const remoteAuthors = await db.execute(sql`
      SELECT DISTINCT ON (author_web_id) author_web_id AS id, author_name AS name
      FROM ap_remote_posts
      WHERE author_web_id = ANY(${sqlTextArray([...new Set(unnamed)])})
      ORDER BY author_web_id, created_at DESC
    `)
    const remoteRows = Array.isArray(remoteAuthors) ? remoteAuthors : ((remoteAuthors as { rows?: unknown[] }).rows ?? [])
    for (const row of remoteRows as Array<{ id?: string; name?: string }>) {
      if (row.id) names.set(row.id, { ...names.get(row.id), name: row.name })
    }
  }
  return names
}

async function nameRepostActors(repostGroups: Map<string, RepostGroup>) {
  const shown = [...repostGroups.values()].flatMap(group => group.actors)
  // Reposters missing a real name or a picture; a name that is more than an address is never replaced.
  const ids = [...new Set(shown
    .filter(actor => isAddressOnlyName(actor.displayName, actor.actorId) || !actor.avatar)
    .map(actor => actor.actorId))]
  if (ids.length === 0) return

  // Fediverse reposters whose shown name is still an address may fall back to the name on their latest post.
  const addressOnly = ids.filter(id => shown.some(actor => actor.actorId === id && isAddressOnlyName(actor.displayName, actor.actorId)))
  let names: Map<string, ActorName>
  try {
    // Only what is stored: these are all the candidates; the page that is shown gets the rest (withAuthorProfiles).
    names = await lookupActorNames(ids, addressOnly, storedProfilesOf)
  } catch (error) {
    // Names are a nicety: the reposts still show, with the address Paper can shorten.
    console.warn('[AT Bridge] could not name reposters:', error instanceof Error ? error.message : error)
    return
  }

  for (const actor of shown) {
    const found = names.get(actor.actorId)
    if (found?.name && isAddressOnlyName(actor.displayName, actor.actorId) && !isAddressOnlyName(found.name, actor.actorId)) {
      actor.displayName = found.name
    }
    if (found?.avatar && !actor.avatar) actor.avatar = found.avatar
  }
}

function applyRepostGroupToRow(row: UnifiedFeedRow, repostGroup: RepostGroup): UnifiedFeedRow {
  return {
    ...row,
    repostGroup,
    repostCount: repostGroup.count,
    viewerHasReposted: repostGroup.viewerHasReposted,
    feedSortAt: repostGroup.boostedAt > (row.feedSortAt ?? row.createdAt ?? new Date(0))
      ? repostGroup.boostedAt
      : row.feedSortAt,
  }
}

function mergeRepostRows(baseRows: UnifiedFeedRow[], repostRows: UnifiedFeedRow[], fetchLimit: number): UnifiedFeedRow[] {
  const byUri = new Map<string, UnifiedFeedRow>()
  const fallbackRows: UnifiedFeedRow[] = []

  for (const row of baseRows) {
    const uri = getPostUri(row)
    const normalized = { ...row, feedSortAt: row.feedSortAt ?? row.createdAt }
    if (uri) byUri.set(uri, normalized)
    else fallbackRows.push(normalized)
  }

  for (const row of repostRows) {
    const uri = getPostUri(row)
    if (!uri) {
      fallbackRows.push(row)
      continue
    }

    const existing = byUri.get(uri)
    if (!existing) {
      byUri.set(uri, row)
      continue
    }

    if (row.repostGroup) {
      byUri.set(uri, applyRepostGroupToRow(existing, row.repostGroup))
    }
  }

  return [...byUri.values(), ...fallbackRows]
    .sort((a, b) => feedSortTimestamp(b) - feedSortTimestamp(a))
    .slice(0, fetchLimit)
}

async function loadRepostCandidateRows(params: {
  fetchLimit: number
  source?: string | null
  hashtag?: string | null
  sinceDate?: Date | null
  viewerIds?: ReadonlySet<string>
  followedAuthorIds?: readonly string[]
  /** People whose reposts are left out, in lower case. */
  hiddenReposters?: ReadonlySet<string>
  /** Says that the reader has gone: nothing more is then looked up. */
  signal?: AbortSignal
}): Promise<UnifiedFeedRow[]> {
  const { fetchLimit, source, hashtag, sinceDate, viewerIds = new Set<string>(), followedAuthorIds, hiddenReposters, signal } = params
  const normalizedFollowed = followedAuthorIds
    ? [...new Set(followedAuthorIds.map(id => id.trim()).filter(id => id.length > 0))]
    : []

  const recordFilters: SQL[] = [
    eq(atRecords.isActive, true),
    inArray(atRecords.collection, [...REPOST_RECORD_COLLECTIONS]),
    // A relay announcing the posts it passes on reposts nothing. Such rows are no longer written; the old ones age out.
    sql`${atRecords.sourceRelay} IS DISTINCT FROM ${atRecords.authorDid}`,
  ]
  if (sinceDate) {
    recordFilters.push(gt(atRecords.createdAt, sinceDate))
  }
  if (normalizedFollowed.length > 0) {
    recordFilters.push(sql`${atRecords.authorDid} = ANY(${sqlTextArray(normalizedFollowed)})`)
  }
  if (hiddenReposters?.size) {
    recordFilters.push(sql`lower(${atRecords.authorDid}) <> ALL(${sqlTextArray([...hiddenReposters])})`)
  }

  const newest = Math.min(500, fetchLimit * 5)
  const readRecords = (collection?: string) => db
    .select({
      authorId: atRecords.authorDid,
      authorDisplayName: atIdentities.handle,
      collection: atRecords.collection,
      record: atRecords.record,
      createdAt: atRecords.createdAt,
      repostUri: atRecords.atUri,
    })
    .from(atRecords)
    .leftJoin(atIdentities, eq(atRecords.authorDid, atIdentities.did))
    .where(and(...recordFilters, collection ? eq(atRecords.collection, collection) : undefined))
    .orderBy(desc(atRecords.createdAt))
    .limit(newest)
  // Everyone's reposts are read one collection at a time: the index then hands over the newest, where both at once have
  // Postgres sort every repost there is. Those of a few people are found by who made them.
  const boostRecords = withoutBlockedReposters(normalizedFollowed.length
    ? await readRecords()
    : (await Promise.all(REPOST_RECORD_COLLECTIONS.map(readRecords))).flat()
      // Newest first, and one without a date before all others, as Postgres orders them.
      .sort((a, b) => (b.createdAt?.getTime() ?? Infinity) - (a.createdAt?.getTime() ?? Infinity) || 0)
      .slice(0, newest), !normalizedFollowed.length)

  // Someone reposted a Bridgy Fed copy: the original is shown as reposted, where the feed can hold it.
  const originals = !source || source === 'all'
    ? await originalsOfCopies([...new Set(boostRecords.map(row => extractRepostSubjectUri(row.record)).filter((uri): uri is string => !!uri))])
    : undefined
  const repostGroups = groupRepostsBySubject(boostRecords as RepostRecordInput[], viewerIds, undefined, originals)
  if (repostGroups.size === 0) return []
  await nameRepostActors(repostGroups)

  const subjectUris = [...repostGroups.keys()]
  const atSubjects = subjectUris.filter(uri => uri.startsWith('at://'))
  const apSubjects = subjectUris.filter(uri => !uri.startsWith('at://'))
  const subjectConditions: SQL[] = []

  if (atSubjects.length > 0) subjectConditions.push(inArray(unifiedFeedCandidatesView.atUri, atSubjects))
  if (apSubjects.length > 0) subjectConditions.push(inArray(unifiedFeedCandidatesView.objectUri, apSubjects))
  if (subjectConditions.length === 0) return []

  const rowFilters: SQL[] = [
    subjectConditions.length === 1 ? subjectConditions[0] : or(...subjectConditions)!,
    eq(unifiedFeedCandidatesView.isPublic, true),
  ]

  if (source && source !== 'all') {
    rowFilters.push(eq(unifiedFeedCandidatesView.source, source))
  }

  const normalizedTag = hashtag ? normalizeHashtag(hashtag) : null
  if (normalizedTag) {
    rowFilters.push(hasHashtag(sql`${unifiedFeedCandidatesView.hashtags}`, sql`${unifiedFeedCandidatesView.content}`, normalizedTag))
  }

  signal?.throwIfAborted()
  const rows = (await db
    .select()
    .from(unifiedFeedCandidatesView)
    .where(and(...rowFilters))) as UnifiedFeedRow[]

  const repostRows: UnifiedFeedRow[] = []
  for (const row of rows) {
    const uri = getPostUri(row)
    const repostGroup = uri ? repostGroups.get(uri) : null
    if (!repostGroup) continue
    repostRows.push({
        ...row,
        repostGroup,
        repostCount: repostGroup.count,
        viewerHasReposted: repostGroup.viewerHasReposted,
        feedSortAt: repostGroup.boostedAt,
    })
  }

  return repostRows
}

/**
 * Posts with this hashtag, also when only their text has it: the candidates view reads tags from a Bluesky post's
 * facets only. In the text the tag must end there, so #art doesn't bring in #artist. No index serves this, so only
 * for a few posts already picked by address.
 */
function hasHashtag(hashtags: SQL, content: SQL, tag: string): SQL {
  return sql`(${taggedWith(hashtags, tag)} OR ${content} ~* ${`${tag}(?![[:alnum:]_])`})`
}

/**
 * Whether the viewer reposted each of these posts, and how often it was reposted on ATProto as far as Memory knows. A
 * repost made here has no index by post, so only the viewer's own is looked up, by the address it is stored under.
 */
async function repostsOf(uris: readonly string[], viewerIds: ReadonlySet<string>): Promise<Map<string, { count: number, viewer: boolean }>> {
  const viewers = [...viewerIds]
  const madeHere = viewers.flatMap(id => uris.map(uri => canonicalEngagementUri('repost', id, uri)))
  const { rows } = await db.execute(sql`
    SELECT uri, COUNT(DISTINCT LOWER(author_did))::integer AS count,
      BOOL_OR(LOWER(author_did) = ANY(${sqlTextArray(viewers.map(id => id.toLowerCase()))})) AS viewer
    FROM (
      SELECT record #>> '{subject,uri}' AS uri, author_did FROM at_records
      WHERE (record #>> '{subject,uri}') = ANY(${sqlTextArray(uris)}) AND collection = 'app.bsky.feed.repost' AND is_active = true
      UNION ALL
      SELECT record #>> '{object,canonicalObjectId}', author_did FROM at_records
      WHERE at_uri = ANY(${sqlTextArray(madeHere)}) AND collection = 'canonical.share' AND is_active = true
    ) reposts
    GROUP BY uri`)
  return new Map((rows as { uri: string, count: number, viewer: boolean }[]).map(row => [row.uri, { count: Number(row.count), viewer: row.viewer === true }]))
}

/** What the viewer hides, or what is known of it when their Pod doesn't say in time, for feedPostsByUri. */
export const readFeedModeration = (user: any) => safeResolveViewerModerationState(user, 'feed')

/**
 * These posts as the viewer sees them in a feed (their blocks, mutes, filters, labels and settings applied), in the
 * order given. Posts Memory doesn't have are left out. Throws when the Pod can't say what the viewer hides, unless
 * `lastKnown` allows what is known without it, as GET /at/feed does; without moderation access on the Pod only the
 * blocks Memory knows of apply, as in the feeds. `context` is the view the viewer's filters are for.
 */
export async function feedPostsByUri(
  uris: readonly string[],
  user: any,
  /** counts: what Bluesky has just said of these posts, by address. */
  { context = 'public', lastKnown = false, counts, moderation, publicFeed }: {
    context?: FilterContext, lastKnown?: boolean, counts?: ReadonlyMap<string, StatedCounts>
    /** From readFeedModeration, when it was asked for before the posts were known. */
    moderation?: ReturnType<typeof readFeedModeration>
    /** The posts were picked for everyone, such as what is popular. */
    publicFeed?: boolean
  } = {},
): Promise<UnifiedFeedResponseItem[]> {
  if (!uris.length) return []
  const viewerIds = extractCurrentUserIds(user)
  const [moderationState, found, reposts] = await Promise.all([
    moderation ?? (lastKnown ? readFeedModeration(user) : resolveViewerModerationState(user).catch((error) => {
      if (error instanceof ViewerModerationLookupError && error.status === 403) return moderationWithoutPod(user)
      throw error
    })),
    queryFeedCandidates({ fetchLimit: uris.length * 2, uris, viewerIds, publicFeed }),
    repostsOf(uris, viewerIds),
  ])
  for (const row of found) {
    const known = reposts.get(getPostUri(row) ?? '')
    if (known) Object.assign(row, { repostCount: known.count, viewerHasReposted: known.viewer })
  }
  const rows = dedupeFeedRows(found)
  const unnamed = [...new Set(rows.filter(row => row.authorName === row.authorWebId && row.authorWebId.startsWith('did:')).map(row => row.authorWebId))]
  if (unnamed.length) {
    const handles = await handlesOf(unnamed)
    for (const row of rows) row.authorName = handles.get(row.authorWebId) ?? row.authorName
  }

  const { visible, media } = await moderateFeedRows(rows, moderationState && { ...moderationState, filterContext: context })
  const place = new Map(uris.map((uri, index) => [uri, index]))
  const ordered = visible.sort((a, b) => (place.get(getPostUri(a) ?? '') ?? 0) - (place.get(getPostUri(b) ?? '') ?? 0))
  const metrics = loadViewerThreadMetricsByRootUri(
    countedUris(ordered), moderationState,
  ).catch((error) => {
    console.warn('[AT Bridge] Thread metrics unavailable for listed posts:', error)
    return new Map<string, ViewerThreadMetrics>()
  })
  return attachDetails(ordered.map(mapFeedItemForResponse), {
    media,
    origin: countsWith(metrics),
    context: items => attachContext(items, moderationState && { ...moderationState, filterContext: context }, viewerIds),
    counts: { bluesky: counts },
  })
}

/**
 * Fast feed query using MATERIALIZED CTEs to push LIMIT before thread joins.
 * Prevents PostgreSQL from scanning all 3M+ rows before applying LIMIT — a
 * 530× improvement over the equivalent view-based query (36 s → ~70 ms).
 */
export async function queryFeedCandidates(params: {
  fetchLimit: number
  source?: string | null
  hashtag?: string | null
  /** With `hashtag`: also posts that have these words, or write the hashtag another way (see hashtagSpellings). */
  words?: string | null
  /** Posts with any of these hashtags (written as normalizeHashtag does); reposts of them are not added. */
  anyHashtag?: readonly string[]
  /** With `anyHashtag`: also posts that have any of these words or phrases. */
  anyWords?: readonly string[]
  sinceDate?: Date | null
  viewerIds?: ReadonlySet<string>
  followedAuthorIds?: readonly string[]
  /** False: only posts of their own by `followedAuthorIds`. */
  reposts?: boolean
  /** People whose reposts are left out, in lower case. */
  hiddenReposters?: ReadonlySet<string>
  /** All that the feed holds, when this looks up only a part of it: a copy also gives way to an original in another part. */
  partOf?: { authorIds: readonly string[], tags: readonly string[], words: readonly string[] }
  keysetCursor?: FeedCursorPayload | null
  /** Only these posts, by object URI or at:// address; reposts of them are not added. */
  uris?: readonly string[]
  /** Only posts with a video for Clips. */
  clips?: ClipsWanted
  /** For `uris` that nobody chose, such as what is popular: posts of limited servers stay out. */
  publicFeed?: boolean
  /** Says that the reader has gone: what is still being looked up is then ended. Only for an answer that is theirs alone. */
  signal?: AbortSignal
}): Promise<UnifiedFeedRow[]> {
  const { fetchLimit, source, hashtag, words, anyHashtag, anyWords, reposts = !anyHashtag, hiddenReposters, sinceDate, viewerIds, followedAuthorIds, partOf, keysetCursor, uris, clips, publicFeed, signal } = params
  const includeAt = !source || source === 'all' || source === 'atproto'
  const includeAp = !source || source === 'all' || source === 'activitypods'
  const normalizedTag = hashtag ? normalizeHashtag(hashtag) : null
  // Not something that can be a hashtag: no post has it (and never every post, as with no filter).
  if (hashtag && !normalizedTag) return []
  const tags = normalizedTag ? [normalizedTag] : [...(anyHashtag ?? [])]
  const wanted: HashtagMatch = { tags, words: normalizedTag && words ? await hashtagSpellings(normalizedTag, words) : anyWords, viewerIds }
  const byTopic = tags.length > 0 || !!wanted.words?.length
  const normalizedFollowed = followedAuthorIds
    ? [...new Set(followedAuthorIds.map(id => id.trim()).filter(id => id.length > 0))]
    : []

  const atFilters: SQL[] = [sql`ap.is_public = true`]
  // A post for fewer people than everyone shows to its own author, and to nobody else here.
  const apFilters: SQL[] = [viewerIds?.size
    ? sql`(p.is_public = true OR u.web_id = ANY(${sqlTextArray([...viewerIds])}))`
    : sql`p.is_public = true`]
  const apRemoteFilters: SQL[] = [sql`apr.is_public = true`]

  if (byTopic) {
    // By the stored hashtags and the words index: a search through the text itself would read every post.
    atFilters.push(matchesHashtag('at_posts', sql`ap`, wanted))
    apFilters.push(matchesHashtag('posts', sql`p`, wanted))
    apRemoteFilters.push(matchesHashtag('ap_remote_posts', sql`apr`, wanted))
  }
  if (clips) {
    atFilters.push(blueskyVideo(sql`ap.embeds`))
    apRemoteFilters.push(fediverseVideo(sql`apr.attachments`))
    // Bluesky's records don't say how long a video is, nor do most servers: Paper leaves out those that prove too long.
    if (!clips.anyLength) apRemoteFilters.push(sql`(NOT ${fediverseTooLong(sql`apr.attachments`)} OR apr.object_uri = ANY(${sqlTextArray(clips.popular)}))`)
    // Also those not marked processed yet, as in every feed: being shown is what has them read back (attachMemoryPostMedia).
    apFilters.push(sql`EXISTS (SELECT 1 FROM media_attachments m WHERE m.post_id = p.id AND m.kind = 'video' AND m.state IN ('uploaded', 'processing', 'ready')
      AND (${clips.anyLength} OR m.duration_ms IS NULL OR m.duration_ms <= ${CLIP_SECONDS * 1000} OR p.object_uri = ANY(${sqlTextArray(clips.popular)})))`)
  }
  if (sinceDate) {
    atFilters.push(sql`ap.created_at > ${sinceDate}`)
    apFilters.push(sql`p.created_at > ${sinceDate}`)
    apRemoteFilters.push(sql`apr.created_at > ${sinceDate}`)
  }

  if (uris) {
    atFilters.push(sql`ap.at_uri = ANY(${sqlTextArray(uris)})`)
    apFilters.push(sql`p.object_uri = ANY(${sqlTextArray(uris)})`)
    apRemoteFilters.push(sql`apr.object_uri = ANY(${sqlTextArray(uris)})`)
  }

  if (normalizedFollowed.length > 0) {
    atFilters.push(sql`ap.author_did = ANY(${sqlTextArray(normalizedFollowed)})`)
    apFilters.push(sql`u.web_id = ANY(${sqlTextArray(normalizedFollowed)})`)
    apRemoteFilters.push(sql`apr.author_web_id = ANY(${sqlTextArray(normalizedFollowed)})`)
  }

  if (keysetCursor) {
    const cursorTs = keysetCursor.createdAt
    const cursorId = keysetCursor.id
    atFilters.push(sql`(
      LEAST(ap.created_at, NOW()) < ${cursorTs}::timestamptz
      OR (LEAST(ap.created_at, NOW()) = ${cursorTs}::timestamptz AND ap.id < ${cursorId})
    )`)
    apFilters.push(sql`(
      p.created_at < ${cursorTs}::timestamptz
      OR (p.created_at = ${cursorTs}::timestamptz AND p.id < ${cursorId})
    )`)
    apRemoteFilters.push(sql`(
      LEAST(apr.created_at, NOW()) < ${cursorTs}::timestamptz
      OR (LEAST(apr.created_at, NOW()) = ${cursorTs}::timestamptz AND apr.id < ${cursorId})
    )`)
  }

  // People someone follows and posts asked for by address are chosen; anything else is a public feed.
  const open = publicFeed ?? (!uris && normalizedFollowed.length === 0)
  const fromLeftOut = leftOutSql(sql`lower(apr.author_domain)`, open)
  const copyOfLeftOut = leftOutSql(bridgedHostSql(sql`ai.handle`), open)
  if (fromLeftOut) apRemoteFilters.push(sql`NOT ${fromLeftOut}`)
  if (copyOfLeftOut) atFilters.push(sql`NOT ${copyOfLeftOut}`)

  const atWhere = sql.join(atFilters, sql` AND `)
  const apWhere = sql.join(apFilters, sql` AND `)
  const apRemoteWhere = sql.join(apRemoteFilters, sql` AND `)

  const cteFragments: SQL[] = []
  const unionArms: SQL[] = []
  // A Bridgy Fed copy gives way to its original, and the second of a pair to the first, except in a view of one network or when asked for by address.
  const holding = (topic: HashtagMatch) => topic.tags.length || topic.words?.length
    ? (table: PostTable, alias: SQL) => matchesHashtag(table, alias, topic)
    : undefined
  const reach = !includeAt || !includeAp || uris ? null
    : partOf ? { authorIds: partOf.authorIds, holds: holding({ tags: partOf.tags, words: partOf.words, viewerIds }), either: true }
    : { authorIds: normalizedFollowed, holds: holding(wanted) }

  if (includeAt) {
    cteFragments.push(sql`at_limited AS MATERIALIZED (
      SELECT
        ap.id, ap.content, COALESCE(ap.hashtags, ARRAY[]::text[]) AS hashtags,
        ap.post_type, ap.title, ap.summary, ap.canonical_url,
        (CASE
          WHEN jsonb_typeof(ap.embeds) = 'array' THEN jsonb_array_length(ap.embeds) > 0
          WHEN jsonb_typeof(ap.embeds) = 'object' THEN ap.embeds <> '{}'::jsonb
          ELSE false
        END) AS has_media,
        ap.created_at, ap.is_public,
        NULL::integer AS author_id,
        COALESCE(ai.handle, ap.author_did) AS author_name,
        ap.author_did AS author_web_id,
        ''::text AS author_provider_endpoint,
        'atproto'::text AS source,
        ap.at_uri, NULL::text AS object_uri,
        ap.reply_parent_uri, ap.reply_root_uri,
        ap.at_uri AS candidate_uri
      FROM at_posts ap
      LEFT JOIN at_identities ai ON ap.author_did = ai.did
      WHERE ${atWhere}
      -- The same order as by LEAST(created_at, NOW()), which no index serves: posts dated ahead come first either way.
      ORDER BY ap.created_at DESC
      LIMIT ${fetchLimit}
    )`)
    unionArms.push(sql`SELECT * FROM at_limited c WHERE ${reach ? notCopyOfApPost(reach) : sql`true`}`)
  }

  if (includeAp) {
    cteFragments.push(sql`ap_limited AS MATERIALIZED (
      SELECT
        p.id, p.content, p.hashtags,
        p.post_type, p.name AS title, p.summary,
        COALESCE(p.canonical_url, p.object_uri) AS canonical_url,
        false AS has_media,
        p.created_at, p.is_public, p.author_id,
        u.name AS author_name, u.web_id AS author_web_id,
        u.provider_endpoint AS author_provider_endpoint,
        'activitypods'::text AS source,
        NULL::varchar AS at_uri, p.object_uri,
        p.reply_parent_uri, p.reply_root_uri,
        p.object_uri AS candidate_uri
      FROM posts p
      JOIN users u ON p.author_id = u.id
      WHERE ${apWhere}
      ORDER BY p.created_at DESC
      LIMIT ${fetchLimit}
    )`)
    unionArms.push(sql`SELECT * FROM ap_limited c WHERE ${reach ? notCopyOfAtPost(reach) : sql`true`}`)

    cteFragments.push(sql`ap_remote_limited AS MATERIALIZED (
      SELECT
        apr.id, apr.content,
        COALESCE(apr.hashtags, ARRAY[]::text[]) AS hashtags,
        apr.post_type, apr.title, apr.summary,
        COALESCE(apr.canonical_url, apr.object_uri) AS canonical_url,
        false AS has_media,
        LEAST(apr.created_at, NOW()) AS created_at,
        apr.is_public, NULL::integer AS author_id,
        apr.author_name, apr.author_web_id,
        COALESCE(apr.author_domain, '')::text AS author_provider_endpoint,
        'activitypods'::text AS source,
        NULL::varchar AS at_uri, apr.object_uri,
        apr.reply_parent_uri, apr.reply_root_uri,
        apr.object_uri AS candidate_uri
      FROM ap_remote_posts apr
      WHERE ${apRemoteWhere}
      ORDER BY apr.created_at DESC
      LIMIT ${fetchLimit}
    )`)
    unionArms.push(sql`SELECT * FROM ap_remote_limited c WHERE ${reach ? notCopyOfAtPost(reach) : sql`true`}`)
  }

  cteFragments.push(sql`combined AS MATERIALIZED (
    ${sql.join(unionArms, sql` UNION ALL `)}
  )`)

  cteFragments.push(sql`candidate_uris AS MATERIALIZED (
    SELECT DISTINCT c.candidate_uri
    FROM combined c
    WHERE c.candidate_uri IS NOT NULL
  )`)

  // Native Bluesky likes plus likes made in this app (canonical.reaction rows owned by MemoryLike).
  const viewerIdList = [...(viewerIds ?? [])].map(id => id.toLowerCase())
  const viewerLiked = viewerIdList.length
    ? sql`BOOL_OR(LOWER(ar.author_did) IN (${sql.join(viewerIdList.map(id => sql`${id}`), sql`, `)}))`
    : sql`false`
  cteFragments.push(sql`like_counts AS MATERIALIZED (
    SELECT
      ar.record #>> '{subject,uri}' AS subject_uri,
      -- One per person: an app like and its Bluesky echo share the same author.
      COUNT(DISTINCT LOWER(ar.author_did))::integer AS like_count,
      ${viewerLiked} AS viewer_liked
    FROM at_records ar
    WHERE ar.is_active = true
      AND (
        ar.collection = 'app.bsky.feed.like'
        OR (ar.collection = 'canonical.reaction' AND ar.record->>'_ingestContract' = 'MemoryLike')
      )
      AND (ar.record #>> '{subject,uri}') IN (SELECT candidate_uri FROM candidate_uris)
    GROUP BY 1
  )`)

  cteFragments.push(sql`quote_counts AS MATERIALIZED (
    SELECT subject_uri, SUM(quote_count)::integer AS quote_count
    FROM (
      -- AT Protocol quote-posts (embed paths)
      SELECT
        COALESCE(
          ap.embeds #>> '{record,uri}',
          ap.embeds #>> '{record,record,uri}',
          ap.embeds #>> '{embed,record,uri}',
          ap.embeds #>> '{embed,record,record,uri}'
        ) AS subject_uri,
        COUNT(*)::integer AS quote_count
      FROM at_posts ap
      WHERE ap.is_public = true
        AND COALESCE(
          ap.embeds #>> '{record,uri}',
          ap.embeds #>> '{record,record,uri}',
          ap.embeds #>> '{embed,record,uri}',
          ap.embeds #>> '{embed,record,record,uri}'
        ) IS NOT NULL
        AND COALESCE(
          ap.embeds #>> '{record,uri}',
          ap.embeds #>> '{record,record,uri}',
          ap.embeds #>> '{embed,record,uri}',
          ap.embeds #>> '{embed,record,record,uri}'
        ) IN (SELECT candidate_uri FROM candidate_uris)
      GROUP BY 1
      UNION ALL
      -- ActivityPub native quote-posts (quoteUrl / FEP-e232 / Misskey fields)
      SELECT
        apr.quoted_post_uri AS subject_uri,
        COUNT(*)::integer AS quote_count
      FROM ap_remote_posts apr
      WHERE apr.is_public = true AND apr.quoted_post_uri IS NOT NULL
        AND apr.quoted_post_uri IN (SELECT candidate_uri FROM candidate_uris)
      GROUP BY 1
    ) sub
    GROUP BY subject_uri
  )`)

  const fullQuery = sql`
    WITH ${sql.join(cteFragments, sql`, `)}
    SELECT
      c.*,
      te.parent_author_id AS thread_parent_author_id,
      te.root_author_id   AS thread_root_author_id,
      ts.reply_count      AS thread_reply_count,
      ts.participant_count AS thread_participant_count,
      ts.last_activity_at AS thread_last_activity_at,
      COALESCE(lc.like_count, 0)::integer AS like_count,
      COALESCE(lc.viewer_liked, false) AS viewer_has_liked,
      COALESCE(qc.quote_count, 0)::integer AS quote_count
    FROM combined c
    LEFT JOIN thread_edges te ON te.item_uri = c.candidate_uri
    LEFT JOIN thread_stats  ts ON ts.root_uri = COALESCE(te.root_uri, c.candidate_uri)
    LEFT JOIN like_counts lc ON lc.subject_uri = c.candidate_uri
    LEFT JOIN quote_counts qc ON qc.subject_uri = c.candidate_uri
    ORDER BY LEAST(c.created_at, NOW()) DESC
    LIMIT ${fetchLimit}
  `

  const [result, repostRows] = await Promise.all([
    whileWanted(signal, on => on.execute(fullQuery)),
    uris || !reposts ? [] : loadRepostCandidateRows({ signal, fetchLimit, source, hashtag, sinceDate, viewerIds, followedAuthorIds, hiddenReposters }),
  ])
  const rows = (result as unknown as { rows: Record<string, unknown>[] }).rows
  const postRows = withoutBlockedServers(rows.map(mapDbRowToFeedRow), open)
  if (uris || !reposts) return postRows

  // Following who reposts something isn't following who wrote it: a limited server's post needs the latter.
  const chosen = new Set(normalizedFollowed)
  const shared = withoutBlockedServers(repostRows, row => !chosen.has(row.authorWebId))
  return mergeRepostRows(postRows, clips ? await onlyClips(shared, clips, viewerIds) : shared, fetchLimit)
}

interface ClipsWanted { popular: readonly string[], anyLength: boolean }

/**
 * For You: posts by the people someone follows (and their own, and what those people reposted) together with public
 * posts that have a hashtag they follow. A post there only for its hashtag says which one, in viaHashtag.
 */
async function queryForYouCandidates(
  params: Omit<Parameters<typeof queryFeedCandidates>[0], 'followedAuthorIds' | 'hashtag' | 'anyHashtag' | 'uris'>,
  followedIds: ReadonlySet<string>,
  followedTags: ReadonlySet<string>,
): Promise<UnifiedFeedRow[]> {
  const tags = [...followedTags].map(normalizeHashtag).filter((tag): tag is string => !!tag)
  const [byPeople, byTag, popular] = await Promise.all([
    followedIds.size ? queryFeedCandidates({ ...params, followedAuthorIds: [...followedIds] }) : [],
    tags.length ? queryFeedCandidates({ ...params, anyHashtag: tags }) : [],
    // In Clips, For You has what is popular too.
    params.clips?.popular.length ? queryFeedCandidates({ ...params, uris: params.clips.popular, publicFeed: true }) : [],
  ])
  const fromPeople = new Set(byPeople.map(canonicalFeedDedupeKey))
  const wanted = new Set(tags)
  return [...byPeople, ...byTag.map((row) => {
    if (followedIds.has(row.authorWebId) || fromPeople.has(canonicalFeedDedupeKey(row))) return row
    const tag = row.hashtags.map(normalizeHashtag).find(name => name && wanted.has(name))
    return tag ? { ...row, viaHashtag: tag.slice(1) } : row
  }), ...popular].sort(compareFeedRowsNewestFirst)
}

/** The public ones of these posts, by address, with only what their meaning is read from. Blocks and mutes don't matter: nothing of them is shown. */
export async function readablePosts(uris: readonly string[]): Promise<Map<string, ReadablePost>> {
  if (!uris.length) return new Map()
  const view = unifiedFeedCandidatesView
  // One address at a time: asked for either in one go, the database reads every post there is.
  const of = async (address: typeof view.atUri | typeof view.objectUri, wanted: string[]) => wanted.length
    ? db.select({
        content: view.content, title: view.title, hashtags: view.hashtags, authorWebId: view.authorWebId, isPublic: view.isPublic, atUri: view.atUri, objectUri: view.objectUri,
      }).from(view).where(and(eq(view.isPublic, true), sql`${address} = ANY(${sqlTextArray(wanted)})`))
    : []
  const rows = (await Promise.all([
    of(view.atUri, uris.filter(uri => uri.startsWith('at://'))), of(view.objectUri, uris.filter(uri => !uri.startsWith('at://'))),
  ])).flat()
  return new Map(rows.flatMap(({ objectUri, ...post }) =>
    [post.atUri, objectUri].filter((uri): uri is string => !!uri).map(uri => [uri, { ...post, hashtags: post.hashtags ?? [] } as ReadablePost] as const)))
}

/** Those of the posts that have a video for Clips. */
async function onlyClips(rows: UnifiedFeedRow[], clips: ClipsWanted, viewerIds?: ReadonlySet<string>): Promise<UnifiedFeedRow[]> {
  const uris = rows.map(getPostUri).filter((uri): uri is string => !!uri)
  if (!uris.length) return []
  const found = new Set((await queryFeedCandidates({ fetchLimit: uris.length * 2, uris, viewerIds, clips })).map(getPostUri))
  return rows.filter(row => found.has(getPostUri(row)))
}

/** What the rows' reply counts are read for: each post itself, and the one its thread starts with. */
/** See readMissingParents: those the viewer may see, ready to go with the page. A failed read only leaves them out. */
async function readThreadParents(
  page: ModerationReadyRow[],
  rootRow: Pick<UnifiedFeedRow, 'atUri' | 'objectUri'> | undefined,
  tree: ThreadTree,
  moderationState: ViewerModerationState | null,
  user: Parameters<typeof extractCurrentUserIds>[0],
  /** What the first post's author adds to it, which the thread starts with. */
  continuation: string[],
  /** The thread's replies, read already, and the addresses of those whose labels and blocks were asked for first. */
  thread: Pick<ReadReplies, 'rows'> & { first: ReadonlySet<string> },
): Promise<{ rows: ModerationReadyRow[]; media: Map<number, FeedMediaItem[]> | null }> {
  try {
    const rootUris = [...new Set([...tree.roots, rootRow?.atUri, rootRow?.objectUri].filter((uri): uri is string => !!uri))]
    const read = byAddress(thread.rows)
    const found = await readMissingParents<UnifiedFeedRow>(page, rootUris, async (uris) => {
      const missing = uris.filter(uri => !read.has(uri))
      // A post written here and its copy share an address.
      const more = missing.length ? asShown(await queryFeedCandidates({ fetchLimit: missing.length * 2, uris: missing, viewerIds: extractCurrentUserIds(user) }), tree) : []
      return [...new Set(uris.flatMap(uri => read.get(uri) ?? [])), ...more]
        .sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0) || b.id - a.id)
    }, tree.answers && new Set(tree.answers), continuation)
    const [{ rows, media }] = await Promise.all([
      prepareRowsForModeration(found),
      attachPublicBlocks(found.filter(row => !thread.first.has(getPostUri(row) ?? '')), moderationState),
    ])
    await attachPageLabels(rows, moderationState)
    return { rows: rows.filter(row => !rowHiddenForViewer(row, moderationState)), media }
  } catch (error) {
    console.warn('[AT Bridge] Replies further up the thread unavailable:', error)
    return { rows: [], media: new Map() }
  }
}

function countedUris(rows: UnifiedFeedRow[]): string[] {
  return rows.flatMap(row => [getThreadRootUri(row), getPostUri(row)]).filter((value): value is string => !!value)
}

/** The rows of an opened thread; by its first post alone when it has too many answers to walk through. */
const inThreadTree = ({ roots, answers }: ThreadTree): SQL => answers
  // By the two addresses, of which a row has one: "candidate_uri" is worked out from them, so asking by it reads every post there is.
  ? answers.length ? sql`(${unifiedFeedCandidatesView.atUri} = ANY(${sqlTextArray(answers)}) OR ${unifiedFeedCandidatesView.objectUri} = ANY(${sqlTextArray(answers)}))` : sql`false`
  : or(inArray(unifiedFeedCandidatesView.replyRootUri, roots), inArray(unifiedFeedCandidatesView.replyParentUri, roots))!

type ReadReplies = { rows: ModerationReadyRow[]; media: Map<number, FeedMediaItem[]> | null }

/**
 * The public replies that `which` finds, newest first and as the thread shows them, with what deciding on them needs: their
 * safety and media, who of their authors blocks the viewer, and the labels of the newest MAX_METRIC_LABEL_ROWS. Labels are
 * read by each post's CID, which the safety read fills in; the blocks don't wait for either. Those that `needed` picks have
 * both asked for first, and aren't held back by that limit.
 */
async function readCountedRows(
  which: SQL,
  moderationState: ViewerModerationState | null,
  tree?: ThreadTree,
  { needed, done = () => undefined }: { needed?: (rows: UnifiedFeedRow[]) => Promise<ReadonlySet<UnifiedFeedRow>>, done?: (part: string) => void } = {},
): Promise<ReadReplies> {
  const found = (await db
    .select()
    .from(unifiedFeedCandidatesView)
    .where(and(which, eq(unifiedFeedCandidatesView.isPublic, true), notEchoOfOwnPost(unifiedFeedCandidatesView)))
    .orderBy(desc(unifiedFeedCandidatesView.createdAt), desc(unifiedFeedCandidatesView.id))) as UnifiedFeedRow[]
  const shown = tree ? asShown(found, tree) : found
  const first = await needed?.(shown)
  done('rows')
  const isFirst = shown.map(row => first?.has(row) === true)
  const split = <T>(rows: readonly T[]) => [rows.filter((_, index) => isFirst[index]), rows.filter((_, index) => !isFirst[index])] as const
  const [firstPeople, otherPeople] = split(shown)
  const [prepared] = await Promise.all([
    prepareRowsForModeration(shown).then(async (ready) => {
      const [firstRows, otherRows] = split(ready.rows)
      const [, { labelsIncomplete }] = await Promise.all([
        attachPageLabels(firstRows, moderationState),
        attachMetricRowLabels(otherRows, moderationState),
      ])
      done('labels')
      if (labelsIncomplete) {
        console.warn('[AT Bridge] Thread metrics counted some replies without labels', { replies: shown.length, cap: MAX_METRIC_LABEL_ROWS })
      }
      return ready
    }),
    Promise.all([attachPublicBlocks(firstPeople, moderationState), attachPublicBlocks(otherPeople, moderationState)]).then(() => done('blocks')),
  ])
  return prepared
}

/** The rows by each of their addresses. */
const byAddress = <T extends Pick<UnifiedFeedRow, 'atUri' | 'objectUri'>>(rows: readonly T[]) =>
  new Map(rows.flatMap(row => [row.atUri, row.objectUri].filter((uri): uri is string => !!uri).map(uri => [uri, row] as const)))

/** Each thread page looks through the newest replies this many at a time. */
const threadBatch = (limit: number) => Math.min(100, Math.max(limit * 3, 25))

/**
 * Every reply of an opened thread, which its page is taken from and its counts are made of. Those the page can show, and
 * those they answer, have their labels and blocks asked for first.
 */
async function readThreadRows(
  tree: ThreadTree,
  moderationState: ViewerModerationState | null,
  { cursor, limit, continuation, done }: {
    cursor: FeedCursorPayload | null, limit: number, continuation: Promise<string[] | null>, done: (part: string) => void,
  },
): Promise<ReadReplies & { first: ReadonlySet<string> }> {
  const first = new Set<string>()
  const read = await readCountedRows(inThreadTree(tree), moderationState, tree, {
    done,
    needed: async (rows) => {
      const page = rowsAfterCursor(rows, cursor).slice(0, threadBatch(limit))
      const at = byAddress(rows)
      const above = await readMissingParents(page, tree.roots, async uris => uris.flatMap(uri => at.get(uri) ?? []),
        tree.answers && new Set(tree.answers), await continuation ?? [], rows.length)
      const needed = new Set([...page, ...above])
      for (const uri of byAddress([...needed]).keys()) first.add(uri)
      return needed
    },
  })
  return { ...read, first }
}

/** What comes after the row a page ended with; should that be gone, what is older than it was. */
export function rowsAfterCursor<T extends UnifiedFeedRow>(rows: T[], cursor: FeedCursorPayload | null): T[] {
  if (!cursor) return rows
  const at = new Date(cursor.createdAt).getTime()
  const last = rows.findIndex(row => row.id === cursor.id && row.createdAt?.getTime() === at)
  return last >= 0 ? rows.slice(last + 1) : rows.filter(row => isBeforeFeedCursor(row, cursor))
}

async function loadViewerThreadMetricsByRootUri(
  rootUris: string[],
  moderationState: ViewerModerationState | null,
  /** The opened thread, whose answers on both networks count for its first post, with its rows as readThreadRows gave them. */
  opened?: { tree: ThreadTree, rows: ModerationReadyRow[] },
): Promise<Map<string, ViewerThreadMetrics>> {
  const uniqueRootUris = [...new Set(rootUris.map(uri => uri.trim()).filter(uri => uri.length > 0))]
  const metricsByRootUri = new Map<string, ViewerThreadMetrics>()

  if (uniqueRootUris.length === 0) {
    return metricsByRootUri
  }

  const tree = opened?.tree
  // Opened at an answer, a thread's first post is outside the tree, and still counts everything under it.
  const inTree = new Set([...(tree?.roots ?? []), ...(tree?.answers ?? [])])
  const elsewhere = uniqueRootUris.filter(uri => !inTree.has(uri))
  const others = elsewhere.length
    ? await readCountedRows(or(
        inArray(unifiedFeedCandidatesView.replyRootUri, elsewhere),
        inArray(unifiedFeedCandidatesView.replyParentUri, elsewhere),
      )!, moderationState, tree)
    : null
  const known = new Set(opened?.rows.map(getPostUri))
  const preparedReplyRows = [...opened?.rows ?? [], ...(others?.rows ?? []).filter(row => !known.has(getPostUri(row)))]
  const visibleRows = preparedReplyRows.filter(row => !rowHiddenForViewer(row, moderationState))
  for (const [uri, rows] of groupRepliesByPost(visibleRows, uniqueRootUris)) {
    metricsByRootUri.set(uri, buildViewerThreadMetrics(rows))
  }
  // The opened post counts what is listed under it, also an answer to one that is hidden from this viewer.
  if (tree?.answers) {
    const answers = new Set(tree.answers)
    const first = tree.roots[0]!
    const counted = new Set(groupRepliesByPost(visibleRows, [first]).get(first))
    for (const row of visibleRows) if (answers.has(getPostUri(row) ?? '')) counted.add(row)
    metricsByRootUri.set(first, buildViewerThreadMetrics([...counted]))
  }

  return metricsByRootUri
}

async function safeResolveViewerModerationState(
  user: ModerationUser,
  contextLabel: 'feed' | 'thread',
  filterContext?: FilterContext,
): Promise<ViewerModerationState | null> {
  const asked = resolveViewerModerationState(user).catch((error) => {
    console.warn(`[AT Bridge] ${contextLabel} moderation unavailable from the Pod, using what is known:`, error)
    return moderationWithoutPod(user)
  })
  // A Pod that is slow holds no page up when it is known what it last said: that is what a Pod that is down leads to too.
  let timer: ReturnType<typeof setTimeout> | undefined
  const kept = lastKnownModeration.get(normalizeModerationSubjectKey(blockOwnerOf(user).webId) ?? '')
  const state = await (kept && Date.now() - kept.at < LAST_KNOWN_MS
    ? Promise.race([asked, new Promise<ViewerModerationState | null>((resolve) => { timer = setTimeout(() => resolve(moderationWithoutPod(user)), SLOW_POD_MS) })])
    : asked)
  clearTimeout(timer)
  return state && filterContext ? { ...state, filterContext } : state
}

function deriveModerationSubject(body: {
  source: 'activitypods' | 'atproto'
  authorWebId: string
  atUri?: string | null
}): { subjectCanonicalId: string; subjectProtocol: string } | null {
  if (body.source === 'atproto') {
    const did = body.atUri ? parseAtUri(body.atUri)?.did : null
    const canonical = normalizeString(did) ?? normalizeString(body.authorWebId)
    if (!canonical) return null
    return {
      subjectCanonicalId: canonical,
      subjectProtocol: 'atproto',
    }
  }

  const canonical = normalizeString(body.authorWebId)
  if (!canonical) return null
  return {
    subjectCanonicalId: canonical,
    subjectProtocol: 'activitypub',
  }
}

class ViewerModerationCreateError extends Error {
  constructor(action: ViewerModerationAction, readonly status: number) {
    super(`Viewer moderation create failed (${action}): ${status}`)
  }
}

export async function createViewerModerationDecision(
  user: { endpoint?: string | null; token?: string | null },
  action: ViewerModerationAction,
  subject: { subjectCanonicalId: string; subjectProtocol: string },
  isPrivate = false,
): Promise<void> {
  const baseUrl = getUserDashboardBaseUrl(user)
  const accessToken = normalizeString(user.token)
  if (!baseUrl || !accessToken) {
    throw new Error('Viewer moderation is unavailable for the current session')
  }

  const container = action === 'block' ? 'blocks' : 'mutes'
  // A private block has a path of its own, which a Pod without private blocks answers with 404: it must never end up
  // published because the Pod didn't know the difference.
  const path = isPrivate && action === 'block' ? `${container}/private` : container
  const response = await fetchWithBackoff(`${baseUrl}/api/dashboard/apps/moderation/${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ data: subject }),
  })

  if (!response.ok) {
    throw new ViewerModerationCreateError(action, response.status)
  }
}

type ModeratedAccount = {
  id: string
  subjectCanonicalId: string
  subjectProtocol: string
  name: string | null
  handle: string | null
  avatar: string | null
  /** Made by an app without the block right: recorded in Settings, not federated. */
  settingsOnly: boolean
  private: boolean
  createdAt: string | null
}

export function moderatedAccountOf(entry: Record<string, unknown>): ModeratedAccount | null {
  const id = normalizeString(entry.id) ?? normalizeString(entry['@id'])
  const subject = normalizeString(entry.subjectCanonicalId)
  if (!id || !subject) return null
  return {
    id,
    subjectCanonicalId: subject,
    subjectProtocol: normalizeString(entry.subjectProtocol) ?? (subject.startsWith('did:') ? 'atproto' : 'activitypub'),
    name: null,
    handle: null,
    avatar: null,
    settingsOnly: normalizeString(entry.enforcement) === 'settings-only',
    private: normalizeString(entry.enforcement) === 'private',
    createdAt: normalizeString(entry.createdAt),
  }
}

/**
 * The accounts the viewer blocks and mutes, read from their Pod, so a block or mute made in any app or in the Pod's
 * Settings shows here, named from what Memory already has.
 */
async function listViewerModeratedAccounts(
  user: { endpoint?: string | null; token?: string | null; webId?: string | null; atprotoDid?: string | null },
): Promise<{ blocks: ModeratedAccount[]; mutes: ModeratedAccount[] }> {
  const [blockEntries, muteEntries] = await Promise.all([
    fetchViewerDashboardList(user, 'blocks'),
    fetchViewerDashboardList(user, 'mutes'),
  ])
  // Read again after a block or unblock here, so the other person's feeds follow at once.
  await noteBlocks(user, blockEntries)
  // A muted or blocked list is shown with the lists, not as an account.
  const accountsOnly = (entries: Array<Record<string, unknown>>) =>
    entries.filter(entry => !LIST_PROTOCOLS.has(normalizeString(entry.subjectProtocol) ?? ''))
  const blocks = accountsOnly(blockEntries).map(moderatedAccountOf).filter((entry): entry is ModeratedAccount => entry !== null)
  const mutes = accountsOnly(muteEntries).map(moderatedAccountOf).filter((entry): entry is ModeratedAccount => entry !== null)
  const subjects = [...blocks, ...mutes].map(entry => entry.subjectCanonicalId)
  try {
    const names = await lookupActorNames(subjects, subjects)
    for (const entry of [...blocks, ...mutes]) {
      const found = names.get(entry.subjectCanonicalId)
      entry.name = found?.name ?? null
      entry.handle = found?.handle ?? null
      entry.avatar = found?.avatar ?? null
    }
  } catch (error) {
    // Names are a nicety: the list still shows each account by its address.
    console.warn('[AT Bridge] could not name moderated accounts:', error instanceof Error ? error.message : error)
  }
  return { blocks, mutes }
}

const PRIVATE_BLOCKS_UNSUPPORTED = 'Your Pod can\'t keep a block private yet. Nothing was blocked.'

// Moderation lists: the viewer's own named lists and the lists they mute or block, kept on their Pod
// (services/moderation-lists in the Pod provider). Memory passes the calls on, as the app the owner approved.
const LIST_ID = /^[A-Za-z0-9._~-]{1,128}$/

type PodListCall = { ok: true; data: unknown } | { ok: false; status: number; message: string }

export async function callViewerModerationLists(
  user: { endpoint?: string | null; token?: string | null },
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: '' | '/members' | '/subscriptions' | '/subscriptions/private' | `/${string}` | `/${string}/members`,
  options: { query?: Record<string, string>; body?: Record<string, unknown> } = {},
): Promise<PodListCall> {
  const baseUrl = getUserDashboardBaseUrl(user)
  const accessToken = normalizeString(user.token)
  if (!baseUrl || !accessToken) return { ok: false, status: 502, message: 'Your Pod is not connected for this session' }
  const query = new URLSearchParams(options.query ?? {}).toString()
  const response = await fetchWithBackoff(`${baseUrl}/api/dashboard/apps/moderation/lists${path}${query ? `?${query}` : ''}`, {
    method,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
  })
  if (response.ok) {
    const payload = await response.json().catch(() => null) as { data?: unknown } | null
    return { ok: true, data: payload && 'data' in payload ? payload.data : payload }
  }
  const text = (await response.text().catch(() => '')).slice(0, 300)
  if (response.status === 401 || response.status === 403) {
    return { ok: false, status: 403, message: 'Your Pod has not let Memory manage moderation lists yet' }
  }
  if (response.status === 400 || response.status === 404 || response.status === 409 || response.status === 429) {
    return { ok: false, status: response.status, message: text || 'Your Pod did not accept that' }
  }
  return { ok: false, status: 502, message: 'Your Pod did not answer' }
}

/** A list with its members named, as the moderated-accounts screen names accounts. */
async function nameListMembers(list: unknown): Promise<unknown> {
  if (!list || typeof list !== 'object') return list
  const members = (list as { members?: unknown }).members
  if (!Array.isArray(members) || members.length === 0) return list
  const ids = members
    .map(member => (member && typeof member === 'object' ? normalizeString((member as Record<string, unknown>).subjectCanonicalId) : null))
    .filter((id): id is string => !!id)
  try {
    const names = await lookupActorNames(ids, ids)
    return {
      ...list,
      members: members.map(member => {
        if (!member || typeof member !== 'object') return member
        const found = names.get(normalizeString((member as Record<string, unknown>).subjectCanonicalId) ?? '')
        return { ...member, name: found?.name ?? null, handle: found?.handle ?? null, avatar: found?.avatar ?? null }
      }),
    }
  } catch (error) {
    console.warn('[AT Bridge] could not name list members:', error instanceof Error ? error.message : error)
    return list
  }
}

type RemoveModerationOutcome = 'removed' | 'not-found' | 'forbidden'

/**
 * Unblock or unmute: removes the Pod entry with the owner's own effect (an ActivityPub Undo, the ATProto record
 * deleted), whichever app or Settings made it. The entry must be one of the viewer's own Pod resources.
 */
export async function removeViewerModerationDecision(
  user: { endpoint?: string | null; token?: string | null },
  action: ViewerModerationAction,
  resourceUri: string,
): Promise<RemoveModerationOutcome> {
  const baseUrl = getUserDashboardBaseUrl(user)
  const accessToken = normalizeString(user.token)
  if (!baseUrl || !accessToken) {
    throw new Error('Viewer moderation is unavailable for the current session')
  }
  let resourceOrigin: string
  try {
    resourceOrigin = new URL(resourceUri).origin
  } catch {
    return 'not-found'
  }
  if (resourceOrigin !== new URL(baseUrl).origin) return 'not-found'

  const container = action === 'block' ? 'blocks' : 'mutes'
  const url = `${baseUrl}/api/dashboard/apps/moderation/${container}?resourceUri=${encodeURIComponent(resourceUri)}`
  const response = await fetchWithBackoff(url, {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
    },
  })
  if (response.ok) return 'removed'
  if (response.status === 404) return 'not-found'
  if (response.status === 401 || response.status === 403) return 'forbidden'
  throw new Error(`Viewer moderation removal failed (${action}): ${response.status}`)
}

/** A Pod filter as Memory hands it to apps: the fields the Pod keeps, one list for each list field. */
export function podFilterOf(entry: Record<string, unknown>): Record<string, unknown> | null {
  const id = normalizeString(entry.id) ?? normalizeString(entry['@id'])
  if (!id) return null
  const terms = stringList(entry.terms)
  const pattern = normalizeString(entry.pattern) ?? terms[0] ?? null
  if (!pattern) return null
  const out: Record<string, unknown> = {
    id,
    pattern,
    terms: terms.length > 0 ? terms : [pattern],
    action: normalizeString(entry.action) ?? 'hide',
    matchType: normalizeString(entry.matchType) ?? 'word',
    includeHashtagVariants: entry.includeHashtagVariants !== false,
    duration: normalizeString(entry.duration) ?? 'indefinite',
    expiresAt: normalizeString(entry.expiresAt),
    enabled: entry.enabled !== false && entry.enabled !== 'false',
    contexts: stringList(entry.contexts),
    scope: normalizeString(entry.scope) ?? 'text',
    reach: normalizeString(entry.reach),
    presentation: normalizeString(entry.presentation),
    title: normalizeString(entry.title),
    createdAt: normalizeString(entry.createdAt),
    updatedAt: normalizeString(entry.updatedAt),
  }
  return out
}

const FILTER_WRITE_FIELDS = [
  'pattern', 'terms', 'action', 'matchType', 'includeHashtagVariants', 'duration', 'expiresAt',
  'enabled', 'contexts', 'scope', 'reach', 'presentation', 'title',
] as const

function filterWriteData(body: Record<string, unknown>): Record<string, unknown> {
  const data: Record<string, unknown> = {}
  for (const key of FILTER_WRITE_FIELDS) {
    if (body[key] !== undefined) data[key] = body[key]
  }
  return data
}

type FilterWriteOutcome =
  | { ok: true; filter: Record<string, unknown> | null }
  | { ok: false; status: 400 | 403 | 404 | 502; message: string }

/**
 * Create, change or remove one of the viewer's Pod filters through the Pod's app moderation API. A changed or
 * removed filter must be on the viewer's own Pod, so the token never goes elsewhere.
 */
export async function writeViewerFilter(
  user: { endpoint?: string | null; token?: string | null },
  method: 'POST' | 'PUT' | 'DELETE',
  options: { id?: string; data?: Record<string, unknown> },
): Promise<FilterWriteOutcome> {
  const baseUrl = getUserDashboardBaseUrl(user)
  const accessToken = normalizeString(user.token)
  if (!baseUrl || !accessToken) return { ok: false, status: 502, message: 'Your Pod is not connected for this session' }

  let url = `${baseUrl}/api/dashboard/apps/moderation/filters`
  if (method !== 'POST') {
    const id = normalizeString(options.id)
    let origin: string | null = null
    try {
      origin = id ? new URL(id).origin : null
    } catch {
      origin = null
    }
    if (!id || origin !== new URL(baseUrl).origin) return { ok: false, status: 404, message: 'That filter is not on your Pod' }
    url += `?resourceUri=${encodeURIComponent(id)}`
  }

  const response = await fetchWithBackoff(url, {
    method,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
      ...(method === 'DELETE' ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(method === 'DELETE'
      ? {}
      : { body: JSON.stringify(method === 'PUT' ? { resourceUri: options.id, data: options.data } : { data: options.data }) }),
  })
  if (response.ok) {
    const payload = await response.json().catch(() => null) as { data?: unknown } | null
    const entry = payload && typeof payload.data === 'object' && payload.data ? payload.data as Record<string, unknown> : null
    return { ok: true, filter: entry ? podFilterOf(entry) : null }
  }
  if (response.status === 400) {
    const text = await response.text().catch(() => '')
    return { ok: false, status: 400, message: text.slice(0, 300) || 'Your Pod did not accept that filter' }
  }
  if (response.status === 401 || response.status === 403) {
    return { ok: false, status: 403, message: 'Your Pod has not let Memory change filters yet' }
  }
  if (response.status === 404) return { ok: false, status: 404, message: 'That filter is not on your Pod' }
  throw new Error(`Viewer filter ${method} failed: ${response.status}`)
}

/** The Pod's "Share keyword filters with other apps" preference (off unless true). */
export const FILTER_SHARING_CATEGORY = 'keyword-filter-sharing'

/** Whether the viewer shares keyword filters with other apps; the newest stored copy counts. */
// The newest stored copy, as the Pod picks it (by updatedAt), so a read and a write see the same one.
function newestSharingEntry(entries: Array<Record<string, unknown>>): Record<string, unknown> | undefined {
  return entries
    .filter(entry => entry.category === FILTER_SHARING_CATEGORY)
    .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))[0]
}

export async function readFilterSharing(user: { endpoint?: string | null; token?: string | null }): Promise<boolean> {
  return newestSharingEntry(await fetchViewerDashboardList(user, 'preferences'))?.value === true
}

/** Sets the viewer's sharing preference on their Pod: the stored copy is changed, or one is made. */
export async function writeFilterSharing(
  user: { endpoint?: string | null; token?: string | null },
  sharing: boolean,
): Promise<{ ok: true } | { ok: false; status: number; message: string }> {
  const baseUrl = getUserDashboardBaseUrl(user)
  const accessToken = normalizeString(user.token)
  if (!baseUrl || !accessToken) return { ok: false, status: 502, message: 'Your Pod is not connected for this session' }
  const entries = await fetchViewerDashboardList(user, 'preferences')
  const existing = newestSharingEntry(entries)
  const resourceUri = normalizeString(existing?.['@id']) ?? normalizeString(existing?.id)
  // The URI must be on the viewer's own Pod, so the token never goes elsewhere.
  let own = false
  try {
    own = !!resourceUri && new URL(resourceUri).origin === new URL(baseUrl).origin
  } catch {
    own = false
  }
  const data = { category: FILTER_SHARING_CATEGORY, value: sharing }
  const response = await fetchWithBackoff(`${baseUrl}/api/dashboard/apps/moderation/preferences`, {
    method: own ? 'PUT' : 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(own ? { resourceUri, data } : { data }),
  })
  if (response.ok) return { ok: true }
  if (response.status === 401 || response.status === 403) {
    return { ok: false, status: 403, message: 'Your Pod has not let Memory change filters yet' }
  }
  if (response.status === 400) return { ok: false, status: 400, message: 'Your Pod did not accept that setting' }
  throw new Error(`Filter sharing write failed: ${response.status}`)
}

async function resolveViewedObjectIds(actorId: string, objectIds: string[]): Promise<Set<string>> {
  if (!isViewershipIntegrationEnabled() || objectIds.length === 0) {
    return new Set<string>()
  }

  const response = await fetchWithBackoff(`${activityPodsBaseUrl}/api/internal/viewership-history/resolve`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${activityPodsToken}`,
      'X-API-Key': activityPodsToken,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ actorId, objectIds })
  })

  if (!response.ok) {
    throw new Error(`Viewership resolve failed: ${response.status}`)
  }

  const payload = (await response.json()) as ViewershipResolveResponse
  const values = Array.isArray(payload.viewedObjectIds)
    ? payload.viewedObjectIds.filter((value): value is string => typeof value === 'string' && value.length > 0)
    : []
  return new Set(values)
}

async function recordViewedObjectIds(actorId: string, objectIds: string[], viewedAt?: string): Promise<void> {
  if (!isViewershipIntegrationEnabled() || objectIds.length === 0) {
    return
  }

  const body: Record<string, unknown> = { actorId, objectIds }
  if (typeof viewedAt === 'string' && viewedAt.trim().length > 0) {
    body.viewedAt = viewedAt
  }

  const response = await fetchWithBackoff(`${activityPodsBaseUrl}/api/internal/viewership-history/record`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${activityPodsToken}`,
      'X-API-Key': activityPodsToken,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  })

  if (!response.ok) {
    throw new Error(`Viewership record failed: ${response.status}`)
  }
}

function feedItemObjectId(row: UnifiedFeedRow): string | null {
  if (typeof row.objectUri === 'string' && row.objectUri.length > 0) {
    return row.objectUri
  }
  if (typeof row.atUri === 'string' && row.atUri.length > 0) {
    return row.atUri
  }
  return null
}

/** A Bluesky post, or a fediverse post at a public address or on the account's own provider. */
function isRepostableTargetUri(value: string, user: { endpoint?: string }): boolean {
  if (value.startsWith('at://')) return parseAtUri(value) !== null
  return (Boolean(user.endpoint) && value.startsWith(`${user.endpoint!.replace(/\/+$/, '')}/`)) || isPublicHttpUrl(value)
}

function normalizeRepostTarget(body: { objectUri?: string | null; atUri?: string | null }, user: { endpoint?: string }): string | null {
  const target = normalizeString(body.atUri) ?? normalizeString(body.objectUri)
  if (!target || !isRepostableTargetUri(target, user)) return null
  return target
}

// The Bluesky record type for each engagement, when its subject is a Bluesky post.
const AT_ENGAGEMENT_COLLECTION: Record<EngagementKind, string> = {
  repost: 'app.bsky.feed.repost',
  like: 'app.bsky.feed.like',
}

// How each kind of engagement is stored. Likes carry `subject.uri` so feeds count them with native likes.
const ENGAGEMENT = {
  repost: {
    collection: 'canonical.share', contract: ENGAGEMENT_CONTRACT.repost, uriKind: 'share',
    add: 'ShareAdd', remove: 'ShareRemove', label: 'Repost',
  },
  like: {
    collection: 'canonical.reaction', contract: ENGAGEMENT_CONTRACT.like, uriKind: 'reaction',
    add: 'ReactionAdd', remove: 'ReactionRemove', label: 'Like',
  },
} as const satisfies Record<EngagementKind, {
  collection: string, contract: string, uriKind: string, add: string, remove: string, label: string
}>

function stableEngagementId(actorId: string, subjectUri: string): string {
  return crypto
    .createHash('sha256')
    .update(`${actorId}\0${subjectUri}`)
    .digest('hex')
    .slice(0, 32)
}

export function canonicalEngagementUri(kind: EngagementKind, actorId: string, subjectUri: string): string {
  return `canonical://${ENGAGEMENT[kind].uriKind}/${stableEngagementId(actorId, subjectUri)}`
}

function buildCanonicalEngagementRecord(
  kind: EngagementKind,
  user: { atprotoDid?: string | null; userName?: string | null; getWebId?: (() => string) | undefined },
  subjectUri: string,
  active: boolean,
  createdAt: Date,
): Record<string, unknown> {
  const config = ENGAGEMENT[kind]
  const actorWebId = typeof user.getWebId === 'function' ? user.getWebId() : null
  const actorIdentity = normalizeString(user.atprotoDid) ?? normalizeString(actorWebId) ?? 'unknown-actor'
  const actorHandle = normalizeString(user.userName) ?? normalizeString(actorWebId) ?? actorIdentity

  return {
    kind: active ? config.add : config.remove,
    sourceProtocol: subjectUri.startsWith('at://') ? 'atproto' : 'activitypub',
    sourceEventId: canonicalEngagementUri(kind, actorIdentity, subjectUri),
    sourceAccountRef: {
      canonicalAccountId: actorIdentity,
      did: normalizeString(user.atprotoDid),
      webId: normalizeString(actorWebId),
      activityPubActorUri: normalizeString(actorWebId),
      handle: actorHandle,
    },
    object: {
      canonicalObjectId: subjectUri,
      atUri: subjectUri.startsWith('at://') ? subjectUri : null,
      activityPubObjectId: subjectUri.startsWith('at://') ? null : subjectUri,
    },
    ...(kind === 'like' ? { reactionType: 'like', subject: { uri: subjectUri } } : {}),
    createdAt: createdAt.toISOString(),
    observedAt: createdAt.toISOString(),
    visibility: { public: true },
    provenance: {
      originProtocol: subjectUri.startsWith('at://') ? 'atproto' : 'activitypub',
      originEventId: subjectUri,
      projectionMode: 'native',
    },
    warnings: [],
    _ingestContract: config.contract,
  }
}

type EngagementOutcome =
  | { error: string }
  | { failed: true }
  | { missingRight: string }
  | { result: { uri: string, active: boolean, state: Delivery['state'] } }

// Adds or removes the user's repost or like. The claim is serialized in the database; the
// Pod request runs outside any transaction, and its outcome is kept only if no newer attempt replaced it.
/** The author of a fediverse post, as far as Memory has the post. */
async function authorOfPost(objectUri: string): Promise<string | null> {
  const [local] = await db.select({ webId: users.webId }).from(posts).innerJoin(users, eq(posts.authorId, users.id)).where(eq(posts.objectUri, objectUri)).limit(1)
  if (local) return local.webId
  const [remote] = await db.select({ webId: apRemotePosts.authorWebId }).from(apRemotePosts).where(eq(apRemotePosts.objectUri, objectUri)).limit(1)
  return remote?.webId ?? null
}

async function changeEngagement(
  kind: EngagementKind, user: User, target: string, desired: boolean, findOwnRecords?: FindOwnRecords,
): Promise<EngagementOutcome> {
  const config = ENGAGEMENT[kind]
  const actor = normalizeString(user.atprotoDid) ?? user.getWebId()
  const uri = canonicalEngagementUri(kind, actor, target)
  const attempt = crypto.randomUUID()
  const atTarget = target.startsWith('at://')
  const did = normalizeString(user.atprotoDid)
  const atCollection = AT_ENGAGEMENT_COLLECTION[kind]
  // A Bluesky record needs the subject's CID; without one (or without a Bluesky identity) it stays in-app.
  const subject = atTarget && did && desired ? await postRef(target) : null
  const result = (active: boolean, state: Delivery['state']): EngagementOutcome => ({ result: { uri, active, state } })

  type Claim = EngagementOutcome | {
    claimed: true, undoId: string | undefined, native: string[], plannedId: string | undefined, now: Date
  }

  // Serialize only the claim. No network request holds a database connection.
  const claim = await db.transaction(async (tx): Promise<Claim> => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${uri}, 0))`)
    const [row] = await tx.select({ record: atRecords.record, active: atRecords.isActive })
      .from(atRecords).where(eq(atRecords.atUri, uri)).for('update')
    const existing = row?.record as {
      _ingestContract?: string
      sourceAccountRef?: { webId?: string }
      delivery?: Delivery
    } | null
    const owned = existing?._ingestContract === config.contract
    const previous = owned ? existing.delivery : undefined
    const now = new Date()
    const plan = planRepost(row?.active ?? false, desired, previous, now.getTime())
    if (plan === 'busy') return { error: `${config.label} operation in progress` }
    // The user's own records of this post from another app, as far as the network has shown them here.
    const native = atTarget && did && !desired
      ? (await tx.select({ uri: atRecords.atUri }).from(atRecords).where(and(
          eq(atRecords.authorDid, did), eq(atRecords.collection, atCollection), eq(atRecords.isActive, true),
          sql`${atRecords.record} #>> '{subject,uri}' = ${target}`,
        ))).flatMap(({ uri: own }) => ownRecordUri(own, did, atCollection) ?? [])
      : []
    if (plan === 'unchanged' && (!row || owned) && !native.length) {
      const state = previous?.state === 'pending' ? 'unknown' : previous?.state
      return result(desired, state ?? (atTarget || !row ? 'local_only' : 'unknown'))
    }

    const ownsRow = existing?.sourceAccountRef?.webId === user.getWebId()
    const undoId = (plan !== 'undo' || !ownsRow ? undefined
      : atTarget ? (did ? ownRecordUri(previous?.announceId, did, atCollection) : undefined)
      : activityId(previous?.announceId, `${user.endpoint}/${user.userName}/outbox`, target)) ?? native[0]
    // The record key is chosen and saved before the request, so it can be deleted even if the reply is lost.
    const plannedId = plan === 'announce' && subject && did ? `at://${did}/${atCollection}/${newTid()}` : undefined
    const publish = plan === 'announce' ? !atTarget || !!plannedId : !!undoId
    const delivery: Delivery = publish
      ? { state: 'pending', attempt, started: now.getTime(), announceId: undoId ?? plannedId }
      : { state: atTarget ? 'local_only' : 'unknown' }
    // Keep an existing engagement visible until its Undo has been accepted.
    const active = desired || !!undoId
    const record = { ...buildCanonicalEngagementRecord(kind, user, target, active, now), delivery }
    const fields = {
      operation: active ? 'create' : 'delete', record, isActive: active,
      createdAt: now, ingestedAt: now, sourceRelay: 'memory:ui',
    }
    await tx.insert(atRecords).values({
      authorDid: actor, collection: config.collection, rkey: stableEngagementId(actor, target),
      atUri: uri, ...fields,
    }).onConflictDoUpdate({ target: atRecords.atUri, set: fields })
    if (!publish) return result(active, delivery.state)
    return { claimed: true, undoId, native, plannedId, now }
  })
  if (!('claimed' in claim)) return claim

  let delivery: Delivery
  // Refused by the Pod for want of a right: nothing went out, so a new like or repost must not look made.
  let missingRight: string | null = null
  const noteRight = (error: unknown) => {
    if (error instanceof AppRightMissingError) missingRight = error.right
  }
  if (atTarget) {
    // Bluesky: create or delete the user's own like/repost record through ActivityPods.
    try {
      if (claim.undoId) {
        await deleteRecordsOfSubject(user, did!, atCollection, target, [claim.undoId, ...claim.native], findOwnRecords)
        if (claim.native.length) {
          await db.update(atRecords).set({ isActive: false, operation: 'delete' }).where(inArray(atRecords.atUri, claim.native))
        }
        delivery = { state: 'undone', announceId: claim.undoId }
      } else {
        await createAtRecord(user, parseAtRecordUri(claim.plannedId)!, {
          $type: atCollection,
          subject: { uri: subject!.uri, cid: subject!.cid },
          createdAt: claim.now.toISOString(),
        })
        delivery = { state: 'announced', announceId: claim.plannedId }
      }
    } catch (error) {
      noteRight(error)
      // Keep the planned key: if the record was created after all, a later removal still deletes it.
      delivery = claim.undoId
        ? { state: 'undo_failed', announceId: claim.undoId }
        : { state: 'unknown', announceId: claim.plannedId }
    }
  } else {
    try {
      const id = await ActivityPod.publishEngagement(kind, user, target, claim.undoId, await authorOfPost(target))
      delivery = claim.undoId ? { state: 'undone', announceId: claim.undoId }
        : id ? { state: 'announced', announceId: id } : { state: 'unknown' }
    } catch (error) {
      noteRight(error)
      delivery = claim.undoId ? { state: 'undo_failed', announceId: claim.undoId } : { state: 'unknown' }
    }
  }
  if (missingRight && !claim.undoId) delivery = { state: 'undone' }

  const active = (desired && !missingRight) || delivery.state === 'undo_failed'
  const record = { ...buildCanonicalEngagementRecord(kind, user, target, active, claim.now), delivery }
  const updated = await db.update(atRecords).set({
    record, isActive: active, operation: active ? 'create' : 'delete', ingestedAt: new Date(),
  }).where(and(eq(atRecords.atUri, uri), sql`${atRecords.record}->'delivery'->>'attempt' = ${attempt}`))
    .returning({ id: atRecords.id })
  if (!updated.length) return { error: `${config.label} changed during delivery` }
  if (missingRight) return { missingRight }
  if (delivery.state === 'undo_failed') return { failed: true }
  return result(active, delivery.state)
}

export async function changeRepost(user: User, target: string, desired: boolean, findOwnRecords?: FindOwnRecords) {
  const outcome = await changeEngagement('repost', user, target, desired, findOwnRecords)
  if (!('result' in outcome)) return outcome
  const { uri, active, state } = outcome.result
  return {
    result: {
      ok: true, subjectUri: target, repostUri: uri, reposted: active,
      nativeAnnounced: state === 'announced', delivery: state as string,
    },
  }
}

export async function changeLike(user: User, target: string, desired: boolean, findOwnRecords?: FindOwnRecords) {
  const outcome = await changeEngagement('like', user, target, desired, findOwnRecords)
  if (!('result' in outcome)) return outcome
  const { uri, active, state } = outcome.result
  return {
    result: {
      ok: true, subjectUri: target, likeUri: uri, liked: active,
      nativeDelivered: state === 'announced', delivery: state as string,
    },
  }
}

function getLexiconFamily(collection: string): LexiconFamily {
  if (collection.startsWith('app.bsky.')) return 'bsky'
  if (isStandardSite(collection)) return 'standard.site'
  return 'other'
}

function getRecordType(collection: string): string {
  switch (collection) {
    case 'app.bsky.feed.post':
      return 'post'
    case 'app.bsky.feed.like':
      return 'like'
    case 'app.bsky.feed.repost':
      return 'repost'
    case 'app.bsky.graph.follow':
      return 'follow'
    case 'app.bsky.graph.block':
      return 'block'
    case 'app.bsky.actor.profile':
      return 'profile'
    default: {
      const parts = collection.split('.')
      return parts[parts.length - 1] || collection
    }
  }
}

function normalizeString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
}

function hasMediaEmbed(embed: unknown): boolean {
  if (!embed || typeof embed !== 'object') return false
  const record = embed as Record<string, unknown>
  if (Array.isArray(record.images) && record.images.length > 0) return true
  if (record.external && typeof record.external === 'object') return true
  if (record.media && typeof record.media === 'object') return true
  if (record.video && typeof record.video === 'object') return true
  if (record.type === 'Image' || record.type === 'Video' || record.type === 'Audio') return true
  return false
}

function summarizeRecord(record: unknown): AtRecordSummary {
  const source = record && typeof record === 'object' ? (record as Record<string, unknown>) : {}
  const canonicalContent = source.content && typeof source.content === 'object'
    ? (source.content as Record<string, unknown>)
    : null
  const title =
    normalizeString(source.title) ||
    normalizeString(canonicalContent?.title) ||
    normalizeString(source.name) ||
    normalizeString(source.headline)
  const text =
    normalizeString(source.text) ||
    normalizeString(canonicalContent?.plaintext) ||
    normalizeString(canonicalContent?.summary) ||
    normalizeString(source.content) ||
    normalizeString(source.body) ||
    normalizeString(source.description)
  const subject = source.subject && typeof source.subject === 'object'
    ? (source.subject as Record<string, unknown>)
    : null
  const reply = source.reply && typeof source.reply === 'object'
    ? (source.reply as Record<string, unknown>)
    : null
  const replyParent = reply?.parent && typeof reply.parent === 'object'
    ? (reply.parent as Record<string, unknown>)
    : null
  const replyRoot = reply?.root && typeof reply.root === 'object'
    ? (reply.root as Record<string, unknown>)
    : null
  const tags = [
    ...normalizeStringArray(source.tags),
    ...extractHashtagsFromFacets(source.facets)
  ]

  return {
    title,
    text,
    subjectUri:
      normalizeString(subject?.uri) ||
      normalizeString(subject?.atUri) ||
      normalizeString(subject?.id),
    replyParentUri:
      normalizeString(replyParent?.uri) ||
      normalizeString(replyParent?.atUri) ||
      null,
    replyRootUri:
      normalizeString(replyRoot?.uri) ||
      normalizeString(replyRoot?.atUri) ||
      null,
    tags: [...new Set(tags)],
    languages: normalizeStringArray(source.langs),
    hasMedia: hasMediaEmbed(source.embed) || hasMediaEmbed(source.embeds),
  }
}

function mapRecordForResponse(row: typeof atRecords.$inferSelect, post: Pick<typeof atPosts.$inferSelect, 'content' | 'facets' | 'embeds'> | null, includeRaw: boolean): AtRecordResponseItem {
  const record = withPostContent(row.record, post)
  const summary = summarizeRecord(record)
  const mapped: AtRecordResponseItem = {
    id: row.id,
    authorDid: row.authorDid,
    collection: row.collection,
    lexiconFamily: getLexiconFamily(row.collection),
    recordType: getRecordType(row.collection),
    rkey: row.rkey,
    atUri: row.atUri,
    cid: row.cid,
    operation: row.operation,
    isActive: row.isActive,
    createdAt: row.createdAt,
    ingestedAt: row.ingestedAt,
    sourceRelay: row.sourceRelay,
    firehoseSeq: row.firehoseSeq,
    summary,
  }
  if (includeRaw) {
    mapped.record = (record as Record<string, unknown> | null) ?? null
  }
  return mapped
}

function toTimestamp(value: Date | null): number {
  if (!value) return 0
  return value.getTime()
}

function feedSortTimestamp(item: UnifiedFeedRow): number {
  return toTimestamp(item.feedSortAt ?? item.createdAt)
}

function parseAtUri(value: string): { did: string; collection?: string; rkey?: string } | null {
  if (!value.startsWith('at://')) return null
  const parts = value.replace('at://', '').split('/').filter(Boolean)
  if (parts.length < 1) return null
  return {
    did: parts[0],
    collection: parts[1],
    rkey: parts[2],
  }
}

function collectActorIds(value: unknown): string[] {
  const ids = new Set<string>()

  if (typeof value === 'string') {
    const normalized = normalizeString(value)
    if (normalized) ids.add(normalized)
    if (normalized?.startsWith('at://')) {
      const did = parseAtUri(normalized)?.did
      if (did) ids.add(did)
    }
    return [...ids]
  }

  if (!value || typeof value !== 'object') return []

  const record = value as Record<string, unknown>
  const directFields = [
    record.canonicalAccountId,
    record.did,
    record.webId,
    record.activityPubActorUri,
    record.handle,
    record.uri,
    record.atUri,
    record.id,
  ]

  for (const field of directFields) {
    const normalized = normalizeString(field)
    if (!normalized) continue
    ids.add(normalized)
    if (normalized.startsWith('at://')) {
      const did = parseAtUri(normalized)?.did
      if (did) ids.add(did)
    }
  }

  return [...ids]
}

function extractFollowSubjectIds(record: unknown): string[] {
  if (!record || typeof record !== 'object') return []
  return collectActorIds((record as Record<string, unknown>).subject)
}

function extractFollowAuthorIds(record: unknown): string[] {
  if (!record || typeof record !== 'object') return []
  return collectActorIds((record as Record<string, unknown>).sourceAccountRef)
}

export function extractCurrentUserIds(user: { atprotoDid?: string | null; getWebId?: (() => string) | undefined }): Set<string> {
  const ids = new Set<string>()

  const did = normalizeString(user.atprotoDid)
  if (did) ids.add(did)

  const webId = typeof user.getWebId === 'function' ? normalizeString(user.getWebId()) : null
  if (webId) ids.add(webId)

  return ids
}

export async function resolveFollowedAuthorIds(user: { atprotoDid?: string | null; token?: string | null; getWebId?: (() => string) | undefined }): Promise<Set<string>> {
  const currentUserIds = extractCurrentUserIds(user)
  if (currentUserIds.size === 0) return new Set<string>()
  const currentUserIdList = [...currentUserIds]
  // ActivityPub follows live in the account's Pod `following` collection, whichever app made them.
  const podFollowed = podFollowedActorIds(user)
  // Bluesky follows live in the account's own repository, whichever app made them.
  const repoFollowed = user.atprotoDid ? repoFollows(user.atprotoDid) : new Map<string, string[]>()

  const followRecords = await db
    .select({
      authorDid: atRecords.authorDid,
      collection: atRecords.collection,
      record: atRecords.record,
    })
    .from(atRecords)
    .where(
      and(
        eq(atRecords.isActive, true),
        inArray(atRecords.authorDid, currentUserIdList),
        eq(atRecords.collection, 'canonical.follow'),
      ),
    )
    .limit(5000)

  const followed = new Set<string>([...await podFollowed, ...(await repoFollowed).keys()])
  for (const row of followRecords) {
    const authorIds = new Set<string>([row.authorDid, ...extractFollowAuthorIds(row.record)])
    const isCurrentUsersFollow = [...authorIds].some(id => currentUserIds.has(id))
    if (!isCurrentUsersFollow) continue

    for (const followedId of extractFollowSubjectIds(row.record)) {
      followed.add(followedId)
    }
  }

  return followed
}

function loadReplyThreadMeta(items: UnifiedFeedRow[]): Map<number, ThreadBumpMeta> {
  return new Map(items
    .filter(item => item.replyParentUri || item.replyRootUri)
    .map(item => [item.id, {
      replyParentUri: item.replyParentUri,
      replyRootUri: item.replyRootUri,
    }]))
}

async function loadThreadAnchorRows(items: UnifiedFeedRow[], metaById: ReadonlyMap<number, ThreadBumpMeta>): Promise<Map<string, UnifiedFeedRow>> {
  const anchors = new Map<string, UnifiedFeedRow>()

  for (const item of items) {
    if (item.atUri) anchors.set(item.atUri, item)
    if (item.objectUri) anchors.set(item.objectUri, item)
  }

  const missingUris = new Set<string>()
  for (const item of items) {
    const meta = metaById.get(item.id)
    const anchorUri = meta?.replyRootUri ?? meta?.replyParentUri
    if (anchorUri && !anchors.has(anchorUri)) missingUris.add(anchorUri)
  }

  if (missingUris.size === 0) return anchors

  const atUris = [...missingUris].filter(uri => uri.startsWith('at://'))
  const objectUris = [...missingUris].filter(uri => !uri.startsWith('at://'))
  const conditions = []

  if (atUris.length > 0) conditions.push(inArray(unifiedFeedView.atUri, atUris))
  if (objectUris.length > 0) conditions.push(inArray(unifiedFeedView.objectUri, objectUris))
  if (conditions.length === 0) return anchors

  const fetched = await db
    .select()
    .from(unifiedFeedView)
    .where(and(or(...conditions), notEchoOfOwnPost(unifiedFeedView)))

  for (const row of fetched as UnifiedFeedRow[]) {
    if (row.atUri) anchors.set(row.atUri, row)
    if (row.objectUri) anchors.set(row.objectUri, row)
  }

  return anchors
}

async function applyReplyThreadBumps(items: UnifiedFeedRow[], followed: Promise<Set<string>>): Promise<UnifiedFeedRow[]> {
  const metaById = loadReplyThreadMeta(items)
  if (metaById.size === 0) return items

  const followedAuthors = await followed
  if (followedAuthors.size === 0) return items

  // A reply stays as it is when its thread was started on a server that is blocked, or limited and its author not followed.
  const anchorByUri = new Map([...await loadThreadAnchorRows(items, metaById)]
    .filter(([, row]) => withoutBlockedServers([row], !followedAuthors.has(row.authorWebId)).length > 0))
  return applyFollowedReplyThreadBumps(items, followedAuthors, metaById, anchorByUri)
}

function preferDifferentAuthor(
  items: UnifiedFeedRow[],
  lastAuthor: string | null,
): UnifiedFeedRow | undefined {
  if (items.length === 0) return undefined
  if (!lastAuthor) return items.shift()

  const nextIndex = items.findIndex(item => item.authorWebId !== lastAuthor)
  if (nextIndex === -1) {
    return items.shift()
  }
  return items.splice(nextIndex, 1)[0]
}

// Removes and returns the first post not by lastAuthor, or undefined when every post is theirs.
function takeDifferentAuthor(items: UnifiedFeedRow[], lastAuthor: string): UnifiedFeedRow | undefined {
  const index = items.findIndex(item => item.authorWebId !== lastAuthor)
  return index === -1 ? undefined : items.splice(index, 1)[0]
}

/** Listed posts that never came (deleted since, or not taken in), with when to wait for them again. */
const neverCame = new Map<string, number>()
const NEVER_CAME_MS = 60 * 60 * 1000

function noteNeverCame(uris: string[]): void {
  const now = Date.now()
  for (const [uri, until] of neverCame) if (until <= now || neverCame.size > 20_000) neverCame.delete(uri)
  for (const uri of uris) neverCame.set(uri, now + NEVER_CAME_MS)
}

/** How long listed posts get to arrive: with nothing to show, and before one counts as never coming. */
const LONG_WAIT_MS = 6000
/** The same with a few posts to show, fewer than a screenful. */
const FEW_WAIT_MS = 1000

interface AuthorPage {
  uri?: string
  did?: string
  cursor: FeedCursorPayload | null
  read: () => Promise<UnifiedFeedRow[]>
}
/** How far back an account's posts were listed, and whether it has older ones. True of the account, whatever a page of it leaves out. */
interface Listed { more: boolean, through?: Date | null, /** Listed as often as a page waits for. */ gaveUp: boolean }
/** Without `listed`, the account couldn't be listed. */
interface AuthorRows { rows: UnifiedFeedRow[], more: boolean, unread: boolean, arriving?: boolean, listed?: Listed }

async function isMember(uri?: string): Promise<boolean> {
  return uri ? (await db.select({ id: users.id }).from(users).where(eq(users.webId, uri)).limit(1)).length > 0 : false
}

/**
 * A page of one account's posts. Memory only has those somebody here had a use for, so the sidecar lists them where
 * the account lives and takes in what is missing; the page waits for those for a few seconds. The first page goes
 * ahead with a first screen of posts, or after a moment with the few there are, and says that more are `arriving`. While the account has more, nothing older than the listed stretch is shown: a post stored earlier would hide the gap above it for good.
 * The first page goes on until it fills a screen, since an app asks for more only when its reader can scroll. After
 * three listings without enough (an outbox holds likes and other activities too), what Memory has is shown as it is.
 */
async function listAuthorRows(options: AuthorPage): Promise<AuthorRows> {
  const { uri, did, cursor, read } = options
  // Memory has what a member posted with it, but not what they posted with another app or before they came: that is
  // listed on their Pod like anyone's. When it can't be, what Memory has is still their own posts, nothing to warn of.
  const member = await isMember(uri)
  let before = cursor?.createdAt
  // An account on both networks has the same posts on each: its fediverse side, or the other when that can't be read.
  const list = async () => (uri ? await takeInAuthorPosts({ actorUri: uri }, before) : null)
    ?? (did ? await takeInAuthorPosts({ did }, before) : null)
  const reached = (row: UnifiedFeedRow, through: Date) => row.createdAt instanceof Date && row.createdAt >= through
  const enough = (rows: UnifiedFeedRow[], through: Date) => cursor
    ? rows.some(row => reached(row, through) && isBeforeFeedCursor(row, cursor))
    : rows.filter(row => reached(row, through)).length >= FIRST_SCREEN
  const started = Date.now()
  let arriving = false
  for (let asked = 1; ; asked++) {
    const listing = await list()
    if (!listing) return { rows: await read(), more: false, unread: !member && asked === 1 }
    const { more, through } = listing
    const listed = Date.now()
    const awaited = listing.uris.filter(post => !((neverCame.get(post) ?? 0) > listed))
    let rows = await read()
    const missingOf = (from: UnifiedFeedRow[]) => {
      const here = new Set(from.flatMap(row => [row.atUri, row.objectUri]))
      return awaited.filter(post => !here.has(post))
    }
    for (;;) {
      const missing = missingOf(rows)
      if (!missing.length) break
      const showable = (more && through ? rows.filter(row => reached(row, through)) : rows).length
      const screenful = showable >= FIRST_SCREEN
      if (!cursor && (screenful || (showable > 0 && Date.now() - listed > FEW_WAIT_MS))) {
        arriving = true
        // The page doesn't wait to see which of them never come, so that is seen to behind it.
        if (!screenful) {
          setTimeout(() => {
            read().then(later => noteNeverCame(missingOf(later))).catch(() => undefined)
          }, LONG_WAIT_MS - (Date.now() - listed)).unref()
        }
        break
      }
      // Each listing's posts get a moment to arrive; with little to show yet, up to six seconds in all.
      if (Date.now() - listed > 1500 && (screenful || Date.now() - started > LONG_WAIT_MS)) {
        // Only after the long wait: a post can take longer than the short one.
        if (!screenful) noteNeverCame(missing)
        break
      }
      await Bun.sleep(250)
      rows = await read()
    }
    if (more && through && enough(rows, through)) return { rows: rows.filter(row => reached(row, through)), more, unread: false, arriving, listed: { more, through, gaveUp: false } }
    if (!more || !through || asked === 3) return { rows, more: false, unread: false, arriving, listed: { more, through, gaveUp: more } }
    before = through.toISOString()
  }
}

/** How far back each account was listed when its profile was last opened. */
const listedBefore = new Map<string, Listed & { at: number, arriving: boolean }>()
const LISTED_MS = 6 * 60 * 60_000
const LIST_AGAIN_MS = 30_000
const MAX_LISTED = 2_000
/** Settles, never fails, once the account's listing is done. */
const listingNow = new Map<string, Promise<unknown>>()

/**
 * listAuthorRows, which can take seconds as it asks where the account lives. A profile opened before shows what Memory
 * has of the stretch listed then, at once, and says more may be `arriving` while the account is listed again behind it.
 * So does, after a moment, the first visit to someone who uses Memory: a Pod's outbox holds likes and follows too, so
 * listing it can take many pages, while Memory has all they posted with it. Older posts are then listed as it is scrolled.
 */
async function readAuthorRows(options: AuthorPage): Promise<AuthorRows> {
  if (options.cursor) return listAuthorRows(options)
  const key = `${options.uri ?? ''}|${options.did ?? ''}`
  const list = () => {
    const listing = (async () => {
      const page = await listAuthorRows(options)
      // Not when the account couldn't be read, nor a page of nothing, which is worth the wait again.
      if (page.listed && page.rows.length) {
        listedBefore.delete(key)
        listedBefore.set(key, { ...page.listed, at: Date.now(), arriving: page.arriving === true })
        if (listedBefore.size > MAX_LISTED) listedBefore.delete(listedBefore.keys().next().value!)
      }
      return page
    })()
    const settled = listing.catch((error) => { console.warn('[AT Bridge] could not list an account:', error instanceof Error ? error.message : error) })
      .finally(() => { if (listingNow.get(key) === settled) listingNow.delete(key) })
    listingNow.set(key, settled)
    return listing
  }
  const known = () => {
    const last = listedBefore.get(key)
    return last && Date.now() - last.at <= LISTED_MS ? last : null
  }
  let before = known()
  if (!before) {
    if (!await isMember(options.uri)) return list()
    // Only the wait is shared with a listing somebody else began: what it read was theirs to see.
    const running = listingNow.get(key)
    const listing = running ? null : list()
    const page = await Promise.race([listing ?? running, Bun.sleep(FEW_WAIT_MS)])
    if (listing && page) return page as AuthorRows
    before = known()
    if (!before) {
      const rows = await options.read()
      if (rows.length) return { rows, more: true, unread: false, arriving: true }
      return listing ?? list()
    }
  }
  const { through, gaveUp } = before
  let rows = await options.read()
  let more = false
  if (before.more && through) {
    // Older posts Memory happens to have come after a stretch that wasn't listed: they'd hide the gap. As in
    // listAuthorRows, they are shown only when the listed stretch has too few for this page and listing on gave up.
    const within = rows.filter(row => row.createdAt instanceof Date && row.createdAt >= through)
    more = within.length >= FIRST_SCREEN
    if (more) rows = within
    else if (!gaveUp) return list()
  }
  if (!rows.length) return list()
  const again = Date.now() - before.at > LIST_AGAIN_MS
  if (again && !listingNow.has(key)) {
    void list().catch(() => undefined)
  }
  return { rows, more, unread: false, arriving: again || before.arriving }
}

// Newest first, ties by id: the order a feed cursor compares with (isBeforeFeedCursor).
export function compareFeedRowsNewestFirst(a: UnifiedFeedRow, b: UnifiedFeedRow): number {
  return feedSortTimestamp(b) - feedSortTimestamp(a) || b.id - a.id
}

function buildBalancedFeed(
  items: UnifiedFeedRow[],
  limit: number,
  offset: number,
  apWeight: number,
  atWeight: number,
): UnifiedFeedRow[] {
  const sorted = [...items].sort((a, b) => feedSortTimestamp(b) - feedSortTimestamp(a))
  const apQueue = sorted.filter(item => item.source === 'activitypods')
  const atQueue = sorted.filter(item => item.source === 'atproto')
  const result: UnifiedFeedRow[] = []

  const totalWeight = Math.max(1, apWeight + atWeight)
  const apTargetRatio = apWeight / totalWeight
  const atTargetRatio = atWeight / totalWeight

  let apCount = 0
  let atCount = 0
  let lastAuthor: string | null = null
  let sameAuthorRun = 0

  while (apQueue.length > 0 || atQueue.length > 0) {
    // Keep source representation balanced using user-selected protocol weights.
    const currentSize = result.length
    const apTargetCount = currentSize * apTargetRatio
    const atTargetCount = currentSize * atTargetRatio
    const apDeficit = apTargetCount - apCount
    const atDeficit = atTargetCount - atCount

    const apPreferred = apDeficit >= atDeficit
    const primary = apPreferred ? apQueue : atQueue
    const secondary = apPreferred ? atQueue : apQueue

    let picked = preferDifferentAuthor(primary, lastAuthor)
    if (!picked) {
      picked = preferDifferentAuthor(secondary, lastAuthor)
    }
    if (!picked) break

    // Prevent long consecutive runs from a single author where possible.
    if (lastAuthor && picked.authorWebId === lastAuthor && sameAuthorRun >= 2) {
      // Only a post by someone else breaks the run; otherwise the run continues in order.
      const alternate: UnifiedFeedRow | undefined = takeDifferentAuthor(secondary, lastAuthor)
      if (alternate) {
        if (picked.source === 'activitypods') apQueue.unshift(picked)
        else atQueue.unshift(picked)
        picked = alternate
      }
    }

    result.push(picked)

    if (picked.source === 'activitypods') apCount += 1
    else atCount += 1

    if (picked.authorWebId === lastAuthor) {
      sameAuthorRun += 1
    } else {
      lastAuthor = picked.authorWebId
      sameAuthorRun = 1
    }

    // Build enough ranked candidates for the requested page window.
    if (result.length >= offset + limit) {
      break
    }
  }

  return result.slice(offset, offset + limit)
}

// ---------------------------------------------------------------------------
// Validation schemas
// ---------------------------------------------------------------------------

const paginationQuery = t.Object({
  limit: t.Integer({ default: 20, maximum: 50, minimum: 1 }),
  offset: t.Integer({ default: 0, minimum: 0 }),
  hashtag: t.Optional(t.String({ minLength: 2, maxLength: 65 })),
})

const recordsQuery = t.Object({
  limit: t.Integer({ default: 20, maximum: 100, minimum: 1 }),
  offset: t.Integer({ default: 0, minimum: 0 }),
  collection: t.Optional(t.String({ minLength: 3, maxLength: 512 })),
  did: t.Optional(t.String({ minLength: 3, maxLength: 2048 })),
  family: t.Optional(t.Union([t.Literal('all'), t.Literal('bsky'), t.Literal('standard.site')])),
  recordType: t.Optional(t.String({ minLength: 2, maxLength: 128 })),
  search: t.Optional(t.String({ minLength: 2, maxLength: 200 })),
  includeRaw: t.Optional(t.Boolean({ default: false })),
})

/** For the posts of a starter pack Memory has little of, how many of its people are looked up. */
const PACK_PEOPLE_READ = 8

/** The sidecar answers from what it has; slower than this, a page goes without. */
const TASTE_WAIT_MS = 300

const feedQuery = t.Object({
  limit: t.Integer({ default: 20, maximum: 50, minimum: 1 }),
  offset: t.Integer({ default: 0, minimum: 0 }),
  cursor: t.Optional(t.String({ minLength: 1, maxLength: 512, description: '`start` for the first page, then the previous response\'s `nextCursor`' })),
  source: t.Optional(t.Union([t.Literal('activitypods'), t.Literal('atproto'), t.Literal('all')])),
  hashtag: t.Optional(t.String({ minLength: 2, maxLength: 65 })),
  /** Only posts with a video, for Clips. */
  clips: t.Optional(t.BooleanString()),
  /** With mode=foryou or clips: what the app orders the posts by. */
  taste: t.Optional(t.BooleanString()),
  /** With `hashtag`: also posts that have these words, one after the other, joined or taken apart. */
  words: t.Optional(t.String({ maxLength: 100 })),
  mode: t.Optional(t.Union([t.Literal('chronological'), t.Literal('balanced'), t.Literal('following'), t.Literal('foryou')])),
  apWeight: t.Optional(t.Integer({ default: 50, minimum: 1, maximum: 99 })),
  atWeight: t.Optional(t.Integer({ default: 50, minimum: 1, maximum: 99 })),
  excludeViewed: t.Optional(t.Boolean({ default: false })),
  /** ISO-8601 timestamp — return only posts created after this value (delta sync cursor). */
  since: t.Optional(t.String({ minLength: 10, maxLength: 64 })),
  /** The view this feed is shown in, for filters limited to some views. Default home (public for a hashtag). */
  context: t.Optional(t.Union([t.Literal('home'), t.Literal('public'), t.Literal('feeds'), t.Literal('account'), t.Literal('search')])),
  /** Only this account's posts: its fediverse actor URI (with authorDid for an account on both networks). */
  authorUri: t.Optional(t.String({ minLength: 9, maxLength: 2048, pattern: '^https://' })),
  /** Only this account's posts: its Bluesky DID. */
  authorDid: t.Optional(t.String({ minLength: 8, maxLength: 512, pattern: '^did:(plc|web):[A-Za-z0-9.%:-]+$' })),
  /** Only posts of the people in this starter pack, newest first (its address, as GET /starter-packs/view takes it). */
  pack: t.Optional(t.String({ minLength: 7, maxLength: 2048 })),
})

/**
 * A post in GET /at/thread. The listed fields are always present; the object is open
 * (additionalProperties) because the route returns the same items as GET /at/feed, with
 * counts (likes, reposts, replies, the origin's counts), media, repost groups and content
 * warnings. Elysia removes every property a closed response schema doesn't list, which
 * dropped all of those from threads.
 */
export const threadPostResponse = t.Object(
  {
    id: t.Number(),
    content: t.String(),
    hashtags: t.Array(t.String()),
    postType: t.String(),
    title: t.Union([t.String(), t.Null()]),
    summary: t.Union([t.String(), t.Null()]),
    canonicalUrl: t.Union([t.String(), t.Null()]),
    createdAt: t.Union([t.Date(), t.Null()]),
    isPublic: t.Boolean(),
    authorId: t.Union([t.Number(), t.Null()]),
    authorName: t.String(),
    authorWebId: t.String(),
    authorProviderEndpoint: t.String(),
    authorAvatar: t.Union([t.String(), t.Null()]),
    source: t.Union([t.Literal('activitypods'), t.Literal('atproto')]),
    atUri: t.Union([t.String(), t.Null()]),
    objectUri: t.Union([t.String(), t.Null()]),
    replyParentUri: t.Union([t.String(), t.Null()]),
    replyRootUri: t.Union([t.String(), t.Null()]),
    type: t.Union([t.Literal('post'), t.Literal('thread_summary')]),
  },
  { additionalProperties: true },
)

const threadQuery = t.Object({
  rootUri: t.String({ minLength: 3, maxLength: 3072 }),
  limit: t.Integer({ default: 20, maximum: 50, minimum: 1 }),
  cursor: t.Optional(t.String({ minLength: 1, maxLength: 128 })),
})

const moderationReasonSchema = t.Object({
  kind: t.Union([
    t.Literal('label'), t.Literal('account-label'), t.Literal('self-label'), t.Literal('sensitive'),
    t.Literal('content-warning'), t.Literal('keyword-filter'),
  ]),
  action: t.Union([t.Literal('inform'), t.Literal('blur-media'), t.Literal('cover'), t.Literal('hide')]),
  label: t.Optional(t.String()),
  labeler: t.Optional(t.String()),
  labelerName: t.Optional(t.Union([t.String(), t.Null()])),
  severity: t.Optional(t.Union([t.Literal('alert'), t.Literal('inform'), t.Literal('none')])),
  visibility: t.Optional(t.String()),
  title: t.Optional(t.Union([t.String(), t.Null()])),
  adultOnly: t.Optional(t.Boolean()),
})

/** One decision: what Paper does with the post (or its author), and why. */
export const moderationDecisionSchema = t.Object({
  action: t.Union([t.Literal('none'), t.Literal('inform'), t.Literal('blur-media'), t.Literal('cover'), t.Literal('hide')]),
  reasons: t.Array(moderationReasonSchema),
  adultLocked: t.Optional(t.Boolean()),
  noOverride: t.Optional(t.Boolean()),
  blurMedia: t.Optional(t.Boolean()),
  mediaLocked: t.Optional(t.Boolean()),
  labelsUnavailable: t.Optional(t.Boolean()),
})

const publicLabelSchema = t.Object({
  src: t.String(),
  val: t.String(),
  labelerName: t.Optional(t.Union([t.String(), t.Null()])),
  name: t.Optional(t.Union([t.String(), t.Null()])),
})

const mediaFindingSchema = t.Union([t.Literal('nudity'), t.Literal('graphic')], {
  description: 'What its pictures or video may show, as our media pipeline finds: the post is then sensitive without its author having said so',
})

/**
 * A post in a thread. Fields beyond these (counts, media, thread metrics) are passed on as they are: the schema
 * documents the post, it doesn't cut what the feed shows for the same post.
 */
const threadItemSchema = t.Object({
  id: t.Number(),
  content: t.String(),
  hashtags: t.Array(t.String()),
  postType: t.String(),
  title: t.Union([t.String(), t.Null()]),
  summary: t.Union([t.String(), t.Null()]),
  canonicalUrl: t.Union([t.String(), t.Null()]),
  createdAt: t.Union([t.Date(), t.Null()]),
  isPublic: t.Boolean(),
  authorId: t.Union([t.Number(), t.Null()]),
  authorName: t.String(),
  authorWebId: t.String(),
  authorProviderEndpoint: t.String(),
  authorAvatar: t.Union([t.String(), t.Null()]),
  source: t.Union([t.Literal('activitypods'), t.Literal('atproto')]),
  atUri: t.Union([t.String(), t.Null()]),
  objectUri: t.Union([t.String(), t.Null()]),
  replyParentUri: t.Union([t.String(), t.Null()]),
  replyRootUri: t.Union([t.String(), t.Null()]),
  type: t.Union([t.Literal('post'), t.Literal('thread_summary')]),
  hasMedia: t.Optional(t.Boolean()),
  language: t.Optional(t.Union([t.String({ description: 'The language its author declared, as a BCP 47 tag; null when none was' }), t.Null()])),
  contentSafety: t.Optional(t.Union([t.Null(), t.Object({
    sensitive: t.Boolean(),
    found: t.Optional(mediaFindingSchema),
    contentWarning: t.Union([t.String(), t.Null()]),
    selfLabels: t.Array(t.String()),
  })])),
  labels: t.Optional(t.Array(publicLabelSchema)),
  moderation: t.Optional(t.Union([t.Null(), moderationDecisionSchema])),
  authorLabels: t.Optional(t.Array(publicLabelSchema)),
  authorModeration: t.Optional(t.Union([t.Null(), moderationDecisionSchema])),
  moderationWarning: t.Optional(t.Union([t.Null(), t.Object({
    reason: t.String(),
    message: t.String(),
    filterAction: t.Optional(t.String()),
    presentation: t.Optional(t.Union([t.String(), t.Null()])),
    filterTitle: t.Optional(t.Union([t.String(), t.Null()])),
  }, { additionalProperties: true })])),
}, { additionalProperties: true })

const feedViewedBody = t.Object({
  objectId: t.Optional(t.String({ minLength: 1, maxLength: 2048 })),
  objectIds: t.Optional(t.Array(t.String({ minLength: 1, maxLength: 2048 }), { minItems: 1, maxItems: 100 })),
  viewedAt: t.Optional(t.String({ minLength: 1, maxLength: 64 }))
})

const repostBody = t.Object({
  objectUri: t.Optional(t.Union([t.String({ minLength: 1, maxLength: 3072 }), t.Null()])),
  atUri: t.Optional(t.Union([t.String({ minLength: 1, maxLength: 3072 }), t.Null()])),
})

const likeResponse = t.Object({
  ok: t.Boolean(),
  subjectUri: t.String(),
  likeUri: t.String(),
  liked: t.Boolean(),
  nativeDelivered: t.Boolean(),
  delivery: t.String(),
})

const subscribeBody = t.Object({
  sourceId: t.String({ minLength: 1, maxLength: 512 }),
  url: t.String({ minLength: 7, maxLength: 512 }),
  sourceType: t.Union([t.Literal('relay'), t.Literal('pds')]),
})

// ---------------------------------------------------------------------------
// Route plugin
// ---------------------------------------------------------------------------

const atBridgePlugin = new Elysia({ name: 'at-bridge', prefix: '/at' })
  .use(setupPlugin)
  .guard(signedInGuard)

  // -------------------------------------------------------------------------
  // GET /at/feed — Unified feed (AT + ActivityPods)
  // -------------------------------------------------------------------------
  .get(
    '/feed',
    async ({ query: { limit, offset, cursor, source, hashtag, words, mode, apWeight, atWeight, excludeViewed, since, context: filterContext, authorUri, authorDid, clips: clipsOnly, taste: wantsTaste, pack }, user, status, request }) => {
      const feedStartTime = Date.now()
      // One account's posts (its profile): its fediverse address and/or its Bluesky DID, newest first.
      const authorIds = [authorUri, authorDid].filter((id): id is string => typeof id === 'string' && id.length > 0)
      // cursor=start begins cursor paging from the newest item; any other cursor must be one this route issued.
      const startsCursorPaging = cursor === FEED_CURSOR_START
      const keysetCursor = startsCursorPaging ? null : decodeFeedCursor(cursor)
      if (cursor && !startsCursorPaging && !keysetCursor) {
        return status(400, 'That feed cursor is not valid. Start again with cursor=start.')
      }
      const useCursorPaging = startsCursorPaging || keysetCursor !== null
      try {
        console.log('[AT Bridge /feed] Request started', { limit, offset, cursor: !!cursor, source, hashtag, mode })
        // In the background, at most every few minutes per user: keep the Pod inbox subscription in place and
        // read in inbox items Memory missed, so the feed never silently stops receiving posts.
        const viewer = user as { userId?: number; token?: string } | undefined
        if (viewer?.userId && viewer.token) void maintainInboxSubscription(viewer.userId, viewer.token)

        // The view the feed is for, as Paper says (home, public, feeds, account, search); a hashtag feed is public.
        // This and whom the viewer follows come from their Pod: both are read while the posts are looked up.
        const moderationRead = safeResolveViewerModerationState(user, 'feed', filterContext ?? (hashtag?.trim() ? 'public' : 'home'))
        const followsRead = resolveFollowedAuthorIds(user)
        // Awaited only when a post is a reply; a failure is thrown there.
        followsRead.catch(() => undefined)
        // One hashtag's posts are not a For You of their own.
        const timelineMode: TimelineMode = authorIds.length || pack ? 'chronological' : mode === 'foryou' && hashtag?.trim() ? 'balanced' : mode ?? 'balanced'
        const tagsRead = timelineMode === 'foryou' ? followedHashtags(user) : null
        // On someone's own page their reposts are what was asked for.
        const hiddenRepostersRead = authorIds.length ? undefined : hiddenRepostersOrNone(user)
        const normalizedApWeight = apWeight ?? 50
        const normalizedAtWeight = atWeight ?? 50
        // Keep the initial candidate window modest for local dev responsiveness.
        const fetchLimit = useCursorPaging
          ? Math.min(300, Math.max(60, limit * 6))
          : Math.min(200, Math.max(40, offset + limit * 3))

        const queryStartTime = Date.now()

        const sinceDate = since
          ? (() => { const d = new Date(since); return isNaN(d.getTime()) ? null : d })()
          : null

        const inPack = pack && !authorIds.length ? await packMembers(user, pack) : null
        const followedIds = authorIds.length
          ? new Set(authorIds)
          : inPack ? withOriginalAccounts(new Set(inPack))
          : timelineMode === 'following' || timelineMode === 'foryou'
            // The person's own posts are in their Following and For You too, as on Mastodon and Bluesky.
            ? new Set([...withOriginalAccounts(await followsRead), ...extractCurrentUserIds(user)])
            : null
        if ((timelineMode === 'following' || inPack) && (!followedIds || followedIds.size === 0)) {
          return useCursorPaging
            ? ({ items: [], nextCursor: null, hasMore: false } as FeedPageResponse)
            : []
        }

        const followedTags = await tagsRead
        // What someone looks up (a hashtag, words, an account) may be of any length, and so may what is popular.
        const clips: ClipsWanted | undefined = clipsOnly ? { popular: await popularVideoUris(), anyLength: Boolean(hashtag?.trim() || authorIds.length) } : undefined
        const readCandidates = async () => {
          const wanted = {
            fetchLimit,
            source: source && source !== 'all' ? source : null,
            sinceDate,
            viewerIds: extractCurrentUserIds(user),
            keysetCursor,
            clips,
            hiddenReposters: await hiddenRepostersRead,
            // An account's listing goes on behind its page, and others opening it go by what it finds.
            signal: authorIds.length ? undefined : request.signal,
          }
          return dedupeFeedRows(followedTags && followedIds
            ? await queryForYouCandidates(wanted, followedIds, followedTags)
            : await queryFeedCandidates({
              ...wanted,
              hashtag: hashtag?.trim().length ? hashtag : null,
              words,
              followedAuthorIds: followedIds ? [...followedIds] : undefined,
            }))
        }
        // Filtered to a hashtag, the page is of the posts Memory has: the profile it is opened from listed them already.
        const profile = authorIds.length && useCursorPaging && !hashtag?.trim() && !clips
          ? await readAuthorRows({ uri: authorUri, did: authorDid, cursor: keysetCursor, read: readCandidates })
          : null
        let candidateRows = profile?.rows ?? await readCandidates()
        if (inPack && startsCursorPaging && candidateRows.length < limit) {
          // Memory has little of these people: the first of them have their newest posts taken in, for a few seconds.
          const taking = Promise.all(inPack.slice(0, PACK_PEOPLE_READ).map(id => takeInAuthorPosts(id.startsWith('did:') ? { did: id } : { actorUri: id })))
          let done = false
          void taking.then(() => { done = true })
          const started = Date.now()
          for (let after = 0; Date.now() - started < 6000 && candidateRows.length < FIRST_SCREEN;) {
            await Bun.sleep(400)
            candidateRows = await readCandidates()
            // The last of them are still on their way when the sidecar answers.
            if (done && ++after > 4) break
          }
        }
        // Someone opened a hashtag Memory has little or nothing of: the sidecar takes recent posts in from both networks.
        const openedTag = (filterContext === 'search' || words) && startsCursorPaging && !authorIds.length && hashtag ? normalizeHashtag(hashtag)?.slice(1) : null
        if (openedTag && candidateRows.length < limit) {
          const taking = takeInTagPosts(openedTag)
          if (!candidateRows.length) {
            // They are stored one by one within a second or two. The page waits for a first screen of them, or for
            // what came of it once a few seconds went by or the sidecar is done, so posts don't trickle in under the reader.
            let taken: number | null = null
            void taking.then((count) => { taken = count })
            const started = Date.now()
            for (let after = 0; Date.now() - started < 8000 && candidateRows.length < FIRST_SCREEN && taken !== 0;) {
              await Bun.sleep(400)
              candidateRows = await readCandidates()
              // The last of them are still on their way when the sidecar answers.
              if (taken !== null && ++after > 5) break
              if (candidateRows.length && (Date.now() - started > 3000 || (taken !== null && candidateRows.length >= taken))) break
            }
          }
        }
        const queryDuration = Date.now() - queryStartTime
        console.log('[AT Bridge /feed] Query executed', { duration: queryDuration, rows: candidateRows.length })

        // Authors without a name yet get theirs with their pictures below, once it is known which posts are shown: reading
        // those of every candidate would hold the page up for people who aren't on it.
        const bumpStartTime = Date.now()
        // A pack's posts are its people's own: a reply isn't swapped for the post of someone outside the pack.
        // Clips is made of the videos themselves, never of the thread one was answered in.
        const bumpedResults = inPack || clips ? candidateRows : await applyReplyThreadBumps(candidateRows, followsRead)
        console.log('[AT Bridge /feed] Thread bumps applied', { duration: Date.now() - bumpStartTime, results: bumpedResults.length })

        // Every row, however it came in (a post, a repost from the candidates view, a followed reply's thread anchor),
        // has its author's flags, its media (Memory's own posts and Bluesky embeds) and its labels read before
        // anything is decided, so a labelled or sensitive image post is blurred or left out whichever way it arrived.
        const moderationState = await moderationRead
        const moderationReadAt = Date.now()
        let localMedia: Map<number, FeedMediaItem[]> | null = new Map()
        const shownOf = async (rows: UnifiedFeedRow[]): Promise<ModerationReadyRow[]> => {
          const { visible, flagged, media } = await moderateFeedRows(rows, moderationState)
          // Null stands for a read that failed: the media is then read again for the page.
          localMedia = localMedia && media && new Map([...localMedia, ...media])
          console.log('[AT Bridge /feed] Moderation filtered', { visible: visible.length, hidden: flagged - visible.length })
          if (!excludeViewed || !isViewershipIntegrationEnabled()) return visible
          const objectIds = [...new Set(visible.map(feedItemObjectId).filter((value): value is string => !!value))]
          if (!objectIds.length) return visible
          try {
            const viewed = await resolveViewedObjectIds(user.getWebId(), objectIds)
            return visible.filter(item => {
              const objectId = feedItemObjectId(item)
              return !objectId || !viewed.has(objectId)
            })
          } catch (error) {
            console.warn('[AT Bridge] Viewership filtering unavailable:', error)
            return visible
          }
        }

        let cursorScopedResults: ModerationReadyRow[]
        if (useCursorPaging) {
          // The page is the newest posts that may be shown, so the newest are decided on first and the rest only when
          // too few of those are left: labels of many posts take long to read. Hidden reposters are taken off before,
          // because that moves a post in time.
          const inOrder = withoutHiddenReposters(bumpedResults, moderationState)
            .filter(row => !keysetCursor || isBeforeFeedCursor(row, keysetCursor))
            .sort(compareFeedRowsNewestFirst)
          const first = limit + 10
          cursorScopedResults = await shownOf(inOrder.slice(0, first))
          if (cursorScopedResults.length <= limit && inOrder.length > first) {
            cursorScopedResults = [...cursorScopedResults, ...await shownOf(inOrder.slice(first))]
          }
        } else {
          cursorScopedResults = await shownOf(bumpedResults)
        }

        // Chronological views keep the order as it is; the balanced view mixes sources and spaces out authors.
        const keepsOrder = timelineMode === 'chronological' || timelineMode === 'following' || source === 'activitypods' || source === 'atproto'
        // A cursor marks a point in time, so in cursor mode a page is the next posts by time, mixed only within
        // the page: mixing across pages would push posts behind the cursor, where they would never be shown.
        const rawPage = useCursorPaging
          ? cursorScopedResults.slice(0, limit + 1)
          : keepsOrder
            ? cursorScopedResults.slice(offset, offset + limit)
            : buildBalancedFeed(cursorScopedResults, limit, offset, normalizedApWeight, normalizedAtWeight)

        const hasMore = useCursorPaging ? rawPage.length > limit || profile?.more === true : false
        const pageRows = useCursorPaging ? rawPage.slice(0, limit) : rawPage
        const output = useCursorPaging && !keepsOrder
          ? buildBalancedFeed(pageRows, pageRows.length, 0, normalizedApWeight, normalizedAtWeight)
          : pageRows
        const pageChosenAt = Date.now()
        // The oldest post on the page, by the same order the cursor compares with.
        const cursorRow = useCursorPaging ? pageRows[pageRows.length - 1] : undefined

        const metricsByRootUri = loadViewerThreadMetricsByRootUri(countedUris(output), moderationState).catch((error) => {
          console.warn('[AT Bridge] Thread metrics unavailable for feed response:', error)
          return new Map<string, ViewerThreadMetrics>()
        })

        // Authors found by their words may have changed their mind about that: their profiles are kept a day.
        if (words) for (const author of new Set(output.filter(row => row.objectUri).map(row => row.authorWebId))) void cacheApActorIfStale(author)

        const [finalOutput, tasted] = await Promise.all([
          attachDetails(output.map(mapFeedItemForResponse), {
            media: localMedia,
            origin: countsWith(metricsByRootUri),
            context: items => attachContext(items, moderationState, extractCurrentUserIds(user)),
          }),
          // Read at the same time, and the page doesn't wait for it longer than for the rest.
          wantsTaste && (timelineMode === 'foryou' || clips) ? tasteOfPosts(output, TASTE_WAIT_MS, undefined, { near: Boolean(clips) }) : null,
        ])
        tasted?.tastes.forEach((taste, index) => { finalOutput[index]!.taste = taste })
        if (clips && !clips.anyLength) {
          const popular = new Set(clips.popular)
          for (const item of finalOutput) if (popular.has(getPostUri(item) ?? '')) item.popularVideo = true
        }
        const nextCursor = useCursorPaging && hasMore && cursorRow
          ? encodeFeedCursor(cursorRow)
          : null

        const totalDuration = Date.now() - feedStartTime
        console.log('[AT Bridge /feed] Response ready', {
          items: finalOutput.length,
          totalDuration,
          // Where the time went: until the viewer's settings were here, choosing the posts, and what is shown with them.
          settingsAt: moderationReadAt - feedStartTime,
          choosing: pageChosenAt - moderationReadAt,
          details: Date.now() - pageChosenAt,
          timeline: timelineMode,
          source: source ?? 'all',
          hasMore,
          cursorMode: useCursorPaging,
        })

        if (useCursorPaging) {
          const paged: FeedPageResponse = {
            items: finalOutput,
            nextCursor,
            hasMore: hasMore && nextCursor !== null,
            ...(profile?.unread && !finalOutput.length ? { originUnread: true as const } : {}),
            ...(profile?.arriving ? { arriving: true as const } : {}),
          }
          return paged
        }

        return finalOutput
      } catch (err) {
        const totalDuration = Date.now() - feedStartTime
        // The pack is gone, not for this reader or can't be read right now.
        if (err instanceof StarterPacksError) return status(err.status, 'This starter pack cannot be read')
        // Nobody reads this answer any more.
        if (request.signal.aborted) return status(499, 'The reader has gone')
        console.error('[AT Bridge /feed] Error after', totalDuration, 'ms:', err)
        console.error('[AT Bridge] Failed to fetch unified feed:', err)
        throw new Error('Failed to fetch unified feed', { cause: err })
      }
    },
    {
      query: feedQuery,
      detail: {
        description:
          'Returns a unified feed of ActivityPods and AT Protocol posts. Two ways to page: ' +
          'with `limit` and `offset`, the response is a plain array; with `cursor=start` for the first page, ' +
          'the response is `{ items, nextCursor, hasMore }` and each next page passes `nextCursor` back as `cursor`. ' +
          'Cursor paging stays stable while new posts arrive. An unrecognised cursor is a 400. ' +
          '`mode=following` is the people the account follows; `mode=foryou` adds posts with the hashtags it follows (GET /hashtags/follows), where `viaHashtag` names the hashtag a post is there for. ' +
          'With `hashtag` it is that hashtag\'s posts; `words` (such as `words=nfl` for #NFL) adds public posts that have those words, joined or taken apart (`FinalFantasy` finds "final fantasy" and the other way round), from the fediverse only by accounts that ask to be searchable. ' +
          '`taste=true` with For You or `clips` gives each post `taste`: { numbers, about }, its meaning as 256 signed bytes in base64 (null while it isn\'t known) and what it is about, which the app orders the posts by; in `clips` also `near`, [[address, closeness]]: Bluesky videos that the same people like. ' +
          '`clips=true` gives only posts with a video, for Clips: up to 3 minutes where the length is known, and of any length with `hashtag`, `authorUri` or `authorDid` and for popular videos, which are marked `popularVideo`; For You then has popular videos too. ' +
          'With `authorUri` and/or `authorDid` it is one account\'s posts, newest first (a profile); in cursor mode those Memory lacks are taken in from where the account lives, and `originUnread` says that could not be done when there is nothing to show. `arriving` says that newer or other posts of this page are still being taken in, so asking for it again shortly shows more. ' +
          'With `pack` it is the posts of the people in a starter pack, newest first, answered with the status GET /starter-packs/view has when the pack cannot be read.'
      },
      ...signedIn,
    },
  )

  .get(
    '/thread',
    async ({ query: { rootUri, limit, cursor }, set, user }) => {
      const status = (code: number, message: string) => {
        set.status = code
        return message
      }
      const normalizedRootUri = normalizeThreadUri(rootUri)
      if (!normalizedRootUri) {
        return status(400, 'Invalid rootUri')
      }

      const threadCursor = decodeFeedCursor(cursor)

      // What doesn't need each other is read at the same time; `took` says in the log when each part was done.
      const started = Date.now()
      const took: Record<string, number> = {}
      const done = (part: string) => { took[part] = Date.now() - started }

      try {
        const readRoot = async (): Promise<UnifiedFeedRow | undefined> => {
          const [publicRootRow] = await db
            .select()
            .from(unifiedFeedCandidatesView)
            .where(and(
              or(
                eq(unifiedFeedCandidatesView.atUri, normalizedRootUri),
                eq(unifiedFeedCandidatesView.objectUri, normalizedRootUri),
              ),
              notEchoOfOwnPost(unifiedFeedCandidatesView),
            ))
            .limit(1)
          // The person's own followers-only post isn't in the view, which holds public posts.
          return (publicRootRow as UnifiedFeedRow | undefined) ?? (normalizedRootUri.startsWith(`${user.getWebId()}/`)
            ? (await queryFeedCandidates({ fetchLimit: 1, source: 'activitypods', uris: [normalizedRootUri], viewerIds: new Set([user.getWebId()]) }))[0]
            : undefined)
        }
        expectLimits(normalizedRootUri)
        // A post Memory has no copy of (any more) is waited for, and the thread around it is then read again.
        let cameLate = false
        const arriving = readRoot().then(async (row) => {
          if (row || threadCursor) return row
          const arrived = await readOnceArrived(normalizedRootUri, readRoot)
          cameLate = arrived !== undefined
          done('arrival')
          return arrived
        })
        const [[rootRow, rootPrepared], tree, moderationState] = await Promise.all([
          arriving.then(async (row) => {
            // The root's own safety and media; its labels are read with the first replies.
            const prepared = row ? await prepareRowsForModeration([row]) : null
            done('root')
            return [row, prepared] as const
          }),
          readThreadTree(normalizedRootUri).then(async (read) => {
            await arriving.catch(() => undefined)
            return cameLate ? readThreadTree(normalizedRootUri) : read
          }).catch((error): ThreadTree => {
            console.warn('[AT Bridge] Thread read by its first post alone:', error)
            return { roots: [normalizedRootUri], answers: null, shownAs: new Map() }
          }).then((read) => { done('tree'); return asAllowed(read, user.token ? { token: user.token, webId: user.getWebId() } : null) })
            .then((read) => { done('limits'); return read }),
          safeResolveViewerModerationState(user, 'thread', 'thread').then((state) => { done('settings'); return state }),
        ])
        const continuationRead = threadCursor ? Promise.resolve(null) : readContinuation(tree).catch(() => null)
        // All of it at once, for the page and for the counts.
        const threadRead = readThreadRows(tree, moderationState, { cursor: threadCursor, limit, continuation: continuationRead, done })
        threadRead.catch(() => undefined) // Thrown where it is waited for.
        const rootDecided = Promise.all([attachPageLabels(rootPrepared?.rows ?? [], moderationState), attachPublicBlocks(rootPrepared?.rows ?? [], moderationState)])
        rootDecided.catch(() => undefined)

        // Have the sidecar read the thread again from where it lives, replies and counts included, on both networks
        // when the post is on both. They show on the next read; this read doesn't wait.
        if (!threadCursor) {
          const writtenHere = rootRow?.authorId != null
          for (const uri of tree.roots) {
            const isTwin = uri !== normalizedRootUri
            // The bridge's copy has no thread of its own, and our Pods send Memory theirs as it happens.
            if (isTwin && uri.startsWith(COPIED_POST)) continue
            if (uri.startsWith('at://') || (isTwin ? !(await isOwnPost(uri)) : !writtenHere)) requestConversationRefresh(uri)
          }
        }

        const preparedRoot: ModerationReadyRow | null = rootPrepared?.rows[0] ?? null
        // Media of Memory's own replies, read with each batch, handed on to attachPostMedia (null: read again there).
        let replyMedia: Map<number, FeedMediaItem[]> | null = new Map()

        const thread = await threadRead
        if (thread.media) for (const [id, items] of thread.media) replyMedia.set(id, items)
        else replyMedia = null

        const visibleRows: ModerationReadyRow[] = []
        const scanned = rowsAfterCursor(thread.rows, threadCursor)
        const batchSize = threadBatch(limit)
        const maxScannedRows = Math.min(500, Math.max(limit * 12, 100))
        let exhausted = false
        for (let start = 0; visibleRows.length < limit + 1 && start < maxScannedRows && !exhausted; start += batchSize) {
          const batch = scanned.slice(start, start + batchSize)
          // Replies a label or setting hides are left out as muted ones are, rather than taking a slot. The
          // first had their labels and blocks asked for with the thread; those after them have it done here.
          if (start > 0) await Promise.all([attachPageLabels(batch, moderationState), attachPublicBlocks(batch, moderationState)])
          for (const row of batch) {
            if (rowHiddenForViewer(row, moderationState)) continue
            visibleRows.push(row)
            if (visibleRows.length >= limit + 1) break
          }
          exhausted = batch.length < batchSize
        }

        const visiblePage = visibleRows.slice(0, limit)
        // Answers on a server that doesn't tell ours about theirs: their branches are read again too, the newest first.
        if (!threadCursor && rootRow?.authorId != null) {
          visiblePage.filter(row => row.source === 'activitypods' && row.authorId == null && row.objectUri && !row.objectUri.startsWith(COPIED_POST))
            .slice(0, MOST_BRANCHES_REFRESHED).forEach(row => requestConversationRefresh(row.objectUri!))
        }
        const hasMore = visibleRows.length > limit || (!exhausted && visiblePage.length > 0)
        const nextCursor = hasMore && visiblePage.length > 0
          ? encodeFeedCursor(visiblePage[visiblePage.length - 1])
          : null

        done('replies')
        const continuation = await continuationRead
        // The replies these answer that are further back, so that an answer can show under what it answers.
        const parents = await readThreadParents(visiblePage, rootRow, tree, moderationState, user, continuation ?? [], thread)
        for (const [id, items] of parents.media ?? []) replyMedia?.set(id, items)
        if (!parents.media) replyMedia = null
        const pageWithParents = [...visiblePage, ...parents.rows]

        // Warn and blur filters (and media preferences) flag the root and the replies, as they do in feeds; their
        // media (Memory's own posts, Bluesky embeds) was read before the hide decision, so blur filters see it too.
        const markedReplies = { rows: pageWithParents, media: replyMedia }

        done('parents')
        const metricsByRootUri = await loadViewerThreadMetricsByRootUri([normalizedRootUri, ...countedUris(pageWithParents)], moderationState, { tree, rows: thread.rows })
        const threadMetrics = metricsByRootUri.get(normalizedRootUri) ?? buildViewerThreadMetrics([])

        // Opened directly, the root is never left out for a label: it stays reachable, behind a cover.
        await rootDecided
        done('counts')
        const viewerIds = extractCurrentUserIds(user)
        const [visibleRoot, replies] = await Promise.all([
          preparedRoot && rootPrepared && !rowHiddenForViewer(preparedRoot, moderationState, 'view')
            ? attachDetails([
                mapFeedItemForResponse({ ...flagRowsForViewer([preparedRoot], moderationState, 'view')[0], replyCount: threadMetrics.replyCount }),
              ], { media: rootPrepared.media, counts: { allowedOnBluesky: tree.allowedOnBluesky }, context: items => attachContext(items, moderationState, viewerIds) })
                .then(items => items[0])
            : null,
          attachDetails(
            flagRowsForViewer(applyViewerThreadMetrics(markedReplies.rows, metricsByRootUri), moderationState).map(mapFeedItemForResponse),
            { media: markedReplies.media, context: items => attachQuotedPosts(items, moderationState, viewerIds) },
          ),
        ])
        done('details')
        console.log(`[thread] ready ${JSON.stringify({ ...took, items: visiblePage.length })}`)

        const response: ThreadContextResponse = {
          rootUri: normalizedRootUri,
          root: visibleRoot,
          items: replies.slice(0, visiblePage.length),
          parents: replies.slice(visiblePage.length),
          continuation,
          nextCursor,
          hasMore,
          // A remote root's origin may know more replies than Memory has: the larger total stands. Bluesky's is
          // taken without the replies the author's limits refuse.
          replyCount: visibleRoot?.replyCount ?? threadMetrics.replyCount,
          replyCountExact: tree.allowedOnBluesky !== undefined,
          participantCount: threadMetrics.participantCount,
          lastActivityAt: threadMetrics.lastActivityAt,
        }

        return response
      } catch (err) {
        console.error('[AT Bridge] Failed to fetch thread context:', err)
        return status(500, 'Failed to fetch thread context')
      }
    },
    {
      query: threadQuery,
      detail: { description: 'Returns paginated thread context for a root URI: `items` are its replies, newest first, and `parents` the older ones that these answer, which come again with their own page; `continuation` names the replies in which the author of the first post goes on, in order' },
      ...signedIn,
      response: {
        200: t.Object({
          rootUri: t.String(),
          root: t.Union([t.Null(), threadItemSchema]),
          items: t.Array(threadItemSchema),
          parents: t.Array(threadItemSchema),
          /** What the first post's author adds to it themselves, in order; null on later pages and when it isn't known. */
          continuation: t.Union([t.Array(t.String()), t.Null()]),
          nextCursor: t.Union([t.String(), t.Null()]),
          hasMore: t.Boolean(),
          replyCount: t.Number(),
          replyCountExact: t.Boolean(),
          participantCount: t.Number(),
          lastActivityAt: t.Union([t.Date(), t.Null()]),
        }),
        400: t.String(),
        500: t.String(),
      },
    },
  )

  .post(
    '/media-checks',
    async ({ body }) => ({ checks: await checkPostMedia([...new Set(body.uris)], { partial: body.partial }) }),
    {
      body: t.Object({ uris: t.Array(t.String({ minLength: 1, maxLength: 3072 }), { minItems: 1, maxItems: 20 }), partial: t.Optional(t.Boolean()) }),
      detail: {
        description:
          'For public posts from other servers whose media a feed marks `unchecked`: has the files fetched and looked into, ' +
          'and answers within about 7 seconds with what they may show. Cover a post with something `found` as one marked ' +
          'sensitive. "waiting" is a file that isn\'t here yet: ask again. With `partial`, answers as soon as one of them is ready.',
      },
      ...signedIn,
      response: {
        200: t.Object({
          checks: t.Array(t.Object({
            uri: t.String(),
            state: t.Union([t.Literal('ready'), t.Literal('waiting')]),
            found: t.Union([mediaFindingSchema, t.Null()]),
          })),
        }),
      },
    },
  )

  .post(
    '/reposts',
    async ({ body, user, set, headers }) => {
      const status = (code: number, message: string) => {
        set.status = code
        return message
      }
      const targetUri = normalizeRepostTarget(body, user)
      if (!targetUri) {
        return status(400, 'Choose a valid ActivityPub object URL or AT URI to repost')
      }

      const outcome = await changeRepost(user, targetUri, true)
      if ('missingRight' in outcome) return appRightMissing(set, localeFromHeaders(headers), outcome.missingRight)
      if ('error' in outcome) return status(409, outcome.error)
      if ('failed' in outcome) return status(502, 'Pod did not confirm removal. Try again.')
      return outcome.result
    },
    {
      body: repostBody,
      detail: {
        description:
          'Repost a feed object as the current viewer. ActivityPub objects get an Announce from the user\'s outbox. ' +
          'Bluesky posts get an app.bsky.feed.repost record in the user\'s repo when the user has a Bluesky identity ' +
          'and the post\'s CID is known; otherwise the repost stays in the app (delivery "local_only").',
      },
      ...signedIn,
      response: {
        200: t.Object({
          ok: t.Boolean(),
          subjectUri: t.String(),
          repostUri: t.String(),
          reposted: t.Boolean(),
          nativeAnnounced: t.Boolean(),
          delivery: t.String(),
        }),
        400: t.String(),
        403: rightMissingAnswer,
        409: t.String(),
        502: t.String(),
      },
    },
  )

  .post(
    '/reposts/remove',
    async ({ body, user, set, headers }) => {
      const status = (code: number, message: string) => {
        set.status = code
        return message
      }
      const targetUri = normalizeRepostTarget(body, user)
      if (!targetUri) {
        return status(400, 'Choose a valid ActivityPub object URL or AT URI to remove from reposts')
      }

      const outcome = await changeRepost(user, targetUri, false)
      if ('missingRight' in outcome) return appRightMissing(set, localeFromHeaders(headers), outcome.missingRight)
      if ('error' in outcome) return status(409, outcome.error)
      if ('failed' in outcome) return status(502, 'Pod did not confirm removal. Try again.')
      return outcome.result
    },
    {
      body: repostBody,
      detail: {
        description:
          'Remove the current viewer\'s repost. A delivered repost is undone (an ActivityPub Undo, or deleting the Bluesky record); ' +
          'it stays reposted until that succeeds.',
      },
      ...signedIn,
      response: {
        200: t.Object({
          ok: t.Boolean(),
          subjectUri: t.String(),
          repostUri: t.String(),
          reposted: t.Boolean(),
          nativeAnnounced: t.Boolean(),
          delivery: t.String(),
        }),
        400: t.String(),
        403: rightMissingAnswer,
        409: t.String(),
        502: t.String(),
      },
    },
  )

  .post(
    '/likes',
    async ({ body, user, set, headers }) => {
      const targetUri = normalizeRepostTarget(body, user)
      if (!targetUri) {
        set.status = 400
        return 'Choose a valid ActivityPub object URL or AT URI to like'
      }
      const outcome = await changeLike(user, targetUri, true)
      if ('missingRight' in outcome) return appRightMissing(set, localeFromHeaders(headers), outcome.missingRight)
      if ('error' in outcome) {
        set.status = 409
        return outcome.error
      }
      if ('failed' in outcome) {
        set.status = 502
        return 'Pod did not confirm the change. Try again.'
      }
      return outcome.result
    },
    {
      body: repostBody,
      detail: {
        description:
          'Like a feed object as the current viewer. ActivityPub objects get a Like from the user\'s outbox. ' +
          'Bluesky posts get an app.bsky.feed.like record in the user\'s repo when the user has a Bluesky identity ' +
          'and the post\'s CID is known; otherwise the like stays in the app (delivery "local_only").',
      },
      ...signedIn,
      response: { 200: likeResponse, 400: t.String(), 403: rightMissingAnswer, 409: t.String(), 502: t.String() },
    },
  )

  .post(
    '/likes/remove',
    async ({ body, user, set, headers }) => {
      const targetUri = normalizeRepostTarget(body, user)
      if (!targetUri) {
        set.status = 400
        return 'Choose a valid ActivityPub object URL or AT URI to unlike'
      }
      const outcome = await changeLike(user, targetUri, false)
      if ('missingRight' in outcome) return appRightMissing(set, localeFromHeaders(headers), outcome.missingRight)
      if ('error' in outcome) {
        set.status = 409
        return outcome.error
      }
      if ('failed' in outcome) {
        set.status = 502
        return 'Pod did not confirm removal. Try again.'
      }
      return outcome.result
    },
    {
      body: repostBody,
      detail: {
        description:
          'Remove the current viewer\'s like. A delivered like is undone (an ActivityPub Undo, or deleting the Bluesky record); ' +
          'it stays liked until that succeeds.',
      },
      ...signedIn,
      response: { 200: likeResponse, 400: t.String(), 403: rightMissingAnswer, 409: t.String(), 502: t.String() },
    },
  )

  .post(
    '/moderation/author',
    async ({ body, user, set }) => {
      const status = (code: number, message: string) => {
        set.status = code
        return message
      }
      const subject = deriveModerationSubject(body)
      if (!subject) {
        return status(400, 'Unable to determine moderation subject')
      }

      try {
        await createViewerModerationDecision(user, body.action, subject, body.private === true)
        if (body.action === 'block') await noteBlocks(user)
        return {
          ok: true,
          action: body.action,
          subjectCanonicalId: subject.subjectCanonicalId,
          subjectProtocol: subject.subjectProtocol,
        }
      } catch (err) {
        if (body.private && err instanceof ViewerModerationCreateError) {
          if (err.status === 404) return status(409, PRIVATE_BLOCKS_UNSUPPORTED)
          if (err.status === 403) return status(403, 'Your Pod has not let Memory manage blocks yet')
        }
        console.error('[AT Bridge] Failed to create viewer moderation decision:', err)
        return status(502, 'Failed to create viewer moderation decision')
      }
    },
    {
      body: t.Object({
        action: t.Union([t.Literal('block'), t.Literal('mute')]),
        source: t.Union([t.Literal('activitypods'), t.Literal('atproto')]),
        authorWebId: t.String({ minLength: 1, maxLength: 2048 }),
        atUri: t.Optional(t.Union([t.String({ minLength: 1, maxLength: 3072 }), t.Null()])),
        private: t.Optional(t.Boolean()),
      }),
      detail: {
        description:
          'Create a viewer-specific block or mute for a feed author. With `private`, a block is kept on the viewer\'s Pod and ' +
          'enforced there and in Memory, and published on neither network: 409 when the Pod can\'t do that yet.',
      },
      ...signedIn,
      response: {
        200: t.Object({
          ok: t.Boolean(),
          action: t.Union([t.Literal('block'), t.Literal('mute')]),
          subjectCanonicalId: t.String(),
          subjectProtocol: t.String(),
        }),
        400: t.String(),
        403: t.String(),
        409: t.String(),
        502: t.String(),
      },
    },
  )

  // -------------------------------------------------------------------------
  // Labels: the viewer's labelers, Off / Warn / Hide per label, adult content, sensitive media, content warnings
  // -------------------------------------------------------------------------
  .get(
    '/moderation/labels',
    async ({ user, set }) => {
      const [answer, settingsUrl] = await Promise.all([
        callPodLabels(user, 'GET').then(payload => ({ payload }), (error: unknown) => ({ error })),
        podLabelSettingsUrlFor(user),
      ])
      if ('error' in answer) return labelsFailure(set, answer.error, settingsUrl, 'read')
      return labelsAnswer(user, answer.payload, settingsUrl)
    },
    {
      detail: {
        description:
          "The viewer's label settings, from their Pod: the labelers they subscribe to (Bluesky and Blacksky by default), " +
          'Off / Warn / Hide per label (`labels`: { labeler DID or null for every labeler, label, visibility ignore | warn | hide }), ' +
          'the global labels with their defaults and effective setting, `adultContentEnabled` (off unless the owner turned it on ' +
          'on the Pod\'s own website, `settingsUrl`), media marked sensitive (`sensitiveMedia` hide | warn | off) and ' +
          '`expandContentWarnings`. Errors: 403 MODERATION_ACCESS_REQUIRED, 502 POD_UNAVAILABLE.',
      },
      ...signedIn,
    },
  )

  .patch(
    '/moderation/labels',
    async ({ user, body, set }) => {
      if (body.adultContentEnabled !== undefined) {
        return labelsFailure(set, new PodLabelsError(403, ADULT_CONTENT_WEB_ONLY, null), await podLabelSettingsUrlFor(user), 'change')
      }
      const { adultContentEnabled: _adult, ...change } = body
      const [answer, settingsUrl] = await Promise.all([
        callPodLabels(user, 'PATCH', change).then(payload => ({ payload }), (error: unknown) => ({ error })),
        podLabelSettingsUrlFor(user),
      ])
      if ('error' in answer) return labelsFailure(set, answer.error, settingsUrl, 'change')
      return labelsAnswer(user, answer.payload, settingsUrl)
    },
    {
      body: t.Object({
        labels: t.Optional(t.Array(t.Object({
          labeler: t.Optional(t.Union([t.String({ minLength: 5, maxLength: 2048 }), t.Null()])),
          label: t.String({ minLength: 1, maxLength: 128 }),
          visibility: t.Union([t.Literal('ignore'), t.Literal('warn'), t.Literal('hide'), t.Null()]),
        }), { maxItems: 150 })),
        sensitiveMedia: t.Optional(t.Union([t.Literal('hide'), t.Literal('warn'), t.Literal('off')])),
        expandContentWarnings: t.Optional(t.Boolean()),
        labelers: t.Optional(t.Object({
          add: t.Optional(t.Array(t.String({ minLength: 5, maxLength: 2048 }), { maxItems: 20 })),
          remove: t.Optional(t.Array(t.String({ minLength: 5, maxLength: 2048 }), { maxItems: 20 })),
        })),
        // Accepted only to answer it: adult content is the owner's to turn on, on the Pod's website.
        adultContentEnabled: t.Optional(t.Boolean()),
      }),
      detail: {
        description:
          'Changes the viewer\'s label settings on their Pod; only what is sent changes. `labels`: set Off (ignore) / Warn / ' +
          'Hide for a label, from one labeler or (labeler null) every labeler; visibility null drops the setting. ' +
          '`labelers`: subscribe (add) or unsubscribe (remove) labeler DIDs. `sensitiveMedia` and `expandContentWarnings` as ' +
          'on Mastodon. Answers as GET. `adultContentEnabled` is refused: 403 ADULT_CONTENT_WEB_ONLY, with `settingsUrl`, ' +
          'the Pod\'s own page where the account owner turns adult content on or off. Errors: 400 INVALID_LABEL_PREFERENCES, ' +
          '403 MODERATION_ACCESS_REQUIRED, 502 POD_UNAVAILABLE.',
      },
      ...signedIn,
    },
  )

  .get(
    '/moderation/labelers',
    async ({ user, query, set }) => {
      const asked = typeof query.dids === 'string'
        ? [...new Set(query.dids.split(',').map(did => did.trim()).filter(Boolean))]
        : []
      if (asked.some(did => !LABELER_DID.test(did)) || asked.length > 20) {
        set.status = 400
        return apiError('INVALID_LABELERS', 'dids must be up to 20 labeler DIDs, comma separated')
      }
      const labelers = asked.length > 0 ? asked : labelersToQuery(await viewerLabelSettings(user).catch(() => null))
      const answer = await labelerDefinitionsCache.get(labelers, { waitMs: 8000 })
      if (!answer) {
        set.status = 503
        return apiError('LABELERS_UNAVAILABLE', 'Labeler definitions could not be read just now. Try again shortly.')
      }
      return await withLabelerProfiles(answer.body)
    },
    {
      query: t.Object({ dids: t.Optional(t.String({ maxLength: 20 * 2100 })) }),
      detail: {
        description:
          'Each labeler\'s declared label values and definitions (severity alert | inform | none, blurs content | media | none, ' +
          'defaultSetting, adultOnly, locales with names and descriptions) and Bluesky\'s global label definitions, as the ' +
          'sidecar reads them, and each labeler\'s `profile` (name, handle, avatar, description) where Bluesky gives one. `dids`: comma-separated labeler DIDs; left out, the viewer\'s labelers (Bluesky and Blacksky ' +
          'by default). Kept for ten minutes. Errors: 400 INVALID_LABELERS, 503 LABELERS_UNAVAILABLE.',
      },
      ...signedIn,
    },
  )

  .get(
    '/moderation/labelers/directory',
    async ({ user, query, headers, set }) => {
      const found = await labelerDirectory({
        search: query.q,
        adult: await wantsAdultContent(user),
        locale: localeFromHeaders(headers),
        offset: Number(query.cursor ?? 0),
        limit: query.limit,
      })
      if (!found) {
        set.status = 503
        return apiError('LABELERS_UNAVAILABLE', 'The labelers could not be read just now. Try again shortly.')
      }
      return found
    },
    {
      query: t.Object({
        q: t.Optional(t.String({ maxLength: 100 })),
        cursor: t.Optional(t.String({ pattern: '^[0-9]{1,5}$' })),
        limit: t.Optional(t.Numeric({ minimum: 1, maximum: 50 })),
      }),
      detail: {
        description:
          'Labelers to explore, most liked on Bluesky first: `items` with `did` (to subscribe to with PATCH /at/moderation/labels), ' +
          '`profile`, `likeCount`, `labelCount` and `labels` (up to six label names in the asker\'s language), `total`, and `cursor` ' +
          'for the next page. `q` searches names, handles, descriptions and label names; the labels that match come first. ' +
          'Adult labels, and labelers that only have those, are left out unless the account turned adult content on. ' +
          'Errors: 503 LABELERS_UNAVAILABLE.',
      },
      ...signedIn,
    },
  )

  .get(
    '/moderation/labelers/find',
    async ({ query, set }) => {
      const handle = handleOf(query.handle)
      if (!handle) {
        set.status = 400
        return apiError('INVALID_HANDLE', 'That is not a handle')
      }
      const found = await findLabeler(handle).catch(() => null)
      if (!found) {
        set.status = 503
        return apiError('LABELERS_UNAVAILABLE', 'Bluesky could not be asked just now. Try again shortly.')
      }
      if (typeof found === 'string') {
        set.status = 404
        return found === 'nobody'
          ? apiError('HANDLE_NOT_FOUND', 'Nobody on Bluesky has that handle')
          : apiError('NOT_A_LABELER', 'That account does not run a labeler')
      }
      return found
    },
    {
      query: t.Object({ handle: t.String({ minLength: 1, maxLength: 260 }) }),
      detail: {
        description:
          'The labeler with this Bluesky handle: its `did`, to subscribe to with PATCH /at/moderation/labels, and its `profile`. ' +
          'Errors: 400 INVALID_HANDLE, 404 HANDLE_NOT_FOUND or NOT_A_LABELER, 503 LABELERS_UNAVAILABLE.',
      },
      ...signedIn,
    },
  )

  .get(
    '/moderation/filters',
    async ({ user, set }) => {
      try {
        const entries = await fetchViewerDashboardList(user, 'filters')
        return { filters: entries.map(podFilterOf).filter((filter): filter is Record<string, unknown> => filter !== null) }
      } catch (err) {
        console.error('[AT Bridge] Failed to list filters:', err)
        set.status = 502
        return 'Could not read filters from your Pod'
      }
    },
    {
      detail: { description: "The viewer's keyword filters, from their Pod, whichever app or Settings made each" },
      ...signedIn,
      response: { 200: t.Object({ filters: t.Array(t.Record(t.String(), t.Unknown())) }), 502: t.String() },
    },
  )

  .post(
    '/moderation/filters',
    async ({ body, user, set }) => {
      try {
        const outcome = await writeViewerFilter(user, 'POST', { data: filterWriteData(body) })
        if (!outcome.ok) {
          set.status = outcome.status
          return outcome.message
        }
        return { ok: true, filter: outcome.filter }
      } catch (err) {
        console.error('[AT Bridge] Failed to create filter:', err)
        set.status = 502
        return 'Failed to save the filter'
      }
    },
    {
      body: filterBody,
      detail: { description: 'Add a keyword filter to the viewer\'s Pod' },
      ...signedIn,
      response: { 200: filterWriteResponse, 400: t.String(), 403: t.String(), 404: t.String(), 502: t.String() },
    },
  )

  .put(
    '/moderation/filters',
    async ({ query, body, user, set }) => {
      try {
        const outcome = await writeViewerFilter(user, 'PUT', { id: query.id, data: filterWriteData(body) })
        if (!outcome.ok) {
          set.status = outcome.status
          return outcome.message
        }
        return { ok: true, filter: outcome.filter }
      } catch (err) {
        console.error('[AT Bridge] Failed to change filter:', err)
        set.status = 502
        return 'Failed to save the filter'
      }
    },
    {
      query: t.Object({ id: t.String({ minLength: 1, maxLength: 3072 }) }),
      body: t.Partial(filterBody),
      detail: { description: 'Change one of the viewer\'s Pod filters; fields left out stay as they are' },
      ...signedIn,
      response: { 200: filterWriteResponse, 400: t.String(), 403: t.String(), 404: t.String(), 502: t.String() },
    },
  )

  .delete(
    '/moderation/filters',
    async ({ query, user, set }) => {
      try {
        const outcome = await writeViewerFilter(user, 'DELETE', { id: query.id })
        if (!outcome.ok) {
          set.status = outcome.status
          return outcome.message
        }
        return { ok: true, filter: null }
      } catch (err) {
        console.error('[AT Bridge] Failed to remove filter:', err)
        set.status = 502
        return 'Failed to remove the filter'
      }
    },
    {
      query: t.Object({ id: t.String({ minLength: 1, maxLength: 3072 }) }),
      detail: { description: 'Remove one of the viewer\'s Pod filters' },
      ...signedIn,
      response: { 200: filterWriteResponse, 403: t.String(), 404: t.String(), 502: t.String() },
    },
  )

  .get(
    '/moderation/filter-sharing',
    async ({ user, set }) => {
      try {
        return { sharing: await readFilterSharing(user) }
      } catch (err) {
        if (err instanceof ViewerModerationLookupError && (err.status === 401 || err.status === 403)) {
          set.status = 403
          return 'Your Pod has not let Memory read filters yet'
        }
        console.error('[AT Bridge] Failed to read filter sharing:', err)
        set.status = 502
        return 'Could not read the setting from your Pod'
      }
    },
    {
      detail: { description: 'Whether the viewer shares their keyword filters with other apps (a readable copy on their Pod)' },
      ...signedIn,
      response: { 200: t.Object({ sharing: t.Boolean() }), 403: t.String(), 502: t.String() },
    },
  )

  .put(
    '/moderation/filter-sharing',
    async ({ body, user, set }) => {
      try {
        const outcome = await writeFilterSharing(user, body.sharing)
        if (!outcome.ok) {
          set.status = outcome.status
          return outcome.message
        }
        return { sharing: body.sharing }
      } catch (err) {
        if (err instanceof ViewerModerationLookupError && (err.status === 401 || err.status === 403)) {
          set.status = 403
          return 'Your Pod has not let Memory change filters yet'
        }
        console.error('[AT Bridge] Failed to change filter sharing:', err)
        set.status = 502
        return 'Could not save the setting on your Pod'
      }
    },
    {
      body: t.Object({ sharing: t.Boolean() }),
      detail: { description: 'Turns sharing keyword filters with other apps on or off on the viewer\'s Pod' },
      ...signedIn,
      response: { 200: t.Object({ sharing: t.Boolean() }), 400: t.String(), 403: t.String(), 502: t.String() },
    },
  )

  .get(
    '/moderation/lists',
    async ({ query, user, set }) => {
      try {
        if (query.id !== undefined && !LIST_ID.test(query.id)) {
          set.status = 404
          return 'That list is not on your Pod'
        }
        const outcome = query.id
          ? await callViewerModerationLists(user, 'GET', `/${query.id}`)
          : await callViewerModerationLists(user, 'GET', '')
        if (!outcome.ok) {
          set.status = outcome.status
          return outcome.message
        }
        return { data: query.id ? await nameListMembers(outcome.data) : outcome.data }
      } catch (err) {
        console.error('[AT Bridge] Failed to read moderation lists:', err)
        set.status = 502
        return 'Could not read moderation lists from your Pod'
      }
    },
    {
      query: t.Object({ id: t.Optional(t.String({ maxLength: 128 })) }),
      detail: { description: "The viewer's own moderation lists (with ?id=, one list and its members), from their Pod" },
      ...signedIn,
    },
  )

  .post(
    '/moderation/lists',
    async ({ body, user, set }) => {
      try {
        const outcome = await callViewerModerationLists(user, 'POST', '', { body: { ...body } })
        if (!outcome.ok) {
          set.status = outcome.status
          return outcome.message
        }
        return { data: outcome.data }
      } catch (err) {
        console.error('[AT Bridge] Failed to create moderation list:', err)
        set.status = 502
        return 'Failed to make the list'
      }
    },
    {
      body: t.Object({
        name: t.String({ minLength: 1, maxLength: 200 }),
        description: t.Optional(t.Union([t.String({ maxLength: 3000 }), t.Null()])),
        members: t.Optional(t.Array(t.String({ minLength: 1, maxLength: 3072 }), { maxItems: 100 })),
      }),
      detail: { description: 'Make a moderation list on the viewer\'s Pod' },
      ...signedIn,
    },
  )

  .patch(
    '/moderation/lists',
    async ({ query, body, user, set }) => {
      try {
        if (!LIST_ID.test(query.id)) {
          set.status = 404
          return 'That list is not on your Pod'
        }
        const outcome = await callViewerModerationLists(user, 'PATCH', `/${query.id}`, { body: { ...body } })
        if (!outcome.ok) {
          set.status = outcome.status
          return outcome.message
        }
        return { data: outcome.data }
      } catch (err) {
        console.error('[AT Bridge] Failed to change moderation list:', err)
        set.status = 502
        return 'Failed to change the list'
      }
    },
    {
      query: t.Object({ id: t.String({ minLength: 1, maxLength: 128 }) }),
      body: t.Object({
        name: t.Optional(t.String({ minLength: 1, maxLength: 200 })),
        description: t.Optional(t.Union([t.String({ maxLength: 3000 }), t.Null()])),
      }),
      detail: { description: 'Rename or describe one of the viewer\'s moderation lists' },
      ...signedIn,
    },
  )

  .delete(
    '/moderation/lists',
    async ({ query, user, set }) => {
      try {
        if (!LIST_ID.test(query.id)) {
          set.status = 404
          return 'That list is not on your Pod'
        }
        const outcome = await callViewerModerationLists(user, 'DELETE', `/${query.id}`)
        if (!outcome.ok) {
          set.status = outcome.status
          return outcome.message
        }
        // The Pod drops the owner's own block of the list with it.
        await noteBlocks(user)
        return { ok: true }
      } catch (err) {
        console.error('[AT Bridge] Failed to delete moderation list:', err)
        set.status = 502
        return 'Failed to delete the list'
      }
    },
    {
      query: t.Object({ id: t.String({ minLength: 1, maxLength: 128 }) }),
      detail: { description: 'Delete one of the viewer\'s moderation lists (and their own mute or block of it)' },
      ...signedIn,
    },
  )

  .post(
    '/moderation/lists/members',
    async ({ query, body, user, set }) => {
      try {
        if (!LIST_ID.test(query.id)) {
          set.status = 404
          return 'That list is not on your Pod'
        }
        const outcome = await callViewerModerationLists(user, body.remove ? 'DELETE' : 'POST', `/${query.id}/members`, {
          body: { members: body.members },
        })
        if (!outcome.ok) {
          set.status = outcome.status
          return outcome.message
        }
        // The account's own feeds apply the change at once rather than after the members copy expires.
        const baseUrl = getUserDashboardBaseUrl(user)
        const listUri = outcome.data && typeof outcome.data === 'object'
          ? normalizeString((outcome.data as Record<string, unknown>).uri)
          : null
        if (baseUrl && listUri) listMemberCache.forget(baseUrl, listUri)
        await noteBlocks(user)
        return { data: outcome.data }
      } catch (err) {
        console.error('[AT Bridge] Failed to change list members:', err)
        set.status = 502
        return 'Failed to change the list'
      }
    },
    {
      query: t.Object({ id: t.String({ minLength: 1, maxLength: 128 }) }),
      body: t.Object({
        members: t.Array(t.String({ minLength: 1, maxLength: 3072 }), { minItems: 1, maxItems: 100 }),
        remove: t.Optional(t.Boolean()),
      }),
      detail: { description: 'Add accounts to (or with remove, take them off) one of the viewer\'s moderation lists' },
      ...signedIn,
    },
  )

  .get(
    '/moderation/lists/subscriptions',
    async ({ user, set }) => {
      try {
        const outcome = await callViewerModerationLists(user, 'GET', '/subscriptions')
        if (!outcome.ok) {
          set.status = outcome.status
          return outcome.message
        }
        return { data: outcome.data }
      } catch (err) {
        console.error('[AT Bridge] Failed to read list subscriptions:', err)
        set.status = 502
        return 'Could not read the lists you mute or block'
      }
    },
    {
      detail: { description: 'The moderation lists the viewer mutes or blocks, on either protocol' },
      ...signedIn,
    },
  )

  .post(
    '/moderation/lists/subscriptions',
    async ({ body, user, set }) => {
      try {
        const isPrivate = body.private === true && body.as === 'block' && !body.remove
        const outcome = await callViewerModerationLists(user, body.remove ? 'DELETE' : 'POST', isPrivate ? '/subscriptions/private' : '/subscriptions', {
          body: { list: body.list, as: body.as },
        })
        if (!outcome.ok && isPrivate && outcome.status === 404) {
          set.status = 409
          return PRIVATE_BLOCKS_UNSUPPORTED
        }
        if (!outcome.ok) {
          set.status = outcome.status
          return outcome.message
        }
        if (body.as === 'block') await noteBlocks(user)
        return { data: outcome.data ?? null }
      } catch (err) {
        console.error('[AT Bridge] Failed to change list subscription:', err)
        set.status = 502
        return 'Failed to change the list'
      }
    },
    {
      body: t.Object({
        list: t.String({ minLength: 1, maxLength: 3072 }),
        as: t.Union([t.Literal('mute'), t.Literal('block')]),
        remove: t.Optional(t.Boolean()),
        private: t.Optional(t.Boolean()),
      }),
      detail: {
        description: 'Mute or block a moderation list (Bluesky or fediverse), or with remove, stop. With private, a block is not published',
      },
      ...signedIn,
    },
  )

  .get(
    '/moderation/accounts',
    async ({ user, set }) => {
      try {
        return await listViewerModeratedAccounts(user)
      } catch (err) {
        console.error('[AT Bridge] Failed to list moderated accounts:', err)
        set.status = 502
        return 'Could not read blocks and mutes from your Pod'
      }
    },
    {
      detail: { description: 'The accounts the viewer blocks and mutes, from their Pod, whichever app or Settings made each' },
      ...signedIn,
      response: {
        200: t.Object({ blocks: t.Array(moderatedAccountResponse), mutes: t.Array(moderatedAccountResponse) }),
        502: t.String(),
      },
    },
  )

  .delete(
    '/moderation/author',
    async ({ query, user, set }) => {
      try {
        const outcome = await removeViewerModerationDecision(user, query.action, query.id)
        if (outcome === 'not-found') {
          set.status = 404
          return 'That block or mute is not on your Pod'
        }
        if (outcome === 'forbidden') {
          set.status = 403
          return 'Your Pod has not let Memory remove blocks and mutes yet'
        }
        if (query.action === 'block') await noteBlocks(user)
        return { ok: true, action: query.action, id: query.id }
      } catch (err) {
        console.error('[AT Bridge] Failed to remove viewer moderation decision:', err)
        set.status = 502
        return 'Failed to remove the block or mute'
      }
    },
    {
      query: t.Object({
        action: t.Union([t.Literal('block'), t.Literal('mute')]),
        id: t.String({ minLength: 1, maxLength: 3072 }),
      }),
      detail: { description: "Unblock or unmute: remove one of the viewer's Pod blocks or mutes, with the owner's own effect" },
      ...signedIn,
      response: {
        200: t.Object({ ok: t.Boolean(), action: t.Union([t.Literal('block'), t.Literal('mute')]), id: t.String() }),
        403: t.String(),
        404: t.String(),
        502: t.String(),
      },
    },
  )

  .post(
    '/feed/viewed',
    async ({ body, user, set }) => {
      const status = (code: number, message: string) => {
        set.status = code
        return message
      }
      const objectIds = [...new Set([body.objectId, ...(body.objectIds ?? [])].filter((value): value is string => !!value && value.trim().length > 0))]
      if (objectIds.length === 0) {
        return status(400, 'objectId or objectIds is required')
      }

      try {
        await recordViewedObjectIds(user.getWebId(), objectIds, body.viewedAt)
        return { ok: true, recorded: objectIds.length }
      } catch (err) {
        console.error('[AT Bridge] Failed to record viewed feed objects:', err)
        return status(502, 'Failed to record viewed feed objects')
      }
    },
    {
      body: feedViewedBody,
      detail: { description: 'Record viewed objects for the signed-in user' },
      ...signedIn,
      response: {
        200: t.Object({
          ok: t.Boolean(),
          recorded: t.Number(),
        }),
        400: t.String(),
        502: t.String(),
      },
    },
  )

  // -------------------------------------------------------------------------
  // GET /at/posts — AT Protocol posts only
  // -------------------------------------------------------------------------
  // Note: AT-native notification events (likes/reposts from pure Bluesky users)
  // are not surfaced here directly. The correct path is for the AT→AP bridge
  // to translate those events into AP activities so they flow through the
  // canonical ActivityPods notification pipeline.
  // -------------------------------------------------------------------------
  .get(
    '/posts',
    async ({ user, query: { limit, offset, hashtag } }) => {
      try {
        const conditions = [eq(atPosts.isPublic, true)]

        if (hashtag && hashtag.trim().length > 0) {
          const normalizedHashtag = normalizeHashtag(hashtag)
          if (normalizedHashtag) {
            const pattern = `%${normalizedHashtag}%`
            conditions.push(
              or(
                ilike(atPosts.content, pattern),
                sql`EXISTS (
                  SELECT 1
                  FROM jsonb_array_elements(COALESCE(${atPosts.facets}, '[]'::jsonb)) facet,
                       jsonb_array_elements(COALESCE(facet->'features', '[]'::jsonb)) feature
                  WHERE feature ? 'tag' AND '#' || lower(trim(feature->>'tag')) = ${normalizedHashtag}
                )`
              ) as any
            )
          }
        }

        const query = db
          .select({
            id: atPosts.id,
            authorDid: atPosts.authorDid,
            rkey: atPosts.rkey,
            atUri: atPosts.atUri,
            cid: atPosts.cid,
            content: atPosts.content,
            isPublic: atPosts.isPublic,
            facets: atPosts.facets,
            embeds: atPosts.embeds,
            replyParentUri: atPosts.replyParentUri,
            createdAt: atPosts.createdAt,
            ingestedAt: atPosts.ingestedAt,
            sourceRelay: atPosts.sourceRelay,
            // Join author identity
            authorHandle: atIdentities.handle,
          })
          .from(atPosts)
          .leftJoin(atIdentities, eq(atPosts.authorDid, atIdentities.did))
          .where(and(...conditions))

        const results = await query.orderBy(desc(atPosts.createdAt)).limit(limit).offset(offset)

        return await withoutBlocked(user, results, row => [row.authorDid])
      } catch (err) {
        console.error('[AT Bridge] Failed to fetch AT posts:', err)
        throw new Error('Failed to fetch AT posts', { cause: err })
      }
    },
    {
      query: paginationQuery,
      detail: { description: 'Returns AT Protocol posts from the federated firehose' },
      ...signedIn,
    },
  )

  // -------------------------------------------------------------------------
  // GET /at/records — Supported lexicon records (raw projection)
  // -------------------------------------------------------------------------
  .get(
    '/records',
    async ({ user, query: { limit, offset, collection, did, family, recordType, search, includeRaw } }) => {
      try {
        const conditions = [eq(atRecords.isActive, true)]

        if (collection && collection.trim().length > 0) {
          conditions.push(eq(atRecords.collection, collection.trim()))
        }

        if (did && did.trim().length > 0) {
          conditions.push(eq(atRecords.authorDid, did.trim()))
        }

        if (family && family !== 'all') {
          if (family === 'bsky') {
            conditions.push(sql`${atRecords.collection} LIKE 'app.bsky.%'`)
          }
          if (family === 'standard.site') {
            conditions.push(sql`${atRecords.collection} LIKE 'site.standard.%'`)
          }
        }

        if (recordType && recordType.trim().length > 0) {
          conditions.push(sql`split_part(${atRecords.collection}, '.', 3) = ${recordType.trim()}`)
        }

        if (search && search.trim().length > 0) {
          const pattern = `%${search.trim()}%`
          conditions.push(
            or(
              ilike(sql`coalesce(${atRecords.record}::jsonb ->> 'text', ${atPosts.content}, '')`, pattern),
              ilike(sql`coalesce(${atRecords.record}::jsonb ->> 'content', '')`, pattern),
              ilike(sql`coalesce(${atRecords.record}::jsonb ->> 'name', '')`, pattern),
              ilike(sql`coalesce(${atRecords.record}::jsonb ->> 'title', '')`, pattern)
            ) as any
          )
        }

        const rows = await db
          .select({ record: atRecords, post: { content: atPosts.content, facets: atPosts.facets, embeds: atPosts.embeds } })
          .from(atRecords)
          .leftJoin(atPosts, eq(atPosts.atUri, atRecords.atUri))
          .where(and(...conditions))
          .orderBy(desc(atRecords.createdAt), desc(atRecords.id))
          .limit(limit)
          .offset(offset)

        return (await withoutBlocked(user, rows, row => [row.record.authorDid])).map(row => mapRecordForResponse(row.record, row.post, includeRaw ?? false))
      } catch (err) {
        console.error('[AT Bridge] Failed to fetch AT records:', err)
        throw new Error('Failed to fetch AT records', { cause: err })
      }
    },
    {
      query: recordsQuery,
      detail: { description: 'Returns raw records for supported Bluesky and standard.site lexicons' },
      ...signedIn,
    },
  )

  // -------------------------------------------------------------------------
  // GET /at/identities — AT identity cache
  // -------------------------------------------------------------------------
  .get(
    '/identities',
    async ({ query: { limit, offset } }) => {
      try {
        const results = await db
          .select({
            id: atIdentities.id,
            did: atIdentities.did,
            handle: atIdentities.handle,
            isActive: atIdentities.isActive,
            resolvedAt: atIdentities.resolvedAt,
          })
          .from(atIdentities)
          .orderBy(desc(atIdentities.resolvedAt))
          .limit(limit)
          .offset(offset)

        return results
      } catch (err) {
        console.error('[AT Bridge] Failed to fetch AT identities:', err)
        throw new Error('Failed to fetch AT identities', { cause: err })
      }
    },
    {
      query: paginationQuery,
      detail: { description: 'Returns cached AT Protocol identities' },
      ...signedIn,
    },
  )

  // -------------------------------------------------------------------------
  // GET /at/status — Firehose ingestion health
  // -------------------------------------------------------------------------
  .get(
    '/status',
    async () => {
      try {
        const cursors = await db
          .select()
          .from(atFirehoseCursors)
          .orderBy(desc(atFirehoseCursors.updatedAt))

        const [postCount] = await db
          .select({ count: sql<number>`count(*)::int` })
          .from(atPosts)

        const [identityCount] = await db
          .select({ count: sql<number>`count(*)::int` })
          .from(atIdentities)

        const [recordCount] = await db
          .select({ count: sql<number>`count(*)::int` })
          .from(atRecords)

        return {
          sources: cursors,
          stats: {
            totalAtPosts: postCount?.count ?? 0,
            totalAtIdentities: identityCount?.count ?? 0,
            totalAtRecords: recordCount?.count ?? 0,
          },
        }
      } catch (err) {
        console.error('[AT Bridge] Failed to fetch AT status:', err)
        throw new Error('Failed to fetch AT status', { cause: err })
      }
    },
    {
      detail: { description: 'Returns firehose ingestion health and cursor status' },
      ...signedIn,
    },
  )

  // -------------------------------------------------------------------------
  // POST /at/subscribe — Subscribe to a new AT firehose source
  // -------------------------------------------------------------------------
  .post(
    '/subscribe',
    async ({ body, set }) => {
      const status = (code: number, message: string) => {
        set.status = code
        return message
      }
      const { sourceId, url, sourceType } = body

      // Validate URL format
      try {
        const parsed = new URL(url)
        if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
          return status(400, 'Source URL must use ws:// or wss:// protocol')
        }
      } catch {
        return status(400, 'Invalid source URL format')
      }

      try {
        // Upsert the cursor record to register the source
        await db
          .insert(atFirehoseCursors)
          .values({
            sourceId,
            sourceType,
            isConnected: false,
          })
          .onConflictDoUpdate({
            target: atFirehoseCursors.sourceId,
            set: {
              sourceType,
              updatedAt: new Date(),
            },
          })

        return {
          success: true,
          message: `Stored AT source metadata for UI visibility: ${sourceId}`,
          warning: 'Memory app does not own AT source runtime. Configure firehose sources in fedify-sidecar.',
          sourceId,
        }
      } catch (err) {
        console.error('[AT Bridge] Failed to register AT source:', err)
        return status(500, 'Failed to register AT firehose source')
      }
    },
    {
      body: subscribeBody,
      detail: { description: 'Register a new AT Protocol firehose source' },
      ...signedIn,
      response: {
        200: t.Object({
          success: t.Boolean(),
          message: t.String(),
          warning: t.String(),
          sourceId: t.String(),
        }),
        400: t.String(),
        500: t.String(),
      },
    },
  )

export default atBridgePlugin

// ---------------------------------------------------------------------------
// XRPC — app.bsky.feed.getFeedSkeleton
//
// Public endpoint that lets Bluesky clients and PDS instances treat Memory
// as an AT Protocol custom feed generator.  Clients send the AT URI of the
// feed (e.g. at://did:web:memory.social/app.bsky.feed.generator/unified)
// and receive a skeleton: an ordered list of { post: atUri } objects.
//
// Supported feed aliases:
//   *:memory-unified   → balanced algorithmic feed (mode=balanced)
//   *:memory-following → following-only chronological feed (mode=following)
//   *:memory-latest    → pure chronological feed (mode=chronological)
// ---------------------------------------------------------------------------

export const xrpcFeedPlugin = new Elysia({ name: 'xrpc-feed', prefix: '/xrpc' })
  .use(setupPlugin)
  .get(
    '/app.bsky.feed.getFeedSkeleton',
    async ({ query: { feed, limit, cursor }, set }) => {
      const elysiaError = (code: number, body: unknown) => {
        set.status = code
        return body
      }
      // Determine mode from the feed AT URI's rkey.
      const feedRkey = (() => {
        if (!feed) return 'memory-unified'
        const parts = feed.split('/')
        return parts[parts.length - 1] ?? 'memory-unified'
      })()

      type XrpcMode = 'balanced' | 'chronological' | 'following'
      const modeMap: Record<string, XrpcMode> = {
        'memory-unified': 'balanced',
        'memory-following': 'following',
        'memory-latest': 'chronological',
      }
      const timelineMode: XrpcMode = modeMap[feedRkey] ?? 'balanced'

      const normalizedLimit = Math.min(100, Math.max(1, limit ?? 30))
      const keysetCursor = decodeFeedCursor(cursor)
      const fetchLimit = Math.min(300, Math.max(60, normalizedLimit * 6))

      try {
        const candidateRows = dedupeFeedRows(await queryFeedCandidates({
          fetchLimit,
          source: null,
          hashtag: null,
          sinceDate: null,
        }))

        const cursorScopedRows = keysetCursor !== null
          ? candidateRows.filter(row => isBeforeFeedCursor(row, keysetCursor))
          : candidateRows

        const pageRows = timelineMode === 'balanced'
          ? buildBalancedFeed(cursorScopedRows, normalizedLimit + 1, 0, 50, 50)
          : cursorScopedRows.slice(0, normalizedLimit + 1)

        const hasMore = pageRows.length > normalizedLimit
        const resultRows = pageRows.slice(0, normalizedLimit)

        const feedItems = resultRows
          .filter(row => typeof row.atUri === 'string' && row.atUri.startsWith('at://'))
          .map(row => ({ post: row.atUri as string }))

        const nextCursor = hasMore && resultRows.length > 0
          ? encodeFeedCursor(resultRows[resultRows.length - 1])
          : null

        return {
          feed: feedItems,
          ...(nextCursor ? { cursor: nextCursor } : {}),
        }
      } catch (err) {
        console.error('[XRPC getFeedSkeleton] Failed:', err)
        return elysiaError(500, 'Feed skeleton generation failed')
      }
    },
    {
      query: t.Object({
        feed: t.Optional(t.String({ minLength: 1, maxLength: 512 })),
        limit: t.Optional(t.Integer({ default: 30, minimum: 1, maximum: 100 })),
        cursor: t.Optional(t.String({ minLength: 1, maxLength: 512 })),
      }),
      detail: { description: 'AT Protocol feed generator skeleton — returns an ordered list of post AT URIs for Bluesky clients' },
    },
  )
