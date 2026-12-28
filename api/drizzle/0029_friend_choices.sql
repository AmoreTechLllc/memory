CREATE TABLE "friend_choices" (
	"user_id" integer PRIMARY KEY NOT NULL,
	"top" text[] DEFAULT '{}'::text[] NOT NULL,
	"visibility" varchar(10) DEFAULT 'everyone' NOT NULL,
	CONSTRAINT "friend_choices_top_check" CHECK (cardinality("friend_choices"."top") <= 16),
	CONSTRAINT "friend_choices_visibility_check" CHECK ("friend_choices"."visibility" IN ('everyone', 'friends', 'me'))
);
--> statement-breakpoint
ALTER TABLE "friend_choices" ADD CONSTRAINT "friend_choices_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;