# Rivo API

Base URL: local `http://localhost:3000`, deployed e.g.
`https://<your-service>.onrender.com`. All paths below are relative to it.

- Requests/responses are JSON. Send `Content-Type: application/json`.
- **Auth:** every endpoint except register/login/Google/forgot-password/
  reset-password/health, the website pages and the `/admin` page needs
  `Authorization: Bearer <token>` where `<token>` is the JWT returned by
  register/login/Google (expires in 7 days by default). Tokens carry a
  `tv` (token version) claim and a `jti` login-session id: banning a
  user or changing/resetting their password bumps the version and
  revokes all earlier tokens (`401 TOKEN_REVOKED`, or
  `401 ACCOUNT_BANNED` while banned), and revoking a session blocks
  just that device (`401 SESSION_REVOKED`). Legacy tokens without
  `tv`/`jti` keep working (missing `tv` counts as 0) until the first
  bump. Socket.io connections enforce the same checks. Auth endpoints
  are rate limited per IP.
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
  "avatarUrl": null, "coverUrl": null, "verified": false,  // blue tick
  "createdAt": "2026-12-21T...",
  "email": "alice@example.com", "isAdmin": false,  // own object only:
  "verifiedUntil": null,                            // own object only
  // on profile/search/follow lists also:
  "postsCount": 3, "followersCount": 10, "followingCount": 5, "isFollowing": true }
// Every user/author/actor/partner object everywhere carries "verified".

// post
{ "id": 1, "caption": "First Rivo post!", "imageUrl": "https://.../photo.jpg",
  "mediaType": "image",           // or "reel"
  "videoUrl": null,               // set for reels; uploaded reels use
                                  // "/api/media/<id>?t=<token>" (relative)
  "mediaId": null,                // set for uploaded-video reels
  "privacy": "public",            // "public" | "followers" | "private"
  "music": null,                  // or { id, title, artist, streamUrl }
  "viewsCount": 0,
  "createdAt": "...", "likesCount": 1, "commentsCount": 2,
  "likedByMe": false, "savedByMe": false,
  "author": { "id": 2, "name": "Bob B", "username": "bob",
              "avatarUrl": null, "verified": false } }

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
`200 { "ok": true, "service": "rivo-server", "db": "postgres" | "pg-mem (in-memory, local only)", "googleLoginConfigured": false, "emailConfigured": false, "time": "..." }` (`emailConfigured` is a boolean only — no secrets)

## Auth — email + password (primary)

### `POST /api/auth/register` — no auth, rate limited
Body: `{ "name": "Alice A", "username": "alice", "email": "alice@example.com", "password": "at-least-8-chars" }`
- `username`: 3–30 chars, `a-z 0-9 . _` (stored lowercase), unique.
- `email`: unique. `password`: 8–128 chars, bcrypt-hashed, never returned.
- Signup is **email-verified**: register stores a pending registration
  (not an active/searchable account, no token) and emails a 6-digit
  code via Brevo. `202 { "ok": true, "emailVerificationRequired": true,
  "email", "username", "emailSent", "resendAfterSeconds": 60,
  "codeExpiresInSeconds": 600 }`.
- `503 EMAIL_NOT_CONFIGURED` if Brevo env vars are missing;
  `409 ALREADY_EXISTS` if username or email is taken;
  `409 EMAIL_VERIFICATION_PENDING` if that email already has a pending
  signup with a different username/password. Re-registering the same
  pending signup with its own password resends (cooldown applies).
  Pending signups expire after 24 hours. Existing accounts are
  grandfathered and never need this code; Google accounts are verified
  automatically.

### `POST /api/auth/register/verify` — no auth, rate limited
Body: `{ "email": "...", "code": "123456" }` — confirms the signup code
(10-minute expiry, 5 guesses, hashed at rest). This creates the active
account with `emailVerified: true`.
- `201 { "token": "<jwt>", "user": {user with email}, "isNewUser": true }`
- `400 INVALID_CODE` / `400 EXPIRED_CODE`.

### `POST /api/auth/register/resend` — no auth, strict rate limit
Body: `{ "email": "...", "password": "..." }` (pending password proves
ownership). Sends a fresh code: one per 60 seconds, max 5 per hour per
pending signup. `200` verification-required payload as register;
`401 BAD_CREDENTIALS` for unknown email / wrong password.

### `POST /api/auth/login` — no auth, rate limited
Body: `{ "email": "alice@example.com", "password": "..." }`
- `200 { "token": "<jwt>", "user": {user with email} }`
- Unverified pending signup + correct password:
  `200 { "emailVerificationRequired": true, ... }` (fresh code emailed
  if the cooldown allows; no token until register/verify).
- `401 BAD_CREDENTIALS` for wrong email/password (also for Google-only
  accounts, which have no password).
- `403 ACCOUNT_BANNED` if the account is banned (checked only after the
  password matches, so bans are not revealed to password guessers).
- With email two-step on: `200 { "twoStepRequired": true, "email" }`
  and a code is emailed; finish with `POST /api/auth/login/verify`
  (see Account security). Send `X-Device-Name` for a friendly session
  device label.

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
Body (any subset): `{ "name": "...", "bio": "max 300 chars", "avatarUrl": "https://... or data:image/...;base64,... or null", "coverUrl": "https://... or data:image/...;base64,... or null", "profileDetails": {...} }`
`coverUrl` is the profile cover photo; `null` or `""` clears it (same
for `avatarUrl`). `200 { "user": {...} }`
`profileDetails` sections: `intro` (pinnedDetails), `personal`
(location, hometown, birthday `YYYY-MM-DD`, relationship, family,
gender, languages), `highlights` (title, description), `work`
(jobTitle, company, description), `education` (school, degree,
description), `hobbies` (items), `interests` (music, tv, movies,
games, sports), `travel` (places), `links` (website, facebook,
instagram, youtube, tiktok, x, telegram, other — each a username/
`@handle` or a URL on that platform's own domain; stored as a
canonical https profile URL, look-alike domains rejected), `contact` (email, phone,
whatsapp, telegram). Each section carries `privacy`:
`public` | `friends` (mutual follow) | `only_me`. Unknown keys are
dropped; invalid values are `400 VALIDATION`. Own `/api/me` returns all
sections; `GET /api/users/:username` returns only sections the viewer
may see.
`@username` mentions in the bio are stored and linked by clients and
the public profile page; they do not send notifications.

### `GET /api/users/search?q=bob` — auth
Searches username + name (case-insensitive), excludes yourself, max 30.
`200 { "users": [{user with counts + isFollowing}] }` (empty `q` → empty list)

### `GET /api/users/:username` — auth
`200 { "user": {user with counts, isFollowing, isMe, isBlocked} }` · `404` if no such user.

### `GET /api/search?q=zebra&type=top&limit&offset` — auth
Combined search: `{ "users": [...], "posts": [...], "type", "limit", "offset" }`.
`type` is `top` (default), `users`, `videos` (reels only) or `photos`
(non-reel posts). Every word in `q` must match the caption (hashtags
included) or the author username/name. Post results enforce privacy
and blocks; user results hide blocked/banned accounts.

### `GET /api/search/suggestions?seed=0` — auth
"You may like" search suggestions from real data only:
`{ "ok": true, "suggestions": [{ "type": "hashtag"|"term", "text", "count" }], "users": [...] }`.
Hashtags and repeated caption words come from public posts only
(private/followers-only, banned and blocked authors excluded);
`users` are popular real accounts. `seed` rotates the window for
Refresh. With little data the lists are simply shorter — nothing is
invented.

### `POST /api/users/:id/follow` — auth
Follow user `:id` (idempotent). `200 { "following": true }`
Creates a `follow` notification for them (first time only).

### `DELETE /api/users/:id/follow` — auth
`200 { "following": false }`

### `GET /api/users/:id/followers` — auth
### `GET /api/users/:id/following` — auth
`200 { "users": [{user with counts + isFollowing}] }` (newest first, max 100)

### `GET /api/users/:id/posts?limit&offset` — auth
That user's posts/reels, newest first, privacy-filtered for you.
`200 { "posts": [{post}], "limit", "offset" }`

### `GET /api/users/:id/stories` — auth
That user's active (unexpired) stories, newest first, same story shape
as `GET /api/stories`. Public stories need no follow (profile tab);
followers/private stories follow the privacy rule.
`200 { "stories": [{story}] }`

### `GET /api/me/liked-posts?limit&offset` — auth
Posts you liked, newest like first, privacy-filtered (a post that
became private disappears). `200 { "posts": [{post}], "limit", "offset" }`

### `GET /api/me/saved-posts?limit&offset` — auth
Posts you saved, newest save first, privacy-filtered. Same shape.
(`GET /api/me/saved` is an alias.)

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

Optional on any post: `"privacy": "public" | "followers" | "private"`
(default `public`; followers = author + their followers, private =
author only) and `"musicId": 3` (library track or your own upload;
`403` for another user's own track). Privacy is enforced in feed,
profile posts, reels, search, `GET /api/posts/:id`, liked, saved and
the public profile page; admins moderate private posts only via
`/api/admin/*`. `@username` mentions in the caption notify each
mentioned existing user once (`mention` notification with `postId`;
no self-notify).

### `GET /api/feed?limit&offset` — auth
Posts + reels from accounts you follow and yourself, privacy- and
block-filtered. **Feed boost:** verified authors' posts come first,
then newest first within each group.
`200 { "posts": [{post}], "limit", "offset" }`

### `GET /api/reels?limit&offset` — auth
All reels you may see (discovery), newest first, privacy- and
block-filtered. Same response shape as feed.

### `GET /api/posts/:id` — auth
`200 { "post": {post} }` · `404` if missing **or not visible to you**
(private/followers posts look identical to missing ones).

### `PATCH /api/posts/:id` — auth, owner only
Body (any subset): `{ "privacy": "private", "caption": "new caption" }`
`200 { "post": {post} }` · `403` not your post. New `@mentions` in an
edited caption notify once (already-notified users are not repeated).

### `DELETE /api/posts/:id` — auth, owner or admin
Deletes the post and, when unreferenced, its uploaded media.
`200 { "ok": true, "deletedPostId": 1 }` · `403` not yours.

### `POST /api/posts/:id/save` — auth
Save/bookmark a post you can see. `200 { "saved": true }`
### `DELETE /api/posts/:id/save` — auth
`200 { "saved": false }`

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

New uploads are stored in S3-compatible object storage when the
`S3_*` env vars are set (proxied playback, Range supported; see
README), otherwise — and on S3 failure — in Postgres (BYTEA), where
all pre-S3 media also remains and keeps serving. **Decoded cap
12 MB** (**25 MB** for blue-tick subscribers) — compress on the
device before uploading.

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
- `413 TOO_LARGE` if the decoded video is over your cap (12 MB, or
  25 MB when verified); the error message names the cap.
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
Body: `{ "imageUrl": "https://... or data:image/...;base64,...", "caption": "optional, max 300", "privacy": "public", "musicId": 3 }`
(`privacy`/`musicId` optional, same rules as posts; caption mentions
notify with `postId: null`.)
`201 { "story": { "id", "imageUrl", "caption", "privacy", "music",
"createdAt", "expiresAt", "author": {user} } }`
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
`announcement`, `mention`, `subscription`. You never get notified
about your own actions (except announcements, which go to every
non-banned user including the admin, and subscription decisions).
`groupId` is set for `group_message` and `null` otherwise; `postId`
is set for like/comment/mention-on-a-post. `title`/`body`/`text` are
set for `announcement` and `subscription` (`text` is title + newline
+ body, for clients rendering a single field) and `null` otherwise.

### `GET /api/notifications` — auth
`200 { "unreadCount": 2, "notifications": [
  { "id", "type": "like", "title": null, "body": null, "text": null,
    "postId": 1, "messageId": null, "groupId": null,
    "isRead": false, "createdAt": "...", "actor": {user} } ] }` (latest 50)

### `POST /api/notifications/read` — auth
Mark all read. `200 { "ok": true }`

## Voice/video calls (WebRTC signaling)

Media is peer-to-peer WebRTC in the app; the server only relays signaling
over Socket.io (events below) and records history. A call rings a recipient
who is socket-connected OR recently active (presence heartbeat / native
long-poll within the 5-minute grace): the Android foreground service
long-polls `GET /api/calls/pending` and rings a call notification when the
app UI is closed (no Firebase/FCM). A recipient with neither gets
`call:offline` and the attempt is stored as a missed call. Unanswered
rings time out server-side after 45s (`call:missed` to the caller).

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

### `GET /api/calls/pending?wait=25` — auth
Native closed-app call delivery. Long-polls up to `wait` seconds (max 25)
and returns `{ ok: true, events: [...] }` as soon as an event arrives.
Events: `{ type: "incoming", callId, kind, from, fromUserId, callerId,
calleeId, ringTimeoutMs, createdAt, expiresAt }` and
`{ type: "cancel", callId, kind, reason, callerId, calleeId, ... }`
(reason: `cancelled | timeout | rejected | accepted | ended |
disconnect`) — cancel stops the ringing notification. The poll itself
refreshes presence. Events are in-memory and expire in ~1 minute.

### `POST /api/calls/:callId/reject` — auth
Native Decline button. Callee only, while ringing; caller receives
`call:rejected`. `403` for caller/third parties, `404` unknown/ended
call, `409` not ringing.

### `POST /api/calls/:callId/ack` — auth
Participant-only acknowledgement (notification shown/opened); refreshes
presence, changes no call state.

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

Rules: you cannot call yourself; `kind` must be `voice` or `video`;
calling across a block is refused with ack/`call:error` code
`BLOCKED`; only
the two participants can accept/reject/end/signal a call, and only the
callee can accept/reject (the caller cancels with `call:end`).
`call:signal` is relayed only to the other participant, while ringing or
accepted, so either offer-first or accept-first flows work. If the
callee's socket drops while ringing, the call keeps ringing for the
native notification and `call:incoming` is re-emitted when they
reconnect; caller disconnect while ringing, or either side disconnecting
an accepted call, ends it with `call:ended` reason `"disconnect"`.


## Music

Tracks are stored in Postgres (BYTEA), **8 MB decoded cap**. The
library (tracks with no owner, added by admins with a licence note)
ships **empty** — no track is seeded without a verifiable licence.
Users can also upload their own audio; own uploads are visible only
to the uploader. A track can be attached to a post/story with
`musicId` when it is a library track or your own upload.

### `GET /api/music?q=` — auth
Library tracks + your own uploads, optionally filtered by title/artist.
`200 { "tracks": [{ "id", "title", "artist", "streamUrl", "own" }] }`
(`streamUrl` is relative; prepend the base URL.)

### `POST /api/music/upload` — auth
Body: `{ "title": "1-120", "artist": "max 120", "mime": "mp3",
"dataBase64": "<raw base64 or data URI>" }`
`mime` accepts `mp3 | m4a | aac | ogg | wav` or the matching `audio/*`
type (`audio/mpeg`, `audio/mp4`, `audio/aac`, `audio/ogg`,
`audio/wav`). `201 { "track": {...} }` · `413 TOO_LARGE` over 8 MB.

### `GET /api/music/:id/stream?t=<access-token>` — no auth header, token required
Streams audio bytes with HTTP Range support, exactly like
`GET /api/media/:id` (`206`/`200`/`403`/`404`/`416`).

### `DELETE /api/music/:id` — auth
Deletes your own uploaded track (posts/stories using it keep working
without music). `200 { "ok": true, "deletedTrackId" }` · `404` if not yours.

## Blue-tick subscription

Verified = paid subscription active (`verifiedUntil` in the future),
or permanently for admins and the `ADMIN_USERNAME` owner. Payment is
manual: the user pays the Binance Pay/USDT number shown by
`GET /api/subscription`, submits the transaction ID, and an admin
approves it in the panel. Approval grants the plan days (**30/60/365**, stacked on the
current expiry when renewing) and sends a `subscription`
notification. Verified perks: blue tick everywhere, **25 MB** reel
uploads (vs 12 MB), and feed boost (verified authors' posts first,
then newest first).

### `GET /api/subscription` — auth
`200 { "price": 0.99, "currency": "USD", "durationDays": 30,
"plans": [{ "months": 1, "days": 30, "price": 0.99 }, { "months": 2, "days": 60, "price": 1.79 }, { "months": 12, "days": 365, "price": 7.99 }],
"payment": { "binancePayId": "...", "usdtAddress": "...", "usdtNetwork": "TRC20" },
"verified": false, "verifiedUntil": null, "pendingRequest": null }`
`pendingRequest`, when present: `{ id, method, trxid, senderNumber,
amount, status, note, createdAt, reviewedAt }`.

### `POST /api/subscription/request` — auth
Body: `{ "method": "binance" | "usdt", "trxid": "...", "sender": "<Binance ID or wallet>", "months": 1 | 2 | 12 }`
`201 { "request": {...}, "pendingRequest": {...} }`
- `409 DUPLICATE_TRXID` — that transaction ID was already submitted
  by someone (pending or approved; rejected ones free the ID again).
- `409 PENDING_EXISTS` — you already have a pending request.

### `GET /api/app-version` — no auth
`200 { "latestVersionCode": 10, "latestVersionName": "2.7",
"apkUrl": "", "releaseNotes": "", "forceUpdate": false }`
(`apkUrl` empty = download not published yet.) Values come from the
admin Settings tab.

## Reports

### `POST /api/reports` — auth
Body: `{ "targetType": "post" | "user", "targetId": 1,
"reason": "spam", "note": "optional, max 500" }`
`reason` must be one of: `spam`, `harassment`, `hate_speech`,
`violence`, `nudity_sexual`, `scam_fraud`, `impersonation`,
`copyright`, `self_harm`, `other`.
`201 { "report": { id, targetType, targetId, reason, note, status: "open", createdAt } }`
`409 DUPLICATE_REPORT` if you already have an open report on the same
target; you cannot report yourself or your own post.

## Blocks

### `POST /api/users/:id/block` — auth
Blocks the user and unfollows in both directions.
`200 { "blocked": true }`
While blocked (either direction): follow, 1-to-1 message send (REST
and socket), and call invite are refused with `403 BLOCKED`
(socket call ack code `BLOCKED`), and the blocker's feed, reels and
search hide the blocked user's posts. Group chat is unaffected.

### `DELETE /api/users/:id/block` — auth
`200 { "blocked": false }` (follows are not restored automatically).

### `GET /api/me/blocked` — auth
`200 { "users": [{user}] }`, newest block first.

## Account security: sessions, login alerts, email two-step

Every register/login/Google login creates a **session**; the JWT
carries its id as `jti`. Send `X-Device-Name: <label>` on login for a
friendly device name (otherwise the User-Agent is parsed). Legacy
tokens without `jti` keep working under the `tv` rules.

**Login alerts** (default on): signing in from a device+IP combo never
seen for the account (not the first session after registering) emails
the account holder via Brevo with device, time and IP.
**Email two-step** (default off, email code only — no TOTP): when on,
password login returns a challenge and emails a 6-digit code
(hashed, 10 minutes, 5 attempts, one code per minute).

### `POST /api/auth/login/verify` — no auth, rate limited
Body: `{ "email": "...", "code": "123456" }` →
`200 { "token", "user" }` (creates a session; code is single-use) ·
`400 INVALID_CODE` / `400 EXPIRED_CODE`.
When two-step is on, `POST /api/auth/login` instead returns
`200 { "twoStepRequired": true, "email": "..." }` with no token.

### `GET /api/me/sessions` — auth
`200 { "sessions": [{ "id", "device", "ip", "createdAt",
"lastActiveAt", "current" }] }` — active sessions only, newest first.
With a legacy token, a synthetic
`{ "id": "legacy", "device": "This device (older login)", "current": true }`
entry is included first.

### `DELETE /api/me/sessions/:id` — auth
Revoke one of your sessions; that device's token stops working
(`401 SESSION_REVOKED`). `200 { "ok": true, "revokedSessionId" }` ·
`404` unknown/not yours/already revoked.

### `POST /api/me/sessions/logout-others` — auth
Revoke every session except the current one.
`200 { "ok": true, "revokedCount": 2 }`

### `POST /api/me/sessions/logout-all` — auth
Revoke all sessions **and** bump `token_version`, so the current and
any legacy tokens die too. The client should then log out locally.
`200 { "ok": true, "revokedCount": 3 }`

### `GET /api/me/security` — auth
`200 { "loginAlerts": true, "twoStepEmail": false }`

### `PATCH /api/me/security` — auth
Body (any subset): `{ "loginAlerts": false }`,
`{ "twoStepEmail": true, "password": "<current password>" }`.
Toggling `twoStepEmail` in either direction requires the correct
current `password` (`401 BAD_CREDENTIALS` otherwise; Google-only
accounts must set a password first). `200 { loginAlerts, twoStepEmail }`

Ban, password reset and admin password reset revoke all sessions;
change-password revokes the other sessions and keeps the current one.

## Website (public, no auth)

- `GET /` — landing page (features, blue tick, FAQ, download button;
  honest "Download coming soon" while `apkUrl` is empty).
- `GET /download` — redirects to the settings `apkUrl` when set,
  otherwise a "not published yet" page (`?page=1` forces the page).
- `GET /privacy` — privacy policy.
- `GET /u/:username` — public profile card (avatar, blue tick, bio
  with @mentions linked, counts, recent **public** post thumbnails).
  Banned/nonexistent profiles get an honest 404 page.
- `GET /logo.png`, `GET /favicon.png` — the ghost logo
  (`src/logo.png`), or 404 until that file is deployed.
- `GET /sitemap.xml`, `GET /robots.txt`.


## Admin

A user is an admin when `users.is_admin` is true **or** their username
matches the `ADMIN_USERNAME` env var (case-insensitive; the bootstrap/
recovery admin, removable only by changing the env var). Every
`/api/admin/*` endpoint needs auth + admin: non-admins get
`403 NOT_ADMIN`. Admin list endpoints accept `?limit=` (1–100,
default 30) and `?offset=`, and return `total`.

**Panel:** `GET /admin` serves a self-contained admin web page (no
external assets): log in with a Rivo admin account (email two-step is
supported), then Dashboard / Users / Posts / Groups / Payments /
Reports / Music / Ads / Comments / Audit log / Settings /
Announcement tabs (dashboard activity chart, online users, storage). The token is kept in
`sessionStorage`; a non-admin login is rejected by the stats check.

### `GET /api/admin/stats` — admin
`200 { "stats": { "users", "bannedUsers", "admins", "posts", "reels",
"groups", "messages", "groupMessages", "totalMessages",
"activeStories", "mediaFiles", "mediaBytes" (sum of stored video
bytes), "newUsersToday" (UTC day), "newUsers7d", "verifiedUsers",
"pendingPayments", "openReports", "musicTracks" (library) } }`

Stats also include `onlineNow`, `comments`, `likes`, `follows`,
`calls`, `featuredPosts`, `storage` (video/image/music/avatar bytes),
`payments` (pending/approved/rejected + `approvedRevenueUsd`),
`reports`, `appVersion`, `maintenanceMode/Message`, uptime, DB mode.

### `GET /api/admin/analytics?days=14` — admin
Per-day (Asia/Dhaka, zero-filled, days 1–90) counts from the DB:
`{ days, dates[], series: { users, posts, reels, messages,
comments, reports, payments, likes } }`.

### `GET /api/admin/online` — admin
`{ onlineNow, users[] }` — live socket or seen in the last 5 minutes.

### `GET /api/admin/users?q=&filter=&limit=&offset=` — admin
`filter`: `all|online|verified|admin|banned`.
Search matches name/username/email. Each user: `{ id, name, username,
email, avatarUrl, createdAt, postsCount, followersCount (real +
demo), realFollowersCount, demoFollowers, isAdmin
(effective, incl. env), isEnvAdmin, verified, verifiedUntil, banned }`,
newest first.

### `POST /api/admin/users/:id/ban` — admin
Body `{ "banned": true|false }`. Banning revokes the user's tokens and
drops their sockets; unbanning does not revive old tokens.
`400 CANNOT_BAN_SELF` for banning yourself.

### `POST /api/admin/users/:id/admin` — admin
Body `{ "isAdmin": true|false }`. `400 CANNOT_DEMOTE_SELF`;
`400 ENV_ADMIN` when trying to demote the `ADMIN_USERNAME` user.

### `PATCH /api/admin/users/:id/demo-followers` — admin
Body `{ "count": 1500 }` (integer 0–100000000). Sets the admin demo
follower count added to the displayed follower total everywhere
(profile, search, feed author, public web profile). No fake people
are created; the followers list shows real followers only, and
normal users never see the demo portion separately. Returns
`{ ok, user, demoFollowers, previousDemoFollowers, changedBy }`.

### `POST /api/admin/users/:id/verified` — admin
Body `{ "days": 30 }` grants/stacks blue tick; `days: 0` revokes the
subscription (admins stay verified). Notifies the user on grant.

### `POST /api/admin/users/:id/force-logout` — admin
Revokes all tokens/sessions and drops sockets; password unchanged.

### `POST /api/admin/posts/:id/feature` — admin
Body `{ "featured": true|false }`. Featured posts sort first in
followers' feeds and carry `featured: true` in post objects.
`GET /api/admin/posts?featured=1&privacy=public` filters.

### `GET /api/admin/comments?q=` / `DELETE /api/admin/comments/:id`
Search (text/author) and remove comments.

### `GET /api/admin/audit-log?q=` — admin
Every successful admin mutation (incl. CSV exports) is recorded:
`{ entries: [{ actorUsername, action, targetType, targetId, detail,
createdAt }], total }`. Secrets/passwords are never logged.

### `GET /api/admin/export/:kind.csv` — admin
`kind`: `users|posts|payments|reports|comments`, max 5000 rows,
formula-injection-guarded CSV download.

**Maintenance mode:** settings `maintenanceMode` +
`maintenanceMessage`. While on, non-admin API calls get
`503 MAINTENANCE` with the message; login, `/api/app-version` and
`/api/admin/*` stay reachable so the owner can turn it off.
Announcement accepts optional `userId` to notify one user only.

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
videoUrl, mediaId, privacy, music, likesCount, commentsCount,
viewsCount, createdAt, author: { id, name, username, avatarUrl,
verified } }`, newest first. Admins see private posts here.

### `DELETE /api/admin/posts/:id` — admin
Deletes the post and, when no other post references it, its uploaded
media row.

### `GET /api/admin/groups?q=&limit=&offset=` — admin
Each group: `{ id, name, createdAt, memberCount, messageCount,
creator: { id, name, username } }`, newest first.

### `DELETE /api/admin/groups/:id` — admin
Deletes the group; members/messages/notifications cascade.

### `GET /api/admin/payments?status=&limit=&offset=` — admin
Blue-tick payment requests, pending first. `status` is
`pending | approved | rejected`. Each: `{ id, method, trxid,
senderNumber, amount, status, note, createdAt, reviewedAt,
user: { id, name, username, email, avatarUrl, verified, verifiedUntil } }`.

### `POST /api/admin/payments/:id/approve` — admin
Sets `verified_until = max(now, current) + 30 days`, marks approved,
notifies the user (`subscription`). `409 ALREADY_REVIEWED` if not pending.

### `POST /api/admin/payments/:id/reject` — admin
Body `{ "note": "optional, shown to the user" }`. Marks rejected and
notifies the user. The transaction ID becomes reusable.

### `GET /api/admin/reports?status=&limit=&offset=` — admin
Reports, open first. `status` is `open | dismissed`. Each:
`{ id, targetType, targetId, reason, note, status, createdAt,
reporter: {user}, target: {user} | {post summary} | null }`
(`target` is null when it was since deleted).

### `POST /api/admin/reports/:id/dismiss` — admin
`200 { "ok": true, "report": {...} }`. To act instead, use
`DELETE /api/admin/posts/:id` or `POST /api/admin/users/:id/ban`,
then dismiss (the panel does this in one tap).

### `GET /api/admin/music` — admin
Library tracks: `{ "tracks": [{ id, title, artist, streamUrl, own:
false, mimeType, sizeBytes, licence, createdAt }] }`.

### `POST /api/admin/music` — admin
Body: `{ "title", "artist", "mime", "dataBase64", "licence" }` —
`licence` is **required** (where the track may legally be used).
Same mime/8 MB rules as user uploads. `201 { "track": {...} }`

### `DELETE /api/admin/music/:id` — admin
Deletes a track (library or user upload, for moderation).

### `GET /api/admin/settings` — admin
`200 { "settings": { "subscriptionPrice": 0.99, "subscriptionPrice2Months": 1.79,
"subscriptionPrice12Months": 7.99, "binancePayId": "",
"usdtAddress": "", "usdtNetwork": "TRC20", "latestVersionCode": 10,
"latestVersionName": "2.7", "apkUrl": "", "releaseNotes": "", "forceUpdate": false },
...same fields at top level }` (defaults shown).

### `PATCH /api/admin/settings` — admin
Any subset of the settings fields; validated (`apkUrl` empty or
http(s), price/version numbers in range). Returns the same shape.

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
| server → client | `notification:new` | `{ id, type, title, body, text, postId, messageId, groupId, isRead, createdAt, actor }` (title/body/text set for announcements/subscription) |
| client → server | `call:invite` / `call:accept` / `call:reject` / `call:end` / `call:signal` | voice/video signaling — see "Voice/video calls" above |
| server → client | `call:incoming` / `call:ringing` / `call:accepted` / `call:rejected` / `call:ended` / `call:signal` / `call:busy` / `call:offline` / `call:error` | see "Voice/video calls" above |

Connections without a valid JWT are rejected, as are banned users,
revoked (stale `tv`) tokens and revoked sessions. Messages sent while the
recipient is offline are stored and appear via `GET /api/messages/:userId`
and the unread counts — realtime is a bonus, not the only delivery path.

## AI members (v6.1)

11 clearly-labelled AI profiles are seeded on boot: Oxy (`oxy.ai`),
Alex, Mia, Ryan, Sofia, Leo, Nina, Kevin, Ruby, Joy, Fiona
(`<name>.ai`). User objects carry `isAi: true` and `aiRole`; post and
comment authors carry `isAi`. They are not humans and say so in their
bio and intro post.

- `GET /api/ai-members` — list with `isFollowing` / `isMuted`,
  plus `aiConfigured` (whether `GEMINI_API_KEY` is set).
- Follow/message work as normal; AI members follow back. A DM to an
  AI member gets an AI reply (Bengali script by default) via Gemini
  (`GEMINI_API_KEY` env, optional `GEMINI_MODEL`); without the key
  the reply honestly says the brain is not set up yet.
- Commenting on an AI member's post, or @mentioning one, gets an AI
  comment reply. AI members never publish/send/pay/delete anything
  outside the chat; external actions need the user's own approval.
- `POST|DELETE /api/users/:id/mute`, `GET /api/me/muted` — muting
  hides that author's posts/comments and stops AI replies. Block
  works as before. Admin stats/announcements exclude AI members.
- AI work in DM: image/file/website/plan/research/translate/summary/
  YouTube/post-draft. Stickers: send a photo or short video with
  "sticker banau" (optional `text: Hello`) to get a transparent
  outlined WebP sticker (animated WebP for video, first 3s);
  "sticker pack dau" returns a ZIP of stickers made in that chat.
  Needs `sharp` + `ffmpeg-static` (in package.json).

## Achievement badges (0.0.139)

18 badges (Group Guardian = own a 100-day-old group, Trusted Friend =
10 mutual friends, First Post, Creator, Pro Creator, Reel Star,
Rising Star 100 followers, Superstar 1,000, Early Member, Helpful,
Commenter, Loved, Storyteller, Social Butterfly, Group Founder,
Chatty, Loyal Member, Verified Star). Earned badges start
`claimable` with a `badge` claim notification (`badgeId` + `badge`);
claiming adds them to the profile collection below the name. The user
pins ONE claimed badge beside their name everywhere
(`selectedBadge` on user/post/comment author objects).

- `GET /api/me/badges` — full catalog, status + progress (evaluates rules first).
- `GET /api/users/:id/badges` — that user's claimed collection only.
- `POST /api/badges/:badgeId/claim` — claim an earned badge (403 if locked).
- `POST /api/me/selected-badge` `{badgeId|null}` — pin/unpin beside name.
- `POST /api/admin/users/:id/badges` `{badgeId, action: grant|revoke}` — admin grant (claim notification) / revoke.
- Icons: `GET /badges/<id>.png` (owner-supplied shield/handshake,
  colourful glow) and `GET /badges/<id>.svg` (generated glossy badges).

## Premium name sticker + avatar decoration + group level (0.0.140)

60 badges total: 18 original + 42 owner-supplied pictures
(background removed, colourful glow, `badge-icons/*.png`) with rules
(Crown Royal 500 followers, Crystal Creator 25 posts, Eagle 10 reels,
Helper Pro 100 comments, Connector 100 following, Social Star 5 mutual,
Connected 25 mutual, Chat Ninja 500 messages, Smart Creator 25 stories,
Royal Member 365 days, Diamond 500 likes, Group Builder 3 groups,
Challenger 25 comments, Crystal Star 250 followers, Royal Star 5,000,
Flame 1,000 likes, Warrior 250 comments, Lightning 1,000 messages,
Bolt 25 reels, Shield Star 365-day group, Phoenix 100 posts, Wave 50
stories, Sun 2,500 followers, Vortex 250 following, Ghost first 50,
Blue Diamond + VIP = Premium, Earth 500 following) and staff-only
badges (admin grant only: Owner, Super Admin, Admin, Manager,
National Manager, Support Admin, Agent, OXZAi Member, Staff 1-6).

Premium = active blue-tick plan ($0.99/1mo, $1.79/2mo, $7.99/12mo) or
admin. Premium users put an animated sticker/emoji beside their name
(Telegram-style): premium-pack emoji, a claimed badge, or their own
sticker. Non-premium gets 403 `PREMIUM_REQUIRED` + plans (upsell).
Expired premium hides the sticker/decoration everywhere.

- `GET /api/me/premium-stickers` — premium state, plans, sticker pack,
  claimed badges, own stickers, avatar decoration catalog + current.
- `POST /api/me/name-sticker` `{sticker: "emoji:🔥"|"badge:<id>"|"custom:<url>"|null}`
- `POST /api/me/avatar-decoration` `{decoration: <id>|null}` — original
  hanging ghost/blob, frames, crown, cat ears, wings, sparkles
  (CSS/SVG, reduced-motion respected). No copied assets.
- `POST /api/admin/users/:id/premium` `{days}` — admin grant/revoke
  Premium (0 = revoke; stacks on remaining time).
- User objects carry `premium`, `nameSticker`, `avatarDecoration`.

Group level badge: shown ONLY on the group (chat list, group header,
group info) — nobody can claim/pin/use it; it is not in the user
badge catalog. Level 1-100, 20 points/level, points =
ageDays*2 + messages/10 + members*5. Colour tiers Starter/Green/
Blue/Purple/Pink/Orange/Ruby/Gold/Diamond/Rainbow/Legend.
`group.level` on group objects; icon `GET /group-level/<1-100>.svg`
(original glow shield with level number).


## Badge size fix (0.0.141)

Profile badge collection below username uses compact 23px Discord-like icons in a wrapping row; pinned name badge is 18px. Badge sheet grid icons are larger at 88px.
