CREATE TABLE "block_marks" (
	"owner_web_id" varchar(2048) NOT NULL,
	"owner_did" varchar(2048),
	"subject_hash" varchar(64) NOT NULL,
	CONSTRAINT "block_marks_owner_web_id_subject_hash_pk" PRIMARY KEY("owner_web_id","subject_hash")
);
--> statement-breakpoint
CREATE INDEX "block_marks_subject" ON "block_marks" USING btree ("subject_hash");