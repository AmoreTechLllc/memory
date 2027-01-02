CREATE TABLE "word_meanings" (
	"word" varchar(128) NOT NULL,
	"item" varchar(16) NOT NULL,
	"with_it" text[] NOT NULL,
	"with_others" text[] NOT NULL,
	"needed" boolean NOT NULL,
	"capital" boolean NOT NULL,
	"read_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "word_meanings_word_item_pk" PRIMARY KEY("word","item")
);
