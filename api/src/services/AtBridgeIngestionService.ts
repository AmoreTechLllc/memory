/**
 * AT Protocol Bridge — Ingestion Service
 *
 * Consumes trusted at.ingress.v1 events from the Phase 5.5 pipeline and
 * writes them to the memory app's database for display in the UI.
 *
 * This service is the bridge between the mastopod-federation-architecture
 * ingress pipeline and the memory UI's data layer.
 *
 * Event handling:
 *   #commit  → upsert AT post into at_posts table
 *   #identity → upsert identity into at_identities table
 *   #account  → update is_active flag in at_identities table
 *
 * Design principles:
 *   - Idempotent: all writes use upsert semantics (ON CONFLICT DO UPDATE).
 *   - Non-destructive: delete operations mark records as inactive rather
 *     than hard-deleting them.
 *   - Resilient: individual event failures are logged but do not crash the
 *     service; the consumer group will retry failed events.
 *
 * Security notes:
 *   - Content is stored as received; no sanitisation is performed here.
 *   - AT URIs are validated before storage to prevent injection.
 *   - DID values are validated against the did: prefix.
 *   - FIREHOSE_BRIDGE_SECRET (or AP_BRIDGE_SECRET) must be set to authenticate
 *     incoming webhook calls from the ingress pipeline.
 */

import { extractHashtagsFromFacets, mergeHashtags, normalizeHashtag } from '../utils/hashtags'
import { atHandleOf } from '../utils/atHandles'
import { languageOfAtRecord, languageTag } from '../utils/postLanguage'
import { contentSafetyFromCanonical, hasSensitiveSelfLabel, normalizeContentWarning, selfLabelsFromAtRecord } from './contentSafety'
import { db } from '../db/client'
import { noteNewPost } from './newPostsStream'
import { findArticlePage } from './articlePages'
import { asPostRecord, COVES_COMMENT, COVES_POST } from './covesCommunities'
import { documentPage, DOCUMENT, isStandardSite } from './standardSite'
import { ownPostOf, removeDeletedPairs, removeOwnPostOf } from './ownPostCopies'
import { atPosts, atIdentities, atFirehoseCursors, atRecords, postPairs } from '../db/atBridgeSchema'
import { posts, users } from '../db/schema'
import User from '../decorater/User'
import { publishedNoteHtml } from '../postPayload'
import { and, eq, isNotNull } from 'drizzle-orm'
import { DELETED_POST, withoutPostContent } from './postRecord'

// ---------------------------------------------------------------------------
// Types (mirrors at.ingress.v1 event schema)
// ---------------------------------------------------------------------------

export interface AtIngressCommitEvent {
  seq: number
  did: string
  eventType: '#commit'
  verifiedAt: string
  source: string
  commit: {
    rev: string
    operation: 'create' | 'update' | 'delete'
    collection: string
    rkey: string
    cid: string | null
    record?: Record<string, unknown> | null
    signatureValid: true
  }
}

export interface AtIngressIdentityEvent {
  seq: number
  did: string
  eventType: '#identity'
  verifiedAt: string
  source: string
  identity: {
    handle?: string
    didDocument: Record<string, unknown>
  }
}

export interface AtIngressAccountEvent {
  seq: number
  did: string
  eventType: '#account'
  verifiedAt: string
  source: string
  account: {
    active: boolean
    status?: 'takendown' | 'suspended' | 'deleted' | 'deactivated'
  }
}

export type AtIngressEvent =
  | AtIngressCommitEvent
  | AtIngressIdentityEvent
  | AtIngressAccountEvent

export interface CanonicalActorRef {
  canonicalAccountId?: string | null
  did?: string | null
  webId?: string | null
  activityPubActorUri?: string | null
  handle?: string | null
}

export interface CanonicalObjectRef {
  canonicalObjectId: string
  atUri?: string | null
  cid?: string | null
  activityPubObjectId?: string | null
  canonicalUrl?: string | null
}

export interface CanonicalContent {
  kind: string
  title?: string | null
  summary?: string | null
  plaintext: string
  html?: string | null
  language?: string | null
  blocks: Array<Record<string, unknown>>
  facets: Array<Record<string, unknown>>
  attachments: Array<Record<string, unknown>>
  externalUrl?: string | null
  linkPreview?: Record<string, unknown> | null
  /** What the author said about the post's safety: sensitive, content warning, ATProto self-labels. */
  contentSafety?: { sensitive?: boolean, contentWarning?: string | null, selfLabels?: string[] } | null
}

export interface CanonicalIntentBase {
  canonicalIntentId: string
  sourceProtocol: 'activitypub' | 'atproto' | 'activitypods'
  sourceEventId: string
  sourceAccountRef: CanonicalActorRef
  createdAt: string
  observedAt: string
  visibility: unknown
  provenance: {
    originProtocol: 'activitypub' | 'atproto' | 'activitypods'
    originEventId: string
    originAccountId?: string | null
    mirroredFromCanonicalIntentId?: string | null
    projectionMode: 'native' | 'mirrored'
  }
  warnings: Array<Record<string, unknown>>
}

export type CanonicalIntentEvent = CanonicalIntentBase & {
  kind:
    | 'PostCreate'
    | 'PostEdit'
    | 'PostDelete'
    | 'ReactionAdd'
    | 'ReactionRemove'
    | 'ShareAdd'
    | 'ShareRemove'
    | 'FollowAdd'
    | 'FollowRemove'
    | 'ProfileUpdate'
    | 'AccountState'
    /** A note written on another actor's profile wall (org.activitypods.wall.post). */
    | 'WallPostCreate'
    /** Deletion of a wall post. */
    | 'WallPostDelete'
    /** 24-hour ATProto/Memory story slide. */
    | 'StoryCreate'
    /** Deletion of a story slide. */
    | 'StoryDelete'
  object?: CanonicalObjectRef
  content?: CanonicalContent
  inReplyTo?: CanonicalObjectRef | null
  subject?: CanonicalActorRef
  /**
   * Present on WallPostCreate / WallPostDelete intents.
   * Identifies the actor whose profile wall the post was written on.
   * Corresponds to the AS2 `target` property on the ActivityPub Create activity.
   */
  wallTarget?: CanonicalActorRef | null
  reactionType?: 'like'
  state?: 'active' | 'suspended' | 'deactivated'
}

export type BridgeEvent = AtIngressEvent | CanonicalIntentEvent

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

const AT_URI_PATTERN = /^at:\/\/did:[a-zA-Z0-9:._-]{1,2000}\/[a-zA-Z0-9.]{1,500}\/[a-zA-Z0-9._-]{1,512}$/
const DID_PATTERN = /^did:[a-zA-Z0-9]+:[a-zA-Z0-9._:-]{1,2000}$/

function isValidDid(did: string): boolean {
  return DID_PATTERN.test(did)
}

function isValidAtUri(uri: string): boolean {
  return AT_URI_PATTERN.test(uri)
}

function buildAtUri(did: string, collection: string, rkey: string): string {
  return `at://${did}/${collection}/${rkey}`
}

function parseAtUri(uri: string): { did: string; collection: string; rkey: string } | null {
  const match = uri.match(/^at:\/\/([^/]+)\/([^/]+)\/(.+)$/)
  if (!match) return null
  return {
    did: match[1],
    collection: match[2],
    rkey: match[3],
  }
}

/** A relay's sequence number for an integer column; null past what it holds (large relays are beyond it). */
export function storedSeq(seq: number): number | null {
  return Number.isInteger(seq) && seq >= 0 && seq <= 2_147_483_647 ? seq : null
}

/** A post's hashtags, those outside its text (the record's `tags`) included. */
export function hashtagsOfRecord(record: any): string[] {
  const outside = Array.isArray(record?.tags) ? record.tags.slice(0, 20).map(normalizeHashtag) : []
  return [...new Set([...extractHashtagsFromFacets(record?.facets), ...outside.filter((tag: string | null): tag is string => tag !== null)])]
}

/** Posts and comments in ATProto communities, kept in a form of their own. */
const IN_COMMUNITIES: ReadonlySet<string> = new Set([COVES_POST, COVES_COMMENT])

function isSupportedLexiconCollection(collection: string): boolean {
  return (
    collection.startsWith('app.bsky.') ||
    isStandardSite(collection) ||
    collection === COVES_POST ||
    collection === COVES_COMMENT ||
    // ActivityPods-specific lexicons (e.g. org.activitypods.wall.post)
    collection.startsWith('org.activitypods.')
  )
}

function extractRecordCreatedAt(record: any): Date {
  const raw = record?.createdAt || record?.publishedAt || record?.published
  if (!raw || typeof raw !== 'string') return new Date()
  const parsed = new Date(raw)
  if (Number.isNaN(parsed.getTime())) return new Date()
  // Clamp future-dated author timestamps to now to prevent sort-order manipulation.
  const now = new Date()
  return parsed > now ? now : parsed
}

/** An article's whole text goes into every feed that shows it: a longer one is cut here, and its page has the rest. */
const MAX_ARTICLE_TEXT = 50_000
const cutText = (text: unknown) => typeof text === 'string' && text.length > MAX_ARTICLE_TEXT
  ? `${text.slice(0, MAX_ARTICLE_TEXT - 1).replace(/[\uD800-\uDBFF]$/, '')}…`
  : text

export function extractRecordContent(record: any): string | null {
  const candidates = [record?.text, record?.content, record?.body, cutText(record?.textContent), record?.description, record?.title]
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim().length > 0) return value
  }
  return null
}

function normalizeOptionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null
}

function inferFeedPostType(
  collection: string,
  value: { content?: CanonicalContent | null } | Record<string, unknown> | null | undefined,
): 'note' | 'article' {
  if (collection === DOCUMENT) return 'article'
  if (value && typeof value === 'object' && 'content' in value) {
    const content = (value as { content?: CanonicalContent | null }).content
    if (content?.kind === 'article') return 'article'
  }
  return 'note'
}

function extractRecordTitle(record: any): string | null {
  return normalizeOptionalString(record?.title)
    ?? normalizeOptionalString(record?.name)
    ?? normalizeOptionalString(record?.headline)
}

function extractRecordSummary(record: any): string | null {
  return normalizeOptionalString(record?.summary)
    ?? normalizeOptionalString(record?.description)
}

export function extractRecordCanonicalUrl(record: any): string | null {
  const site = normalizeOptionalString(record?.site)
  return normalizeOptionalString(record?.url)
    ?? (site ? documentPage(site, normalizeOptionalString(record?.path))?.href ?? null : null)
}

export function shouldProjectToFeed(collection: string, record: any): boolean {
  if (collection === 'app.bsky.feed.post' || IN_COMMUNITIES.has(collection)) return true
  return collection === DOCUMENT && extractRecordContent(record) !== null
}

function isCanonicalIntentEvent(event: unknown): event is CanonicalIntentEvent {
  if (!event || typeof event !== 'object') return false
  const value = event as Record<string, unknown>
  return (
    typeof value.kind === 'string'
    && typeof value.canonicalIntentId === 'string'
    && typeof value.sourceProtocol === 'string'
    && typeof value.sourceEventId === 'string'
  )
}

function canonicalActorIdentity(ref: CanonicalActorRef): string {
  return (
    ref.canonicalAccountId
    || ref.handle
    || ref.did
    || ref.activityPubActorUri
    || ref.webId
    || 'unknown-actor'
  )
}

/** Every address an account is known by, for matching it with the accounts someone follows. */
function canonicalActorIds(ref: CanonicalActorRef) {
  return [canonicalActorIdentity(ref), ref.did, ref.activityPubActorUri, ref.webId]
}

function canonicalOperation(kind: CanonicalIntentEvent['kind']): 'create' | 'update' | 'delete' {
  switch (kind) {
    case 'PostEdit':
    case 'ProfileUpdate':
      return 'update'
    case 'PostDelete':
    case 'StoryDelete':
    case 'ReactionRemove':
    case 'ShareRemove':
    case 'FollowRemove':
    case 'WallPostDelete':
      return 'delete'
    default:
      return 'create'
  }
}

function canonicalCollection(intent: CanonicalIntentEvent): string {
  const atUri = intent.object?.atUri
  if (typeof atUri === 'string') {
    const parsed = parseAtUri(atUri)
    if (parsed?.collection) return parsed.collection
  }

  switch (intent.kind) {
    case 'PostCreate':
    case 'PostEdit':
    case 'PostDelete':
      return 'canonical.post'
    case 'ReactionAdd':
    case 'ReactionRemove':
      return 'canonical.reaction'
    case 'ShareAdd':
    case 'ShareRemove':
      return 'canonical.share'
    case 'FollowAdd':
    case 'FollowRemove':
      return 'canonical.follow'
    case 'WallPostCreate':
    case 'WallPostDelete':
      return 'org.activitypods.wall.post'
    case 'StoryCreate':
    case 'StoryDelete':
      return 'org.activitypods.story.slide'
    case 'ProfileUpdate':
      return 'canonical.profile'
    case 'AccountState':
      return 'canonical.account'
    default:
      return 'canonical.intent'
  }
}

function canonicalRkey(intentId: string): string {
  const cleaned = intentId.replace(/[^a-zA-Z0-9._-]/g, '-').slice(-120)
  return cleaned.length > 0 ? cleaned : 'intent'
}

function canonicalUri(intent: CanonicalIntentEvent): string {
  if (intent.object?.atUri && isValidAtUri(intent.object.atUri)) {
    return intent.object.atUri
  }
  return `canonical://intent/${encodeURIComponent(intent.canonicalIntentId)}`
}

function parseTimestamp(value: string): Date {
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed
}

function contentFromCanonical(intent: CanonicalIntentEvent): string | null {
  if (!intent.content) return null
  const plain = intent.content.plaintext
  if (typeof plain === 'string' && plain.trim().length > 0) return plain
  if (typeof intent.content.summary === 'string' && intent.content.summary.trim().length > 0) {
    return intent.content.summary
  }
  if (typeof intent.content.title === 'string' && intent.content.title.trim().length > 0) {
    return intent.content.title
  }
  return null
}

function titleFromCanonical(intent: CanonicalIntentEvent): string | null {
  return normalizeOptionalString(intent.content?.title)
}

function summaryFromCanonical(intent: CanonicalIntentEvent): string | null {
  return normalizeOptionalString(intent.content?.summary)
}

function canonicalUrlFromIntent(intent: CanonicalIntentEvent): string | null {
  return normalizeOptionalString(intent.content?.externalUrl)
    ?? normalizeOptionalString(intent.object?.canonicalUrl)
    ?? normalizeOptionalString(intent.object?.activityPubObjectId)
}

function shouldProjectCanonicalToFeed(intent: CanonicalIntentEvent): boolean {
  // Wall posts go to the wall, not the main feed.
  if (intent.kind === 'WallPostCreate' || intent.kind === 'WallPostDelete') return false
  if (intent.kind !== 'PostCreate' && intent.kind !== 'PostEdit') return false
  return typeof contentFromCanonical(intent) === 'string'
}

/**
 * Returns true when a CanonicalIntentEvent represents a wall post that should
 * be projected into the `posts` table (with `wallTargetUserId` set).
 * Wall posts must NOT appear in the main feed — they are excluded there by
 * the `isNull(posts.wallTargetUserId)` filter on feed queries.
 */
function shouldProjectCanonicalToWall(intent: CanonicalIntentEvent): boolean {
  if (intent.kind !== 'WallPostCreate') return false
  if (!intent.wallTarget) return false
  return typeof contentFromCanonical(intent) === 'string'
}

/** What the sidecar names as the source of what our own accounts write in ATProto apps. */
const OWN_REPOSITORY = 'own-repository'

async function updateOwnPostOf(did: string, atUri: string, content: string): Promise<void> {
  const own = await ownPostOf(did, atUri)
  if (!own) return
  await db.update(posts).set({ content: publishedNoteHtml(new User(own.user), content), hashtags: mergeHashtags(content) }).where(eq(posts.id, own.id))
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class AtBridgeIngestionService {
  /**
   * Process either a legacy AT ingress envelope or a canonical intent envelope.
   * CanonicalIntent is the preferred unification contract.
   */
  async processBridgeEvent(event: BridgeEvent | Record<string, unknown>): Promise<boolean> {
    if (isCanonicalIntentEvent(event)) {
      return this.processCanonicalIntent(event)
    }
    return this.processIngressEvent(event as AtIngressEvent)
  }

  /**
   * Process a single trusted at.ingress.v1 event.
   * Returns true if processed successfully, false on error.
   */
  async processIngressEvent(event: AtIngressEvent): Promise<boolean> {
    try {
      switch (event.eventType) {
        case '#commit':
          await this.handleCommit(event)
          break
        case '#identity':
          await this.handleIdentity(event)
          break
        case '#account':
          await this.handleAccount(event)
          break
        default:
          console.warn('[AtBridgeIngestion] Unknown event type:', (event as any).eventType)
      }

      // Update cursor tracking
      await this.updateCursorState(event.source, event.seq)
      return true
    } catch (err) {
      console.error('[AtBridgeIngestion] Failed to process event:', {
        seq: event.seq,
        did: event.did,
        eventType: event.eventType,
        error: err instanceof Error ? err.message : String(err),
      })
      return false
    }
  }

  /**
   * Process a single CanonicalIntent envelope.
   */
  async processCanonicalIntent(intent: CanonicalIntentEvent): Promise<boolean> {
    try {
      await this.handleCanonicalIntent(intent)

      const parsedSeq = Number.parseInt(intent.sourceEventId, 10)
      const fallbackSeq = Math.floor(Date.now() / 1000)
      const seq = Number.isFinite(parsedSeq) ? parsedSeq : fallbackSeq
      const sourceId = `canonical:${intent.sourceProtocol}`
      await this.updateCursorState(sourceId, seq)

      return true
    } catch (err) {
      console.error('[AtBridgeIngestion] Failed to process canonical intent:', {
        canonicalIntentId: intent.canonicalIntentId,
        kind: intent.kind,
        sourceProtocol: intent.sourceProtocol,
        error: err instanceof Error ? err.message : String(err),
      })
      return false
    }
  }

  private async handleCommit(event: AtIngressCommitEvent): Promise<void> {
    const { commit, did, source, seq } = event

    // Support Bluesky lexicons plus Standard.site's (site.standard.*).
    if (!isSupportedLexiconCollection(commit.collection)) {
      return
    }

    if (!isValidDid(did)) {
      console.warn('[AtBridgeIngestion] Invalid DID in commit event:', did)
      return
    }

    const atUri = buildAtUri(did, commit.collection, commit.rkey)
    if (!isValidAtUri(atUri)) {
      console.warn('[AtBridgeIngestion] Invalid AT URI constructed:', atUri)
      return
    }

    const record = (commit.record as any) ?? null
    const createdAt = extractRecordCreatedAt(record)

    if (commit.operation === 'delete') {
      // Soft-delete both canonical raw record and feed projection.
      const gone = { isActive: false, operation: 'delete', firehoseSeq: storedSeq(seq), ingestedAt: new Date(),
        ...(['app.bsky.feed.post', DOCUMENT, COVES_POST, COVES_COMMENT].includes(commit.collection) ? { record: null } : {}) }
      const marked = await db.update(atRecords).set(gone).where(eq(atRecords.atUri, atUri)).returning({ id: atRecords.id })
      // Our own account's post that Memory never saw: noted, as its version on the fediverse may still come.
      if (!marked.length && source === OWN_REPOSITORY) {
        await db.insert(atRecords)
          .values({ ...gone, authorDid: did, collection: commit.collection, rkey: commit.rkey, atUri, sourceRelay: source })
          .onConflictDoUpdate({ target: atRecords.atUri, set: gone })
      }

      await db
        .update(atPosts)
        .set(DELETED_POST)
        .where(eq(atPosts.atUri, atUri))
      await removeOwnPostOf(did, atUri)
      return
    }

    const stored = commit.collection === 'app.bsky.feed.post' ? withoutPostContent(record, extractRecordContent(record) ?? '') : record
    await db
      .insert(atRecords)
      .values({
        authorDid: did,
        collection: commit.collection,
        rkey: commit.rkey,
        atUri,
        cid: commit.cid,
        operation: commit.operation,
        record: stored,
        isActive: true,
        createdAt,
        ingestedAt: new Date(),
        sourceRelay: source,
        firehoseSeq: storedSeq(seq),
      })
      .onConflictDoUpdate({
        target: atRecords.atUri,
        set: {
          cid: commit.cid,
          operation: commit.operation,
          record: stored,
          isActive: true,
          createdAt,
          ingestedAt: new Date(),
          sourceRelay: source,
          firehoseSeq: storedSeq(seq),
        },
      })

    // Keep the existing at_posts projection for feed-friendly, text-first records.
    if (!shouldProjectToFeed(commit.collection, record)) {
      return
    }

    await this.keepAsPost(event, atUri, IN_COMMUNITIES.has(commit.collection) ? asPostRecord(did, commit.rkey, record ?? {}) : record, createdAt)
  }

  /** The post a record is, as feeds read it. */
  private async keepAsPost({ commit, did, source, seq }: AtIngressCommitEvent, atUri: string, record: any, createdAt: Date): Promise<void> {
    // A post may be a picture, a video or a quote alone.
    const content = extractRecordContent(record) ?? (commit.collection !== DOCUMENT && record?.embed ? '' : null)
    if (content === null) return
    if (commit.operation === 'update') await updateOwnPostOf(did, atUri, content)
    const postType = inferFeedPostType(commit.collection, record)
    const title = extractRecordTitle(record)
    const summary = extractRecordSummary(record)
    const canonicalUrl = extractRecordCanonicalUrl(record)
    // The author's own self-labels (porn, sexual, nudity, graphic-media, ...); labelers' labels are read when shown.
    const selfLabels = selfLabelsFromAtRecord(record)
    // Bluesky has no field for a content warning; posts written on our architecture name theirs in one of their own.
    const contentWarning = normalizeContentWarning((record as { activitypodsContentWarning?: unknown } | null)?.activitypodsContentWarning)

    await db
      .insert(atPosts)
      .values({
        authorDid: did,
        rkey: commit.rkey,
        atUri,
        cid: commit.cid,
        content,
        postType,
        title,
        summary,
        canonicalUrl,
        isPublic: true,
        facets: record?.facets ?? null,
        hashtags: hashtagsOfRecord(record),
        embeds: record?.embed ?? null,
        replyParentUri: record?.reply?.parent?.uri ?? null,
        replyRootUri: record?.reply?.root?.uri ?? null,
        createdAt,
        ingestedAt: new Date(),
        sourceRelay: source,
        firehoseSeq: storedSeq(seq),
        selfLabels,
        contentWarning,
        sensitive: hasSensitiveSelfLabel(selfLabels),
        language: languageOfAtRecord(record),
      })
      .onConflictDoUpdate({
        target: atPosts.atUri,
        set: {
          content,
          cid: commit.cid,
          postType,
          title,
          summary,
          canonicalUrl,
          facets: record?.facets ?? null,
          hashtags: hashtagsOfRecord(record),
          embeds: record?.embed ?? null,
          isPublic: true,
          firehoseSeq: storedSeq(seq),
          selfLabels,
          contentWarning,
          sensitive: hasSensitiveSelfLabel(selfLabels),
          language: languageOfAtRecord(record),
        },
      })
    // Already deleted on the fediverse, whose news came first.
    if (source === OWN_REPOSITORY && await removeDeletedPairs([atUri])) return
    if (commit.collection === DOCUMENT && !canonicalUrl) findArticlePage(atUri)
    if (commit.operation === 'create') {
      noteNewPost({
        network: 'atproto',
        authors: [did],
        hashtags: hashtagsOfRecord(record),
        uris: [atUri, record?.reply?.parent?.uri, record?.reply?.root?.uri],
        createdAt,
      })
    }
  }

  private async handleIdentity(event: AtIngressIdentityEvent): Promise<void> {
    const { did, identity } = event

    if (!isValidDid(did)) {
      console.warn('[AtBridgeIngestion] Invalid DID in identity event:', did)
      return
    }

    await db
      .insert(atIdentities)
      .values({
        did,
        handle: atHandleOf(identity.handle),
        didDocument: identity.didDocument as any,
        isActive: true,
        resolvedAt: new Date(),
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: atIdentities.did,
        set: {
          // An identity event can come without the handle: the one Memory has stays.
          ...(atHandleOf(identity.handle) ? { handle: atHandleOf(identity.handle) } : {}),
          didDocument: identity.didDocument as any,
          isActive: true,
          resolvedAt: new Date(),
          updatedAt: new Date(),
        },
      })
  }

  private async handleAccount(event: AtIngressAccountEvent): Promise<void> {
    const { did, account } = event

    if (!isValidDid(did)) {
      console.warn('[AtBridgeIngestion] Invalid DID in account event:', did)
      return
    }

    await db
      .insert(atIdentities)
      .values({
        did,
        isActive: account.active,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: atIdentities.did,
        set: {
          isActive: account.active,
          updatedAt: new Date(),
        },
      })
  }

  private async handleCanonicalIntent(intent: CanonicalIntentEvent): Promise<void> {
    const authorIdentity = canonicalActorIdentity(intent.sourceAccountRef)
    const collection = canonicalCollection(intent)
    const uri = canonicalUri(intent)
    const operation = canonicalOperation(intent.kind)
    const createdAt = parseTimestamp(intent.createdAt)
    const parsedUri = parseAtUri(uri)
    const rkey = parsedUri?.rkey ?? canonicalRkey(intent.canonicalIntentId)
    const cid = intent.object?.cid ?? null
    const record = {
      ...intent,
      _ingestContract: 'CanonicalIntent',
    }

    await db
      .insert(atRecords)
      .values({
        authorDid: authorIdentity,
        collection,
        rkey,
        atUri: uri,
        cid,
        operation,
        record,
        isActive: operation !== 'delete',
        createdAt,
        ingestedAt: new Date(),
        sourceRelay: `canonical:${intent.sourceProtocol}:${intent.provenance.originProtocol}`,
        firehoseSeq: null,
      })
      .onConflictDoUpdate({
        target: atRecords.atUri,
        set: {
          cid,
          operation,
          record,
          isActive: operation !== 'delete',
          createdAt,
          ingestedAt: new Date(),
          sourceRelay: `canonical:${intent.sourceProtocol}:${intent.provenance.originProtocol}`,
          firehoseSeq: null,
        },
      })

    if (operation === 'delete') {
      await db
        .update(atPosts)
        .set(DELETED_POST)
        .where(eq(atPosts.atUri, uri))
      // Also hard-delete from the wall projection when this is a wall post removal.
      if (intent.kind === 'WallPostDelete') {
        await this.handleCanonicalWallDelete(intent)
      }
    } else if (shouldProjectCanonicalToWall(intent)) {
      await this.handleCanonicalWallCreate(intent, createdAt)
    } else if (shouldProjectCanonicalToFeed(intent)) {
      const content = contentFromCanonical(intent)
      if (content) {
        const parentUri = intent.inReplyTo?.atUri ?? intent.inReplyTo?.activityPubObjectId ?? null
        const postType = inferFeedPostType(collection, intent)
        // Kept with the post: a hashtag's posts are found by these alone.
        const hashtags = mergeHashtags(content, hashtagsOfRecord({ facets: intent.content?.facets }))
        const title = titleFromCanonical(intent)
        const summary = summaryFromCanonical(intent)
        const canonicalUrl = canonicalUrlFromIntent(intent)
        // What the author said on their network: sensitive, content warning, self-labels (sidecar contentSafety).
        const safety = contentSafetyFromCanonical(intent.content?.contentSafety)
        await db
          .insert(atPosts)
          .values({
            authorDid: authorIdentity,
            rkey,
            atUri: uri,
            cid,
            content,
            hashtags,
            postType,
            title,
            summary,
            canonicalUrl,
            isPublic: true,
            facets: intent.content?.facets ?? null,
            embeds: intent.content?.attachments ?? null,
            replyParentUri: parentUri,
            replyRootUri: parentUri,
            createdAt,
            ingestedAt: new Date(),
            sourceRelay: `canonical:${intent.sourceProtocol}:${intent.provenance.originProtocol}`,
            firehoseSeq: null,
            sensitive: safety.sensitive,
            contentWarning: safety.contentWarning,
            selfLabels: safety.selfLabels,
            language: languageTag(intent.content?.language),
          })
          .onConflictDoUpdate({
            target: atPosts.atUri,
            set: {
              content,
              cid,
              hashtags,
              postType,
              title,
              summary,
              canonicalUrl,
              facets: intent.content?.facets ?? null,
              embeds: intent.content?.attachments ?? null,
              isPublic: true,
              createdAt,
              sensitive: safety.sensitive,
              contentWarning: safety.contentWarning,
              selfLabels: safety.selfLabels,
              language: languageTag(intent.content?.language),
            },
          })
        if (collection === DOCUMENT && !canonicalUrl) findArticlePage(uri)
        if (operation === 'create') {
          noteNewPost({ network: 'atproto', authors: canonicalActorIds(intent.sourceAccountRef), hashtags, uris: [uri, parentUri], createdAt })
        }
      }
    } else if (intent.kind === 'ShareAdd') {
      // A repost puts its post in the feeds of the reposter's followers.
      noteNewPost({ network: intent.sourceProtocol === 'activitypub' ? 'activitypods' : 'atproto', authors: canonicalActorIds(intent.sourceAccountRef), createdAt })
    }

    if (intent.kind === 'ProfileUpdate' || intent.kind === 'AccountState') {
      const isActive = intent.kind === 'AccountState' ? intent.state === 'active' : true
      await this.upsertCanonicalIdentity(intent, authorIdentity, isActive)
      return
    }

    await this.upsertCanonicalIdentity(intent, authorIdentity, true)
  }

  /**
   * Project a WallPostCreate canonical intent into the `posts` table.
   *
   * Both the author AND the wall target must be known local users (resolvable
   * via their webId in the `users` table). If either is unknown — which is
   * expected for fully federated cross-pod wall posts — we skip the projection
   * and rely on the `atRecords` entry written earlier for audit.
   */
  private async handleCanonicalWallCreate(
    intent: CanonicalIntentEvent,
    createdAt: Date,
  ): Promise<void> {
    const content = contentFromCanonical(intent)
    if (!content) return

    // Enforce app-level wall post character limit at ingestion time.
    const WALL_LIMIT = 500
    const safeContent = content.length > WALL_LIMIT ? content.slice(0, WALL_LIMIT) : content

    // Resolve wall target (the profile whose wall was written on).
    const wallTargetWebId =
      intent.wallTarget?.webId ??
      intent.wallTarget?.activityPubActorUri ??
      null

    if (!wallTargetWebId) {
      console.warn('[AtBridgeIngestion] WallPostCreate missing wallTarget webId — skipping wall projection', {
        intentId: intent.canonicalIntentId,
      })
      return
    }

    const [wallTargetUser] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.webId, wallTargetWebId))
      .limit(1)

    if (!wallTargetUser) {
      console.warn('[AtBridgeIngestion] WallPostCreate wallTarget not a local user — storing in atRecords only', {
        wallTargetWebId,
        intentId: intent.canonicalIntentId,
      })
      return
    }

    // Resolve author (the actor who wrote on the wall).
    const authorWebId =
      intent.sourceAccountRef.webId ??
      intent.sourceAccountRef.activityPubActorUri ??
      null

    if (!authorWebId) {
      console.warn('[AtBridgeIngestion] WallPostCreate missing author webId — skipping wall projection', {
        intentId: intent.canonicalIntentId,
      })
      return
    }

    const [authorUser] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.webId, authorWebId))
      .limit(1)

    if (!authorUser) {
      console.warn('[AtBridgeIngestion] WallPostCreate author not a local user — storing in atRecords only', {
        authorWebId,
        intentId: intent.canonicalIntentId,
      })
      return
    }

    // Determine the canonical AP object URI for idempotency checks.
    const objectUri =
      intent.object?.activityPubObjectId ??
      intent.object?.atUri ??
      null

    // Check for an existing wall post with this objectUri to stay idempotent.
    if (objectUri) {
      const [existing] = await db
        .select({ id: posts.id })
        .from(posts)
        .where(and(eq(posts.objectUri, objectUri), isNotNull(posts.wallTargetUserId)))
        .limit(1)

      if (existing) return
    }

    await db.insert(posts).values({
      authorId: authorUser.id,
      content: safeContent,
      hashtags: mergeHashtags(safeContent),
      isPublic: true,
      postType: 'note',
      objectUri: objectUri ?? null,
      wallTargetUserId: wallTargetUser.id,
      createdAt,
    })

    console.info('[AtBridgeIngestion] Projected WallPostCreate to posts table', {
      authorId: authorUser.id,
      wallTargetId: wallTargetUser.id,
      objectUri,
    })
  }

  /**
   * Hard-delete a wall post from the `posts` table when a WallPostDelete
   * canonical intent is received. Matches by `objectUri` (the AP Note URI).
   * If no matching post is found, the deletion is treated as a no-op.
   */
  private async handleCanonicalWallDelete(intent: CanonicalIntentEvent): Promise<void> {
    const objectUri =
      intent.object?.activityPubObjectId ??
      intent.object?.atUri ??
      null

    if (!objectUri) {
      console.warn('[AtBridgeIngestion] WallPostDelete missing object URI — cannot delete from posts', {
        intentId: intent.canonicalIntentId,
      })
      return
    }

    const result = await db
      .delete(posts)
      .where(and(eq(posts.objectUri, objectUri), isNotNull(posts.wallTargetUserId)))

    console.info('[AtBridgeIngestion] WallPostDelete from posts table', {
      objectUri,
      intentId: intent.canonicalIntentId,
      deleted: Array.isArray(result) ? result.length : 'unknown',
    })
  }

  private async upsertCanonicalIdentity(
    intent: CanonicalIntentEvent,
    actorIdentity: string,
    isActive: boolean,
  ): Promise<void> {
    // The account id is an address (a DID, an actor URI), not something to show: without a handle in the event, the
    // one Memory has stays.
    const displayHandle = atHandleOf(intent.sourceAccountRef.handle)

    await db
      .insert(atIdentities)
      .values({
        did: actorIdentity,
        handle: displayHandle,
        didDocument: {
          canonicalAccountId: intent.sourceAccountRef.canonicalAccountId ?? null,
          did: intent.sourceAccountRef.did ?? null,
          activityPubActorUri: intent.sourceAccountRef.activityPubActorUri ?? null,
          webId: intent.sourceAccountRef.webId ?? null,
          sourceProtocol: intent.sourceProtocol,
          lastCanonicalIntentId: intent.canonicalIntentId,
        },
        isActive,
        resolvedAt: new Date(),
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: atIdentities.did,
        set: {
          ...(displayHandle ? { handle: displayHandle } : {}),
          didDocument: {
            canonicalAccountId: intent.sourceAccountRef.canonicalAccountId ?? null,
            did: intent.sourceAccountRef.did ?? null,
            activityPubActorUri: intent.sourceAccountRef.activityPubActorUri ?? null,
            webId: intent.sourceAccountRef.webId ?? null,
            sourceProtocol: intent.sourceProtocol,
            lastCanonicalIntentId: intent.canonicalIntentId,
          },
          isActive,
          resolvedAt: new Date(),
          updatedAt: new Date(),
        },
      })
  }

  private async updateCursorState(sourceId: string, seq: number): Promise<void> {
    try {
      await db
        .insert(atFirehoseCursors)
        .values({
          sourceId,
          isConnected: true,
          hotSeq: storedSeq(seq),
          lastEventAt: new Date(),
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: atFirehoseCursors.sourceId,
          set: {
            isConnected: true,
            hotSeq: storedSeq(seq),
            lastEventAt: new Date(),
            updatedAt: new Date(),
          },
        })
    } catch (err) {
      // Non-fatal: cursor tracking failure should not block event processing
      console.error('[AtBridgeIngestion] Failed to update cursor state:', err)
    }
  }
}

export const atBridgeIngestionService = new AtBridgeIngestionService()
