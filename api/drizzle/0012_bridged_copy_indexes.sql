CREATE INDEX "posts_object_uri_idx" ON "posts" USING hash ("object_uri");--> statement-breakpoint
CREATE INDEX "ap_remote_posts_canonical_url_idx" ON "ap_remote_posts" USING hash ("canonical_url");