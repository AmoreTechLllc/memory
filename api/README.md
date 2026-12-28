# api

To install dependencies:

```bash
bun install
```

To run:

```bash
bun run index.ts
```

This project was created using `bun init` in bun v1.1.45. [Bun](https://bun.sh) is a fast all-in-one JavaScript runtime.

## Docs for frontend developers

- **Guide:** [docs/FRONTEND.md](docs/FRONTEND.md) covers sign-in, sessions, errors, feeds and media. Update it in the same pull request as any API change it describes.
- **API reference:** any running API serves it at `/docs`, and the OpenAPI file at `/docs/json`.
- **Docs site:** `bun run docs:build` writes both to `docs-site/` as static pages. The `API docs site` workflow publishes them to GitHub Pages on every merge to `master`, once Pages is enabled for the repo (Settings → Pages → Source: GitHub Actions).

## Database migrations

Migrations live in `drizzle/` and start from one baseline, `0000_baseline.sql`.
Older migration files are in `migrations-archive/` for history only.

- **New database:** `DB_URL=... bun run drizzle:migrate`
- **Existing database** (built before the baseline): run these once, in order.
  `drizzle:push` brings the database up to the current schema and asks before
  any destructive change; `db:adopt-baseline` then records the baseline as
  applied. It refuses an empty database or one that is missing a baseline table.

  ```bash
  DB_URL=... bun run drizzle:push
  DB_URL=... bun run db:adopt-baseline
  ```

  After that, use `drizzle:migrate` as for a new database.
- **Changing the schema:** edit `src/db/*.ts`, then `bun run drizzle:generate`
  to add a migration.

## ActivityPods Notification Interop

The API exposes ActivityPods interoperability resources and notification webhook endpoints used by Memory app registration and inbox notification delivery.

### Relevant environment variables

- `API_URL`: public URL of the Memory API (used in app metadata and webhook callback URLs).
- `FRONTEND_URL`: public URL of the Memory frontend (used for authorization callback endpoint metadata).
- `APP_NAME`, `APP_DESCRIPTION`, `APP_LOGO_URL`, `APP_LAUNCH_URL`: how the app introduces itself on the Pod's Apps page, all optional (default name: Memory). `APP_LAUNCH_URL` is the frontend page that starts a sign-in when the app is opened from the Pod (`/auth/launch` in Paper).
- `DURABLE_STREAMS_URL` and `DURABLE_STREAMS_TOKEN`: the [Durable Streams](https://github.com/durable-streams/durable-streams) server in `../streams`, such as `http://durable-streams:4437/v1/stream`, and its token (at least 32 characters). Memory writes a note there for each new public post, and serves the protocol's read side at `GET /v1/streams/new-posts`, so that an open timeline shows a post within seconds. `GET /v1/streams/account` does the same for the signed-in account's own notifications and encrypted chat, which its Pod announces through the federation sidecar. Without them both routes answer 503 and apps go by their own timer.
- `WIKIDATA_CONTACT`: a contact address, which Wikidata asks of its clients. With it, Memory reads the Bluesky and Mastodon accounts of websites from Wikidata about once a week and keeps them in `site_accounts`, to find the accounts of news sites (`src/services/siteAccounts.ts`). It also looks up the names in headlines of trending pages, never what a reader opens, and keeps them in `entity_names` and `entities` for 30 days (`src/services/entities.ts`). Without it, Wikidata is never asked. `WIKIDATA_SPARQL_URL` replaces the query service.
- `JWT_SECRET`: used to sign local Memory JWTs and, by default, webhook callback signatures. Required when `NODE_ENV=production`: the API refuses to start if it is missing, shorter than 32 characters, or a placeholder from this repo. Generate one with `openssl rand -base64 48`.
- `SESSION_TTL_DAYS`: how long a session token from sign-in or sign-up stays valid (default 30). The response's `expiresAt` says when it ends; after that the frontend signs in again. `POST /v1/logout` ends a session at once.
- `CORS_ORIGINS`: comma-separated browser origins allowed to call the API, such as `https://app.example.com`. Unset allows any origin, which suits local development; set it in production.
- `ACTIVITYPODS_WEBHOOK_SECRET` (optional, recommended): dedicated secret for webhook callback signatures.
- `ACTIVITYPODS_ENABLE_REGISTRATION_RESET_FALLBACK` (optional, default `false`): guarded self-healing fallback for persistent app-registration staleness.
- `EXPECTED_FRONTEND_SESSION_MAX_AGE_MS` (optional, default `28800000`): expected frontend trusted-session max age surfaced by notification status.
- `EXPECTED_FRONTEND_POD_REAUTH_DEFER_MS` (optional, default `14400000`): expected frontend reauth-defer window surfaced by notification status.
- `AT_BRIDGE_RETENTION_ENABLED` and related `AT_BRIDGE_RETENTION_*` variables: removes old copies of posts from other servers, or only counts them. Off by default. See `AT_BRIDGE_RETENTION.md`.

### Default-safe behavior

By default (`ACTIVITYPODS_ENABLE_REGISTRATION_RESET_FALLBACK=false`), Memory will:

- reconcile registration with `register-app` / `upgrade-app` when needed,
- clean stale or duplicate webhook channels,
- never remove an existing registration automatically.

### Optional registration reset fallback

When `ACTIVITYPODS_ENABLE_REGISTRATION_RESET_FALLBACK=true`, Memory may remove and re-register app grants, but only if all of these conditions are met:

1. provider status remains `upgradeNeeded` after normal reconciliation,
2. no valid inbox webhook is active,
3. fallback is explicitly enabled.

This guardrail minimizes user-impacting changes while still allowing recovery from stuck provider state.

### Production rollout recommendation

1. Start with fallback disabled.
2. Observe bootstrap responses (`registrationReconciled`, `cleanedChannels`, `usedRegistrationResetFallback`) in logs/telemetry.
3. Enable fallback only for environments where `upgradeNeeded` persists and blocks webhook activation.
4. Keep `ACTIVITYPODS_WEBHOOK_SECRET` distinct from `JWT_SECRET` in production.

### Frontend session policy defaults

Recommended baseline defaults for Memory frontend:

- `VITE_SESSION_MAX_AGE_MS=28800000` (8 hours): maximum trusted browser session age before requiring sign-in.
- `VITE_POD_REAUTH_DEFER_MS=14400000` (4 hours): maximum window to defer pod re-authorization prompts while webhook delivery remains healthy.

These values keep re-authentication bounded for security while reducing unnecessary prompt churn during temporary provider staleness.

The notifications status response also includes:

- `expectedFrontendPolicy.sessionMaxAgeMs`
- `expectedFrontendPolicy.podReauthDeferMs`

This allows operators to compare API-side expected policy with frontend runtime logs (`[SessionPolicy] Effective frontend policy`) during rollout validation.
