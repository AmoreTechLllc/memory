CREATE TABLE "site_accounts" (
	"item" varchar(16) NOT NULL,
	"host" varchar(253) NOT NULL,
	"kinds" text[] NOT NULL,
	"bluesky" text[] NOT NULL,
	"mastodon" text[] NOT NULL,
	"read_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "site_accounts_host_item_pk" PRIMARY KEY("host","item")
);
