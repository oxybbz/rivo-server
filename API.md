# Rivo API

Base URL: local `http://localhost:3000`, deployed e.g.
`https://<your-service>.onrender.com`. All paths below are relative to it.

- Requests/responses are JSON. Send `Content-Type: application/json`.
- **Auth:** every endpoint except register/login/Google/forgot-password/
  reset-password/health and the `/admin` page needs
  `Authorization: Bearer <token>` where `<token>` is the JWT returned by
  register/login/Google (expires in 7 days by default). Tokens carry a
  `tv` (token version) claim: banning a user or changing/resetting their
  password bumps the version and revokes all earlier tokens
  (`401 TOKEN_REVOKED`, or `401 ACCOUNT_BANNED` while banned). Tokens
  issued before `tv` existed count as version 0 and keep working until
  the first bump. Socket.io connections enforce the same checks.
- **Errors:** `{ "error": "human message", "code": "MACHINE_CODE" }` with
  HTTP 400 validation, 401 auth, 403 forbidden (not admin / banned login),
  404 not found, 409 conflict, 413 body too large, 429 rate limited,
  503 Google not configured, 500 server.
- **Pagination:** list endpoints accept `?limit=` (1–50, default 20) and
  `?offset=` (default 0) where noted.

### Object shapes

```jsonc
// user (email only included for yourself)
{ "id": 1, "name": "Alice A", "username": "alice", "bio": "",
  "avatarUrl": null, "coverUrl": null, "createdAt": "2026-12-21T...",
  "email": "alice@example.com", "isAdmin": false,  // isAdmin only on your own object
  // on profile/search/follow lists also:
  "postsCount": 3, "followersCount": 10, "followingCount": 5, "isFollowing": true }

// post
{ "id": 1, "caption": "First Rivo post!", "imageUrl": "https://.../photo.jpg",
  "mediaType": "image",           // or "reel"
  "videoUrl": null,               // set for reels; uploaded reels use
                                  // "/api/media/<id>?t=<token>" (relative)
  "mediaId": null,                // set for uploaded-video reels
  "viewsCount": 0,
  "createdAt": "...", "likesCount": 1, "commentsCount": 2, "likedByMe": false,
  "author": { "id": 2, "name": "Bob B", "username": "bob", "avatarUrl": null } }

// message
{ "id": 1, "senderId": 1, "recipientId": 2, "text": "Hello!",
  "isRead": false, "createdAt": "..." }   // realtime/REST-send also adds "sender": {user}

// group (list entries also add "lastMessage" and "unreadCount")
{ "id": 1, "name": "Study Group", "createdBy": 1, "memberCount": 3,
  "members": [{user}, ...], "createdAt": "..." }

// group message
{ "id": 1, "groupId": 1, "senderId": 2, "text": "Hello group!",
  "createdAt": "...", "sender": {user} }
```

---

## Health

### `GET /health` — no auth
`200 { "ok": true, "service": "rivo-server", "db": "postgres" | "pg-mem (in-memory, local only)", "googleLoginConfigured": false, "time": "..." }`

## Auth — email + password (primary)

### `POST /api/auth/register` — no auth, rate limited
Body: `{ "name": "Alice A", "username": "alice", "email": "alice@example.com", "password": "at-least-8-chars" }`
- `username`: 3–30 chars, `a-z 0-9 . _` (stored lowercase), unique.
- `email`: unique. `password`: 8–128 chars, bcrypt-hashed, never returned.
- `201 { "token": "<jwt>", "user": {user with email} }`
- `409 ALREADY_EXISTS` if username or email is taken.

### `POST /api/auth/login` — no auth, rate limited
Body: `{ "email": "alice@example.com", "password": "..." }`
- `200 { "token": "<jwt>", "user": {user with email} }`
- `401 BAD_CREDENTIALS` for wrong email/password (also for Google-only
  accounts, which have no password).
- `403 ACCOUNT_BANNED` if the account is banned (checked only after the
  password matches, so bans are not revealed to password guessers).

## Auth — Google

### `POST /api/auth/google` — no auth, rate limited
Body: `{ "idToken": "<Google ID token from native Android sign-in>" }`

The server verifies the token with `google-auth-library` against
`GOOGLE_CLIENT_ID`. On success it creates-or-links the account (match by
Google account id, else by verified email; new users get an auto-generated
unique username from their email) and returns the same JWT as email login:

- `201 { "token", "user", "isNewUser": true }` — new account created
- `200 { "token", "user", "isNewUser": false }` — existing/linked account
- `401 BAD_GOOGLE_TOKEN` — token invalid or email not verified by Google
- `503 GOOGLE_NOT_CONFIGURED` — server has no `GOOGLE_CLIENT_ID` yet

> Not live until the owner creates a Google Cloud OAuth client ID and the
> Android app adds **native** Google Sign-In (Google blocks OAuth in
> WebViews). Email + password works without any of that. See README.

## Auth — forgot / reset / change password

### `POST /api/auth/forgot-password` — no auth, strict rate limit (5/15 min/IP)
Body: `{ "email": "alice@example.com" }`
- Always `200 { "ok": true }` for any well-formed email — unknown,
  banned, in the 60-second per-account cooldown, or email-send failure
  all look identical (no account enumeration). Only a malformed email
  format is `400 VALIDATION`.
- If the account exists and is not banned, a 6-digit code is emailed
  via Brevo (`BREVO_API_KEY` + `EMAIL_FROM` env; without them no email
  is sent and a warning is logged). The code is stored only as a
  SHA-256 hash, expires in 10 minutes, and a new code replaces the old.

### `POST /api/auth/reset-password` — no auth, rate limited
Body: `{ "email": "...", "code": "123456", "newPassword": "at-least-8-chars" }`
- Password rule matches register: 8–128 chars (`400 VALIDATION`).
- `200 { "ok": true }` — password changed, code deleted, all existing
  tokens revoked (log in with the new password).
- `400 INVALID_CODE` — wrong code, no live code, unknown/banned
  account, or locked after 5 wrong attempts (the correct code is then
  also rejected; request a new code after the cooldown).
- `400 EXPIRED_CODE` — code older than 10 minutes; request a new one.

### `POST /api/auth/change-password` — auth, rate limited
Body: `{ "currentPassword": "...", "newPassword": "at-least-8-chars" }`
- `200 { "ok": true, "token": "<fresh jwt>" }` — use the fresh token;
  every other session is revoked.
- `401 BAD_CREDENTIALS` wrong current password; `400 NO_PASSWORD` for
  Google-only accounts (use forgot-password to set a password).

## Profile

### `GET /api/me` — auth
`200 { "user": {user with email, postsCount, followersCount, followingCount} }`

### `PATCH /api/me` — auth
Body (any subset): `{ "name": "...", "bio": "max 300 chars", "avatarUrl": "https://... or data:image/...;base64,... or null", "coverUrl": "https://... or data:image/...;base64,... or null" }`
`coverUrl` is the profile cover photo; `null` or `""` clears it (same
for `avatarUrl`). `200 { "user": {...} }`

### `GET /api/users/search?q=bob` — auth
Searches username + name (case-insensitive), excludes yourself, max 30.
`200 { "users": [{user with counts + isFollowing}] }` (empty `q` → empty list)

### `GET /api/users/:username` — auth
`200 { "user": {user with counts, isFollowing, isMe} }` · `404` if no such user.

### `POST /api/users/:id/follow` — auth
Follow user `:id` (idempotent). `200 { "following": true }`
Creates a `follow` notification for them (first time only).

### `DELETE /api/users/:id/follow` — auth
`200 { "following": false }`

### `GET /api/users/:id/followers` — auth
### `GET /api/users/:id/following` — auth
`200 { "users": [{user with counts + isFollowing}] }` (newest first, max 100)

### `GET /api/users/:id/posts?limit&offset` — auth
That user's posts/reels, newest first. `200 { "posts": [{post}], "limit", "offset" }`

### `GET /api/users/:id/stories` — auth
That user's active (unexpired) stories, newest first, same story shape
as `GET /api/stories`. No follow required (profile tab).
`200 { "stories": [{story}] }`

### `GET /api/me/liked-posts?limit&offset` — auth
Posts you liked, newest like first. `200 { "posts": [{post}], "limit", "offset" }`

## Posts, feed, reels

### `POST /api/posts` — auth
Image post body:
```json
{ "caption": "max 2200 chars", "imageUrl": "https://.../photo.jpg" }
```
`imageUrl` may also be a small base64 data image
(`data:image/jpeg;base64,...`, image values are size-capped).

Reel body (uploaded video — see Media below):
```json
{ "caption": "...", "mediaType": "reel", "mediaId": 12,
  "imageUrl": "https://.../poster.jpg" }
```
Reel body (externally hosted video, still supported):
```json
{ "caption": "...", "mediaType": "reel",
  "videoUrl": "https://.../reel.mp4", "imageUrl": "https://.../poster.jpg" }
```
A reel needs `mediaId` (your own uploaded media; takes precedence if
both are sent) or an http/https `videoUrl`; `imageUrl` poster is
optional. `400` if `mediaId` does not exist, `403` if it belongs to
another user. Uploaded reels return `videoUrl` as the relative
`/api/media/<id>?t=<token>` — prepend the base URL to play.
`201 { "post": {post} }`

### `GET /api/feed?limit&offset` — auth
Posts + reels from accounts you follow and yourself, newest first.
`200 { "posts": [{post}], "limit", "offset" }`

### `GET /api/reels?limit&offset` — auth
All reels (discovery), newest first. Same response shape as feed.

### `GET /api/posts/:id` — auth
`200 { "post": {post} }` · `404` if missing.

### `POST /api/posts/:id/view` — auth
Count one view (call when a reel starts playing).
`200 { "viewsCount": 42 }` · `404` if missing.

### `POST /api/posts/:id/like` — auth
`200 { "liked": true, "likesCount": 1 }` (idempotent; notifies owner first time)

### `DELETE /api/posts/:id/like` — auth
`200 { "liked": false, "likesCount": 0 }`

### `GET /api/posts/:id/comments` — auth
`200 { "comments": [{ "id", "postId", "text", "createdAt", "author": {user} }] }`
(oldest first, max 200)

### `POST /api/posts/:id/comments` — auth
Body: `{ "text": "1-1000 chars" }` → `201 { "comment": {...} }`
(notifies the post owner)

## Media (reel video upload / playback)

Videos are stored in Postgres (BYTEA). **Decoded cap 12 MB** — compress
on the device before uploading. See README for the storage warning.

### `POST /api/media` — auth
Body:
```json
{ "kind": "video", "mimeType": "video/mp4",
  "dataBase64": "<raw base64, or data:video/mp4;base64,...>" }
```
- `mimeType` must be `video/mp4`, `video/webm`, or `video/quicktime`
  (and match the data-URI type if one is sent).
- `201 { "mediaId": 12, "url": "/api/media/12?t=<access-token>",
  "sizeBytes": 123456, "mimeType": "video/mp4" }`
- `413 TOO_LARGE` if the decoded video is over 12 MB.
- Then create the reel with `POST /api/posts` + `mediaId` (above).

### `GET /api/media/:id?t=<access-token>` — no auth header, token required
Streams the video bytes. The token is in the URL because a video
element cannot send an `Authorization` header; treat the full URL as
the playable address (prepend the base URL). Supports HTTP Range
(`Range: bytes=start-end`, open-ended and suffix ranges too) →
`206` with `Content-Range`/`Accept-Ranges`/`Content-Length`/
`Content-Type`; no Range → `200` full body. `403` wrong/missing
token, `404` unknown id, `416` unsatisfiable range.

## Stories (24-hour)

### `POST /api/stories` — auth
Body: `{ "imageUrl": "https://... or data:image/...;base64,...", "caption": "optional, max 300" }`
`201 { "story": { "id", "imageUrl", "caption", "createdAt", "expiresAt", "author": {user} } }`
`expiresAt` is 24 hours after creation.

### `GET /api/stories` — auth
Active (unexpired) stories from followed accounts + yourself, newest first.
`200 { "stories": [{story}] }`

## Chat

Everyone can message everyone (no follow required).

### `GET /api/conversations` — auth
`200 { "conversations": [{ "partner": {user}, "lastMessage": {message}, "unreadCount": 1 }] }`
Sorted by most recent message.

### `GET /api/messages/unread-count` — auth
`200 { "unreadCount": 3 }` (total across all 1-to-1 conversations
**plus** group chats)

### `GET /api/messages/:userId` — auth
History with that user (latest 100, oldest→newest). **Also marks their
messages to you as read.**
`200 { "partner": {user}, "messages": [{message}] }`

### `POST /api/messages` — auth
Body: `{ "recipientId": 2, "text": "1-2000 chars" }`
`201 { "message": {message with sender} }`
Also delivered in realtime to the recipient (and your other devices) as
Socket.io `message:new`, and creates a `message` notification.

### `POST /api/messages/:userId/read` — auth
Mark all messages from `:userId` as read. `200 { "ok": true }`

## Group chat

Members only: non-members get `403 FORBIDDEN` on every group endpoint
(`404` if the group does not exist). Unread counts are messages after
your last read (opening the history or `POST .../read` marks read),
excluding your own.

### `POST /api/groups` — auth
Body: `{ "name": "1-60 chars", "memberIds": [2, 3] }` — you are added
automatically, duplicates and your own id in the list are ignored, at
least one other member is required, and every id must exist (`400`
otherwise). Max 100 ids per request.
`201 { "group": {group} }`

### `GET /api/groups` — auth
Your groups, most recent activity first.
`200 { "groups": [{group, "lastMessage": {group message} | null, "unreadCount": 1}] }`

### `GET /api/groups/:id` — auth, member only
`200 { "group": {group} }`

### `GET /api/groups/:id/messages` — auth, member only
Latest 100 messages, oldest→newest. **Also marks the group read.**
`200 { "group": { "id", "name", "memberCount", "members": [{user}] },
"messages": [{group message}] }`

### `POST /api/groups/:id/messages` — auth, member only
Body: `{ "text": "1-2000 chars" }` → `201 { "message": {group message} }`
Delivered realtime to every member as Socket.io `group:message:new`
and creates a `group_message` notification for the other members.

### `POST /api/groups/:id/members` — auth, member only
Body: `{ "memberIds": [4] }` — adds existing users (already-members
ignored, unknown ids `400`). `200 { "group": {group} }`

### `DELETE /api/groups/:id/members/me` — auth, member only
Leave the group. If you were the last member, the group is deleted.
`200 { "ok": true, "left": true }`

### `POST /api/groups/:id/read` — auth, member only
Mark the group read. `200 { "ok": true }`

## Notifications

Types: `like`, `comment`, `follow`, `message`, `group_message`,
`announcement`. You never get notified about your own actions (except
announcements, which go to every non-banned user including the admin).
`groupId` is set for `group_message` and `null` otherwise.
`title`/`body`/`text` are set for `announcement` (`text` is
title + newline + body, for clients rendering a single field) and
`null` otherwise.

### `GET /api/notifications` — auth
`200 { "unreadCount": 2, "notifications": [
  { "id", "type": "like", "title": null, "body": null, "text": null,
    "postId": 1, "messageId": null, "groupId": null,
    "isRead": false, "createdAt": "...", "actor": {user} } ] }` (latest 50)

### `POST /api/notifications/read` — auth
Mark all read. `200 { "ok": true }`

## Voice/video calls (WebRTC signaling)

Media is peer-to-peer WebRTC in the app; the server only relays signaling
over Socket.io (events below) and records history. A call only rings a
recipient who is currently connected — there is no push wake-up yet, so a
closed app gets `call:offline` and the attempt is stored as a missed call.

### `GET /api/calls/ice-servers` — auth
ICE servers for the app's `RTCPeerConnection`. Always includes STUN
(public Google STUN unless `STUN_URL` is set); includes TURN only when
`TURN_URL` (plus `TURN_USERNAME`/`TURN_CREDENTIAL`) is set in the server
environment. Without TURN, calls may fail to connect on some mobile
networks — see README "Voice/video calls".

```json
{ "iceServers": [
    { "urls": ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] }
    // , { "urls": ["turn:..."], "username": "...", "credential": "..." }
  ],
  "turnConfigured": false }
```

### `GET /api/calls?limit&offset` — auth
Your call history, newest first. `status` is one of
`ringing | accepted | rejected | ended | missed | busy`
(`missed` = offline, cancelled while ringing, or disconnected while
ringing; `accepted` only while a call is still live).

```json
{ "calls": [
    { "id": 1, "callerId": 1, "calleeId": 2, "kind": "video",
      "status": "ended", "direction": "outgoing",
      "peer": { "id": 2, "name": "Bob B", "username": "bob", "avatarUrl": null },
      "caller": { "id": 1, "name": "Alice A", "username": "alice", "avatarUrl": null },
      "callee": { "id": 2, "name": "Bob B", "username": "bob", "avatarUrl": null },
      "createdAt": "...", "endedAt": "..." } ],
  "limit": 20, "offset": 0 }
```

Note: history `id` is the database row id; the live signaling `callId`
below is a separate server-generated UUID for the active call.

### Call events (Socket.io)

The server generates `callId` on invite. The caller learns it from the
`call:ringing` event and/or the invite ack callback — pass an ack callback
on `call:invite` to get `{ ok: true, callId, toUserId, kind, state }`
(or `{ ok: false, code: "BUSY" | "OFFLINE" | ..., callId }`).
`call:accept`/`reject`/`end`/`signal` also answer acks when provided.
Validation failures emit `call:error { code, error, callId? }` to the
sender only and relay nothing.

| Direction | Event | Payload |
|---|---|---|
| client → server | `call:invite` | `{ toUserId, kind: "voice" \| "video" }` |
| server → callee | `call:incoming` | `{ callId, from: { id, name, username }, fromUserId, kind }` |
| server → caller | `call:ringing` | `{ callId, toUserId, kind, state: "ringing" }` (also the invite ack) |
| server → caller | `call:offline` | `{ callId, toUserId, kind }` — recipient not connected |
| server → caller | `call:busy` | `{ callId, toUserId, kind }` — recipient (or caller) already in a call |
| client → server | `call:accept` | `{ callId }` — callee only, while ringing |
| server → caller | `call:accepted` | `{ callId, kind, from: { id, name, username }, fromUserId, callerId, calleeId }` |
| client → server | `call:reject` | `{ callId }` — callee only, while ringing |
| server → caller | `call:rejected` | same shape as `call:accepted` |
| client → server | `call:end` | `{ callId }` — either participant (cancel while ringing / hang up) |
| server → other party | `call:ended` | same shape as `call:accepted`, plus `reason: "ended" \| "cancelled" \| "disconnect"` |
| client → server | `call:signal` | `{ callId, data }` — SDP offer/answer or ICE candidate, relayed verbatim |
| server → other party | `call:signal` | `{ callId, from: { id, name, username }, fromUserId, data }` |
| server → sender | `call:error` | `{ code, error, callId? }` — e.g. self-call, bad `kind`, not a participant |

Rules: you cannot call yourself; `kind` must be `voice` or `video`; only
the two participants can accept/reject/end/signal a call, and only the
callee can accept/reject (the caller cancels with `call:end`).
`call:signal` is relayed only to the other participant, while ringing or
accepted, so either offer-first or accept-first flows work. If a user's
last socket disconnects mid-call, the other party gets
`call:ended` with `reason: "disconnect"` and the call is cleaned up.
There is no server ring timeout — the app should time out and send
`call:end`.

## Admin

A user is an admin when `users.is_admin` is true **or** their username
matches the `ADMIN_USERNAME` env var (case-insensitive; the bootstrap/
recovery admin, removable only by changing the env var). Every
`/api/admin/*` endpoint needs auth + admin: non-admins get
`403 NOT_ADMIN`. Admin list endpoints accept `?limit=` (1–100,
default 30) and `?offset=`, and return `total`.

**Panel:** `GET /admin` serves a self-contained admin web page (no
external assets): log in with a Rivo admin account, then Dashboard /
Users / Posts / Groups / Announcement tabs. The token is kept in
`sessionStorage`; a non-admin login is rejected by the stats check.

### `GET /api/admin/stats` — admin
`200 { "stats": { "users", "bannedUsers", "admins", "posts", "reels",
"groups", "messages", "groupMessages", "totalMessages",
"activeStories", "mediaFiles", "mediaBytes" (sum of stored video
bytes), "newUsersToday" (UTC day), "newUsers7d" } }`

### `GET /api/admin/users?q=&limit=&offset=` — admin
Search matches name/username/email. Each user: `{ id, name, username,
email, avatarUrl, createdAt, postsCount, followersCount, isAdmin
(effective, incl. env), isEnvAdmin, banned }`, newest first.

### `POST /api/admin/users/:id/ban` — admin
Body `{ "banned": true|false }`. Banning revokes the user's tokens and
drops their sockets; unbanning does not revive old tokens.
`400 CANNOT_BAN_SELF` for banning yourself.

### `POST /api/admin/users/:id/admin` — admin
Body `{ "isAdmin": true|false }`. `400 CANNOT_DEMOTE_SELF`;
`400 ENV_ADMIN` when trying to demote the `ADMIN_USERNAME` user.

### `POST /api/admin/users/:id/reset-password` — admin
Generates a readable temporary password (e.g. `Rivo-K7QX2M`), revokes
the user's tokens, and returns it **once**:
`200 { "ok": true, "tempPassword": "...", "user": { id, username } }`.
It is never stored or logged in plain text.

### `DELETE /api/admin/users/:id` — admin
Deletes the account; posts/media/stories/messages/follows/
notifications/group memberships/groups they created/calls cascade.
`400 CANNOT_DELETE_SELF`.

### `GET /api/admin/posts?q=&type=&limit=&offset=` — admin
`q` matches caption/author name/username; `type` is `image`, `reel`,
or `all`. Each post: `{ id, caption, type, mediaType, imageUrl,
videoUrl, mediaId, likesCount, commentsCount, viewsCount, createdAt,
author: { id, name, username, avatarUrl } }`, newest first.

### `DELETE /api/admin/posts/:id` — admin
Deletes the post and, when no other post references it, its uploaded
media row.

### `GET /api/admin/groups?q=&limit=&offset=` — admin
Each group: `{ id, name, createdAt, memberCount, messageCount,
creator: { id, name, username } }`, newest first.

### `DELETE /api/admin/groups/:id` — admin
Deletes the group; members/messages/notifications cascade.

### `POST /api/admin/announcement` — admin
Body `{ "title": "1-120 chars", "body": "1-2000 chars" }`. Inserts an
`announcement` notification for every non-banned user (actor = the
admin) and emits `notification:new` to online users.
`200 { "ok": true, "recipientCount": 42 }`

## Socket.io realtime

Connect to the base URL with the JWT:

```js
const socket = io(BASE_URL, { auth: { token: "<jwt>" } });
```

| Direction | Event | Payload |
|---|---|---|
| client → server | `message:send` | `{ recipientId, text }`, ack callback gets `{ ok: true, message }` or `{ ok: false, error }` |
| server → client | `message:new` | `{message with sender}` — sent to recipient and to sender's other connections |
| client → server | `typing:start` / `typing:stop` | `{ recipientId }` |
| server → client | `typing:start` / `typing:stop` | `{ fromUserId }` |
| client → server | `group:message:send` | `{ groupId, text }`, ack gets `{ ok: true, message }` or `{ ok: false, error }` (membership checked) |
| server → client | `group:message:new` | `{ message: {group message}, groupId, groupName }` — sent to every member |
| client → server | `group:typing:start` / `group:typing:stop` | `{ groupId }` (membership checked; silently dropped for non-members) |
| server → client | `group:typing:start` / `group:typing:stop` | `{ groupId, fromUserId }` — relayed to the other members |
| server → client | `notification:new` | `{ id, type, title, body, text, postId, messageId, groupId, isRead, createdAt, actor }` (title/body/text set for announcements) |
| client → server | `call:invite` / `call:accept` / `call:reject` / `call:end` / `call:signal` | voice/video signaling — see "Voice/video calls" above |
| server → client | `call:incoming` / `call:ringing` / `call:accepted` / `call:rejected` / `call:ended` / `call:signal` / `call:busy` / `call:offline` / `call:error` | see "Voice/video calls" above |

Connections without a valid JWT are rejected, as are banned users and
revoked (stale `tv`) tokens. Messages sent while the
recipient is offline are stored and appear via `GET /api/messages/:userId`
and the unread counts — realtime is a bonus, not the only delivery path.
