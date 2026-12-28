CREATE TABLE "received_blocks" (
	"subject_hash" varchar(64) NOT NULL,
	"activity_hash" varchar(64) NOT NULL,
	"blocker" varchar(2048) NOT NULL,
	"undone" boolean DEFAULT false NOT NULL,
	CONSTRAINT "received_blocks_subject_hash_activity_hash_pk" PRIMARY KEY("subject_hash","activity_hash")
);
