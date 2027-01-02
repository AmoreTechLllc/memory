# Retention of posts from other servers

Memory keeps copies of what other servers send it, and by default never removes them:

- `ap_remote_posts`: fediverse posts, mostly from the relays.
- `at_posts`: Bluesky posts as the feeds show them.
- `at_records`: raw records: Bluesky posts, likes and follows, and boosts from the fediverse. A Bluesky post's words, links
  and media are in `at_posts` only; its record keeps the rest (`services/postRecord.ts`).

A relay announces every post it passes on. That is not kept as a boost: the post is stored, the announcement isn't.
A post its author deletes loses its words and media here at once, on both networks; the empty row goes with the window.

`AtBridgeRetentionService` removes those older than a window, counted from when Memory received them. It is off unless
`AT_BRIDGE_RETENTION_ENABLED=true`. Removing a copy never touches the post on its own server.
Opened again by its address, a removed post is read from there, unless it is gone there too.

## What is always kept

- Posts and records of accounts here, by their WebID or linked DID.
- Posts an account here bookmarked, liked, reposted, replied to or quoted, and the start of a thread they replied in.
- Replies to and quotes of their posts, and the likes and reposts of them.
- Active follow records (`app.bsky.graph.follow`, `canonical.follow`).
- The empty row of a deleted fediverse post, which stops a late copy from bringing it back.

## Followed people

Posts by accounts someone here follows, on either network, stay for a longer window (90 days), and so do the posts they
shared, quoted or answered, so that a Following feed reaches back that far. Fediverse follows come from the Pod provider's
index, through the sidecar (`GET /internal/ap/followed-actors`, which needs `FEDIFY_SIDECAR_URL` and
`MEMORY_DISCOVERY_SIDECAR_TOKEN`). Bluesky follows are read from each account's own repository. Both are read again every
6 hours.

While any of them can't be read, every post stays for the longer window, and the log says which are missing. That is also so
while an account here has its Pod with another provider, whose follows Memory can't list.

## Choosing the windows

Set `AT_BRIDGE_RETENTION_ENABLED=true` and `AT_BRIDGE_RETENTION_DRY_RUN=true`. Nothing is removed. The first run
starts ten minutes after the server. Every run logs what the
configured windows would remove, and a report for each table: its rows and size, how many rows arrived in the last day,
when the oldest came in, how many only the longer window keeps (`followed`), and how many a window of 1, 3, 7, 14 or 30 days would remove.

## Environment variables

- `AT_BRIDGE_RETENTION_ENABLED`: run the service. Default `false`.
- `AT_BRIDGE_RETENTION_DRY_RUN`: count and report, remove nothing. Default `false`.
- `AT_BRIDGE_RETENTION_AP_POSTS_DAYS`: window for `ap_remote_posts`. Default `14`.
- `AT_BRIDGE_RETENTION_AT_POSTS_DAYS`: window for `at_posts`. Default `14`.
- `AT_BRIDGE_RETENTION_AT_RECORDS_DAYS`: window for active `at_records`, other than follows. Default `14`.
- `AT_BRIDGE_RETENTION_FOLLOWED_DAYS`: window for followed people in the three above. Default `90`.
- `AT_BRIDGE_RETENTION_INACTIVE_RECORDS_DAYS`: window for deleted `at_records`. Default `3`.
- `AT_BRIDGE_RETENTION_STORY_RECORDS_HOURS`: window for stories. Default `48`.
- `AT_BRIDGE_RETENTION_INTERVAL_MINUTES`: time between runs. Default `60`.
- `AT_BRIDGE_RETENTION_BATCH_SIZE`: most rows removed by one statement. Default `5000`.
- `AT_BRIDGE_RETENTION_MAX_BATCHES_PER_RUN`: most batches for each kind of row in a run. Default `8`.

## Disk space

Postgres reuses the space of removed rows, so the files stop growing but don't shrink. `VACUUM FULL` gives space back to
the disk, but it locks the table and needs room for a second copy, so use it only in a maintenance window.
