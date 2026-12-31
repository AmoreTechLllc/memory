CREATE TABLE "hidden_reposts" (
	"user_id" integer NOT NULL,
	"account_id" text NOT NULL,
	CONSTRAINT "hidden_reposts_user_id_account_id_pk" PRIMARY KEY("user_id","account_id")
);
--> statement-breakpoint
ALTER TABLE "hidden_reposts" ADD CONSTRAINT "hidden_reposts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;