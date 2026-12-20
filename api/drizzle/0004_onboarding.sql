CREATE TABLE "onboarding_preferences" (
	"user_id" integer PRIMARY KEY NOT NULL,
	"interests" text[] DEFAULT '{}'::text[] NOT NULL,
	"followed_interests" text[] DEFAULT '{}'::text[] NOT NULL,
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
ALTER TABLE "onboarding_preferences" ADD CONSTRAINT "onboarding_preferences_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;