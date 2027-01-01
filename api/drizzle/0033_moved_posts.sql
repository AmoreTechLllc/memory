CREATE TABLE "moved_posts" (
	"copy_uri" varchar(2048) PRIMARY KEY NOT NULL,
	"original_uri" varchar(2048) NOT NULL
);
--> statement-breakpoint
CREATE INDEX "moved_posts_original_uri_idx" ON "moved_posts" USING hash ("original_uri");