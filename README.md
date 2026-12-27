# Rivo Server

Backend for **Rivo**, the Instagram-like Android social app. Real multi-user
accounts, profiles (avatar + cover photo), follows, posts and stories
with per-post privacy (public / followers / private), @mentions, reels
(including real video upload), music tracks on posts/stories, likes,
comments, saved posts, realtime 1-to-1 and group chat, notifications,
voice/video call signaling (WebRTC), blocks and reports, a blue-tick
subscription paid manually via Binance Pay/USDT, account security (login
sessions, login-alert email, email two-step sign-in), a public
website with profile pages, an admin panel with moderation
(ban/delete/announcements/payments/reports/music/settings), and
forgot-password by emailed code.

- **Stack:** Node.js + Express + Socket.io (realtime chat) + JWT auth +
  bcrypt password hashing (`bcryptjs`) + PostgreSQL (`pg`)
- **Login:** email + password (primary) **and** Google ID-token login
  (`POST /api/auth/google`, verified server-side with `google-auth-library`).
  Google login is ready in code but **not live** until a Google Cloud OAuth
  client ID is created and set as `GOOGLE_CLIENT_ID` (see below).
- **API reference:** [API.md](API.md)

## Run locally

```bash
cd rivo-server
npm install
cp .env.example .env   # then edit .env: set a long random JWT_SECRET
npm start              # http://localhost:3000  (GET /health to check)
npm test               # smoke test: boots locally, exercises the whole API
```

With no `DATABASE_URL` set, the server uses **pg-mem**, an in-memory
emulation of Postgres, running the exact same SQL. That is only for local
development and tests: **all data is lost when the process stops.** Set
`DATABASE_URL` to a real Postgres for anything real.

## Environment variables

See [.env.example](.env.example). Summary:

| Variable | Required | Notes |
|---|---|---|
| `PORT` | no | Default 3000. Render sets it automatically. |
| `JWT_SECRET` | **yes in production** | Long random secret signing login tokens. Server refuses to start in production without it. |
| `JWT_EXPIRES_IN` | no | Default `7d`. |
| `DATABASE_URL` | for real data | Postgres connection string (Neon). Empty = in-memory local fallback. |
| `GOOGLE_CLIENT_ID` | for Google login | OAuth 2.0 Web client ID; comma-separate multiple IDs. Empty = Google endpoint returns 503. |
| `ADMIN_USERNAME` | for admin panel | Rivo username that is always an admin (case-insensitive) and permanently blue-tick verified. Set to the owner's username; more admins can be granted in the panel. |
| `BREVO_API_KEY` | for email | Brevo API key (Settings -> SMTP & API). Used for signup verification codes, password-reset codes, login alerts and two-step sign-in codes. Sender aliases `BREVO_SENDER_EMAIL` / `EMAIL_FROM_ADDRESS` / `SENDER_EMAIL` are also accepted. Empty = no email is sent (warning logged). |
| `EMAIL_FROM` | for email | Sender address verified in Brevo. |
| `AUTH_RATE_LIMIT_MAX` / `FORGOT_RATE_LIMIT_MAX` / `API_RATE_LIMIT_MAX` | no | Per-IP 15-minute rate-limit overrides. Defaults 30 / 5 / 1000. |
| `CORS_ORIGIN` | no | Comma-separated origins, or `*` (default). Restrict if a website client is added. |
| `STUN_URL` | no | Comma-separated STUN URLs for calls. Default: public Google STUN. |
| `TURN_URL` | no (recommended for calls) | Comma-separated TURN URLs, e.g. `turn:host:3478`. Empty = STUN only (see calls section). |
| `TURN_USERNAME` / `TURN_CREDENTIAL` | with `TURN_URL` | TURN credentials, served to logged-in users via `GET /api/calls/ice-servers`. |
| `NODE_ENV` | no | Set `production` when deployed. |

Never commit a real `.env`. `.gitignore` already excludes it.

## Deploy free: Render (web service) + Neon (Postgres)

Nothing here creates accounts for you — these steps are for the app owner to
do/decide later. No deployment has been made from this folder.

### 1. Neon free Postgres (database)

1. Create a free Neon account and a new project (e.g. `rivo`).
2. Copy the connection string (it looks like
   `postgresql://user:password@ep-....neon.tech/neondb?sslmode=require`).
   That is your `DATABASE_URL`. Keep it secret.
3. Tables are created automatically on first server start
   (`CREATE TABLE IF NOT EXISTS` in `src/db.js`) — no migration step needed.
   Later schema additions use backward-compatible
   `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, so deploying a new server
   version over the existing database keeps all current user data.

### 2. Render free web service (server)

1. Put this `rivo-server` folder in a GitHub repo.
2. On Render: **New → Web Service**, connect the repo, root directory =
   the folder containing `package.json` (if the repo root is `rivo-server`,
   leave it blank).
3. Runtime: **Node**. Build command: `npm install`.
   Start command: `npm start`. Instance type: **Free**.
4. Environment variables: `DATABASE_URL` (from Neon), `JWT_SECRET` (long
   random), `NODE_ENV=production`, and later `GOOGLE_CLIENT_ID`.
   Do not set `PORT` — Render provides it.
5. Deploy, then open `https://<your-service>.onrender.com/health` — it
   should return `{"ok":true,...,"db":"postgres"}`.
6. Point the Android app's API base URL at that `https://...onrender.com`
   address (app wiring is a separate step; see API.md).

### What the free tiers mean in practice

- **Render free web service sleeps.** It spins down after ~15 minutes with
  no traffic; the next request (or Socket.io connection) wakes it, taking
  **about a minute**. So the first app open after a quiet period will feel
  slow/loading, then it's fast. Realtime chat only works while it's awake;
  messages are stored in the database either way, so nothing is lost.
- **Render free hours are shared per workspace:** 750 free instance-hours
  per month for the whole workspace. One always-awake service uses up to
  ~744h/month, so keeping Rivo **plus other free services** awake 24/7 in
  the same workspace will exhaust the hours and Render suspends free
  services until the next month. Options: let Rivo sleep when idle
  (recommended on free), use a separate workspace, or upgrade the service.
- **Do not use Render's free Postgres for Rivo:** it expires 30 days after
  creation. That's why the database goes on Neon instead.
- **Neon free Postgres:** 1 GB storage per project, 100 CU-hours of compute
  and 5 GB network transfer per month; compute scales to zero after
  5 minutes idle and wakes in well under a second on the next query. If the
  monthly compute/transfer allowance runs out, the database pauses until
  the next month. 1 GB fills up fast if post images are stored as base64 in
  the database (see Limitations) — use image URLs / object storage as the
  app grows.
- Free-tier limits change over time; re-check Render/Neon pricing pages
  before relying on these numbers.

## Reel video storage — read this (Neon free 1 GB)

New uploaded reel videos and music tracks go to **S3-compatible
object storage** when `S3_ENDPOINT` / `S3_REGION` / `S3_BUCKET` /
`S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` are set (e.g. Coritan:
endpoint `https://s3.sin.coritan.com:7337`, region `sin`, bucket
`u1044-rivo-media`, path-style). The bucket stays private: playback
is proxied by this server with Range support, and deleting a
post/track/user/orphan cleans up its object. Media uploaded before
S3 (Postgres BYTEA, `storage_key` NULL) keeps working unchanged,
and if S3 is unset or an upload to it fails, new bytes fall back to
BYTEA so uploads never break. Caps are unchanged: **12 MB decoded
per video** (**25 MB for blue-tick subscribers**), 8 MB music.

Without S3 configured, uploads are stored **inside Postgres** as
BYTEA (`POST /api/media`, see API.md), which eats the database:

- **Neon free is 1 GB storage per project.** At the 12 MB cap that is
  roughly **80 max-size videos total** (less once posts, messages, and
  base64 images are counted; smaller/compressed videos stretch it
  further). When the database fills up, uploads — and eventually
  everything — start failing until space is freed or the plan upgraded.
- Playback also uses Neon's **5 GB/month network transfer** allowance:
  every reel view streams the file out of the database.
- The app should compress/resize videos on the device before upload
  (short vertical reels at modest bitrate are usually 1–4 MB), and
  treat the cap as a hard ceiling, not a target.
- With S3 configured (above), new media no longer eats Neon storage
  or transfer; old BYTEA media still does until it is deleted.

## Admin panel + moderation

Open **`/admin`** on the deployed server (e.g.
`https://<your-service>.onrender.com/admin`) and log in with a Rivo
admin account (email two-step sign-in is supported). The panel is one
self-contained page (`src/admin.html`, no external assets) with
Dashboard stats, user search with ban/unban, make/remove admin,
temporary-password reset (shown once) and delete, post search/delete,
group list/delete, **Payments** (approve/reject blue-tick requests),
**Reports** (dismiss / delete post / ban user), **Music** (upload
licensed library tracks), **Settings** (subscription price, Binance Pay/USDT
numbers, latest app version + APK URL), and announcements to all
non-banned users.

Who is an admin:

- The user whose username matches **`ADMIN_USERNAME`** (set it on
  Render to the owner's Rivo username). This env admin cannot be
  demoted or banned through the API — it is the recovery path if
  database admins are lost. Change/remove the env var to change it.
- Anyone granted admin in the panel (`users.is_admin` in the database).

Moderation effects: banning revokes the user's login tokens/sessions and drops
their realtime sockets immediately, and banned users cannot log in
(email or Google) until unbanned. Deleting a user cascades their
posts, media, stories, messages, follows, notifications, group
memberships, groups they created, and calls. You cannot ban, demote,
or delete yourself.

## Signup verification + forgot password (Brevo email)

Password signup emails a 6-digit code first: `POST /api/auth/register`
stores a pending registration (no active account/token) and
`POST /api/auth/register/verify` creates the account once the code is
confirmed (10-minute expiry, 5 guesses, 60-second resend cooldown, max
5 sends/hour, pending signup expires in 24 hours). Existing accounts
are grandfathered; Google accounts are verified automatically.
`GET /health` reports `emailConfigured` (boolean) so a missing Brevo
setup is visible before users get stuck.

`POST /api/auth/forgot-password` emails a 6-digit code (valid 10
minutes, hashed at rest, 5 wrong attempts locks it, one code per
minute per account) and always answers the same generic response so
accounts cannot be enumerated. Email goes through the
[Brevo](https://www.brevo.com) transactional API (free tier is
plenty): create a Brevo account, verify a sender address, create an
API key, and set `BREVO_API_KEY` + `EMAIL_FROM` on Render. Without
them the endpoint still answers generically but sends nothing (the
server logs a warning) — so set them before telling users. Resetting
or changing a password revokes all existing login tokens.

## Blue tick, music, privacy, website (v2.5)

- **Blue tick:** users pay the price in Settings (plans **$0.99 / 1 month, $1.79 / 2 months,
  $7.99 / 12 months**) to the Binance Pay ID or USDT address shown in the app, submit the
  transaction ID, and an admin approves/rejects it in the panel's
  Payments tab. Duplicate transaction IDs and second pending requests
  are refused. Admins and the `ADMIN_USERNAME` owner are verified
  permanently. Perks: tick everywhere, 25 MB reel uploads, and feed
  boost (verified authors' posts first, then newest first — a simple
  ordering, not a ranking algorithm).
- **Music:** the library **ships empty** — add tracks in the panel's
  Music tab only with a licence note saying Rivo may use them. Users
  can upload their own audio (visible only to them) and attach library
  or own tracks to posts/stories. Streaming is token + Range, like video.
- **Privacy/mentions/blocks/reports:** posts and stories are public,
  followers-only, or private, enforced in feed/profile/reels/search/
  liked/saved/single-post/public-profile. @mentions notify. Blocking
  unfollows both ways and refuses follow/message/call across the
  block. Reports land in the panel's Reports tab.
- **Website:** `/` landing page, `/download` (redirects to the
  Settings APK URL once set; honest "coming soon" before that),
  `/privacy`, `/u/<username>` public profiles (public posts only),
  `/logo.png` + `/favicon.png` (served from `src/logo.png`; 404 until
  that file is deployed), sitemap/robots. Self-contained, no CDN.

## Account security (sessions, alerts, two-step)

Every login creates a **session** (device label from the app's
`X-Device-Name` header or the User-Agent, plus IP); the JWT carries
the session id, so users can list devices and revoke one, all others,
or all (`/api/me/sessions...`). Legacy tokens without a session id
keep working until a token-version bump. **Login alerts** (default
on) email the user when a never-seen device+IP signs in. **Email
two-step** (default off; toggling needs the current password) emails
a 6-digit code at password login — email only, no TOTP/authenticator
app. All three emails (reset, alert, two-step) are English, branded,
and sent via Brevo; set `BREVO_API_KEY` + `EMAIL_FROM` or alerts and
codes silently do not arrive (two-step users would be locked out of
password login until email works or an admin resets them — test
Brevo before enabling it for real users).

## Google login setup (later, owner action)

Email + password works today with no setup. For "Continue with Google":

1. In Google Cloud Console, create a project, configure the OAuth consent
   screen, and create an **OAuth 2.0 Web client ID**. Put that ID in the
   server's `GOOGLE_CLIENT_ID` env var (the server verifies ID tokens
   against it). Also create an **Android OAuth client** with the app package
   name (`com.rivo.app`) and the signing certificate SHA-1.
2. In the Android app, use **native** Google Sign-In (Credential Manager /
   Play services) to get an ID token, then `POST /api/auth/google`
   `{"idToken": "..."}`. The server verifies it, creates-or-links the user
   (by Google account, else by verified email; auto-generates a username for
   new users), and returns the same JWT as email login.
3. **Google blocks OAuth inside WebViews**, so the current WebView demo app
   cannot do Google sign-in in-page — the native sign-in step has to be
   added on the Android side and pass the ID token to this API.
4. Until step 1 is done, `POST /api/auth/google` returns
   `503 GOOGLE_NOT_CONFIGURED` and email+password remains the way in.

## Voice/video calls (WebRTC)

Calls work over Wi-Fi and mobile data. The **media itself is peer-to-peer**
(WebRTC in the Android app) — this server only does **signaling** over the
existing authenticated Socket.io connection (`call:invite`, `call:incoming`,
`call:accept`, `call:reject`, `call:end`, `call:signal` for SDP/ICE,
`call:busy`/`call:offline`; full contract in [API.md](API.md)) and stores
call history (`GET /api/calls`). No extra account or paid service is needed
to deploy or test this, and it does not block deployment.

**STUN vs TURN — read this before promising calls work everywhere:**

- The app gets its ICE servers from `GET /api/calls/ice-servers` (auth
  required). Out of the box that returns public Google **STUN** only.
- STUN is enough on most home Wi-Fi, but **STUN alone is not enough on some
  mobile networks**: carriers using CGNAT / symmetric NAT can block direct
  peer-to-peer paths, and those calls will ring but never connect (or fail
  to connect) without a **TURN** relay. This is a network limitation, not
  an app bug.
- To fix it, set `TURN_URL` + `TURN_USERNAME` + `TURN_CREDENTIAL` in the
  server environment (e.g. on Render) — no code change needed; the
  endpoint then includes TURN alongside STUN.
- **Free TURN options are limited:** free tiers from TURN providers
  typically cap relay bandwidth/users and can change or disappear, and
  relayed video eats bandwidth fast, so a free allowance may only cover
  light testing. Self-hosting coturn is possible later but needs its own
  server (it cannot run on Render's free web service). Budget/choose a
  provider when real users arrive; until then calls are best-effort,
  especially between two phones on mobile data.
- TURN credentials returned by the endpoint are visible to any logged-in
  user (WebRTC needs them on the device). Prefer short-lived/ephemeral
  TURN credentials from your provider if offered, and rotate static ones
  if abused.
- Calls only ring a recipient who is **currently connected** (app open /
  socket live). There is no push-notification wake-up yet (see
  Limitations), so a closed app shows as `call:offline` and the attempt is
  recorded as a missed call in history.
- Active-call state is **in memory on the single server instance** (like
  the Socket.io rooms): a server restart drops ringing/active calls, and
  scaling to multiple instances needs the Socket.io Redis adapter plus
  shared call state. Call *history* is in Postgres and survives restarts.

## Security basics included

- Passwords hashed with bcrypt (cost 12), never stored or returned in plain
  text; login errors don't reveal whether an email exists.
- JWT auth (7-day expiry by default) on every endpoint except register,
  login, Google login, forgot/reset password, health and the public
  website; Socket.io connections require the same JWT. Tokens carry a
  version claim plus a login-session id, so bans and password
  changes/resets revoke existing sessions at once and a single device
  can be revoked on its own. Login alerts and optional email two-step
  sign-in are built in (see above); passwords/codes/tokens are never
  logged.
- Admin endpoints require an admin account (`ADMIN_USERNAME` env or
  database flag); non-admins get 403. The admin panel escapes all user
  content and keeps its token in `sessionStorage`.
- Forgot-password codes are hashed, short-lived, attempt-limited, and
  the endpoint never reveals whether an email is registered.
- Rate limiting on auth endpoints (30 / 15 min / IP; forgot-password
  5 / 15 min / IP plus a per-account cooldown) and the API overall
  (token-protected video playback is exempt, since Range requests would
  otherwise exhaust the budget).
- Helmet security headers (stricter CSP on the website, inline-only
  allowance for the admin panel), configurable CORS, input validation
  on every field, request body capped at 36 MB (so a 25 MB subscriber
  base64 video fits), image values and decoded video/audio size-capped
  separately.
- Parameterized SQL everywhere (no string-built queries with user input).
- Google ID tokens verified server-side against `GOOGLE_CLIENT_ID`;
  unverified Google emails are rejected.

## Limitations / next steps (not in v1)

- **Media storage is Postgres:** post/story images are URLs or small
  base64 strings, uploaded reel videos are BYTEA rows capped at
  12 MB each (25 MB verified), music at 8 MB. Fine to start; move to
  object storage (e.g. Cloudflare R2 / S3) + CDN before many users —
  see "Reel video storage" above. Externally hosted reel `videoUrl`s
  are still accepted. (Local pg-mem note: uploads over 4 MB are
  appended in chunks; pg-mem's bytea concatenation can mangle
  non-UTF8 bytes locally, while production Postgres is exact.)
- **Music library is empty** until an admin adds licensed tracks;
  there is no bundled catalogue.
- **Blue-tick payment is manual** (Binance Pay/USDT transaction ID checked
  by an admin) — no payment gateway, no automatic renewal.
- **Email verification** is required for new password signups (see
  above); existing accounts are grandfathered. Email features need
  Brevo env vars to actually send mail.
- **No push notifications** (Firebase Cloud Messaging) — notifications are
  in-app + realtime only while connected.
- **Single server instance:** Socket.io rooms and active-call state are
  in-memory; scaling to multiple instances needs the Socket.io Redis
  adapter plus shared call state. A restart drops ringing/active calls
  (call history in Postgres survives).
- **Calls without TURN** may fail to connect on some mobile networks
  (CGNAT/symmetric NAT) — see "Voice/video calls" above. No server-side
  ring timeout: the app should time out unanswered calls and send
  `call:end` (disconnect also cleans a call up).
- Stories are filtered by `expires_at` on read; expired rows aren't deleted
  yet (add a periodic cleanup job).
- No analytics beyond the admin dashboard counts. Feed ordering is
  simple: verified authors first, then newest first, from followed
  accounts + own posts.

## Project layout

```
rivo-server/
  package.json
  .env.example      # copy to .env, fill in secrets (never commit .env)
  API.md            # every endpoint + Socket.io events
  src/
    server.js       # entry point (npm start)
    app.js          # Express app, all routes, Socket.io handlers
    admin.html      # self-contained admin panel page (GET /admin)
    logo.png        # ghost logo, served at /logo.png (app builder owns it)
    db.js           # Postgres (pg) or pg-mem local fallback + schema
  test/
    smoke.js        # npm test — full local end-to-end check
```
