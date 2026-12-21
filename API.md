# Rivo API

Base URL: local `http://localhost:3000`, deployed e.g.
`https://<your-service>.onrender.com`. All paths below are relative to it.

- Requests/responses are JSON. Send `Content-Type: application/json`.
- **Auth:** every endpoint except register/login/Google/health needs
  `Authorization: Bearer <token>` where `<token>` is the JWT returned by
  register/login/Google (expires in 7 days by default).
- **Errors:** `{ "error": "human message", "code": "MACHINE_CODE" }` with
  HTTP 400 validation, 401 auth, 404 not found, 409 conflict,
  413 body too large, 429 rate limited, 503 Google not configured, 500 server.
- **Pagination:** list endpoints accept `?limit=` (1–50, default 20) and
  `?offset=` (default 0) where noted.

### Object shapes

```jsonc
// user (email only included for yourself)
{ "id": 1, "name": "Alice A", "username": "alice", "bio": "",
  "avatarUrl": null, "createdAt": "2026-12-21T...", "email": "alice@example.com",
  // on profile/search/follow lists also:
  "postsCount": 3, "followersCount": 10, "followingCount": 5, "isFollowing": true }

// post
{ "id": 1, "caption": "First Rivo post!", "imageUrl": "https://.../photo.jpg",
  "mediaType": "image",           // or "reel"
  "videoUrl": null,               // set for reels
  "createdAt": "...", "likesCount": 1, "commentsCount": 2, "likedByMe": false,
  "author": { "id": 2, "name": "Bob B", "username": "bob", "avatarUrl": null } }

// message
{ "id": 1, "senderId": 1, "recipientId": 2, "text": "Hello!",
  "isRead": false, "createdAt": "..." }   // realtime/REST-send also adds "sender": {user}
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

## Profile

### `GET /api/me` — auth
`200 { "user": {user with email, postsCount, followersCount, followingCount} }`

### `PATCH /api/me` — auth
Body (any subset): `{ "name": "...", "bio": "max 300 chars", "avatarUrl": "https://... or data:image/...;base64,... or null" }`
`200 { "user": {...} }`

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

## Posts, feed, reels

### `POST /api/posts` — auth
Image post body:
```json
{ "caption": "max 2200 chars", "imageUrl": "https://.../photo.jpg" }
```
`imageUrl` may also be a small base64 data image
(`data:image/jpeg;base64,...`, body limit 3 MB total).

Reel body:
```json
{ "caption": "...", "mediaType": "reel",
  "videoUrl": "https://.../reel.mp4", "imageUrl": "https://.../poster.jpg" }
```
`videoUrl` (http/https) is required for reels; `imageUrl` poster is optional.
`201 { "post": {post} }`

### `GET /api/feed?limit&offset` — auth
Posts + reels from accounts you follow and yourself, newest first.
`200 { "posts": [{post}], "limit", "offset" }`

### `GET /api/reels?limit&offset` — auth
All reels (discovery), newest first. Same response shape as feed.

### `GET /api/posts/:id` — auth
`200 { "post": {post} }` · `404` if missing.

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
`200 { "unreadCount": 3 }` (total across all conversations)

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

## Notifications

Types: `like`, `comment`, `follow`, `message`. You never get notified about
your own actions.

### `GET /api/notifications` — auth
`200 { "unreadCount": 2, "notifications": [
  { "id", "type": "like", "postId": 1, "messageId": null, "isRead": false,
    "createdAt": "...", "actor": {user} } ] }` (latest 50)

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
| server → client | `notification:new` | `{ id, type, postId, messageId, isRead, createdAt, actor }` |
| client → server | `call:invite` / `call:accept` / `call:reject` / `call:end` / `call:signal` | voice/video signaling — see "Voice/video calls" above |
| server → client | `call:incoming` / `call:ringing` / `call:accepted` / `call:rejected` / `call:ended` / `call:signal` / `call:busy` / `call:offline` / `call:error` | see "Voice/video calls" above |

Connections without a valid JWT are rejected. Messages sent while the
recipient is offline are stored and appear via `GET /api/messages/:userId`
and the unread counts — realtime is a bonus, not the only delivery path.
