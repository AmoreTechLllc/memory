ALTER TABLE "ap_actor_cache" ADD COLUMN "searchable" boolean;--> statement-breakpoint
ALTER TABLE "ap_remote_posts" ADD COLUMN "search_refused" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "posts_words_idx" ON "posts" USING gin (to_tsvector('simple'::regconfig, left(COALESCE("name", ''::text) || ' '::text || "content", 100000)));--> statement-breakpoint
CREATE INDEX "ap_remote_posts_words_idx" ON "ap_remote_posts" USING gin (to_tsvector('simple'::regconfig, left(COALESCE("title", ''::text) || ' '::text || "content", 100000)));--> statement-breakpoint
CREATE INDEX "at_posts_words_idx" ON "at_posts" USING gin (to_tsvector('simple'::regconfig, left(COALESCE("title", ''::text) || ' '::text || "content", 100000)));