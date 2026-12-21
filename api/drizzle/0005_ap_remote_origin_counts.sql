ALTER TABLE "ap_remote_posts" ADD COLUMN "origin_like_count" integer;--> statement-breakpoint
ALTER TABLE "ap_remote_posts" ADD COLUMN "origin_repost_count" integer;--> statement-breakpoint
ALTER TABLE "ap_remote_posts" ADD COLUMN "origin_reply_count" integer;--> statement-breakpoint
ALTER TABLE "ap_remote_posts" ADD COLUMN "origin_counts_at" timestamp with time zone;