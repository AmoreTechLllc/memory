# Memory API: frontend handoff

This guide is for frontend developers building on the Memory API. It covers what the API reference can't: the sign-in flow, error handling, and how the two networks behave. Edit it in the same pull request as any API change it describes.

## Start here

The Memory API is the backend the new frontend talks to. It signs users in through their ActivityPods pod provider and serves one social app across ActivityPub (Mastodon and the wider Fediverse) and Bluesky.

| What | Where |
| --- | --- |
| Base path | Every app route starts with `/v1`, for example `POST /v1/signin`. Locally the API runs at `http://localhost:8794`. |
| API reference | The published docs site, built from `master` on every merge. Any running API also serves it at `/docs`, and the raw OpenAPI file at `/docs/json`, for generating a client. |
| Typed client | The API exports `type App` from `api/src/index.ts`, so a TypeScript frontend can use Elysia's Eden client with autocomplete. |
| Request format | JSON bodies with `Content-Type: application/json`, except media uploads (multipart). |
| Auth | A session token from sign-in, sent as `Authorization: Bearer <token>`. |
| Errors | Always `{ "error": { "code", "message", "details?" } }`. |

Treat the API reference as the source of truth for exact fields; this guide covers what `/docs` does not explain: the sign-in flow, error handling, and how the two networks behave.

Unversioned paths (`/signin` without `/v1`) still work but return a `Deprecation` header. Paths for outside software (`/api/v1` for Mastodon apps, `/oauth`, `/xrpc`, webhooks) are not for the frontend and are left out of `/docs`.

## Signing up, signing in and sessions

A session is one token that lasts 30 days. There is no refresh token: when it expires, or any request returns 401, send the user back to sign-in.

1. **Sign up** with `POST /v1/signup` and `{ username, password, email, providerEndpoint }`. This creates the user's pod, so it takes about 6 to 9 seconds: show progress, and don't let the user submit twice.
2. **Sign in** with `POST /v1/signin` and `{ username, password, providerEndpoint }`. `username` can also be the email used at sign-up. It answers in about 0.1 seconds.
3. **Both return the same session:** `{ token, expiresAt, user }`. Store `token` and `expiresAt`. `user` holds `id`, `name`, `email`, `webId` (the user's ActivityPub identity) and `atprotoDid` (their Bluesky identity).
4. **Send the token** on every request as `Authorization: Bearer <token>`. Signing in while already signed in simply returns a new session.
5. **Log out** with `POST /v1/logout` and the token. The token stops working at once; the user's other sessions, on other devices, keep working. Then drop the stored token.

```json
POST /v1/signin
{ "username": "dana", "password": "…", "providerEndpoint": "http://localhost:3000" }

200
{ "token": "eyJhbGciOi…", "expiresAt": "2027-01-15T10:26:47.000Z",
  "user": { "id": 1, "name": "dana", "webId": "http://localhost:3000/dana", "atprotoDid": "did:plc:6pqsd6ym642s7rs2nw7njlho", … } }
```

**Things to know**

- `providerEndpoint` is the user's pod provider. It must be one the API allows: `/docs` lists the accepted values for each deployment. Anything else is a 422.
- Passwords must be at least 8 characters at sign-up.
- `atprotoDid` can be `null` right after sign-up: the Bluesky identity is created in the background, usually within seconds, sometimes a few minutes. The API links it on the user's next requests, and the next sign-in returns it. Until then, likes, reposts and replies on Bluesky posts stay in the app only.
- The token is a JWT, but treat it as opaque: read the expiry from `expiresAt`, not from inside the token.
- `GET /v1/logout` also works but is deprecated: use `POST`.

## Errors

Every error from an app route has the same body, so one handler covers the whole API: branch on `code`, and show `message`, which is written for users.

```json
{ "error": { "code": "USERNAME_TAKEN", "message": "That username is already taken" } }
```

`details` appears on validation errors, listing each bad field as `{ path, message }`, for example `/password`. Some routes in `/docs` list their error response as a plain string; the actual body is always this shape. Messages follow the `Accept-Language` header (English and Spanish).

| Status | Code | When | What the frontend does |
| --- | --- | --- | --- |
| 400 | `BAD_REQUEST` | Malformed JSON, or a request the route rejects | Fix the request; show `message` |
| 400 | `USERNAME_INVALID`, `USERNAME_TOO_SHORT`, `USERNAME_RESERVED`, `EMAIL_INVALID`, `PASSWORD_TOO_SHORT` | Sign-up: the pod provider refused that value | Show `message` on the matching field |
| 401 | `UNAUTHORIZED` | No token, an expired or logged-out token | Clear the session; go to sign-in |
| 401 | `INVALID_CREDENTIALS` | Sign-in: wrong username or password | Show `message` on the form |
| 404 | `NOT_FOUND` | Unknown route or item | Show not found |
| 409 | `USERNAME_TAKEN`, `EMAIL_TAKEN` | Sign-up: already in use | Show `message` on the matching field |
| 409 | `CONFLICT` | A like or repost that can't be applied, an idempotency key reused with different content, or notifications that need the user to approve an upgrade | Show message; refresh the item |
| 422 | `VALIDATION` | A field missing or out of range | Show each `details` entry on its field |
| 502 | `PROVIDER_UNAVAILABLE` | The pod provider can't be reached, or the user's pod did not confirm a change | Offer a retry |
| 500 | `INTERNAL_ERROR` | A bug or outage | Generic error; never shows internals |

Other codes come from the HTTP status (`FORBIDDEN`, `GONE`, `PAYLOAD_TOO_LARGE`, `SERVICE_UNAVAILABLE` and so on), so a handler that falls back on the status always works.

## Routes by area

The API has 59 frontend paths, grouped below; `/docs` has each one's fields. Every route needs the token except sign-up, sign-in, the two ActivityPods app routes and the public wall pages. A request with a bad body is answered 422 before the token is checked.

| Area | Routes (all under `/v1`) | Notes |
| --- | --- | --- |
| Sessions | `POST /signup`, `POST /signin`, `POST /logout` | See the sign-in section |
| Home feed | `GET /at/feed`, `POST /at/feed/viewed`, `GET /at/thread` | One feed across ActivityPub and Bluesky |
| Custom feeds | `GET /feeds/explore`, `GET /feeds/search`, `GET /feeds/info`, `GET /feeds/posts`, `POST /feeds/feedback`, `GET /feeds/saved`, `POST /feeds/saved` | ATProto feeds. Posts keep the feed's own order. When `arriving` is above 0, ask for the same page again a few seconds later, a few times at most. Items carry `viewerFollowsAuthor: true` when the account follows the author, and like, repost and reply counts that add up Bluesky and the fediverse. Send `personal=1` only when the person chose to let the feed know who reads, and offer "more/less like this" (`POST /feeds/feedback`, with the item's `feedToken`) only then and where the feed has `takesFeedback`. Any post item with `sharedFeedUri` shares a feed: read it with `GET /feeds/info` |
| Feeds someone makes | `GET /feeds/mine`, `POST /feeds/mine`, `PATCH /feeds/mine/:id`, `DELETE /feeds/mine/:id`, `POST /feeds/mine/posts` | Private, kept in the account's Pod: what goes in (`include`) and what stays out (`exclude`), each a list of words or accounts. `POST /feeds/mine/posts` takes the rules themselves, so a feed being made and a saved one ask the same way; `because` names the entry a post is there for, `leftOut` counts what stayed out. While `arriving` is true, ask for the first page again a few seconds later, a few times at most. A page can be empty and still have a `nextCursor` |
| Translation | `GET /translation`, `GET /translation/languages`, `POST /translation`, `DELETE /translation/own` | Through the account's own Pod, with the provider's service. A person's own key stays on their devices and is used through `/tunnel`; one set on the Pod before that stays in use until it is removed. Always show the service's name, and clean translated HTML like the original |
| Posting | `POST /posts`, `GET /posts`, `POST /replies`, `POST /replies/resolve` | `POST /posts` takes an `idempotencyKey`, so a retry never posts twice |
| Edit your own post | `GET /posts/source?uri=`, `POST /posts/edit` | The source gives the text and its styles as they were written; the edit takes them back with `summary` and `sensitive`. Works on both networks; media, audience and what a post answers stay |
| Whom you follow, in a list | `POST /accounts/relationships` | Body is `ids` (actor URIs or DIDs, at most 20); answers `following`, `requested` and `isSelf` for each |
| Likes and reposts | `POST /at/likes`, `POST /at/likes/remove`, `POST /at/reposts`, `POST /at/reposts/remove` | Body is `objectUri` (ActivityPub) or `atUri` (Bluesky) |
| Following | `POST /follows`, `POST /follows/resolve` |  |
| Profile | `GET /profile`, `PUT /profile` | The signed-in user's ActivityPub profile |
| Walls | `GET /wall/{targetWebId}`, `GET /wall/{targetWebId}/posts`, `POST /wall/{targetWebId}`, `DELETE /wall/posts/{postId}` | Reading a wall is public |
| Stories | `GET /stories`, `POST /stories`, `DELETE /stories/{id}`, `GET /stories/past`, `GET /stories/account`, `POST /stories/seen` | One picture (a JPEG of 1080 by 1920, words already drawn on it) or a video of up to 60 seconds, up for 24 hours on both networks. A story's `url` is a full address or a path on this API. `GET /stories` has the people the account is close to (their bell is on, or it interacts with them most), or with `?people=following` all it follows. Anyone's stories are at `GET /stories/account`, for their profile. Posts from people with the bell on are in `GET /activity/stories`. The older `/at/stories` routes can't post |
| Bookmarks | `GET /bookmarks`, `POST /bookmarks`, `DELETE /bookmarks` |  |
| Notifications | `GET /activitypods/notifications`, `GET …/notifications/grouped`, `GET …/notifications/status`, `POST …/notifications/bootstrap`, `POST …/notifications/read-all`, `POST …/notifications/groups/read`, `PATCH …/notifications/{id}/read` | `status` says whether the user must approve the app in their pod first |
| Direct messages | `GET /chat/listConvos`, `GET /chat/getConvo`, `GET /chat/getMessages`, `POST /chat/sendMessage`, `POST /chat/getConvoForMembers`, `POST /chat/createGroup`, `POST /chat/addMember`, `POST /chat/removeMember`, `GET /chat/memberAutocomplete` | Members are Bluesky DIDs |
| Group conversations | `GET /conversations`, `GET /conversations/{id}`, `POST /conversations`, `POST /conversations/{id}/messages` | A second messaging API, separate from /chat: confirm with the backend team which one to build on |
| Media | `POST /media/uploads`, `GET /media/uploads/{id}`, `DELETE /media/uploads/{id}` | See the media section |
| Bluesky extras | `GET /at/status`, `GET /at/identities`, `GET /at/posts`, `GET /at/records`, `POST /at/subscribe`, `POST /at/moderation/author` | Mostly for settings and admin screens |
| Content labels | `GET /at/moderation/labels`, `PATCH /at/moderation/labels`, `GET /at/moderation/labelers` | The account's labelers, Off / Warn / Hide per label, sensitive media and content warnings, kept on the Pod. Labelers the account turned off stay off, Bluesky's and Blacksky's included: with none on, no labeler is asked. Adult content is turned on only on the Pod's own website (`settingsUrl`); a PATCH with `adultContentEnabled` is a 403 `ADULT_CONTENT_WEB_ONLY`. `adultAge` (`over`, `under` or `unknown`) says whether the owner told the Pod they are 18 or over, which adult content needs; the birth date itself never leaves the Pod, and an older Pod leaves the field out. Each labeler in `GET /at/moderation/labelers` has a `profile` (`name`, `handle`, `avatar`, `description`, each may be null) where Bluesky gives one. `GET /at/moderation/labelers/directory` lists the network's labelers, most liked first, with `q` to search names, handles, descriptions and label names, `limit` and `cursor`: `{ items: [{ did, profile, likeCount, labelCount, labels }], total, cursor }`. `GET /at/moderation/labelers/find?handle=` gives the `did` and `profile` of the labeler with a handle, or 404 `HANDLE_NOT_FOUND` or `NOT_A_LABELER` |
| Decisions about the account | `GET /moderation/strikes`, `POST /moderation/strikes/:id/appeal` | Posts of the account's own that Paper's moderators removed and spaces they hid, kept on the Pod. Each can be appealed once, with `text`, until `appealUntil` (null when it can't be) |
| Utilities | `GET /link-preview`, `POST /actor-metadata/verify`, `POST /actor-metadata/verify-link` | Link cards; profile link verification |
| Pod app setup | `GET /activitypods/app`, `GET /activitypods/access-needs/required` | Public; used when the user approves the app in their pod |

## Feeds, posts and cross-network actions

One feed mixes posts from both networks. Each item says where it came from, and that decides which identifier you send back when the user acts on it.

**Reading the home feed** (`GET /v1/at/feed`)

- **Paging:** use `limit` and `offset`; the response is a plain array of items. For infinite scroll, send `cursor=start` instead: the response becomes `{ items, nextCursor, hasMore }`, and each next page passes `nextCursor` back as `cursor` until it is `null`. Cursor pages never repeat or skip a post when new ones arrive; a cursor the API didn't issue gets a 400.
- **Filters:** `source` = `all`, `activitypods` or `atproto`; `mode` = `chronological`, `balanced` or `following`; `hashtag`; `excludeViewed`, with `POST /v1/at/feed/viewed` to mark items seen.
- **Hashtags:** `hashtag` finds posts by the hashtags stored with them, not by searching their text. For a hashtag nothing is stored for yet, posts are fetched from both networks first, and the first page can take up to about 8 seconds; allow for that before showing a timeout.
- **Threads:** `GET /v1/at/thread?rootUri=…` returns `{ root, items, nextCursor, hasMore, replyCount, participantCount }`; pass `nextCursor` back as `cursor`. Replies the author's reply limits don't allow are left out, with what answers them; a limit that can't be read leaves everything in. `replyCountExact: true` says that `replyCount` leaves them out too: show it instead of a larger count the app has from a feed.

**The fields a post card needs**

| Field | Meaning |
| --- | --- |
| `source` | `activitypods` (ActivityPub) or `atproto` (Bluesky) |
| `objectUri` / `atUri` | The post's id on its network: `objectUri` for ActivityPub, `atUri` for Bluesky |
| `authorName`, `authorAvatar`, `authorWebId` | Who wrote it |
| `content`, `createdAt`, `hashtags` | The post itself |
| `postType`, `title`, `summary` | `note` for short posts; `article` for long-form, which also has a title and summary (a note's `summary` is its content warning) |
| `likeCount`, `repostCount`, `quoteCount` | Engagement counts |
| `viewerHasLiked`, `viewerHasReposted` | Whether the signed-in user already did; use them for the button state |
| `replyParentUri`, `replyRootUri` | Set when the post is a reply |
| `hasMedia`, `media` | Whether the post has media, and what to show: `[{ type, url, poster?, alt?, width?, height?, blurhash? }]`, with `type` `image`, `gif`, `video` or `audio`. Bluesky videos (and GIFs kept as videos) are HLS playlists (`.m3u8`). Fediverse posts set `hasMedia` only: their attachments are not stored |
| `language` | The language the author declared, as a BCP 47 tag such as `en` or `pt-BR`; null when they declared none (it is never guessed). Use it as the `lang` of the text |
| `contentSafety` | What the author said: `sensitive`, `contentWarning`, `selfLabels` (either network) |
| `labels`, `authorLabels` | Labels from the viewer's labelers on the post and on its author: `{ src, val, labelerName?, name? }` |
| `moderation` | What to do with the post: `action` `none` / `inform` (badge) / `blur-media` / `cover` (behind a warning) / `hide` (a post opened directly is covered instead), with `reasons` (`kind`, `label`, `labeler`, `severity`, `title`...), `adultLocked` / `noOverride` (the cover can't be opened; adult content is turned on on the Pod's website), `blurMedia` (media stays blurred under an opened cover) and `labelsUnavailable` (some labelers couldn't be read: show a quiet note) |
| `authorModeration` | The same for the author: `blur-media` blurs their avatar and banner, `cover` puts their profile behind a warning |
| `moderationWarning` | Older form of `moderation`, kept for now: when set, blur the post and show its `message` |

**Acting on a post**

- **Like, repost and reply** all take the post's own id: `objectUri` for an ActivityPub post, `atUri` for a Bluesky one. The API delivers the action to the right network.
- **On a Bluesky post**, the action becomes a real Bluesky record in the user's account, once their Bluesky identity exists (`user.atprotoDid` is set). Before that, likes and reposts are kept in the app only, and replies are refused with a message.
- **Bluesky replies** are limited to 300 characters; longer replies get a 400 with a message.
- **Undoing** uses `POST /v1/at/likes/remove` and `POST /v1/at/reposts/remove` with the same body.
- **While you were away:** `GET /v1/at/feed?mode=following&away=<when the reader last looked, ISO-8601>` answers one page of what the people they follow posted since then, a day back at most, taken evenly from across that time, so the hours the reader slept count as much as the last one. At most two posts from one person; no replies, no reposts, none of their own posts, and none they have seen where the Pod keeps that. Empty when they were away less than an hour. There is no second page: `nextCursor` is null. 400 without `mode=following`, and with a hashtag, an author, a pack, clips, `since`, an offset or a later cursor.
- **Who can reply and quote:** `POST /v1/posts` takes `canReply` (`anyone`, `followers`, `following`, `mentioned`, `nobody`) and `canQuote` (`anyone`, `followers`, `nobody`). The people a post mentions may always reply. `canReply` is refused on a reply: whoever started the conversation decides. Bluesky has no choice for followers on quotes, so that is nobody there.
- **Language:** `POST /v1/posts`, `POST /v1/posts/edit` and `PATCH /v1/posts/{id}` take `language`, a BCP 47 tag. It goes out as `contentMap` on the fediverse and `langs` on Bluesky. The account's own language is `GET` and `PUT /v1/profile/language`; the Pod keeps it and uses it for its pages and mails. Error messages follow `Accept-Language` (English, Spanish and French).
- **Content warnings and sensitive media:** `POST /v1/posts` and `PATCH /v1/posts/{id}` take `summary` (a note's content warning) and `sensitive`; both networks see them (ActivityPub `summary` and `sensitive`, Bluesky a `CW:` line and a self-label on media). A note with a content warning is always sensitive; the post's `sensitive` in answers is the flag as published. Removing a warning in an edit keeps the post sensitive unless the edit sends `sensitive: false`.
- **Retrying is safe:** a like sent twice is applied once, and `POST /v1/posts` takes an `idempotencyKey` (send a new one per post, and the same one on retries).

## Media uploads

Upload the file first, then attach it by id when posting.

1. **Upload** with `POST /v1/media/uploads` as `multipart/form-data`, the file in a field named `file`. The file goes into the user's pod.
2. **Read the response:** `{ id, state, url, mediaType, size, media, attachment }`. `media.previewUrl` is the image to show while composing.
3. **Attach** the `id` in `attachmentIds` on `POST /v1/posts`, or as `mediaAttachmentId` on `POST /v1/stories`.
4. **Remove** an upload the user discards with `DELETE /v1/media/uploads/{id}`.

- **Accepted types:** JPEG, PNG, GIF, WebP, AVIF and HEIC images; MP4, MOV and WebM video; MP3, M4A, AAC, Ogg, WebM, WAV, FLAC and AIFF audio. A HEIC photo is stored as JPEG. The API checks the file's actual bytes, so a renamed file is refused (415).
- **Size:** 99 MB for a video or audio and 50 MB for a picture (413 above that). The server can lower both with `MEMORY_MEDIA_UPLOAD_MAX_BYTES`.
- **Video:** at most 4K (8,294,400 pixels a frame, either way up) and 120 frames per second (422 above that).
- **State:** an upload moves through `uploading`, `uploaded`, `processing`, `ready`, or `failed`. Video may still be `processing` after posting; `GET /v1/media/uploads/{id}` returns the current state.
- **Errors:** upload errors still use the standard error body, but their codes come from the status only (`BAD_REQUEST`, `UNSUPPORTED_MEDIA_TYPE`, `BAD_GATEWAY`).

## Running it locally

The API needs two things running beside it: Postgres, and an ActivityPods pod provider at `http://localhost:3000`. The federation repo's `LOCAL-DEVELOPMENT.md` starts the whole stack with one script, `fedify-sidecar/activitypods-integration/scripts/bootstrap-local-dev.sh`.

To run the API on its own, from the memory repo's `api/` folder:

```bash
bun install
cp .env.example .env   # then set the values below
bun run drizzle:migrate
bun run dev            # http://localhost:8794, docs at /docs
```

| Setting | Local value | Notes |
| --- | --- | --- |
| `DB_URL` | `postgres://…/memory` | Postgres connection |
| `JWT_SECRET` | any value | Production needs 32+ random characters, or the API won't start |
| `API_PORT` | `8794` |  |
| `POD_PROVIDER_BASE_URL` | `http://localhost:3000` | Adds this provider to the accepted `providerEndpoint` values |
| `CORS_ORIGINS` | your dev server, such as `http://localhost:5173` | Unset allows any website; set it in production |
| `SESSION_TTL_DAYS` | `30` | Session length |

Create test users through `POST /v1/signup` against the local pod provider; they exist only on your machine.

## Known limits

Plan around these when designing screens:

- **Like counts:** feed like counts leave out likes that arrive from ActivityPub.
- **Older accounts:** accounts whose Bluesky identity was created before [Lawhacknifemi/activitypods-demo-bridge#2](https://github.com/Lawhacknifemi/activitypods-demo-bridge/pull/2) merged won't have it linked until a one-time backfill runs. For them, `user.atprotoDid` stays `null`, and actions on Bluesky posts stay in the app.
- **Account management:** there are no routes for password reset, changing a password, email verification or deleting an account. Ask the backend team before designing those screens.
- **Error codes:** routes other than sign-up and sign-in return codes based on the HTTP status only, such as `BAD_REQUEST` and `CONFLICT`; rely on `message` for the detail.
