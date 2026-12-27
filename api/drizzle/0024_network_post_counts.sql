ALTER TABLE "posts" ADD COLUMN "origin_outside_like_count" integer;--> statement-breakpoint
ALTER TABLE "posts" ADD COLUMN "origin_outside_repost_count" integer;--> statement-breakpoint
ALTER TABLE "posts" ADD COLUMN "origin_outside_reply_count" integer;--> statement-breakpoint
ALTER TABLE "ap_remote_posts" ADD COLUMN "origin_outside_like_count" integer;--> statement-breakpoint
ALTER TABLE "ap_remote_posts" ADD COLUMN "origin_outside_repost_count" integer;--> statement-breakpoint
ALTER TABLE "ap_remote_posts" ADD COLUMN "origin_outside_reply_count" integer;--> statement-breakpoint
ALTER TABLE "at_posts" ADD COLUMN "origin_like_count" integer;--> statement-breakpoint
ALTER TABLE "at_posts" ADD COLUMN "origin_repost_count" integer;--> statement-breakpoint
ALTER TABLE "at_posts" ADD COLUMN "origin_reply_count" integer;--> statement-breakpoint
ALTER TABLE "at_posts" ADD COLUMN "origin_quote_count" integer;--> statement-breakpoint
ALTER TABLE "at_posts" ADD COLUMN "origin_counts_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "at_records_shared_uri_idx" ON "at_records" USING hash ((record #>> '{object,canonicalObjectId}')) WHERE collection = 'canonical.share';--> statement-breakpoint
CREATE INDEX "at_records_bridgy_original_idx" ON "at_records" USING hash ((record->>'bridgyOriginalUrl')) WHERE record->>'bridgyOriginalUrl' IS NOT NULL;