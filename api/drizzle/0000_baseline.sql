CREATE TABLE "bookmarks" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"at_uri" varchar(3072),
	"object_uri" text,
	"source" varchar(32) NOT NULL,
	"bookmarked_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "conversation_members" (
	"conversation_id" integer NOT NULL,
	"user_id" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "conversations" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"type" text NOT NULL,
	"name" text,
	"created_at" timestamp with time zone DEFAULT now(),
	"updated_at" timestamp with time zone DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE "media_attachments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" integer NOT NULL,
	"post_id" integer,
	"story_uri" text,
	"story_expires_at" timestamp with time zone,
	"state" text DEFAULT 'uploading' NOT NULL,
	"kind" text NOT NULL,
	"source_url" text,
	"source_media_type" varchar(120) NOT NULL,
	"source_size" integer NOT NULL,
	"original_filename" text,
	"alt_text" text,
	"focus_x" integer,
	"focus_y" integer,
	"blurhash" varchar(128),
	"width" integer,
	"height" integer,
	"duration_ms" integer,
	"preview_url" text,
	"thumbnail_url" text,
	"canonical_url" text,
	"gateway_url" text,
	"filebase_cid" varchar(256),
	"digest_multibase" varchar(256),
	"error_code" varchar(64),
	"error_message" text,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "media_attachments_state_check" CHECK ("media_attachments"."state" IN ('uploading', 'uploaded', 'processing', 'ready', 'failed', 'expired', 'deleted')),
	CONSTRAINT "media_attachments_kind_check" CHECK ("media_attachments"."kind" IN ('image', 'gif', 'video', 'audio', 'unknown')),
	CONSTRAINT "media_attachments_size_check" CHECK ("media_attachments"."source_size" > 0),
	CONSTRAINT "media_attachments_focus_x_check" CHECK ("media_attachments"."focus_x" IS NULL OR ("media_attachments"."focus_x" >= -1000000 AND "media_attachments"."focus_x" <= 1000000)),
	CONSTRAINT "media_attachments_focus_y_check" CHECK ("media_attachments"."focus_y" IS NULL OR ("media_attachments"."focus_y" >= -1000000 AND "media_attachments"."focus_y" <= 1000000))
);
--> statement-breakpoint
CREATE TABLE "messages" (
	"id" serial PRIMARY KEY NOT NULL,
	"conversation_id" integer NOT NULL,
	"sender_id" integer NOT NULL,
	"content" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"delivery_hash" varchar(64) NOT NULL,
	"activity_type" text NOT NULL,
	"object_uri" text,
	"actor_uri" text,
	"target_uri" text,
	"payload" jsonb NOT NULL,
	"published_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"is_read" boolean DEFAULT false NOT NULL,
	"read_at" timestamp with time zone,
	CONSTRAINT "notifications_delivery_hash_unique" UNIQUE("delivery_hash")
);
--> statement-breakpoint
CREATE TABLE "posts" (
	"id" serial PRIMARY KEY NOT NULL,
	"content" text NOT NULL,
	"hashtags" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now(),
	"is_public" boolean NOT NULL,
	"author_id" integer NOT NULL,
	"object_uri" text,
	"reply_parent_uri" text,
	"reply_root_uri" text,
	"canonical_url" varchar(3072),
	"post_type" text DEFAULT 'note' NOT NULL,
	"name" text,
	"summary" text,
	"client_post_key" varchar(128),
	"client_post_request_hash" varchar(64),
	"wall_target_user_id" integer
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"web_id" text NOT NULL,
	"email" text NOT NULL,
	"provider_endpoint" text NOT NULL,
	"atproto_did" varchar(2048),
	"atproto_handle" varchar(512),
	"pod_token" text,
	CONSTRAINT "users_web_id_unique" UNIQUE("web_id"),
	CONSTRAINT "users_email_unique" UNIQUE("email")
);
--> statement-breakpoint
CREATE TABLE "viewer_relationship_cache" (
	"id" serial PRIMARY KEY NOT NULL,
	"viewer_user_id" integer NOT NULL,
	"subject_uri" varchar(2048) NOT NULL,
	"subject_protocol" varchar(16) DEFAULT 'activitypods' NOT NULL,
	"is_following" boolean DEFAULT false NOT NULL,
	"is_followed_by" boolean DEFAULT false NOT NULL,
	"is_muted" boolean DEFAULT false NOT NULL,
	"is_blocked" boolean DEFAULT false NOT NULL,
	"is_blocked_by" boolean DEFAULT false NOT NULL,
	"refreshed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ap_actor_cache" (
	"id" serial PRIMARY KEY NOT NULL,
	"actor_uri" varchar(2048) NOT NULL,
	"preferred_username" varchar(512),
	"display_name" varchar(640),
	"avatar_url" varchar(3072),
	"banner_url" varchar(3072),
	"summary" text,
	"domain" varchar(253),
	"followers_count" integer,
	"following_count" integer,
	"posts_count" integer,
	"cached_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ap_actor_cache_actor_uri_unique" UNIQUE("actor_uri")
);
--> statement-breakpoint
CREATE TABLE "ap_object_resolution" (
	"job_key" varchar(64) PRIMARY KEY NOT NULL,
	"object_uri" varchar(3072) NOT NULL,
	"activity" jsonb NOT NULL,
	"source_relay" varchar(512),
	"attempts" integer DEFAULT 0 NOT NULL,
	"due_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease" varchar(36)
);
--> statement-breakpoint
CREATE TABLE "ap_remote_posts" (
	"revised_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"id" serial PRIMARY KEY NOT NULL,
	"object_uri" varchar(3072) NOT NULL,
	"author_web_id" varchar(2048) NOT NULL,
	"author_name" varchar(512) NOT NULL,
	"author_domain" varchar(253),
	"content" text NOT NULL,
	"post_type" varchar(16) DEFAULT 'note' NOT NULL,
	"title" text,
	"summary" text,
	"canonical_url" varchar(3072),
	"is_public" boolean DEFAULT true NOT NULL,
	"reply_parent_uri" varchar(3072),
	"reply_root_uri" varchar(3072),
	"hashtags" text[] DEFAULT ARRAY[]::text[],
	"created_at" timestamp with time zone NOT NULL,
	"ingested_at" timestamp with time zone DEFAULT now(),
	"source_relay" varchar(512),
	"quoted_post_uri" varchar(3072),
	CONSTRAINT "ap_remote_posts_object_uri_unique" UNIQUE("object_uri")
);
--> statement-breakpoint
CREATE TABLE "at_firehose_cursors" (
	"id" serial PRIMARY KEY NOT NULL,
	"source_id" varchar(512) NOT NULL,
	"source_type" varchar(16) DEFAULT 'relay' NOT NULL,
	"committed_seq" integer,
	"hot_seq" integer,
	"is_connected" boolean DEFAULT false NOT NULL,
	"last_event_at" timestamp with time zone,
	"last_commit_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now(),
	CONSTRAINT "at_firehose_cursors_source_id_unique" UNIQUE("source_id")
);
--> statement-breakpoint
CREATE TABLE "at_identities" (
	"id" serial PRIMARY KEY NOT NULL,
	"did" varchar(2048) NOT NULL,
	"handle" varchar(512),
	"display_name" varchar(640),
	"avatar_url" varchar(3072),
	"banner_url" varchar(3072),
	"followers_count" integer,
	"follows_count" integer,
	"posts_count" integer,
	"did_document" jsonb,
	"is_active" boolean DEFAULT true NOT NULL,
	"resolved_at" timestamp with time zone DEFAULT now(),
	"updated_at" timestamp with time zone DEFAULT now(),
	"local_user_id" integer,
	CONSTRAINT "at_identities_did_unique" UNIQUE("did")
);
--> statement-breakpoint
CREATE TABLE "at_posts" (
	"id" serial PRIMARY KEY NOT NULL,
	"author_did" varchar(2048) NOT NULL,
	"rkey" varchar(512) NOT NULL,
	"at_uri" varchar(3072) NOT NULL,
	"cid" varchar(512),
	"content" text NOT NULL,
	"post_type" varchar(16) DEFAULT 'note' NOT NULL,
	"title" text,
	"summary" text,
	"canonical_url" varchar(3072),
	"is_public" boolean DEFAULT true NOT NULL,
	"facets" jsonb,
	"embeds" jsonb,
	"reply_parent_uri" varchar(3072),
	"reply_root_uri" varchar(3072),
	"created_at" timestamp with time zone,
	"ingested_at" timestamp with time zone DEFAULT now(),
	"source_relay" varchar(512),
	"firehose_seq" integer,
	"hashtags" text[] DEFAULT ARRAY[]::text[],
	CONSTRAINT "at_posts_at_uri_unique" UNIQUE("at_uri")
);
--> statement-breakpoint
CREATE TABLE "at_records" (
	"id" serial PRIMARY KEY NOT NULL,
	"author_did" varchar(2048) NOT NULL,
	"collection" varchar(512) NOT NULL,
	"rkey" varchar(512) NOT NULL,
	"at_uri" varchar(3072) NOT NULL,
	"cid" varchar(512),
	"operation" varchar(16) DEFAULT 'create' NOT NULL,
	"record" jsonb,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone,
	"ingested_at" timestamp with time zone DEFAULT now(),
	"source_relay" varchar(512),
	"firehose_seq" integer,
	CONSTRAINT "at_records_at_uri_unique" UNIQUE("at_uri")
);
--> statement-breakpoint
CREATE TABLE "thread_edges" (
	"id" serial PRIMARY KEY NOT NULL,
	"item_source" varchar(32) NOT NULL,
	"item_local_post_id" integer,
	"item_at_post_id" integer,
	"item_uri" varchar(3072) NOT NULL,
	"reply_author_id" varchar(2048) NOT NULL,
	"parent_uri" varchar(3072),
	"parent_author_id" varchar(2048),
	"root_uri" varchar(3072),
	"root_author_id" varchar(2048),
	"created_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "thread_edges_item_uri_unique" UNIQUE("item_uri")
);
--> statement-breakpoint
CREATE TABLE "thread_participants" (
	"root_uri" varchar(3072) NOT NULL,
	"participant_actor_id" varchar(2048) NOT NULL,
	"reply_count" integer DEFAULT 0 NOT NULL,
	"first_reply_at" timestamp with time zone,
	"last_reply_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "thread_stats" (
	"root_uri" varchar(3072) PRIMARY KEY NOT NULL,
	"reply_count" integer DEFAULT 0 NOT NULL,
	"participant_count" integer DEFAULT 0 NOT NULL,
	"last_activity_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chat_convos" (
	"id" varchar(40) PRIMARY KEY NOT NULL,
	"convo_type" varchar(16) DEFAULT 'direct' NOT NULL,
	"name" varchar(512),
	"rev" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chat_members" (
	"convo_id" varchar(40) NOT NULL,
	"user_did" varchar(2048) NOT NULL,
	"role" varchar(16) DEFAULT 'member' NOT NULL,
	"joined_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_read_rev" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "chat_members_convo_id_user_did_pk" PRIMARY KEY("convo_id","user_did")
);
--> statement-breakpoint
CREATE TABLE "chat_messages" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"object_uri" text,
	"convo_id" varchar(40) NOT NULL,
	"sender_did" varchar(2048) NOT NULL,
	"text" text NOT NULL,
	"mentions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"hashtags" text[] DEFAULT ARRAY[]::text[] NOT NULL,
	"attachments" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"in_reply_to_message_id" varchar(36),
	"quote_message_id" varchar(36),
	"sent_at" timestamp with time zone DEFAULT now() NOT NULL,
	"rev" integer DEFAULT 0 NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "bookmarks" ADD CONSTRAINT "bookmarks_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_members" ADD CONSTRAINT "conversation_members_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_members" ADD CONSTRAINT "conversation_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_attachments" ADD CONSTRAINT "media_attachments_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_attachments" ADD CONSTRAINT "media_attachments_post_id_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."posts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_sender_id_users_id_fk" FOREIGN KEY ("sender_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "posts" ADD CONSTRAINT "posts_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "posts" ADD CONSTRAINT "posts_wall_target_user_id_users_id_fk" FOREIGN KEY ("wall_target_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "viewer_relationship_cache" ADD CONSTRAINT "viewer_relationship_cache_viewer_user_id_users_id_fk" FOREIGN KEY ("viewer_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "at_identities" ADD CONSTRAINT "at_identities_local_user_id_users_id_fk" FOREIGN KEY ("local_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bookmarks_user_at_uri_idx" ON "bookmarks" USING btree ("user_id","at_uri");--> statement-breakpoint
CREATE INDEX "bookmarks_user_object_uri_idx" ON "bookmarks" USING btree ("user_id","object_uri");--> statement-breakpoint
CREATE UNIQUE INDEX "bookmarks_user_at_uri_unique_idx" ON "bookmarks" USING btree ("user_id","at_uri") WHERE "bookmarks"."at_uri" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "bookmarks_user_object_uri_unique_idx" ON "bookmarks" USING btree ("user_id","object_uri") WHERE "bookmarks"."object_uri" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "media_attachments_user_state_idx" ON "media_attachments" USING btree ("user_id","state");--> statement-breakpoint
CREATE INDEX "media_attachments_user_post_idx" ON "media_attachments" USING btree ("user_id","post_id");--> statement-breakpoint
CREATE INDEX "media_attachments_story_uri_idx" ON "media_attachments" USING btree ("story_uri");--> statement-breakpoint
CREATE INDEX "media_attachments_story_expires_at_idx" ON "media_attachments" USING btree ("story_expires_at");--> statement-breakpoint
CREATE INDEX "media_attachments_expires_at_idx" ON "media_attachments" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "posts_author_client_key_unique_idx" ON "posts" USING btree ("author_id","client_post_key") WHERE "posts"."client_post_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "posts_wall_target_user_id_idx" ON "posts" USING btree ("wall_target_user_id");--> statement-breakpoint
CREATE INDEX "viewer_rel_cache_viewer_subject_idx" ON "viewer_relationship_cache" USING btree ("viewer_user_id","subject_uri");--> statement-breakpoint
CREATE INDEX "ap_object_resolution_due" ON "ap_object_resolution" USING btree ("due_at");--> statement-breakpoint
CREATE INDEX "chat_members_did_idx" ON "chat_members" USING btree ("user_did");--> statement-breakpoint
CREATE INDEX "chat_messages_convo_sent_idx" ON "chat_messages" USING btree ("convo_id","sent_at");--> statement-breakpoint
CREATE INDEX "chat_messages_convo_id_idx" ON "chat_messages" USING btree ("convo_id","id");--> statement-breakpoint
CREATE INDEX "chat_messages_in_reply_to_idx" ON "chat_messages" USING btree ("convo_id","in_reply_to_message_id");--> statement-breakpoint
CREATE INDEX "chat_messages_quote_idx" ON "chat_messages" USING btree ("convo_id","quote_message_id");--> statement-breakpoint
CREATE UNIQUE INDEX "chat_messages_object_uri_unique_idx" ON "chat_messages" USING btree ("object_uri") WHERE "chat_messages"."object_uri" IS NOT NULL;--> statement-breakpoint
CREATE VIEW "public"."posts_view" AS (SELECT
    posts.*,
    users.name as author_name,
    users.web_id as author_web_id,
    users.provider_endpoint as author_provider_endpoint
  FROM posts
  INNER JOIN users on posts.author_id = users.id
  WHERE posts.is_public = true);--> statement-breakpoint
CREATE VIEW "public"."unified_feed_candidates_view" AS (
  SELECT
    ufv.*,
    COALESCE(ufv.at_uri, ufv.object_uri) AS candidate_uri,
    te.parent_author_id AS thread_parent_author_id,
    te.root_author_id AS thread_root_author_id,
    ts.reply_count AS thread_reply_count,
    ts.participant_count AS thread_participant_count,
    ts.last_activity_at AS thread_last_activity_at
  FROM (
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
    NULL::varchar as at_uri,
    posts.object_uri,
    posts.reply_parent_uri,
    posts.reply_root_uri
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
    at_posts.at_uri,
    NULL::text as object_uri,
    at_posts.reply_parent_uri,
    at_posts.reply_root_uri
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
    NULL::varchar as at_uri,
    ap_remote_posts.object_uri,
    ap_remote_posts.reply_parent_uri,
    ap_remote_posts.reply_root_uri
  FROM ap_remote_posts
  LEFT JOIN ap_actor_cache ON ap_remote_posts.author_web_id = ap_actor_cache.actor_uri
  WHERE ap_remote_posts.is_public = true
) ufv
  LEFT JOIN thread_edges te ON te.item_uri = COALESCE(ufv.at_uri, ufv.object_uri)
  LEFT JOIN thread_stats ts ON ts.root_uri = COALESCE(te.root_uri, COALESCE(ufv.at_uri, ufv.object_uri))
);--> statement-breakpoint
CREATE VIEW "public"."unified_feed_view" AS (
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
    NULL::varchar as at_uri,
    posts.object_uri,
    posts.reply_parent_uri,
    posts.reply_root_uri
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
    at_posts.at_uri,
    NULL::text as object_uri,
    at_posts.reply_parent_uri,
    at_posts.reply_root_uri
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
    NULL::varchar as at_uri,
    ap_remote_posts.object_uri,
    ap_remote_posts.reply_parent_uri,
    ap_remote_posts.reply_root_uri
  FROM ap_remote_posts
  LEFT JOIN ap_actor_cache ON ap_remote_posts.author_web_id = ap_actor_cache.actor_uri
  WHERE ap_remote_posts.is_public = true
);