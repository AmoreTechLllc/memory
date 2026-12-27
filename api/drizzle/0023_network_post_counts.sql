ALTER TABLE "posts" ADD COLUMN "origin_outside_like_count" integer;--> statement-breakpoint
ALTER TABLE "posts" ADD COLUMN "origin_outside_repost_count" integer;--> statement-breakpoint
ALTER TABLE "posts" ADD COLUMN "origin_outside_reply_count" integer;--> statement-breakpoint
ALTER TABLE "at_posts" ADD COLUMN "origin_like_count" integer;--> statement-breakpoint
ALTER TABLE "at_posts" ADD COLUMN "origin_repost_count" integer;--> statement-breakpoint
ALTER TABLE "at_posts" ADD COLUMN "origin_reply_count" integer;--> statement-breakpoint
ALTER TABLE "at_posts" ADD COLUMN "origin_quote_count" integer;--> statement-breakpoint
ALTER TABLE "at_posts" ADD COLUMN "origin_counts_at" timestamp with time zone;