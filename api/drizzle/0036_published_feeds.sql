CREATE TABLE "published_feeds" (
	"at_uri" varchar(1024) PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"feed_id" varchar(128) NOT NULL,
	"rules" jsonb NOT NULL,
	"banner" text,
	"pending" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "published_feeds" ADD CONSTRAINT "published_feeds_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "published_feeds_user_feed_idx" ON "published_feeds" USING btree ("user_id","feed_id");