ALTER TABLE "posts" ADD COLUMN "sensitive" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "ap_remote_posts" ADD COLUMN "sensitive" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "ap_remote_posts" ADD COLUMN "has_media" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "at_posts" ADD COLUMN "self_labels" text[] DEFAULT ARRAY[]::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "at_posts" ADD COLUMN "content_warning" text;--> statement-breakpoint
ALTER TABLE "at_posts" ADD COLUMN "sensitive" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- Backfill at_posts from the retained raw records (at_records, joined on at_uri), by the rules ingestion uses
-- (contentSafety.ts): a firehose record's self-labels (labels.$type #selfLabels, values[].val), or a canonical
-- intent's content.contentSafety (selfLabels, sensitive, contentWarning). Self-labels: trimmed, lower case, label
-- syntax, first occurrence kept, at most 32. Sensitive: the intent said so, or a sensitive self-label is present.
-- One set-based statement; only rows whose record says something are written.
UPDATE "at_posts" AS p
SET "self_labels" = s.labels,
    "sensitive" = s.sensitive,
    "content_warning" = CASE WHEN k.canonical THEN s.content_warning ELSE p."content_warning" END
FROM "at_records" AS r
CROSS JOIN LATERAL (
  SELECT
    COALESCE(r."record"->>'_ingestContract' = 'CanonicalIntent', false) AS canonical,
    CASE WHEN jsonb_typeof(r."record"->'content'->'contentSafety') = 'object'
      THEN r."record"->'content'->'contentSafety' END AS cs,
    CASE WHEN jsonb_typeof(r."record"->'labels') = 'object'
      AND (r."record"->'labels'->'$type' IS NULL
        OR r."record"->'labels'->'$type' = to_jsonb('com.atproto.label.defs#selfLabels'::text))
      AND jsonb_typeof(r."record"->'labels'->'values') = 'array'
      THEN r."record"->'labels'->'values' END AS label_values
) AS k
CROSS JOIN LATERAL (
  SELECT
    l.labels,
    -- COALESCE: an intent without a sensitive key (only a warning or custom self-labels) is not sensitive, and
    -- at_posts.sensitive is NOT NULL, so this must never be NULL (as contentSafetyFromCanonical reads it).
    COALESCE(k.canonical AND k.cs->'sensitive' = 'true'::jsonb, false)
      OR l.labels && ARRAY['porn', 'sexual', 'nudity', 'graphic-media', 'nsfw', 'suggestive', 'gore']::text[] AS sensitive,
    CASE WHEN jsonb_typeof(k.cs->'contentWarning') = 'string' THEN NULLIF(LEFT(BTRIM(regexp_replace(
      replace(replace(replace(replace(replace(replace(
        regexp_replace(regexp_replace(k.cs->>'contentWarning', '<br\s*/?>', ' ', 'gi'), '<[^>]*>', ' ', 'g'),
        '&nbsp;', ' '), '&lt;', '<'), '&gt;', '>'), '&quot;', '"'), '&#39;', ''''), '&amp;', '&'),
      '\s+', ' ', 'g'), ' '), 2048), '') END AS content_warning
  FROM (
    SELECT COALESCE(array_agg(d.label ORDER BY d.first_ord), ARRAY[]::text[]) AS labels
    FROM (
      SELECT n.label, min(n.ord) AS first_ord
      FROM (
        SELECT lower(regexp_replace(e.val, '^\s+|\s+$', '', 'g')) AS label, e.ord
        FROM (
          SELECT v #>> '{}' AS val, o AS ord
          FROM jsonb_array_elements(CASE WHEN k.canonical AND jsonb_typeof(k.cs->'selfLabels') = 'array'
            THEN k.cs->'selfLabels' ELSE '[]'::jsonb END) WITH ORDINALITY AS t(v, o)
          WHERE jsonb_typeof(v) = 'string'
          UNION ALL
          SELECT v->>'val', o
          FROM jsonb_array_elements(CASE WHEN NOT k.canonical THEN COALESCE(k.label_values, '[]'::jsonb)
            ELSE '[]'::jsonb END) WITH ORDINALITY AS t(v, o)
          WHERE jsonb_typeof(v) = 'object' AND jsonb_typeof(v->'val') = 'string'
        ) AS e
      ) AS n
      WHERE n.label ~ '^[a-z!][a-z0-9-]{0,127}$'
      GROUP BY n.label
      ORDER BY first_ord
      LIMIT 32
    ) AS d
  ) AS l
) AS s
WHERE r."at_uri" = p."at_uri"
  AND (r."record"->'labels' IS NOT NULL OR r."record"->'content'->'contentSafety' IS NOT NULL)
  AND (cardinality(s.labels) > 0 OR s.sensitive OR (k.canonical AND s.content_warning IS NOT NULL));
