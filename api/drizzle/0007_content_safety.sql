ALTER TABLE "posts" ADD COLUMN "sensitive" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "ap_remote_posts" ADD COLUMN "sensitive" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "ap_remote_posts" ADD COLUMN "has_media" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "at_posts" ADD COLUMN "self_labels" text[] DEFAULT ARRAY[]::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "at_posts" ADD COLUMN "content_warning" text;--> statement-breakpoint
ALTER TABLE "at_posts" ADD COLUMN "sensitive" boolean DEFAULT false NOT NULL;