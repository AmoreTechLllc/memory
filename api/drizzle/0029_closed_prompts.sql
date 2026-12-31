CREATE TABLE "closed_prompts" (
	"user_id" integer NOT NULL,
	"prompt" varchar(40) NOT NULL,
	CONSTRAINT "closed_prompts_user_id_prompt_pk" PRIMARY KEY("user_id","prompt")
);
--> statement-breakpoint
ALTER TABLE "closed_prompts" ADD CONSTRAINT "closed_prompts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;