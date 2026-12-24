-- Hashtags are looked up by the stored list alone now. Posts that came as canonical intents, and wall posts from them,
-- were stored without it: take theirs from the text and, for Bluesky posts, the facets.
UPDATE "at_posts" p SET "hashtags" = f.tags
FROM (
  SELECT t.id, array_agg(DISTINCT t.tag) AS tags FROM (
    SELECT id, '#' || lower(m[1]) AS tag
      FROM "at_posts", regexp_matches("content", '(?:^|[^[:alnum:]_])#([[:alnum:]_]{1,64})(?![[:alnum:]_])', 'g') m
      WHERE cardinality(COALESCE("hashtags", ARRAY[]::text[])) = 0 AND "content" LIKE '%#%'
    UNION ALL
    SELECT p.id, '#' || lower(btrim(feature->>'tag'))
      FROM "at_posts" p,
        jsonb_array_elements(CASE WHEN jsonb_typeof(p."facets") = 'array' THEN p."facets" ELSE '[]'::jsonb END) facet,
        jsonb_array_elements(CASE WHEN jsonb_typeof(facet->'features') = 'array' THEN facet->'features' ELSE '[]'::jsonb END) feature
      WHERE cardinality(COALESCE(p."hashtags", ARRAY[]::text[])) = 0 AND btrim(feature->>'tag') ~ '^[[:alnum:]_]{1,64}$'
  ) t GROUP BY t.id
) f
WHERE p.id = f.id;--> statement-breakpoint
UPDATE "posts" p SET "hashtags" = f.tags
FROM (
  SELECT id, array_agg(DISTINCT '#' || lower(m[1])) AS tags
  FROM "posts", regexp_matches("content", '(?:^|[^[:alnum:]_])#([[:alnum:]_]{1,64})(?![[:alnum:]_])', 'g') m
  WHERE cardinality(COALESCE("hashtags", ARRAY[]::text[])) = 0 AND "content" LIKE '%#%'
  GROUP BY id
) f
WHERE p.id = f.id;--> statement-breakpoint
CREATE INDEX "posts_hashtags_idx" ON "posts" USING gin ("hashtags");--> statement-breakpoint
CREATE INDEX "posts_reply_root_uri_idx" ON "posts" USING hash ("reply_root_uri");--> statement-breakpoint
CREATE INDEX "posts_reply_parent_uri_idx" ON "posts" USING hash ("reply_parent_uri");--> statement-breakpoint
CREATE INDEX "ap_remote_posts_hashtags_idx" ON "ap_remote_posts" USING gin ("hashtags");--> statement-breakpoint
CREATE INDEX "ap_remote_posts_reply_root_uri_idx" ON "ap_remote_posts" USING hash ("reply_root_uri");--> statement-breakpoint
CREATE INDEX "ap_remote_posts_reply_parent_uri_idx" ON "ap_remote_posts" USING hash ("reply_parent_uri");--> statement-breakpoint
CREATE INDEX "ap_remote_posts_quoted_post_uri_idx" ON "ap_remote_posts" USING hash ("quoted_post_uri");--> statement-breakpoint
CREATE INDEX "at_posts_hashtags_idx" ON "at_posts" USING gin ("hashtags");--> statement-breakpoint
CREATE INDEX "at_posts_reply_root_uri_idx" ON "at_posts" USING hash ("reply_root_uri");--> statement-breakpoint
CREATE INDEX "at_posts_reply_parent_uri_idx" ON "at_posts" USING hash ("reply_parent_uri");--> statement-breakpoint
CREATE INDEX "at_posts_quoted_uri_idx" ON "at_posts" USING hash ((COALESCE(embeds #>> '{record,uri}', embeds #>> '{record,record,uri}', embeds #>> '{embed,record,uri}', embeds #>> '{embed,record,record,uri}')));--> statement-breakpoint
CREATE INDEX "at_records_subject_uri_idx" ON "at_records" USING hash ((record #>> '{subject,uri}'));--> statement-breakpoint
CREATE INDEX "at_records_collection_created_at_idx" ON "at_records" USING btree ("collection","created_at");--> statement-breakpoint
CREATE INDEX "at_records_author_did_idx" ON "at_records" USING hash ("author_did");