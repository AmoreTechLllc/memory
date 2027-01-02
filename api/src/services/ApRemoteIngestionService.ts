/**
 * AP Remote Ingestion Service
 *
 * Receives raw ActivityPub activities forwarded by the fedify-sidecar when it
 * receives content from AP relay subscriptions.  Extracts Note/Article objects,
 * deduplicates by object URI, and persists them to the ap_remote_posts table
 * so they appear in the unified memory feed alongside local and AT Protocol posts.
 *
 * Supported activity types:
 *   - Create{Note|Article}   — direct Note creation
 *   - Announce{Note|Article} — relay-style re-broadcast of a Note
 *
 * Security notes:
 *   - Content is stored as-received; HTML sanitisation happens at render time.
 *   - Object URIs are validated to be https: URLs before storage.
 *   - Published timestamps are clamped to now() to prevent sort-order manipulation.
 *   - All database errors are non-fatal; the webhook returns 200 regardless so
 *     the sidecar does not retry on transient write failures.
 */

import { languageOfApObject } from '../utils/postLanguage'
import { apObjectHasMedia, contentSafetyFromApObject } from './contentSafety'
import { authorOf, queueReference, resolveBatch } from './apObjectResolution'
import { attachmentsOf, isMediaPost, pageOf } from './remotePostMedia'
import { noteSource } from '../utils/noteSource'
import { readJsonBodyCapped } from '../utils/readJsonBodyCapped'
import { noteNewPost } from './newPostsStream'
import { db } from '../db/client'
import { apRemotePosts, atRecords, apActorCache, movedPosts } from '../db/atBridgeSchema'
import { eq, and, gt, ne, sql, isNull, isNotNull } from 'drizzle-orm'
import crypto from 'crypto'
import { signedFetch } from './signedFetch'
import { removePostDeletedElsewhere } from './ownPostCopies'
import { actorImageUrl } from '../utils/actorImages'
import { extractHashtagsFromText } from '../utils/hashtags'
import { refusesPublicSearch, resolveActorIndexable } from '../profileDiscovery'
import { hasOptOutTag } from './hashtagMatch'
import { isOwnPost, recordOriginCounts, type OriginCounts } from './originCounts'
import { joinThread, joinWaitingThreads } from './threadTree'

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const AS_PUBLIC = 'https://www.w3.org/ns/activitystreams#Public'
const MAX_CONTENT_LENGTH = 100_000
const MAX_URI_LENGTH = 3072
const MAX_ACTIVITIES_PER_BATCH = 100
const MAX_ACTOR_DOC_BYTES = 512_000
const AP_ACTOR_CACHE_TTL_MS = 24 * 60 * 60 * 1000 // 24 hours

/** In-flight fetch guard — prevents concurrent duplicate fetches of the same actor. */
const _actorFetchInFlight = new Set<string>()
/** Read while their profile was being changed here. */
const _actorChanged = new Set<string>()
/** When an actor could last not be read. */
const _actorUnreadAt = new Map<string, number>()
const ACTOR_RETRY_MS = 10 * 60_000
const MOST_UNREAD_ACTORS = 5000

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_URI_LENGTH) return false
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

function extractDomain(uri: string): string | null {
  try {
    return new URL(uri).hostname
  } catch {
    return null
  }
}

function isPublicActivity(activity: Record<string, unknown>): boolean {
  const toField = activity['to']
  const ccField = activity['cc']
  const check = (field: unknown): boolean => {
    if (field === AS_PUBLIC) return true
    if (Array.isArray(field)) return field.includes(AS_PUBLIC)
    return false
  }
  return check(toField) || check(ccField)
}

function extractString(obj: Record<string, unknown>, key: string): string | null {
  const val = obj[key]
  if (typeof val === 'string' && val.length > 0) return val
  return null
}

function extractActorUri(activity: Record<string, unknown>): string | null {
  const actor = activity['actor']
  if (typeof actor === 'string' && isHttpsUrl(actor)) return actor
  if (typeof actor === 'object' && actor !== null && !Array.isArray(actor)) {
    const id = extractString(actor as Record<string, unknown>, 'id')
    if (id && isHttpsUrl(id)) return id
  }
  return null
}

function extractTags(noteObject: Record<string, unknown>): string[] {
  const tags = noteObject['tag']
  if (!Array.isArray(tags)) return []
  const result: string[] = []
  for (const tag of tags) {
    if (typeof tag !== 'object' || tag === null) continue
    const t = tag as Record<string, unknown>
    if (t['type'] === 'Hashtag' && typeof t['name'] === 'string') {
      // Normalize: strip leading # and lowercase
      const name = (t['name'] as string).replace(/^#/, '').trim().toLowerCase()
      if (name.length > 0 && name.length <= 100) result.push(name)
    }
  }
  return result
}

function clampToNow(date: Date): Date {
  const now = new Date()
  return date > now ? now : date
}

function parsePublished(value: unknown): Date {
  if (typeof value !== 'string') return new Date()
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return new Date()
  return clampToNow(parsed)
}

function stableRepostId(actorUri: string, objectUri: string): string {
  return crypto
    .createHash('sha256')
    .update(`${actorUri}\0${objectUri}`)
    .digest('hex')
    .slice(0, 32)
}

/** A relay announces every post it passes on. That brings the post here; it is nobody's repost. */
const passedOnByRelay = (actorUri: string | null, sourceRelayUri?: string) => !!actorUri && actorUri === sourceRelayUri

async function recordAnnounceActivity(
  activity: Record<string, unknown>,
  objectUri: string,
  sourceRelayUri?: string,
  actorUri = extractActorUri(activity),
): Promise<void> {
  if (activity['type'] !== 'Announce') return

  if (!actorUri || passedOnByRelay(actorUri, sourceRelayUri)) return

  const createdAt = parsePublished(activity['published'])
  // Arrival time is not evidence of a later repost. Require a distinct
  // activity with an explicit, non-future publication time after removal.
  const eventId = extractString(activity, 'id')
  const published = activity['published']
  const datedEvent = isHttpsUrl(eventId) && typeof published === 'string'
    && Date.parse(published) === createdAt.getTime()
  const repostId = stableRepostId(actorUri, objectUri)
  const repostUri = `canonical://share/${repostId}`
  const record = {
    kind: 'ShareAdd',
    sourceProtocol: 'activitypub',
    sourceEventId: repostUri,
    sourceAccountRef: {
      canonicalAccountId: actorUri,
      activityPubActorUri: actorUri,
      webId: actorUri,
      handle: actorUri,
    },
    object: {
      canonicalObjectId: objectUri,
      activityPubObjectId: objectUri,
    },
    createdAt: createdAt.toISOString(),
    observedAt: new Date().toISOString(),
    visibility: { public: true },
    provenance: {
      originProtocol: 'activitypub',
      originEventId: eventId ?? repostUri,
      projectionMode: 'native',
    },
    warnings: [],
    _ingestContract: 'ActivityPubAnnounce',
  }

  await db
    .insert(atRecords)
    .values({
      authorDid: actorUri,
      collection: 'canonical.share',
      rkey: repostId,
      atUri: repostUri,
      cid: null,
      operation: 'create',
      record,
      isActive: true,
      createdAt,
      ingestedAt: new Date(),
      sourceRelay: sourceRelayUri ?? 'activitypub:relay',
      firehoseSeq: null,
    })
    .onConflictDoUpdate({
      target: atRecords.atUri,
      setWhere: sql`(
        (${atRecords.record}->>'_ingestContract' IS DISTINCT FROM 'MemoryRepost'
          AND excluded.created_at > ${atRecords.createdAt})
        OR (${datedEvent} AND NOT ${atRecords.isActive}
          AND excluded.created_at > ${atRecords.createdAt}
          AND ${atRecords.record}->'delivery'->>'announceId' IS DISTINCT FROM ${eventId}::text)
      )`,
      set: {
        operation: 'create',
        record,
        isActive: true,
        createdAt,
        ingestedAt: new Date(),
        // One that arrived by itself stays that, also when a community's list has it too.
        sourceRelay: sql`CASE WHEN excluded.source_relay = ${LISTED_BY_COMMUNITY} THEN ${atRecords.sourceRelay} ELSE excluded.source_relay END`,
      },
    })
}

/** Marks the announcements read from a community's own list, apart from those that arrive by themselves. */
export const LISTED_BY_COMMUNITY = 'community:listed'

/**
 * Has the newest that a community passed on to its members counted as in it, as when its announcements arrive by
 * themselves. What was read from its list before and is missing now, within the time this list covers, was taken out
 * of the community since (nobody here may follow it, so no Undo comes), and is let go. That time starts at the list's
 * last post: Lemmy lists pinned posts first, however old they are. Communities on ATProto are kept the same way, by
 * their at:// address. `all`: the community has no other posts, so whatever else is known of it goes. The answer is what
 * was let go.
 */
export async function recordCommunityPosts(community: string, posts: readonly { uri: string, at: string }[], all = false): Promise<string[]> {
  if (!posts.length && !all) return []
  for (const { uri, at } of posts) await recordAnnounceActivity({ type: 'Announce', published: at }, uri, LISTED_BY_COMMUNITY, community)
  const listed = !posts.length ? sql`false` : sql`${atRecords.atUri} IN (${sql.join(posts.map(({ uri }) => sql`${`canonical://share/${stableRepostId(community, uri)}`}`), sql`, `)})`
  const covered = all ? undefined : gt(atRecords.createdAt, new Date(posts.at(-1)!.at))
  const own = and(eq(atRecords.authorDid, community), eq(atRecords.collection, 'canonical.share'), eq(atRecords.sourceRelay, LISTED_BY_COMMUNITY))
  const gone = await db.update(atRecords).set({ isActive: false }).where(and(own, eq(atRecords.isActive, true), covered, sql`NOT ${listed}`))
    .returning({ uri: sql<string>`${atRecords.record} #>> '{object,canonicalObjectId}'` })
  // Put back in the community.
  await db.update(atRecords).set({ isActive: true }).where(and(own, eq(atRecords.isActive, false), listed))
  return gone.map(({ uri }) => uri)
}

function extractInReplyTo(noteObject: Record<string, unknown>): string | null {
  const inReplyTo = noteObject['inReplyTo']
  if (typeof inReplyTo === 'string' && isHttpsUrl(inReplyTo)) return inReplyTo
  if (Array.isArray(inReplyTo)) {
    const first = inReplyTo.find(v => typeof v === 'string' && isHttpsUrl(v))
    return (first as string | undefined) ?? null
  }
  return null
}

/**
 * Extract an AP-native quote URI from a Note/Article object.
 *
 * Vendor field precedence (most-standard → most-legacy):
 *   1. `quote`         — FEP-e232 draft standard
 *   2. `quoteUrl`      — Misskey / Calckey
 *   3. `quoteUri`      — alternate spelling used by some servers
 *   4. `_misskey_quote` — legacy Misskey field
 *
 * Returns a validated https/http URI or null.
 */
export function extractQuotedPostUri(noteObject: Record<string, unknown>): string | null {
  const candidates = [
    noteObject['quote'],
    noteObject['quoteUrl'],
    noteObject['quoteUri'],
    noteObject['_misskey_quote'],
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && isHttpsUrl(candidate)) {
      return candidate
    }
  }
  return null
}

const MAX_DESCRIPTION = 500

/** The start of a video's or track's description: whole words of the plain text. */
function mediaDescription(raw: string): string {
  const plain = (/<[a-z][^>]*>/i.test(raw) ? noteSource(raw.slice(0, MAX_CONTENT_LENGTH)).content : raw).trim()
  return plain.length <= MAX_DESCRIPTION ? plain : `${plain.slice(0, MAX_DESCRIPTION).replace(/\s+\S*$/, '')}…`
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null
}

// Follow at most one embedded Create. No network fetch on the webhook path.
function displayObject(activity: Record<string, unknown>): unknown {
  const type = activity['type']
  if (type === 'Create' || type === 'Update') return activity['object']
  if (type !== 'Announce' || !isPublicActivity(activity) || !extractActorUri(activity)) return null
  const inner = asObject(activity['object'])
  if (inner?.['type'] !== 'Create') return activity['object']
  return isPublicActivity(inner) ? inner['object'] : null
}

// ---------------------------------------------------------------------------
// AP Actor Cache helpers
// ---------------------------------------------------------------------------

/** Whether an account asks to be found by the text of its posts; anything unclear is a no. Exported for tests. */
export function actorIsSearchable(actor: Record<string, unknown>): boolean {
  // Mastodon writes a hashtag as #<span>tag</span>.
  const summary = typeof actor['summary'] === 'string' ? actor['summary'].replace(/([#＃])(?:<[^>]*>)+/g, '$1').replace(/<[^>]*>/g, ' ') : ''
  if (hasOptOutTag([...extractTags(actor), ...extractHashtagsFromText(summary)])) return false
  if (actor['noindex'] === true || actor['noindex'] === 'true') return false
  try {
    return resolveActorIndexable(actor)
  } catch {
    return false
  }
}

/**
 * Fetch the AP actor document for `actorUri` and upsert into `ap_actor_cache`
 * if the existing entry is missing or older than AP_ACTOR_CACHE_TTL_MS.
 * Never throws. Ingestion doesn't wait for it; the profile directory does, for a moment.
 */
export async function cacheApActorIfStale(actorUri: string): Promise<void> {
  if (_actorFetchInFlight.has(actorUri)) return
  // A server that didn't answer isn't asked again for every reader of a timeline.
  if (Date.now() - (_actorUnreadAt.get(actorUri) ?? 0) < ACTOR_RETRY_MS) return
  _actorFetchInFlight.add(actorUri)
  try {
    // Skip if a fresh entry already exists.
    const threshold = new Date(Date.now() - AP_ACTOR_CACHE_TTL_MS)
    const existing = await db
      .select({ cachedAt: apActorCache.cachedAt, searchable: apActorCache.searchable })
      .from(apActorCache)
      .where(eq(apActorCache.actorUri, actorUri))
      .limit(1)
    // Profiles kept before `searchable` was are read once more.
    if (existing.length > 0 && existing[0].searchable !== null && existing[0].cachedAt && existing[0].cachedAt > threshold) {
      return
    }

    const resp = await (async () => {
      try {
        const { response } = await signedFetch(actorUri, {
          headers: { Accept: 'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams"' },
          timeoutMs: 5000,
          // AP actor URIs are federation identifiers; we still run the
          // full URL-hygiene pipeline (sanitize + DNS resolve + Safe
          // Browsing) but allow callers to suppress SB if a future
          // private/internal AP cluster is introduced.
        })
        return response
      } catch {
        // Guard rejection or transport failure — actor cache is best-effort.
        return null
      }
    })()
    const actor = resp?.ok ? await readJsonBodyCapped(resp, MAX_ACTOR_DOC_BYTES) : null
    if (!actor) {
      _actorUnreadAt.delete(actorUri)
      _actorUnreadAt.set(actorUri, Date.now())
      if (_actorUnreadAt.size > MOST_UNREAD_ACTORS) _actorUnreadAt.delete(_actorUnreadAt.keys().next().value!)
      return
    }

    const preferredUsername = typeof actor['preferredUsername'] === 'string'
      ? actor['preferredUsername'].slice(0, 512)
      : null
    const displayName = typeof actor['name'] === 'string'
      ? actor['name'].slice(0, 640)
      : null
    const summary = typeof actor['summary'] === 'string'
      ? actor['summary'].slice(0, 5000)
      : null
    const domain = extractDomain(actorUri)

    // icon = avatar, image = banner. Non-public addresses are left out before storing: the browser will later
    // request these directly, so federated actors must not point clients at internal hosts.
    const avatarUrl = actorImageUrl(actor['icon'])
    const bannerUrl = actorImageUrl(actor['image'])

    // Extract follower/following/post counts when the actor document exposes
    // them as collection objects with totalItems (Misskey, Pleroma, some others).
    // Most Mastodon instances only expose URIs here; those remain null.
    function extractCollectionCount(obj: unknown): number | null {
      if (typeof obj === 'number' && Number.isFinite(obj) && obj >= 0) return Math.trunc(obj)
      if (typeof obj === 'object' && obj !== null && !Array.isArray(obj)) {
        const ti = (obj as Record<string, unknown>)['totalItems']
        if (typeof ti === 'number' && Number.isFinite(ti) && ti >= 0) return Math.trunc(ti)
      }
      return null
    }
    const followersCount = extractCollectionCount(actor['followers'])
    const followingCount = extractCollectionCount(actor['following'])
    const postsCount = extractCollectionCount(actor['outbox'])
    const searchable = actorIsSearchable(actor)

    // Changed while it was read: this may be the profile from before.
    if (_actorChanged.has(actorUri)) return

    await db
      .insert(apActorCache)
      .values({
        actorUri,
        preferredUsername,
        displayName,
        avatarUrl,
        bannerUrl,
        summary,
        domain,
        followersCount,
        followingCount,
        postsCount,
        searchable,
        cachedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: apActorCache.actorUri,
        set: {
          preferredUsername,
          displayName,
          avatarUrl,
          bannerUrl,
          summary,
          domain,
          followersCount,
          followingCount,
          postsCount,
          searchable,
          cachedAt: new Date(),
        },
      })
  } catch {
    // Non-fatal — actor cache is best-effort
  } finally {
    _actorFetchInFlight.delete(actorUri)
    if (_actorChanged.delete(actorUri)) void rereadApActor(actorUri)
  }
}

/** An account's profile was just changed here: what it said about search no longer counts, and is read again. Never throws. */
export async function rereadApActor(actorUri: string): Promise<void> {
  _actorUnreadAt.delete(actorUri)
  if (_actorFetchInFlight.has(actorUri)) _actorChanged.add(actorUri)
  try {
    await db.update(apActorCache).set({ searchable: null }).where(eq(apActorCache.actorUri, actorUri))
  } catch (error) {
    console.warn('[actor cache] a changed profile could not be marked:', error instanceof Error ? error.message : error)
  }
  void cacheApActorIfStale(actorUri)
}

// ---------------------------------------------------------------------------
// Main ingestion logic
// ---------------------------------------------------------------------------

// Tombstones retain only identity and ordering metadata. Keeping the unique
// object URI makes deletion win over a concurrent Create or a delayed boost.
export async function withdrawObject(uri: string, author: string, revision: Date | null, published?: Date, on: Pick<typeof db, 'insert'> = db) {
  const now = new Date()
  const cleared = {
    isPublic: false, content: '', title: null, summary: null, canonicalUrl: null,
    hashtags: [], hasMedia: false, attachments: null, replyParentUri: null, replyRootUri: null, quotedPostUri: null,
    authorName: '', authorDomain: null, sourceRelay: null, ingestedAt: now,
    deletedAt: revision ? null : now, revisedAt: revision,
  }
  const rows = await on.insert(apRemotePosts).values({
    ...cleared, objectUri: uri, authorWebId: author, createdAt: published ?? revision ?? now,
  }).onConflictDoUpdate({
    target: apRemotePosts.objectUri,
    set: cleared,
    setWhere: and(
      eq(apRemotePosts.authorWebId, author), isNull(apRemotePosts.deletedAt),
      revision ? sql`excluded.revised_at >= COALESCE(${apRemotePosts.revisedAt}, ${apRemotePosts.createdAt})` : undefined,
    ),
  }).returning({ id: apRemotePosts.id })
  return rows.length > 0
}

function objectRevision(doc: Record<string, unknown>) {
  const updated = doc['updated']
  if (typeof updated !== 'string' || !/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(updated)) return null
  const value = Date.parse(updated)
  return Number.isFinite(value) && value <= Date.now() ? new Date(value) : null
}

export interface ApIngestResult {
  queued?: number
  ingested: number
  skipped: number
  errors: number
}

/**
 * Process a single raw AP activity.  Returns `true` if a row was inserted
 * (or already existed), false for skipped activities and 'queued' for durable resolution.
 */
async function ingestSingleActivity(
  activity: Record<string, unknown>,
  sourceRelayUri?: string,
  fromOrigin = false,
  originCounts?: OriginCounts | null,
): Promise<boolean | 'queued'> {
  const editing = activity['type'] === 'Update'
  if (editing || activity['type'] === 'Delete') {
    const raw = activity['object']
    const uri = typeof raw === 'string' ? raw : asObject(raw)?.['id']
    const actor = extractActorUri(activity)
    if (!actor || !isHttpsUrl(uri)) return false
    if (!fromOrigin) {
      return await queueReference(activity, actor, uri, sourceRelayUri) ? 'queued' : false
    }
    if (!editing) {
      const withdrawn = await withdrawObject(uri, actor, null)
      if (withdrawn) await removePostDeletedElsewhere(actor, uri)
      return withdrawn
    }
  }

  const object = displayObject(activity)
  if (activity['type'] === 'Announce' && typeof object === 'string' && isHttpsUrl(object)) {
    const [known] = await db.select({ visible: apRemotePosts.isPublic }).from(apRemotePosts)
      .where(eq(apRemotePosts.objectUri, object)).limit(1)
    if (!known) {
      const actor = extractActorUri(activity)
      return actor && await queueReference(activity, actor, object, sourceRelayUri) ? 'queued' : false
    }
    if (!known.visible) return false
    if (passedOnByRelay(extractActorUri(activity), sourceRelayUri)) return true
    await recordAnnounceActivity(activity, object, sourceRelayUri)
    noteNewPost({ network: 'activitypods', authors: [extractActorUri(activity)], createdAt: parsePublished(activity['published']) })
    return true
  }
  const noteObject = asObject(object)
  if (!noteObject || typeof noteObject['type'] !== 'string' || !['Note', 'Article', 'Page', 'Video', 'Audio'].includes(noteObject['type'])) return false

  const objectId = extractString(noteObject, 'id')
  if (!isHttpsUrl(objectId)) return false

  // A public boost cannot grant a wider audience to its subject.
  const visible = isPublicActivity(noteObject)
  if (!editing && !visible && (activity['type'] === 'Announce' || !isPublicActivity(activity)
      || 'to' in noteObject || 'cc' in noteObject)) return false

  const attributed = authorOf(noteObject)
  const authorWebId = isHttpsUrl(attributed) ? attributed : null
  if (!authorWebId) return false
  const publishedAt = parsePublished(noteObject['published'])
  const revisedAt = objectRevision(noteObject)
  if (editing) {
    if (authorWebId !== extractActorUri(activity)) return false
    // Absence of an edit timestamp must never keep private content public.
    if (!visible) return withdrawObject(objectId, authorWebId, revisedAt ?? new Date(), publishedAt)
    if (!revisedAt) return false
  }

  const rawContent =
    extractString(noteObject, 'content') ??
    extractString(noteObject, 'contentMap') ??
    ''
  // A video's description runs to pages, and is read on the video's own page.
  const isMedia = isMediaPost(noteObject)
  const content = isMedia ? mediaDescription(rawContent) : rawContent.slice(0, MAX_CONTENT_LENGTH)
  const attachments = attachmentsOf(noteObject)
  // A picture on its own is a post too.
  if (content.trim().length === 0 && attachments.length === 0 && !isMedia) return false

  const noteType = (noteObject['type'] as string).toLowerCase()
  const postType = noteType === 'note' ? 'note' : 'article'

  const title = postType === 'article' ? extractString(noteObject, 'name') : null
  const summary = extractString(noteObject, 'summary')
  const canonicalUrl = extractString(noteObject, 'url') ?? pageOf(noteObject)
  const hashtags = extractTags(noteObject)
  const replyParentUri = extractInReplyTo(noteObject)
  const quotedPostUri = extractQuotedPostUri(noteObject)
  const authorDomain = extractDomain(authorWebId)

  // Derive display name: prefer name/preferredUsername from actor embedded info,
  // fall back to username@domain extracted from the actor URI
  let authorName: string
  const actorName = noteObject['attributedToName']
  if (typeof actorName === 'string' && actorName.trim().length > 0) {
    authorName = actorName.trim().slice(0, 512)
  } else {
    // Extract username from actor URI path (e.g. /users/alice → alice)
    try {
      const pathname = new URL(authorWebId).pathname
      const segments = pathname.split('/').filter(Boolean)
      const username = segments[segments.length - 1] ?? ''
      authorName = username.length > 0
        ? `${username}@${authorDomain ?? 'unknown'}`
        : (authorDomain ?? authorWebId.slice(0, 64))
    } catch {
      authorName = authorWebId.slice(0, 64)
    }
  }

  // What the author said about the post's safety (Mastodon's sensitive flag and content warning, the summary).
  const { sensitive } = contentSafetyFromApObject(noteObject, postType)
  const hasMedia = apObjectHasMedia(noteObject)

  const fields = {
    content, postType, title, summary, canonicalUrl, hashtags, replyParentUri, sensitive, hasMedia, attachments,
    language: languageOfApObject(noteObject),
    replyRootUri: null, quotedPostUri, isPublic: true, searchable: !refusesPublicSearch(noteObject),
    revisedAt, ingestedAt: new Date(), sourceRelay: sourceRelayUri ?? null,
  }
  const insert = db.insert(apRemotePosts).values({
    ...fields, objectUri: objectId, authorWebId, authorName, authorDomain, createdAt: publishedAt,
  })
  let isNew = false
  if (editing) {
    const changed = await insert.onConflictDoUpdate({
      target: apRemotePosts.objectUri,
      set: { ...fields, authorName, authorDomain },
      setWhere: and(
        eq(apRemotePosts.authorWebId, authorWebId), isNull(apRemotePosts.deletedAt),
        sql`excluded.revised_at > COALESCE(${apRemotePosts.revisedAt}, ${apRemotePosts.createdAt})`,
      ),
    }).returning({ id: apRemotePosts.id })
    if (!changed.length) return false
  } else {
    const added = await insert.onConflictDoNothing({ target: apRemotePosts.objectUri })
      .returning({ id: apRemotePosts.id })
    isNew = added.length > 0
    if (!added.length) {
      const [prior] = await db.select({ visible: apRemotePosts.isPublic, author: apRemotePosts.authorWebId })
        .from(apRemotePosts).where(eq(apRemotePosts.objectUri, objectId)).limit(1)
      if (!prior?.visible || prior.author !== authorWebId) return false
      await noteEdit(objectId, authorWebId, noteObject['updated']).catch(() => undefined)
    }
  }
  await recordAnnounceActivity(activity, objectId, sourceRelayUri)
  // Its place in the conversation, and that of answers which came before it. An edit sets it anew.
  const root = isNew || editing ? await joinThread(objectId).catch(() => null) : null
  // An edit, or a post seen before, is news only when someone reposts it.
  if (isNew) noteNewPost({ network: 'activitypods', authors: [authorWebId], hashtags, uris: [objectId, replyParentUri, root], createdAt: publishedAt })
  if (activity['type'] === 'Announce' && !passedOnByRelay(extractActorUri(activity), sourceRelayUri)) {
    noteNewPost({ network: 'activitypods', authors: [extractActorUri(activity)], createdAt: parsePublished(activity['published']) })
  }
  // The counts the post's own server states, read with the post (relay or conversation backfill).
  if (originCounts) await recordOriginCounts(objectId, authorWebId, originCounts).catch(() => undefined)
  // Fire-and-forget: refresh actor profile cache in the background.
  cacheApActorIfStale(authorWebId).catch(() => undefined)
  return true
}

/**
 * When a post Memory has was changed on its own server since: has it read again there, as an Update from its author is.
 * Whoever says so is only asked for the date.
 */
async function noteEdit(objectId: string, author: string, updated: unknown): Promise<void> {
  const at = typeof updated === 'string' ? new Date(updated) : null
  if (!at || Number.isNaN(at.getTime()) || at.getTime() > Date.now() + 60_000) return
  const [older] = await db.select({ id: apRemotePosts.id }).from(apRemotePosts).where(and(
    eq(apRemotePosts.objectUri, objectId), eq(apRemotePosts.authorWebId, author), isNull(apRemotePosts.deletedAt),
    sql`COALESCE(${apRemotePosts.revisedAt}, ${apRemotePosts.createdAt}) < ${at}`)).limit(1)
  if (older) await queueReference({ type: 'Update', id: `${objectId}#updates/${at.getTime()}` }, author, objectId)
}

/**
 * A post the sidecar found deleted on its own server. It is withdrawn once that server has told Memory the same. Answers
 * whose post it was, when Memory has it, so that search can let go of it too.
 */
export async function withdrawGonePost(activity: unknown): Promise<{ author?: string }> {
  const uri = asObject(activity)?.['object']
  if (!isHttpsUrl(uri)) return {}
  const target = new URL(uri)
  if (target.protocol !== 'https:' || target.username || target.password || target.hash) return {}
  const [post] = await db.select({ author: apRemotePosts.authorWebId, deletedAt: apRemotePosts.deletedAt }).from(apRemotePosts)
    .where(eq(apRemotePosts.objectUri, uri)).limit(1)
  if (!post || !isHttpsUrl(post.author)) return {}
  const author = new URL(post.author)
  if (author.origin !== target.origin || author.username || author.password) return {}
  // Memory may already have committed the withdrawal while the sidecar
  // lost its search publication receipt. Return the retained same-origin
  // author for idempotent replay; never resurrect or enqueue another job.
  if (post.deletedAt) return { author: post.author }
  if (!(await queueReference({ type: 'Delete', id: `${uri}#gone` }, post.author, uri))) return {}
  return { author: post.author }
}

/**
 * Process a batch of raw AP activities (or a single activity object).
 * Each activity is fault-isolated; errors in one do not abort others.
 */
export async function ingestApRemoteActivities(
  payload: unknown,
  sourceRelayUri?: string,
  options: { originCounts?: OriginCounts | null } = {},
): Promise<ApIngestResult> {
  const result: ApIngestResult = { ingested: 0, skipped: 0, errors: 0 }

  const activities: unknown[] = Array.isArray(payload)
    ? payload.slice(0, MAX_ACTIVITIES_PER_BATCH)
    : [payload]

  for (const raw of activities) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      result.skipped++
      continue
    }
    try {
      const inserted = await ingestSingleActivity(
        raw as Record<string, unknown>,
        sourceRelayUri,
        false,
        // A reading belongs to the one post it was sent with, never to a batch.
        Array.isArray(payload) ? null : options.originCounts,
      )
      if (inserted === 'queued') {
        result.queued = (result.queued ?? 0) + 1
      } else if (inserted) {
        result.ingested++
      } else {
        result.skipped++
      }
    } catch (err) {
      console.error('[ApRemoteIngestion] Unhandled error for activity:', err)
      result.errors++
    }
  }

  return result
}

/**
 * A post on a Pod here with its counts, as the sidecar read them. With `countsOnly` they are kept for a post Memory has,
 * and nothing is added. Otherwise a post made in another app is taken in like any other; one written in Memory is here
 * already, and a second copy of it would only have to be hidden. `original`: where the post was before its author moved here,
 * as the Pod confirmed to the sidecar.
 */
export async function ingestPodPost(activity: unknown, originCounts: OriginCounts | null, countsOnly: boolean, original?: string): Promise<ApIngestResult> {
  const post = asObject(asObject(activity)?.['object'])
  const uri = post?.['id']
  const author = post && authorOf(post)
  if (!isHttpsUrl(uri) || !isHttpsUrl(author)) return { ingested: 0, skipped: 1, errors: 0 }
  if (isHttpsUrl(original) && original !== uri && Math.max(original.length, uri.length) <= 2048) {
    await db.insert(movedPosts).values({ copyUri: uri, originalUri: original })
      .onConflictDoUpdate({ target: movedPosts.copyUri, set: { originalUri: original }, setWhere: ne(movedPosts.originalUri, original) })
  }
  if (!countsOnly && !(await isOwnPost(uri))) return ingestApRemoteActivities(activity, undefined, { originCounts })
  if (originCounts) await recordOriginCounts(uri, author, originCounts)
  await noteEdit(uri, author, post?.['updated'])
  return { ingested: 0, skipped: 1, errors: 0 }
}

// ---------------------------------------------------------------------------
// Reply root reconciliation
// ---------------------------------------------------------------------------

/** Finds the first post of the threads that waited for a post in between (services/threadTree.ts). */
export async function reconcileApRemoteReplyRoots(): Promise<number> {
  const updated = await joinWaitingThreads()
  if (updated) console.log('[ApRemoteIngestion] reconcileApRemoteReplyRoots', { updated })
  return updated
}

/**
 * Start a periodic background sweep that resolves `reply_root_uri` for AP
 * remote posts.  Runs once immediately on startup, then on the configured
 * interval.
 *
 * @param intervalMs - how often to run (default: 5 minutes)
 * @returns NodeJS timer handle (can be used to stop the sweep via clearInterval)
 */
export function startApRemoteReconciliationService(intervalMs = 5 * 60 * 1000): ReturnType<typeof setInterval> {
  const execute = async () => {
    try {
      await reconcileApRemoteReplyRoots()
    } catch (err) {
      console.error('[ApRemoteIngestion] reconcileApRemoteReplyRoots background run failed:', err)
    }
  }

  void execute()
  const timer = setInterval(() => {
    void execute()
  }, intervalMs)

  console.info('[ApRemoteIngestion] Reply root reconciliation service started', { intervalMs })

  return timer
}

export function resolvePendingSubjects(fetcher = signedFetch) {
  return resolveBatch((activity, relay) => ingestSingleActivity(activity, relay, true), fetcher)
}

export function startSubjectResolution() {
  const run = async () => {
    let delay = 5000
    try {
      if (await resolvePendingSubjects()) delay = 250
    } catch {
      console.error('[AP resolution] batch failed')
    } finally {
      setTimeout(run, delay).unref()
    }
  }
  void run()
}
