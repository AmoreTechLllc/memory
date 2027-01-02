/**
 * AT Protocol Bridge — Database Schema
 *
 * Extends the memory app's existing schema with tables that store
 * federated AT Protocol content received via the Phase 5.5 ingress pipeline.
 *
 * Design principles:
 *   - AT content is stored separately from ActivityPods content to preserve
 *     provenance and allow independent lifecycle management.
 *   - The atPosts table mirrors the structure of the existing posts table
 *     so the frontend can render both sources uniformly.
 *   - The atIdentities table caches DID → handle mappings for display.
 *   - All AT-sourced content is marked with its source DID and rkey for
 *     deduplication and AT URI reconstruction.
 *
 * Security notes:
 *   - Content is stored as received; sanitisation happens at render time.
 *   - The sourceUrl field is validated before storage.
 *   - No user credentials are stored in this schema.
 */

import { index, primaryKey, text, serial, pgTable as table, timestamp, boolean, integer, varchar, jsonb, pgView } from 'drizzle-orm/pg-core'
import type { RemoteAttachment } from '../services/remotePostMedia'
import { sql } from 'drizzle-orm'
import { users } from './schema'
import { blueskyVideo, fediverseVideo } from './clipPosts'
import { postWords } from './postText'

// ---------------------------------------------------------------------------
// AT Identities (DID → handle cache)
// ---------------------------------------------------------------------------

/**
 * Caches resolved AT Protocol identities for display in the UI.
 * Updated whenever an #identity event is processed by the verifier.
 */
export const atIdentities = table('at_identities', {
  id: serial().primaryKey(),

  /** ATProto DID (e.g. did:plc:abc123). */
  did: varchar('did', { length: 2048 }).notNull().unique(),

  /** Current handle (e.g. alice.bsky.social). May be null if unresolved. */
  handle: varchar('handle', { length: 512 }),

  /** Display name as set on the actor's profile. */
  displayName: varchar('display_name', { length: 640 }),

  /** Avatar image URL from the actor's profile blob. */
  avatarUrl: varchar('avatar_url', { length: 3072 }),

  /** Banner image URL from the actor's profile blob. */
  bannerUrl: varchar('banner_url', { length: 3072 }),

  /** Number of accounts following this actor (from getProfiles). */
  followersCount: integer('followers_count'),

  /** Number of accounts this actor follows (from getProfiles). */
  followsCount: integer('follows_count'),

  /** Number of posts authored by this actor (from getProfiles). */
  postsCount: integer('posts_count'),

  /** Full DID document as JSON. */
  didDocument: jsonb('did_document'),

  /** Whether this identity is currently active. */
  isActive: boolean('is_active').notNull().default(true),

  /** ISO-8601 timestamp of last successful resolution. */
  resolvedAt: timestamp('resolved_at', { withTimezone: true }).defaultNow(),

  /** ISO-8601 timestamp of last update from the ingress pipeline. */
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),

  /**
   * Optional link to a local memory user.
   * Set when a local user has linked their AT identity.
   */
  localUserId: integer('local_user_id').references(() => users.id),
})

// ---------------------------------------------------------------------------
// AT Posts (federated content from the AT firehose)
// ---------------------------------------------------------------------------

/**
 * Stores AT Protocol posts received via the Phase 5.5 ingress pipeline.
 * These are posts from external ATProto users that are relevant to local users
 * (e.g. followed accounts, mentioned users).
 */
export const atPosts = table('at_posts', {
  id: serial().primaryKey(),

  /** ATProto DID of the author. */
  authorDid: varchar('author_did', { length: 2048 }).notNull(),

  /** ATProto record key (rkey) for deduplication. */
  rkey: varchar('rkey', { length: 512 }).notNull(),

  /** Full AT URI (at://did:plc:xxx/app.bsky.feed.post/rkey). */
  atUri: varchar('at_uri', { length: 3072 }).notNull().unique(),

  /** Content-addressed CID of the record. */
  cid: varchar('cid', { length: 512 }),

  /** Post text content. */
  content: text('content').notNull(),

  /** Whether the projected item is a short note or long-form article teaser. */
  postType: varchar('post_type', { length: 16 }).notNull().default('note'),

  /** Optional long-form title. */
  title: text('title'),

  /** Optional long-form summary / lede. */
  summary: text('summary'),

  /** Canonical external URL for long-form items when available. */
  canonicalUrl: varchar('canonical_url', { length: 3072 }),

  /** Whether this post is publicly visible. */
  isPublic: boolean('is_public').notNull().default(true),

  /** Facets (mentions, links, tags) as JSON. */
  facets: jsonb('facets'),

  /** Embed data (images, external links, quotes) as JSON. */
  embeds: jsonb('embeds'),

  /** AT URI of the parent post if this is a reply. */
  replyParentUri: varchar('reply_parent_uri', { length: 3072 }),

  /** AT URI of the root post in the reply thread. */
  replyRootUri: varchar('reply_root_uri', { length: 3072 }),

  /** ISO-8601 timestamp from the ATProto record. */
  createdAt: timestamp('created_at', { withTimezone: true }),

  /** ISO-8601 timestamp of local ingestion. */
  ingestedAt: timestamp('ingested_at', { withTimezone: true }).defaultNow(),

  /** Upstream firehose source (e.g. wss://relay.bsky.network). */
  sourceRelay: varchar('source_relay', { length: 512 }),

  /** ATProto firehose sequence number for ordering and deduplication. */
  firehoseSeq: integer('firehose_seq'),

  /** Pre-computed hashtag array extracted from facets (populated asynchronously). */
  hashtags: text('hashtags').array().default(sql`ARRAY[]::text[]`),

  /**
   * What the author said about the post's safety: the record's self-labels (com.atproto.label.defs#selfLabels),
   * and, for posts that came as canonical intents, the content warning and sensitive flag the other network set.
   * Labelers' labels are read when the post is shown, never stored here.
   */
  selfLabels: text('self_labels').array().notNull().default(sql`ARRAY[]::text[]`),
  contentWarning: text('content_warning'),
  sensitive: boolean('sensitive').notNull().default(false),

  /** Likes, reposts, replies and quotes the whole network has for a Bluesky post, as its AppView last said. NULL until read. */
  originLikeCount: integer('origin_like_count'),
  originRepostCount: integer('origin_repost_count'),
  originReplyCount: integer('origin_reply_count'),
  originQuoteCount: integer('origin_quote_count'),
  originCountsAt: timestamp('origin_counts_at', { withTimezone: true }),
  /** The language its author declared, as a BCP 47 tag. NULL when none was. */
  language: varchar('language', { length: 35 }),
}, t => [
  // A hashtag's posts.
  index('at_posts_hashtags_idx').using('gin', t.hashtags),
  // Posts that use a hashtag as a plain word.
  index('at_posts_words_idx').using('gin', postWords(t.title, t.content)),
  // Clips: the videos among all posts, newest first.
  index('at_posts_videos_idx').on(t.createdAt).where(blueskyVideo(t.embeds)),
  // Everyone's posts, newest first.
  index('at_posts_created_at_idx').on(t.createdAt),
  // The oldest first, for AtBridgeRetentionService.
  index('at_posts_ingested_at_idx').on(t.ingestedAt),
  // A post's replies and quotes, for its counts. Hash: only looked up by equality, and an address can be longer than a btree entry.
  index('at_posts_reply_root_uri_idx').using('hash', t.replyRootUri),
  index('at_posts_reply_parent_uri_idx').using('hash', t.replyParentUri),
  index('at_posts_quoted_uri_idx').using('hash', sql`(COALESCE(embeds #>> '{record,uri}', embeds #>> '{record,record,uri}', embeds #>> '{embed,record,uri}', embeds #>> '{embed,record,record,uri}'))`),
])

// ---------------------------------------------------------------------------
// AT Records (all supported lexicons)
// ---------------------------------------------------------------------------

/**
 * Stores raw commits for all supported lexicons.
 * This allows Memory to support the same record families as Bluesky
 * (app.bsky.*) plus site.standard.* without losing non-post data.
 */
export const atRecords = table('at_records', {
  id: serial().primaryKey(),

  /** ATProto DID of the author. */
  authorDid: varchar('author_did', { length: 2048 }).notNull(),

  /** Collection NSID, e.g. app.bsky.feed.post, site.standard.document. */
  collection: varchar('collection', { length: 512 }).notNull(),

  /** ATProto record key (rkey) for deduplication. */
  rkey: varchar('rkey', { length: 512 }).notNull(),

  /** Full AT URI (at://did/.../collection/rkey). */
  atUri: varchar('at_uri', { length: 3072 }).notNull().unique(),

  /** Content-addressed CID of the record. */
  cid: varchar('cid', { length: 512 }),

  /** Current operation state for this record. */
  operation: varchar('operation', { length: 16 }).notNull().default('create'),

  /** Raw record payload for lexicon-specific fields. */
  record: jsonb('record'),

  /** Whether this record is currently active (soft-delete support). */
  isActive: boolean('is_active').notNull().default(true),

  /** ISO-8601 timestamp from the ATProto record, when available. */
  createdAt: timestamp('created_at', { withTimezone: true }),

  /** ISO-8601 timestamp of local ingestion. */
  ingestedAt: timestamp('ingested_at', { withTimezone: true }).defaultNow(),

  /** Upstream firehose source (e.g. wss://relay.bsky.network). */
  sourceRelay: varchar('source_relay', { length: 512 }),

  /** ATProto firehose sequence number for ordering and deduplication. */
  firehoseSeq: integer('firehose_seq'),
}, t => [
  // The likes and reposts of a post.
  index('at_records_subject_uri_idx').using('hash', sql`(record #>> '{subject,uri}')`),
  // Who reposted a post, from Memory or on the fediverse.
  index('at_records_shared_uri_idx').using('hash', sql`(record #>> '{object,canonicalObjectId}')`).where(sql`collection = 'canonical.share'`),
  // The copy Bridgy Fed made of a fediverse post.
  index('at_records_bridgy_original_idx').using('hash', sql`(record->>'bridgyOriginalUrl')`).where(sql`record->>'bridgyOriginalUrl' IS NOT NULL`),
  // The newest records of a kind, such as reposts.
  index('at_records_collection_created_at_idx').on(t.collection, t.createdAt),
  // The newest reposts on the fediverse, without what relays announced (see passedOnByRelay).
  index('at_records_reposts_idx').on(t.collection, t.createdAt).where(sql`collection = 'canonical.share' AND source_relay IS DISTINCT FROM author_did`),
  // One account's records, such as whom it follows.
  index('at_records_author_did_idx').using('hash', t.authorDid),
  index('at_records_ingested_at_idx').on(t.ingestedAt),
])

// ---------------------------------------------------------------------------
// AP Remote Posts (federated content from ActivityPub relays)
// ---------------------------------------------------------------------------

/**
 * Stores remote ActivityPub posts received via the fedify-sidecar relay
 * subscription pipeline.  These are Note/Article objects announced by AP
 * relays that the sidecar subscribes to, forwarded here via the AP bridge
 * webhook so they appear in the unified memory feed alongside local and
 * AT Protocol posts.
 *
 * Deduplication is on object_uri (the canonical AP object ID).
 */
export const apRemotePosts = table('ap_remote_posts', {
  revisedAt: timestamp('revised_at', { withTimezone: true }),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  id: serial().primaryKey(),

  /** Canonical AP object URI (e.g. https://mastodon.social/users/alice/statuses/123). */
  objectUri: varchar('object_uri', { length: 3072 }).notNull().unique(),

  /** AP actor URI of the author (attributedTo). */
  authorWebId: varchar('author_web_id', { length: 2048 }).notNull(),

  /** Display name extracted from the actor document, or domain-qualified username. */
  authorName: varchar('author_name', { length: 512 }).notNull(),

  /** Domain extracted from the author actor URI. */
  authorDomain: varchar('author_domain', { length: 253 }),

  /** Post text content (HTML or plain text as received). */
  content: text('content').notNull(),

  /** 'note' or 'article'. */
  postType: varchar('post_type', { length: 16 }).notNull().default('note'),

  /** Optional long-form title (Article). */
  title: text('title'),

  /** Optional summary / content warning. */
  summary: text('summary'),

  /** The post (its media, without a summary) is marked sensitive: ActivityPub `sensitive`, or Misskey's `nsfw`. */
  sensitive: boolean('sensitive').notNull().default(false),

  /** The language its author declared, as a BCP 47 tag. NULL when none was. */
  language: varchar('language', { length: 35 }),

  /** The post carries image, video or audio attachments. */
  hasMedia: boolean('has_media').notNull().default(false),

  /**
   * Those attachments, by their addresses on the post's own server (services/remotePostMedia.ts). NULL on a post
   * taken in before they were kept: read again from its server when it is next shown.
   */
  attachments: jsonb('attachments').$type<RemoteAttachment[]>(),

  /** Optional canonical URL for long-form content. */
  canonicalUrl: varchar('canonical_url', { length: 3072 }),

  /** Whether the post is addressed to the public audience. */
  isPublic: boolean('is_public').notNull().default(true),

  /** URI of the direct parent post if this is a reply. */
  replyParentUri: varchar('reply_parent_uri', { length: 3072 }),

  /** URI of the root post in the reply thread. */
  replyRootUri: varchar('reply_root_uri', { length: 3072 }),

  /** Hashtags extracted from the content/tags. */
  hashtags: text('hashtags').array().default(sql`ARRAY[]::text[]`),

  /** ISO-8601 published timestamp from the AP object. */
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),

  /** ISO-8601 timestamp of local ingestion. */
  ingestedAt: timestamp('ingested_at', { withTimezone: true }).defaultNow(),

  /** Relay actor URI that announced this post. */
  sourceRelay: varchar('source_relay', { length: 512 }),

  /**
   * URI of the post being quote-replied to (AP `quoteUrl` / `_misskey_quote`
   * / FEP-e232 `quote` field).  NULL for non-quote posts.
   */
  quotedPostUri: varchar('quoted_post_uri', { length: 3072 }),

  /**
   * Counts the post's own server states for it (likes, boosts, replies), as the sidecar last read them
   * from the origin. The origin is the source of truth; NULL until a reading arrives.
   */
  originLikeCount: integer('origin_like_count'),
  originRepostCount: integer('origin_repost_count'),
  originReplyCount: integer('origin_reply_count'),
  originCountsAt: timestamp('origin_counts_at', { withTimezone: true }),
  /** For a post made on a Pod here in another app: how many of those are by accounts of other servers (see posts). */
  originOutsideLikeCount: integer('origin_outside_like_count'),
  originOutsideRepostCount: integer('origin_outside_repost_count'),
  originOutsideReplyCount: integer('origin_outside_reply_count'),

  /**
   * Whether the post itself allows being found by its text, if its author's account does: false when its own
   * `searchableBy` leaves the public out, and for posts stored before that was read.
   */
  searchable: boolean('searchable').notNull().default(false),
}, t => [
  // A fediverse account's latest post: the name Memory shows for a reposter it has no cached profile for.
  index('ap_remote_posts_author_created_at_idx').on(t.authorWebId, t.createdAt),
  index('ap_remote_posts_hashtags_idx').using('gin', t.hashtags),
  index('ap_remote_posts_words_idx').using('gin', postWords(t.title, t.content)),
  index('ap_remote_posts_videos_idx').on(t.createdAt).where(fediverseVideo(t.attachments)),
  index('ap_remote_posts_created_at_idx').on(t.createdAt),
  index('ap_remote_posts_ingested_at_idx').on(t.ingestedAt),
  index('ap_remote_posts_reply_root_uri_idx').using('hash', t.replyRootUri),
  index('ap_remote_posts_reply_parent_uri_idx').using('hash', t.replyParentUri),
  index('ap_remote_posts_quoted_post_uri_idx').using('hash', t.quotedPostUri),
  // The original of a Bridgy Fed copy, which names it by its web address.
  index('ap_remote_posts_canonical_url_idx').using('hash', t.canonicalUrl),
])

// ---------------------------------------------------------------------------
// AP Actor Cache (remote ActivityPub actor profile data)
// ---------------------------------------------------------------------------

/**
 * Caches remote ActivityPub actor profile data fetched during feed ingestion.
 * Avoids live HTTP fetches per post when rendering feeds or threads.
 *
 * TTL is enforced at read time: rows older than AP_ACTOR_CACHE_TTL_HOURS
 * (default 24 h) are considered stale and refreshed on next request.
 */
export const apActorCache = table('ap_actor_cache', {
  id: serial().primaryKey(),

  /** Canonical AP actor URI (e.g. https://mastodon.social/users/alice). */
  actorUri: varchar('actor_uri', { length: 2048 }).notNull().unique(),

  /** Preferred username / local part of the actor's URL. */
  preferredUsername: varchar('preferred_username', { length: 512 }),

  /** Display name (name field in the actor document). */
  displayName: varchar('display_name', { length: 640 }),

  /** Avatar image URL (icon.url from the actor document). */
  avatarUrl: varchar('avatar_url', { length: 3072 }),

  /** Header/banner image URL (image.url from the actor document). */
  bannerUrl: varchar('banner_url', { length: 3072 }),

  /** Short bio / summary HTML. */
  summary: text('summary'),

  /** Domain the actor belongs to (extracted from actorUri). */
  domain: varchar('domain', { length: 253 }),

  /** Follower count from the actor's followers collection (if exposed inline). */
  followersCount: integer('followers_count'),

  /** Following count from the actor's following collection (if exposed inline). */
  followingCount: integer('following_count'),

  /** Status/post count from the actor's outbox collection (if exposed inline). */
  postsCount: integer('posts_count'),

  /** The account asks to be found by the text of its posts (`indexable`, `searchableBy`). NULL until its profile is read for this. */
  searchable: boolean('searchable'),

  /** ISO-8601 timestamp of when this cache entry was last refreshed. */
  cachedAt: timestamp('cached_at', { withTimezone: true }).defaultNow().notNull(),
})

// ---------------------------------------------------------------------------
// AT Firehose Cursor State (for UI observability)
// ---------------------------------------------------------------------------

/**
 * Exposes the current firehose cursor state for each source relay.
 * Used by the admin UI to monitor ingestion health.
 */
export const atFirehoseCursors = table('at_firehose_cursors', {
  id: serial().primaryKey(),

  /** Source relay identifier (e.g. wss://relay.bsky.network). */
  sourceId: varchar('source_id', { length: 512 }).notNull().unique(),

  /** Source type: relay or PDS. */
  sourceType: varchar('source_type', { length: 16 }).notNull().default('relay'),

  /** Last committed cursor seq number. */
  committedSeq: integer('committed_seq'),

  /** Last hot cursor seq number. */
  hotSeq: integer('hot_seq'),

  /** Whether the source is currently connected. */
  isConnected: boolean('is_connected').notNull().default(false),

  /** ISO-8601 timestamp of last event received. */
  lastEventAt: timestamp('last_event_at', { withTimezone: true }),

  /** ISO-8601 timestamp of last cursor commit. */
  lastCommitAt: timestamp('last_commit_at', { withTimezone: true }),

  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
})

// ---------------------------------------------------------------------------
// Thread graph primitives (reply relationships + aggregates)
// ---------------------------------------------------------------------------

/**
 * Normalized edge table representing reply relationships for both local
 * ActivityPods posts and ATProto posts.
 */
export const threadEdges = table('thread_edges', {
  id: serial().primaryKey(),

  /** Source family for the item represented by this edge. */
  itemSource: varchar('item_source', { length: 32 }).notNull(),

  /** Optional foreign key to local posts.id when itemSource = 'activitypods'. */
  itemLocalPostId: integer('item_local_post_id'),

  /** Optional foreign key to at_posts.id when itemSource = 'atproto'. */
  itemAtPostId: integer('item_at_post_id'),

  /** Canonical URI for the item (object_uri or at_uri). */
  itemUri: varchar('item_uri', { length: 3072 }).notNull().unique(),

  /** Actor id of the reply author. */
  replyAuthorId: varchar('reply_author_id', { length: 2048 }).notNull(),

  /** URI of the direct parent (if this is a reply). */
  parentUri: varchar('parent_uri', { length: 3072 }),

  /** Actor id of the parent author, when known. */
  parentAuthorId: varchar('parent_author_id', { length: 2048 }),

  /** URI of the thread root (if this is a reply). */
  rootUri: varchar('root_uri', { length: 3072 }),

  /** Actor id of the root author, when known. */
  rootAuthorId: varchar('root_author_id', { length: 2048 }),

  /** Original post timestamp. */
  createdAt: timestamp('created_at', { withTimezone: true }),

  /** Last refresh timestamp for this derived edge. */
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
})

/**
 * Per-thread participant aggregates.
 */
export const threadParticipants = table('thread_participants', {
  rootUri: varchar('root_uri', { length: 3072 }).notNull(),
  participantActorId: varchar('participant_actor_id', { length: 2048 }).notNull(),
  replyCount: integer('reply_count').notNull().default(0),
  firstReplyAt: timestamp('first_reply_at', { withTimezone: true }),
  lastReplyAt: timestamp('last_reply_at', { withTimezone: true }),
})

/**
 * Per-thread aggregate counters.
 */
export const threadStats = table('thread_stats', {
  rootUri: varchar('root_uri', { length: 3072 }).primaryKey(),
  replyCount: integer('reply_count').notNull().default(0),
  participantCount: integer('participant_count').notNull().default(0),
  lastActivityAt: timestamp('last_activity_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
})

// ---------------------------------------------------------------------------
// Unified Feed View (AT + ActivityPods posts)
// ---------------------------------------------------------------------------

// Drizzle may create the candidates view first on an empty database.
// Share the projection without requiring either view to exist beforehand.
// The addresses are text in every part: where a column's type differs between them, Postgres can't use the tables'
// indexes for a filter on it and reads every post.
const unifiedFeedSql = sql`
  SELECT
    posts.id,
    posts.content,
    posts.hashtags,
    posts.post_type,
    posts.name as title,
    posts.summary,
    COALESCE(posts.canonical_url, posts.object_uri) as canonical_url,
    posts.created_at,
    posts.is_public,
    posts.author_id,
    users.name as author_name,
    users.web_id as author_web_id,
    users.provider_endpoint as author_provider_endpoint,
    NULL::varchar as author_avatar,
    'activitypods' as source,
    NULL::text as at_uri,
    posts.object_uri::text AS object_uri,
    posts.reply_parent_uri::text AS reply_parent_uri,
    posts.reply_root_uri::text AS reply_root_uri
  FROM posts
  INNER JOIN users ON posts.author_id = users.id
  WHERE posts.is_public = true

  UNION ALL

  SELECT
    at_posts.id,
    at_posts.content,
    COALESCE(
      ARRAY(
        SELECT DISTINCT '#' || lower(trim(feature->>'tag'))
        FROM jsonb_array_elements(COALESCE(at_posts.facets, '[]'::jsonb)) facet,
             jsonb_array_elements(COALESCE(facet->'features', '[]'::jsonb)) feature
        WHERE feature ? 'tag' AND length(trim(feature->>'tag')) > 0
      ),
      ARRAY[]::text[]
    ) as hashtags,
    at_posts.post_type,
    at_posts.title,
    at_posts.summary,
    at_posts.canonical_url,
    at_posts.created_at,
    at_posts.is_public,
    NULL::integer as author_id,
    COALESCE(at_identities.handle, at_posts.author_did) as author_name,
    at_posts.author_did as author_web_id,
    '' as author_provider_endpoint,
    at_identities.avatar_url as author_avatar,
    'atproto' as source,
    at_posts.at_uri::text AS at_uri,
    NULL::text as object_uri,
    at_posts.reply_parent_uri::text AS reply_parent_uri,
    at_posts.reply_root_uri::text AS reply_root_uri
  FROM at_posts
  LEFT JOIN at_identities ON at_posts.author_did = at_identities.did
  WHERE at_posts.is_public = true

  UNION ALL

  SELECT
    ap_remote_posts.id,
    ap_remote_posts.content,
    COALESCE(ap_remote_posts.hashtags, ARRAY[]::text[]) as hashtags,
    ap_remote_posts.post_type,
    ap_remote_posts.title,
    ap_remote_posts.summary,
    COALESCE(ap_remote_posts.canonical_url, ap_remote_posts.object_uri) as canonical_url,
    ap_remote_posts.created_at,
    ap_remote_posts.is_public,
    NULL::integer as author_id,
    ap_remote_posts.author_name as author_name,
    ap_remote_posts.author_web_id as author_web_id,
    COALESCE(ap_remote_posts.author_domain, '') as author_provider_endpoint,
    ap_actor_cache.avatar_url as author_avatar,
    'activitypods' as source,
    NULL::text as at_uri,
    ap_remote_posts.object_uri::text AS object_uri,
    ap_remote_posts.reply_parent_uri::text AS reply_parent_uri,
    ap_remote_posts.reply_root_uri::text AS reply_root_uri
  FROM ap_remote_posts
  LEFT JOIN ap_actor_cache ON ap_remote_posts.author_web_id = ap_actor_cache.actor_uri
  WHERE ap_remote_posts.is_public = true
`

/**
 * A unified view combining ActivityPods posts and AT Protocol posts for the
 * memory UI's home feed.  Both sources are normalised to the same shape.
 */
export const unifiedFeedView = pgView('unified_feed_view', {
  id: serial().primaryKey(),
  content: text('content').notNull(),
  hashtags: text('hashtags').array().notNull(),
  postType: varchar('post_type', { length: 16 }).notNull(),
  title: text('title'),
  summary: text('summary'),
  canonicalUrl: varchar('canonical_url', { length: 3072 }),
  createdAt: timestamp('created_at', { withTimezone: true }),
  isPublic: boolean('is_public').notNull(),
  authorId: integer('author_id'),
  authorName: text('author_name').notNull(),
  authorWebId: text('author_web_id').notNull(),
  authorProviderEndpoint: text('author_provider_endpoint').notNull(),
  authorAvatar: varchar('author_avatar', { length: 3072 }),
  /** 'activitypods' | 'atproto' */
  source: varchar('source', { length: 32 }).notNull(),
  /** AT URI for ATProto posts, null for ActivityPods posts. */
  atUri: varchar('at_uri', { length: 3072 }),
  /** ActivityPub object URI for ActivityPods posts, null for ATProto posts. */
  objectUri: text('object_uri'),
  replyParentUri: varchar('reply_parent_uri', { length: 3072 }),
  replyRootUri: varchar('reply_root_uri', { length: 3072 }),
}).as(unifiedFeedSql)

/**
 * Feed-candidate enriched view combining unified feed rows with thread graph
 * metadata and aggregate counters.
 */
export const unifiedFeedCandidatesView = pgView('unified_feed_candidates_view', {
  id: serial().primaryKey(),
  content: text('content').notNull(),
  hashtags: text('hashtags').array().notNull(),
  postType: varchar('post_type', { length: 16 }).notNull(),
  title: text('title'),
  summary: text('summary'),
  canonicalUrl: varchar('canonical_url', { length: 3072 }),
  createdAt: timestamp('created_at', { withTimezone: true }),
  isPublic: boolean('is_public').notNull(),
  authorId: integer('author_id'),
  authorName: text('author_name').notNull(),
  authorWebId: text('author_web_id').notNull(),
  authorProviderEndpoint: text('author_provider_endpoint').notNull(),
  authorAvatar: varchar('author_avatar', { length: 3072 }),
  source: varchar('source', { length: 32 }).notNull(),
  atUri: varchar('at_uri', { length: 3072 }),
  objectUri: text('object_uri'),
  replyParentUri: varchar('reply_parent_uri', { length: 3072 }),
  replyRootUri: varchar('reply_root_uri', { length: 3072 }),
  candidateUri: varchar('candidate_uri', { length: 3072 }),
  threadParentAuthorId: varchar('thread_parent_author_id', { length: 2048 }),
  threadRootAuthorId: varchar('thread_root_author_id', { length: 2048 }),
  threadReplyCount: integer('thread_reply_count'),
  threadParticipantCount: integer('thread_participant_count'),
  threadLastActivityAt: timestamp('thread_last_activity_at', { withTimezone: true }),
}).as(sql`
  SELECT
    ufv.*,
    COALESCE(ufv.at_uri, ufv.object_uri) AS candidate_uri,
    te.parent_author_id AS thread_parent_author_id,
    te.root_author_id AS thread_root_author_id,
    ts.reply_count AS thread_reply_count,
    ts.participant_count AS thread_participant_count,
    ts.last_activity_at AS thread_last_activity_at
  FROM (${unifiedFeedSql}) ufv
  LEFT JOIN thread_edges te ON te.item_uri = COALESCE(ufv.at_uri, ufv.object_uri)
  LEFT JOIN thread_stats ts ON ts.root_uri = COALESCE(te.root_uri, COALESCE(ufv.at_uri, ufv.object_uri))
`)

// Durable work for public ActivityPub references, separate from visible posts.
export const apObjectResolution = table('ap_object_resolution', {
  jobKey: varchar('job_key', { length: 64 }).primaryKey(),
  objectUri: varchar('object_uri', { length: 3072 }).notNull(),
  activity: jsonb('activity').$type<Record<string, unknown>>().notNull(),
  sourceRelay: varchar('source_relay', { length: 512 }),
  attempts: integer('attempts').notNull().default(0),
  dueAt: timestamp('due_at', { withTimezone: true }).notNull().defaultNow(),
  lease: varchar('lease', { length: 36 }),
}, row => [index('ap_object_resolution_due').on(row.dueAt)])

/**
 * Who a Memory account blocks, so that a blocked person who uses Memory too doesn't see the blocker either. The Pod
 * keeps the block itself; the blocked account is stored only as a keyed hash (services/blockMarks.ts).
 */
export const blockMarks = table('block_marks', {
  ownerWebId: varchar('owner_web_id', { length: 2048 }).notNull(),
  ownerDid: varchar('owner_did', { length: 2048 }),
  subjectHash: varchar('subject_hash', { length: 64 }).notNull(),
}, row => [
  primaryKey({ columns: [row.ownerWebId, row.subjectHash] }),
  index('block_marks_subject').on(row.subjectHash),
])

/**
 * Blocks other servers and Pods sent to the person who is blocked (services/receivedBlocks.ts). The blocked account is
 * the same keyed hash as in block_marks; an undone one is kept, so that a late copy of the Block doesn't bring it back.
 */
export const receivedBlocks = table('received_blocks', {
  subjectHash: varchar('subject_hash', { length: 64 }).notNull(),
  activityHash: varchar('activity_hash', { length: 64 }).notNull(),
  blocker: varchar('blocker', { length: 2048 }).notNull(),
  undone: boolean('undone').notNull().default(false),
}, row => [primaryKey({ columns: [row.subjectHash, row.activityHash] })])

/** Posts that are one and the same on both networks, as the author's own server says (services/bridgedCopies.ts). */
export const postPairs = table('post_pairs', {
  secondUri: varchar('second_uri', { length: 2048 }).primaryKey(),
  firstUri: varchar('first_uri', { length: 2048 }).notNull(),
}, row => [
  index('post_pairs_first_uri_idx').using('hash', row.firstUri),
])

/**
 * A post that someone brought along when they moved here (`copyUri`), and the one it was made from on their old server, as
 * our Pod confirmed. Two posts of one person, each with its own answers, shown as one conversation (services/threadTree.ts).
 */
export const movedPosts = table('moved_posts', {
  copyUri: varchar('copy_uri', { length: 2048 }).primaryKey(),
  originalUri: varchar('original_uri', { length: 2048 }).notNull(),
}, row => [
  index('moved_posts_original_uri_idx').using('hash', row.originalUri),
])

/** Publicly shared pages and the accounts confirmed to have made them (services/authorArticles.ts), a row per account id. */
export const creditedPages = table('credited_pages', {
  /** SHA-256 of the two addresses, which together are too long for an index. */
  key: varchar('key', { length: 64 }).primaryKey(),
  authorId: varchar('author_id', { length: 2048 }).notNull(),
  url: varchar('url', { length: 2048 }).notNull(),
  title: text('title').notNull(),
  description: text('description'),
  seenAt: timestamp('seen_at', { withTimezone: true }).notNull().defaultNow(),
}, row => [
  index('credited_pages_author_id_idx').using('hash', row.authorId),
])

/** Websites and the accounts Wikidata gives for them (services/siteAccounts.ts), replaced as a whole about once a week. */
export const siteAccounts = table('site_accounts', {
  /** The Wikidata item, such as Q9684. */
  item: varchar('item', { length: 16 }).notNull(),
  host: varchar('host', { length: 253 }).notNull(),
  /** What the item is (P31), as Wikidata items. */
  kinds: text('kinds').array().notNull(),
  /** Bluesky handles or DIDs. */
  bluesky: text('bluesky').array().notNull(),
  /** Fediverse handles, as user@host. */
  mastodon: text('mastodon').array().notNull(),
  readAt: timestamp('read_at', { withTimezone: true }).notNull().defaultNow(),
}, row => [
  primaryKey({ columns: [row.host, row.item] }),
])

/** Public lists of people, to find one by its words (services/publicLists.ts): no network searches them itself. */
export const publicLists = table('public_lists', {
  /** Its at:// address, or for one made in Paper its address on its maker's Pod. */
  uri: text('uri').primaryKey(),
  /** The maker's DID or actor URI. */
  creator: text('creator').notNull(),
  name: text('name').notNull(),
  description: text('description'),
  avatar: text('avatar'),
  members: integer('members').notNull(),
  /** For one made in Paper: its copy on ATProto, which is then not listed beside it. */
  copy: text('copy'),
  readAt: timestamp('read_at', { withTimezone: true }).notNull().defaultNow(),
}, row => [
  index('public_lists_creator_idx').on(row.creator),
  index('public_lists_copy_idx').on(row.copy).where(sql`${row.copy} IS NOT NULL`),
  index('public_lists_words_idx').using('gin', postWords(row.description, row.name)),
])

/** How far the reading of everyone's public lists has come: one row. */
export const publicListsRead = table('public_lists_read', {
  id: integer('id').primaryKey(),
  /** Where the relay's list of accounts goes on; null at its start. */
  cursor: text('cursor'),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  /** When the last account was reached; null while on the way. */
  endedAt: timestamp('ended_at', { withTimezone: true }),
  /** The server that reads now has it until then. */
  leasedUntil: timestamp('leased_until', { withTimezone: true }).notNull().defaultNow(),
})

/** What Wikidata calls a name, asked once for a while (services/entities.ts). Names of nothing well known have no items. */
export const entityNames = table('entity_names', {
  name: varchar('name', { length: 128 }).primaryKey(),
  items: jsonb('items').$type<{ item: string, links: number, main?: true }[]>().notNull(),
  readAt: timestamp('read_at', { withTimezone: true }).notNull().defaultNow(),
})

/**
 * How to tell that a post which says a word means this item, for the feeds people make (services/wordMeanings.ts):
 * names that go with it, such as those of a character's friends, and names that go with other things called so.
 */
export const wordMeanings = table('word_meanings', {
  word: varchar('word', { length: 128 }).notNull(),
  /** The Wikidata item, such as Q42. */
  item: varchar('item', { length: 16 }).notNull(),
  withIt: text('with_it').array().notNull(),
  withOthers: text('with_others').array().notNull(),
  /** From a story with others in it: a post that means it nearly always names one of them. */
  needed: boolean('needed').notNull(),
  /** A name that is written with a capital, while the same word with a small letter is something else ("Apple", "apple"). */
  capital: boolean('capital').notNull(),
  readAt: timestamp('read_at', { withTimezone: true }).notNull().defaultNow(),
}, row => [
  primaryKey({ columns: [row.word, row.item] }),
])

/** People, places, organisations and other things that headlines name, as Wikidata describes them. */
export const entities = table('entities', {
  /** The Wikidata item, such as Q42. */
  item: varchar('item', { length: 16 }).primaryKey(),
  /** Null for what isn't one thing a headline can be about, such as a kind of thing or a given name. */
  kind: varchar('kind', { length: 16 }),
  country: boolean('country').notNull().default(false),
  /** By language. */
  names: jsonb('names').$type<Record<string, string>>().notNull(),
  descriptions: jsonb('descriptions').$type<Record<string, string>>().notNull(),
  /** Wikipedia articles, by language. */
  articles: jsonb('articles').$type<Record<string, string>>().notNull(),
  /** The first paragraph of those articles, by language, and when they were last asked for. */
  intros: jsonb('intros').$type<Record<string, string>>().notNull().default({}),
  introsReadAt: timestamp('intros_read_at', { withTimezone: true }),
  /** A file name on Wikimedia Commons. */
  picture: varchar('picture', { length: 512 }),
  site: varchar('site', { length: 2048 }),
  bluesky: text('bluesky').array().notNull(),
  mastodon: text('mastodon').array().notNull(),
  /** How many Wikipedias and sister projects have a page about it. */
  links: integer('links').notNull().default(0),
  /** Their pages on LinkedIn, GitHub, ORCID and Google Scholar, without https. */
  profiles: text('profiles').array().notNull().default([]),
  /** Websites and names of the organisations someone works for or founded. */
  tieSites: text('tie_sites').array().notNull().default([]),
  tieNames: text('tie_names').array().notNull().default([]),
  readAt: timestamp('read_at', { withTimezone: true }).notNull().defaultNow(),
})

/** Which of them an account on the social web is, and why Paper thinks so (services/knownAccounts.ts). */
export const entityAccounts = table('entity_accounts', {
  /** The actor URI or the DID; someone on both networks has a row for each. */
  account: varchar('account', { length: 2048 }).primaryKey(),
  /** Null when it was looked for and isn't known to be any. */
  item: varchar('item', { length: 16 }),
  signals: text('signals').array().notNull(),
  readAt: timestamp('read_at', { withTimezone: true }).notNull().defaultNow(),
}, row => [
  index('entity_accounts_item_idx').on(row.item),
])

/** Trending pages and what their headlines name, kept for some days: an entity's page lists its stories from here. */
export const entityPages = table('entity_pages', {
  /** SHA-256 of the address, which can be too long for an index. */
  key: varchar('key', { length: 64 }).primaryKey(),
  url: varchar('url', { length: 4096 }).notNull(),
  title: text('title').notNull(),
  description: text('description'),
  image: text('image'),
  people: integer('people').notNull(),
  items: text('items').array().notNull(),
  seenAt: timestamp('seen_at', { withTimezone: true }).notNull().defaultNow(),
}, row => [
  index('entity_pages_items_idx').using('gin', row.items),
  index('entity_pages_seen_at_idx').on(row.seenAt),
])
