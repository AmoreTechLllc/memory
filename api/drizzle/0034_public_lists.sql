CREATE TABLE "public_lists" (
	"uri" text PRIMARY KEY NOT NULL,
	"creator" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"avatar" text,
	"members" integer NOT NULL,
	"copy" text,
	"read_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "public_lists_read" (
	"id" integer PRIMARY KEY NOT NULL,
	"cursor" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"leased_until" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "public_lists_creator_idx" ON "public_lists" USING btree ("creator");--> statement-breakpoint
CREATE INDEX "public_lists_copy_idx" ON "public_lists" USING btree ("copy") WHERE "public_lists"."copy" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "public_lists_words_idx" ON "public_lists" USING gin (to_tsvector('simple'::regconfig, left(COALESCE("description", ''::text) || ' '::text || "name", 100000)));