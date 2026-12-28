CREATE TABLE "entity_accounts" (
	"account" varchar(2048) PRIMARY KEY NOT NULL,
	"item" varchar(16),
	"signals" text[] NOT NULL,
	"read_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "entities" ADD COLUMN "links" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "entities" ADD COLUMN "profiles" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "entities" ADD COLUMN "tie_sites" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "entities" ADD COLUMN "tie_names" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
CREATE INDEX "entity_accounts_item_idx" ON "entity_accounts" USING btree ("item");