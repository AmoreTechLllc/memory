CREATE INDEX "ap_remote_posts_created_at_idx" ON "ap_remote_posts" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "at_posts_created_at_idx" ON "at_posts" USING btree ("created_at");