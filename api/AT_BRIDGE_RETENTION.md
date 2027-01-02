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

## One-shot storage diagnostic (default off)

An operator may request catalog-only storage statistics for the three remote
content relations, separately from retention. The existing retention service
must already be enabled; do not enable retention just for this diagnostic.

- `AT_BRIDGE_STORAGE_STATS_ENABLED=true` (the exact lower-case value; otherwise off).
- `AT_BRIDGE_STORAGE_STATS_EXPECTED_DATABASE`: independently verified exact Memory
  database name, not a URI or credential.
- `AT_BRIDGE_STORAGE_STATS_REQUEST_AT`: explicit UTC ISO timestamp from
  `new Date().toISOString()`. The request is valid for 15 minutes; it is attempted
  only after an existing retention run finishes and only if the current pool
  already has an idle connection and no waiting clients.

The diagnostic runs independently of retention's result, never performs a new
content scan or changes rows, and consumes one attempt per process (including
failure). No independent timer or persistent completion ledger is introduced.
It is **not** a recurring schedule: a restart or additional replica inside the
15-minute window could repeat the request. Coordinate with the single staging
replica, remove the opt-in after capture, and do not prolong a request if it
misses the retention cadence. Do not enable it in production merely to test it.

Read the fixed-prefix `[AtBridgeStorageStats] Diagnostic` aggregate log; unavailable
results only emit a fixed warning, never the database name, credentials, SQL or
error details. These are catalog estimates and configured compression methods,
not a measured bloat ratio or a count of actually compressed values. TOAST bytes
are part of table bytes, and estimates and sizes can move during writes.

### Optional maintenance detail

The same default-off, one-shot storage diagnostic accepts
`AT_BRIDGE_STORAGE_STATS_DETAIL=maintenance` in the existing short request
window. The detail cannot enable the diagnostic by itself. It adds the three
relations' configured and effective vacuum/analyze inputs, trigger estimates,
and up to 16 index OIDs per relation, with the full index count for truncation.
Trigger estimates use catalog tuple estimates and the PG18 unfrozen fraction.
Forced wraparound work and worker scheduling are outside these estimates.
Index counters describe observations since the relevant stats resets and
cannot establish that an index is dispensable.

When the existing role has full statement-statistics visibility and the
extension is usable, the audit emits at most ten normalized identifiers
ranked by cumulative temporary blocks written, then read, for the confirmed
database. It calls the extension with query text disabled and emits neither
SQL text nor user identifiers. Extension absence, masking, or known access
errors report unavailable. No extension installation or role changes are
part of the diagnostic.

Compare two independently authorized snapshots using the same database OID,
server start, database and statement reset timestamps, relation/index OIDs,
and matching non-null statement epoch fingerprints. The fingerprint covers
the sorted multiset of contributing entry epochs, including duplicates, and
contains no role identifiers. Matching earliest/latest times and entry counts
alone can miss a reset. Compare the extension's eviction counter as well.
Treat unknown epochs, eviction, resets,
missing top-list entries or decreasing counters as inconclusive. The top list
can change between snapshots and per-object resets may lack an epoch. A
cumulative top list cannot attribute a historical spill spike or explain a
statement's plan.
