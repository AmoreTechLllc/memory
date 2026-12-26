CREATE TABLE "credited_pages" (
	"key" varchar(64) PRIMARY KEY NOT NULL,
	"author_id" varchar(2048) NOT NULL,
	"url" varchar(2048) NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "credited_pages_author_id_idx" ON "credited_pages" USING hash ("author_id");