CREATE TABLE "entities" (
	"item" varchar(16) PRIMARY KEY NOT NULL,
	"kind" varchar(16),
	"country" boolean DEFAULT false NOT NULL,
	"names" jsonb NOT NULL,
	"descriptions" jsonb NOT NULL,
	"articles" jsonb NOT NULL,
	"intros" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"intros_read_at" timestamp with time zone,
	"picture" varchar(512),
	"site" varchar(2048),
	"bluesky" text[] NOT NULL,
	"mastodon" text[] NOT NULL,
	"read_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "entity_names" (
	"name" varchar(128) PRIMARY KEY NOT NULL,
	"items" jsonb NOT NULL,
	"read_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "entity_pages" (
	"key" varchar(64) PRIMARY KEY NOT NULL,
	"url" varchar(4096) NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"image" text,
	"people" integer NOT NULL,
	"items" text[] NOT NULL,
	"seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "entity_pages_items_idx" ON "entity_pages" USING gin ("items");--> statement-breakpoint
CREATE INDEX "entity_pages_seen_at_idx" ON "entity_pages" USING btree ("seen_at");