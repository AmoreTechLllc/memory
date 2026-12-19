CREATE TABLE "onboarding_preferences" (
	"user_id" integer PRIMARY KEY NOT NULL,
	"interests" text[] DEFAULT '{}'::text[] NOT NULL,
	"language" varchar(35) DEFAULT 'en' NOT NULL,
	"regions" text[] DEFAULT '{}'::text[] NOT NULL,
	"notifications" jsonb NOT NULL,
	"content_warnings" varchar(16) DEFAULT 'collapsed' NOT NULL,
	"reach" jsonb NOT NULL,
	"completed_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "onboarding_preferences_content_warnings_check" CHECK ("onboarding_preferences"."content_warnings" IN ('collapsed', 'expanded'))
);
--> statement-breakpoint
CREATE TABLE "onboarding_suggestions" (
	"id" serial PRIMARY KEY NOT NULL,
	"interest" varchar(40) NOT NULL,
	"actor_uri" varchar(2048) NOT NULL,
	"name" varchar(200),
	"handle" varchar(320),
	"avatar_url" varchar(2048),
	"note" varchar(280),
	"added_by" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "onboarding_preferences" ADD CONSTRAINT "onboarding_preferences_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_suggestions" ADD CONSTRAINT "onboarding_suggestions_added_by_users_id_fk" FOREIGN KEY ("added_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "onboarding_suggestions_interest_actor_idx" ON "onboarding_suggestions" USING btree ("interest","actor_uri");