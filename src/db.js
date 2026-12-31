'use strict';

/**
 * Database layer.
 *
 * Production: real PostgreSQL via `pg` when DATABASE_URL is set
 * (e.g. Neon free Postgres + Render free web service).
 *
 * Local/dev/test fallback: pg-mem, an in-memory emulation of Postgres.
 * The exact same SQL runs in both. Data in the fallback is lost when the
 * process stops — it is only for local development and smoke tests.
 */

async function createDb() {
  if (!process.env.DATABASE_URL && process.env.NODE_ENV === 'production') {
    throw new Error('DATABASE_URL environment variable is required in production');
  }
  let pool;
  let mode;

  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg');
    const useSsl =
      process.env.DATABASE_SSL === 'true' ||
      /sslmode=require/.test(process.env.DATABASE_URL) ||
      /\.neon\.tech|\.render\.com/.test(process.env.DATABASE_URL);
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: useSsl ? { rejectUnauthorized: false } : undefined,
      max: 10,
    });
    mode = 'postgres';
  } else {
    const { newDb, DataType } = require('pg-mem');
    const mem = newDb();
    // pg-mem has no native encode()/decode(), and passing a raw Buffer
    // parameter for a BYTEA column corrupts non-UTF8 bytes (it is
    // stringified). Real PostgreSQL has encode/decode built in, so the
    // app inserts media with decode($base64, 'base64'); registering the
    // same functions here makes the exact same SQL round-trip binary
    // data correctly on pg-mem too. Only affects the local fallback.
    mem.public.registerFunction({
      name: 'decode',
      args: [DataType.text, DataType.text],
      returns: DataType.bytea,
      implementation: (value, format) => (value == null ? null : Buffer.from(value, format)),
    });
    mem.public.registerFunction({
      name: 'encode',
      args: [DataType.bytea, DataType.text],
      returns: DataType.text,
      implementation: (value, format) => (value == null ? null : Buffer.from(value).toString(format)),
    });
    // Same story for octet_length(bytea), which real PostgreSQL has
    // built in and the admin stats query uses for media storage bytes.
    mem.public.registerFunction({
      name: 'octet_length',
      args: [DataType.bytea],
      returns: DataType.integer,
      implementation: (value) => (value == null ? null : Buffer.from(value).length),
    });
    // length(text) for the admin storage stats (avatar text bytes).
    mem.public.registerFunction({
      name: 'length',
      args: [DataType.text],
      returns: DataType.integer,
      implementation: (value) => (value == null ? null : String(value).length),
    });
    const pgAdapter = mem.adapters.createPg();
    pool = new pgAdapter.Pool();
    mode = 'pg-mem (in-memory, local only)';
  }

  const query = (text, params) => pool.query(text, params);

  await applySchema(query);

  return {
    pool,
    query,
    mode,
    async close() {
      if (pool && typeof pool.end === 'function') await pool.end();
    },
  };
}

/**
 * Schema = base tables + additive migrations, run on every boot.
 * Every statement is idempotent and backward-compatible on real
 * PostgreSQL: CREATE TABLE/INDEX IF NOT EXISTS, ALTER TABLE ... ADD
 * COLUMN IF NOT EXISTS, and backfills that only touch NULLs. Nothing
 * is dropped, renamed, or rewritten, so live data keeps working.
 * applyMigrations is exported so tests can run just the additive
 * part against a simulated old-schema database (pg-mem cannot
 * re-run CREATE TABLE IF NOT EXISTS over an existing constrained
 * table; real PostgreSQL treats it as a no-op, as on every restart
 * of the live server).
 */
const BASE_SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      username TEXT NOT NULL UNIQUE,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT,
      google_sub TEXT UNIQUE,
      bio TEXT NOT NULL DEFAULT '',
      avatar_url TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS follows (
      follower_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      following_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (follower_id, following_id)
    );
    CREATE TABLE IF NOT EXISTS posts (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      caption TEXT NOT NULL DEFAULT '',
      image_url TEXT,
      media_type TEXT NOT NULL DEFAULT 'image',
      video_url TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS likes (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, post_id)
    );
    CREATE TABLE IF NOT EXISTS comments (
      id SERIAL PRIMARY KEY,
      post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS stories (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      image_url TEXT,
      caption TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at TIMESTAMPTZ NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id SERIAL PRIMARY KEY,
      sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      recipient_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      is_read BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      call_event TEXT
    );
    CREATE TABLE IF NOT EXISTS notifications (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      actor_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      post_id INTEGER REFERENCES posts(id) ON DELETE CASCADE,
      message_id INTEGER REFERENCES messages(id) ON DELETE CASCADE,
      is_read BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_posts_user_created ON posts(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_posts_created ON posts(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_comments_post ON comments(post_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_messages_pair ON messages(sender_id, recipient_id, created_at);
    -- Message requests (0.0.142): non-friends (not mutual follow)
    -- land in Requests until the recipient accepts.
    CREATE TABLE IF NOT EXISTS message_requests (
      sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      recipient_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (sender_id, recipient_id)
    );
    CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS calls (
      id SERIAL PRIMARY KEY,
      caller_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      callee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      ended_at TIMESTAMPTZ,
      answered_at TIMESTAMPTZ,
      duration_sec INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_stories_expires ON stories(expires_at);
    CREATE INDEX IF NOT EXISTS idx_calls_caller_created ON calls(caller_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_calls_callee_created ON calls(callee_id, created_at DESC);

`;

const MIGRATIONS_SQL = `
    -- v2.2 additions. The live database already has real user data, so
    -- every change here is backward-compatible: new tables use
    -- CREATE TABLE IF NOT EXISTS and new columns on existing tables use
    -- ALTER TABLE ... ADD COLUMN IF NOT EXISTS (supported by both real
    -- PostgreSQL and pg-mem). Existing rows get NULL / the column
    -- default; nothing is dropped, renamed, or rewritten.

    -- Uploaded media (reel videos). data is the raw file bytes (BYTEA).
    CREATE TABLE IF NOT EXISTS media (
      id SERIAL PRIMARY KEY,
      owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      access_token TEXT NOT NULL,
      data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_media_owner ON media(owner_id, created_at DESC);

    -- Group chat. Separate from the 1-to-1 messages table, which is
    -- not altered.
    CREATE TABLE IF NOT EXISTS groups (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      created_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS group_members (
      group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_read_at TIMESTAMPTZ,
      PRIMARY KEY (group_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS group_messages (
      id SERIAL PRIMARY KEY,
      group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_group_members_user ON group_members(user_id);
    CREATE INDEX IF NOT EXISTS idx_group_messages_group ON group_messages(group_id, created_at DESC);

    -- New columns on existing tables (cover photo, reel media/views,
    -- group notifications). media/groups must exist before these FKs.
    ALTER TABLE users ADD COLUMN IF NOT EXISTS cover_url TEXT;
    -- 0.01.167: group chat media/file attachments (gallery sheet).
    ALTER TABLE group_messages ADD COLUMN IF NOT EXISTS attachment_url TEXT;
    ALTER TABLE group_messages ADD COLUMN IF NOT EXISTS attachment_name TEXT;
    ALTER TABLE group_messages ADD COLUMN IF NOT EXISTS attachment_type TEXT;
    -- 0.01.167 call-event columns: see BEST_EFFORT_MIGRATION_SQL below.
    -- Editable profile sections (intro/pinned, personal, work,
    -- education, hobbies, interests, travel, links, contact) as one
    -- sanitized JSON document; each section carries its own privacy
    -- (public / friends / only_me) enforced in app.js.
    ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_details TEXT NOT NULL DEFAULT '{}';
    UPDATE users SET profile_details = '{}' WHERE profile_details IS NULL;
    ALTER TABLE posts ADD COLUMN IF NOT EXISTS media_id INTEGER REFERENCES media(id) ON DELETE SET NULL;
    ALTER TABLE posts ADD COLUMN IF NOT EXISTS views_count INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE notifications ADD COLUMN IF NOT EXISTS group_id INTEGER REFERENCES groups(id) ON DELETE CASCADE;
    -- Real PostgreSQL fills existing rows with the DEFAULT 0 above, so
    -- this backfill matches nothing there; it only guards any row that
    -- somehow has a NULL views_count. (Reads/increments also COALESCE.)
    UPDATE posts SET views_count = 0 WHERE views_count IS NULL;

    -- Admin / moderation / password-reset additions. Same additive
    -- rules as above: existing users become non-admin, not banned,
    -- token_version 0 (which is also how pre-existing JWTs without a
    -- tv claim are treated, so current logins keep working).
    ALTER TABLE users ADD COLUMN IF NOT EXISTS is_admin BOOLEAN NOT NULL DEFAULT false;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS banned BOOLEAN NOT NULL DEFAULT false;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0;
    UPDATE users SET is_admin = false WHERE is_admin IS NULL;
    UPDATE users SET banned = false WHERE banned IS NULL;
    UPDATE users SET token_version = 0 WHERE token_version IS NULL;

    -- Announcement notifications carry a title/body; text holds the
    -- combined title + body the app renders. Older notification rows
    -- keep NULLs here. actor_id stays NOT NULL: announcements are
    -- sent as the admin who posted them.
    ALTER TABLE notifications ADD COLUMN IF NOT EXISTS title TEXT;
    ALTER TABLE notifications ADD COLUMN IF NOT EXISTS body TEXT;
    ALTER TABLE notifications ADD COLUMN IF NOT EXISTS text TEXT;

    -- Forgot-password codes: one live code per user, stored only as
    -- a SHA-256 hash, short expiry, attempt counter for lockout.
    CREATE TABLE IF NOT EXISTS password_resets (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      code_hash TEXT NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- v2.5 additions. Same additive rules: new tables + new nullable /
    -- defaulted columns only. Existing posts/stories become 'public'
    -- (what they effectively were), existing users are unverified
    -- (verified_until NULL) unless admin / ADMIN_USERNAME.

    -- Blue-tick subscription expiry. NULL = never subscribed.
    ALTER TABLE users ADD COLUMN IF NOT EXISTS verified_until TIMESTAMPTZ;

    -- Music tracks. owner_id NULL = library track (added by an admin
    -- with a licence note); non-NULL = that user's own upload, visible
    -- only to them. data is the raw audio bytes (BYTEA), streamed with
    -- the same unguessable-token + Range pattern as media. The library
    -- ships EMPTY: no track is seeded without a verifiable licence.
    CREATE TABLE IF NOT EXISTS music_tracks (
      id SERIAL PRIMARY KEY,
      owner_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      artist TEXT NOT NULL DEFAULT '',
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      access_token TEXT NOT NULL,
      licence TEXT,
      data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_music_owner ON music_tracks(owner_id, created_at DESC);

    -- Post/story privacy ('public' | 'followers' | 'private') and the
    -- attached music track. music_tracks must exist before these FKs;
    -- deleting a track detaches it from posts/stories (SET NULL).
    ALTER TABLE posts ADD COLUMN IF NOT EXISTS privacy TEXT NOT NULL DEFAULT 'public';
    ALTER TABLE posts ADD COLUMN IF NOT EXISTS music_id INTEGER REFERENCES music_tracks(id) ON DELETE SET NULL;
    UPDATE posts SET privacy = 'public' WHERE privacy IS NULL;
    ALTER TABLE stories ADD COLUMN IF NOT EXISTS privacy TEXT NOT NULL DEFAULT 'public';
    ALTER TABLE stories ADD COLUMN IF NOT EXISTS music_id INTEGER REFERENCES music_tracks(id) ON DELETE SET NULL;
    UPDATE stories SET privacy = 'public' WHERE privacy IS NULL;

    -- Saved (bookmarked) posts.
    CREATE TABLE IF NOT EXISTS saved_posts (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, post_id)
    );

    -- Key/value settings edited from the admin panel (subscription
    -- USD price, Binance/USDT payment details, latest app version...).
    -- Values are stored as text and typed in app.js; missing keys use
    -- the documented defaults, so no seed rows are required.
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- Manual blue-tick payment requests (Binance/USDT, verified by an
    -- admin against the transaction id). amount is the price snapshot
    -- at request time. Duplicate-trxid and one-pending rules are
    -- enforced in app.js (a partial unique index would also work on
    -- real PostgreSQL, but the app-level check gives a clean 409).
    CREATE TABLE IF NOT EXISTS payment_requests (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      method TEXT NOT NULL,
      trxid TEXT NOT NULL,
      sender_number TEXT NOT NULL,
      amount NUMERIC(12,2) NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      note TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      reviewed_at TIMESTAMPTZ,
      reviewed_by INTEGER REFERENCES users(id) ON DELETE SET NULL
    );
    -- USD amounts need decimals ($0.99); older rows were whole BDT.
    ALTER TABLE payment_requests ALTER COLUMN amount TYPE NUMERIC(12,2);
    -- Subscription plan length (1, 2 or 12 months); old rows = 1.
    ALTER TABLE payment_requests ADD COLUMN IF NOT EXISTS plan_months INTEGER NOT NULL DEFAULT 1;
    CREATE INDEX IF NOT EXISTS idx_payments_status ON payment_requests(status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_payments_user ON payment_requests(user_id, created_at DESC);

    -- User reports against a post or a user. target_id has no FK
    -- because it points at two different tables; the admin list
    -- resolves it and tolerates a since-deleted target.
    CREATE TABLE IF NOT EXISTS reports (
      id SERIAL PRIMARY KEY,
      reporter_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      target_type TEXT NOT NULL,
      target_id INTEGER NOT NULL,
      reason TEXT NOT NULL,
      note TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      reviewed_at TIMESTAMPTZ,
      reviewed_by INTEGER REFERENCES users(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_reports_status ON reports(status, created_at DESC);

    -- Blocks. Blocking also removes follows in both directions
    -- (app.js); the row itself drives follow/message/call refusal and
    -- feed/reels/search hiding.
    CREATE TABLE IF NOT EXISTS blocks (
      blocker_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      blocked_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (blocker_id, blocked_id)
    );
    CREATE INDEX IF NOT EXISTS idx_blocks_blocked ON blocks(blocked_id);

    -- Account security: login sessions + email two-step + alerts.
    -- Existing users get login alerts ON and two-step OFF (opt-in).
    ALTER TABLE users ADD COLUMN IF NOT EXISTS login_alerts BOOLEAN NOT NULL DEFAULT true;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS two_step_email BOOLEAN NOT NULL DEFAULT false;
    UPDATE users SET login_alerts = true WHERE login_alerts IS NULL;
    UPDATE users SET two_step_email = false WHERE two_step_email IS NULL;

    -- Demo followers: an admin-set count added to the displayed
    -- follower total only. No fake follower rows/people are created;
    -- the followers list always shows real followers only.
    ALTER TABLE users ADD COLUMN IF NOT EXISTS demo_followers INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ;
    UPDATE users SET demo_followers = 0 WHERE demo_followers IS NULL;

    -- One row per login (JWT jti = id). Legacy tokens without a jti
    -- have no row and keep working under the token_version rules.
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      device_label TEXT NOT NULL DEFAULT 'Unknown device',
      ip TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_active_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      revoked_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id, created_at DESC);

    -- Device block (0.0.152): one row per (user, device). device_hash
    -- is SHA-256 of ANDROID_ID (app) or of a web UUID; raw ids never
    -- stored. blocked_devices blocks the phone itself, any account.
    CREATE TABLE IF NOT EXISTS user_devices (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      device_hash TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT '',
      platform TEXT NOT NULL DEFAULT 'android',
      last_ip TEXT,
      first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, device_hash)
    );
    CREATE INDEX IF NOT EXISTS idx_user_devices_hash ON user_devices(device_hash);
    CREATE INDEX IF NOT EXISTS idx_user_devices_seen ON user_devices(last_seen_at DESC);
    CREATE TABLE IF NOT EXISTS blocked_devices (
      device_hash TEXT PRIMARY KEY,
      reason TEXT NOT NULL DEFAULT '',
      blocked_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- Email two-step login codes: same shape as password_resets
    -- (hashed, short expiry, attempt counter), separate table so a
    -- login code can never be used as a password-reset code.
    CREATE TABLE IF NOT EXISTS login_codes (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      code_hash TEXT NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- People-you-may-know dismissals: one row per (user, dismissed
    -- user) pair; dismissed users stop appearing in that user's
    -- suggestions. Suggestions themselves are computed live from
    -- real users/follows, nothing is seeded.
    CREATE TABLE IF NOT EXISTS suggestion_dismissals (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      dismissed_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, dismissed_user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_suggestion_dismissals_dismissed
      ON suggestion_dismissals(dismissed_user_id);

    -- Ads: created only by admins from the panel, labelled "Ad" in
    -- the app. image_url is an http(s) URL, a data image, or an
    -- uploaded /api/media/<id>?t=... path. starts_at/ends_at are an
    -- optional display window (NULL = open-ended). impressions and
    -- clicks are real counters incremented by the app endpoints.
    CREATE TABLE IF NOT EXISTS ads (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      image_url TEXT,
      link_url TEXT NOT NULL,
      cta_text TEXT NOT NULL DEFAULT 'Learn more',
      active BOOLEAN NOT NULL DEFAULT true,
      starts_at TIMESTAMPTZ,
      ends_at TIMESTAMPTZ,
      impressions BIGINT NOT NULL DEFAULT 0,
      clicks BIGINT NOT NULL DEFAULT 0,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_ads_active_created ON ads(active, created_at DESC);

    -- Security-hardening additions (additive/idempotent).
    ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT false;
    UPDATE users SET email_verified = false WHERE email_verified IS NULL;
    -- Rolling failed-code-guess ledger (survives code regeneration).
    CREATE TABLE IF NOT EXISTS code_attempt_events (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      failed_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_code_attempts_user_time
      ON code_attempt_events(user_id, kind, failed_at DESC);
    -- Per-user-per-day view/ad counter dedupe.
    CREATE TABLE IF NOT EXISTS counter_events (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      target_id INTEGER NOT NULL,
      day TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, kind, target_id, day)
    );
    -- Normalize payment trxids so the partial unique index below is
    -- case-insensitive in effect.
    UPDATE payment_requests SET trxid = upper(trxid)
     WHERE trxid <> upper(trxid);

    -- Admin expansion: featured (pinned/boosted in feed) posts and a
    -- real audit log of admin mutations. Actor username is snapshotted
    -- so history survives the admin account being deleted.
    ALTER TABLE posts ADD COLUMN IF NOT EXISTS featured BOOLEAN NOT NULL DEFAULT false;
    UPDATE posts SET featured = false WHERE featured IS NULL;
    CREATE INDEX IF NOT EXISTS idx_posts_featured_created
      ON posts(featured, created_at DESC);
    CREATE TABLE IF NOT EXISTS admin_audit_log (
      id SERIAL PRIMARY KEY,
      actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      actor_username TEXT NOT NULL DEFAULT '',
      action TEXT NOT NULL,
      target_type TEXT,
      target_id INTEGER,
      detail TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_admin_audit_created
      ON admin_audit_log(created_at DESC, id DESC);

    -- S3 object storage for new media/music uploads. storage_key is
    -- the object key in the configured bucket; NULL means the bytes
    -- live in the data BYTEA column (all pre-S3 rows, and the
    -- fallback when S3 is unset or an upload to it fails). S3 rows
    -- keep data as an empty bytea. Old rows are never rewritten.
    ALTER TABLE media ADD COLUMN IF NOT EXISTS storage_key TEXT;
    ALTER TABLE music_tracks ADD COLUMN IF NOT EXISTS storage_key TEXT;

    -- v5.3 social features (additive).
    ALTER TABLE likes ADD COLUMN IF NOT EXISTS reaction TEXT NOT NULL DEFAULT 'like';
    UPDATE likes SET reaction = 'like' WHERE reaction IS NULL;
    ALTER TABLE comments ADD COLUMN IF NOT EXISTS parent_id INTEGER REFERENCES comments(id) ON DELETE CASCADE;
    ALTER TABLE comments ADD COLUMN IF NOT EXISTS pinned BOOLEAN NOT NULL DEFAULT false;
    UPDATE comments SET pinned = false WHERE pinned IS NULL;
    CREATE TABLE IF NOT EXISTS comment_likes (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      comment_id INTEGER NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, comment_id)
    );
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS reply_to_id INTEGER REFERENCES messages(id) ON DELETE SET NULL;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS audio_url TEXT;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS audio_duration INTEGER;
    CREATE TABLE IF NOT EXISTS message_reactions (
      message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      reaction TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (message_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS story_likes (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      story_id INTEGER NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, story_id)
    );
    CREATE TABLE IF NOT EXISTS close_friends (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      friend_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, friend_id)
    );
    ALTER TABLE users ADD COLUMN IF NOT EXISTS hide_like_counts BOOLEAN NOT NULL DEFAULT false;
    UPDATE users SET hide_like_counts = false WHERE hide_like_counts IS NULL;
    CREATE TABLE IF NOT EXISTS saved_collections (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS collection_posts (
      collection_id INTEGER NOT NULL REFERENCES saved_collections(id) ON DELETE CASCADE,
      post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (collection_id, post_id)
    );
    CREATE TABLE IF NOT EXISTS post_drafts (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      caption TEXT NOT NULL DEFAULT '',
      image_url TEXT,
      privacy TEXT NOT NULL DEFAULT 'public',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE posts ADD COLUMN IF NOT EXISTS publish_at TIMESTAMPTZ;

    ALTER TABLE posts ADD COLUMN IF NOT EXISTS repost_of_id INTEGER REFERENCES posts(id) ON DELETE SET NULL;
    ALTER TABLE posts ADD COLUMN IF NOT EXISTS video_edit JSONB;
    CREATE TABLE IF NOT EXISTS favourite_posts (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, post_id)
    );
    ALTER TABLE users ADD COLUMN IF NOT EXISTS is_private BOOLEAN NOT NULL DEFAULT false;
    UPDATE users SET is_private = false WHERE is_private IS NULL;
    CREATE TABLE IF NOT EXISTS follow_requests (
      requester_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      target_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (requester_id, target_id)
    );
    CREATE TABLE IF NOT EXISTS poll_options (
      id SERIAL PRIMARY KEY,
      post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS poll_votes (
      post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      option_id INTEGER NOT NULL REFERENCES poll_options(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (post_id, user_id)
    );
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS attachment_url TEXT;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS attachment_name TEXT;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS attachment_type TEXT;

    -- Signup email verification (v6.0). A password signup is stored
    -- here, NOT in users, until the emailed 6-digit code is confirmed:
    -- no active/searchable account and no login token exist before
    -- that. Existing users are untouched (grandfathered), and Google
    -- signups are created directly with email_verified = true because
    -- Google has already verified the address. Pending rows expire
    -- after 24 hours so an abandoned signup cannot hold a username
    -- or email forever. Codes are SHA-256 hashed, expire in
    -- 10 minutes, allow 5 guesses, and resends are cooldown/cap
    -- limited in app.js (send_count within send_window_started_at).
    CREATE TABLE IF NOT EXISTS pending_registrations (
      email TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      code_expires_at TIMESTAMPTZ NOT NULL,
      code_attempts INTEGER NOT NULL DEFAULT 0,
      code_sent_at TIMESTAMPTZ,
      send_count INTEGER NOT NULL DEFAULT 0,
      send_window_started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_pending_registrations_expires
      ON pending_registrations(expires_at);

    -- AI members (v6.1): clearly-labelled AI profiles seeded by app.js.
    -- is_ai drives the AI badge everywhere; ai_key is the stable seed id.
    ALTER TABLE users ADD COLUMN IF NOT EXISTS is_ai BOOLEAN NOT NULL DEFAULT false;
    UPDATE users SET is_ai = false WHERE is_ai IS NULL;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS ai_key TEXT;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_ai_key ON users(ai_key) WHERE ai_key IS NOT NULL;
    -- Mutes: muted authors' posts/comments are hidden for the muter and
    -- AI members do not reply to someone who muted them.
    CREATE TABLE IF NOT EXISTS mutes (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      muted_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, muted_id)
    );

    -- Achievement badges (0.0.139): earned badges start 'claimable'
    -- (with a claim notification) and become 'claimed' when the user
    -- claims them; only claimed badges show in the profile collection
    -- below the name. users.selected_badge is the ONE claimed badge
    -- the user pinned beside their name everywhere (NULL = none).
    CREATE TABLE IF NOT EXISTS user_badges (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      badge_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'claimable',
      source TEXT NOT NULL DEFAULT 'rule',
      earned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      claimed_at TIMESTAMPTZ,
      PRIMARY KEY (user_id, badge_id)
    );
    CREATE INDEX IF NOT EXISTS idx_user_badges_user ON user_badges(user_id, status);
    ALTER TABLE users ADD COLUMN IF NOT EXISTS selected_badge TEXT;
    -- Profile badge show/hide customize (0.0.142): whole collection
    -- on/off + per-badge hidden list (JSON array of badge ids).
    ALTER TABLE users ADD COLUMN IF NOT EXISTS show_badges BOOLEAN NOT NULL DEFAULT true;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS hidden_badges TEXT NOT NULL DEFAULT '[]';
    -- Premium (blue-tick plan) animated sticker beside the name.
    ALTER TABLE users ADD COLUMN IF NOT EXISTS name_sticker TEXT;
    -- Premium avatar decoration id (original frame/hanging effect).
    ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_decoration TEXT;
    ALTER TABLE notifications ADD COLUMN IF NOT EXISTS badge_id TEXT;
    -- Admin-made profile stickers (0.0.146): owner creates them in
    -- the admin panel (uploaded transparent image or drawn style +
    -- colors), users wear one on their profile pic via
    -- users.avatar_decoration. Built-in stickers stay in badges.js.
    CREATE TABLE IF NOT EXISTS profile_stickers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'image',
      colors TEXT NOT NULL DEFAULT '["#22d3ee","#a855f7","#ec4899"]',
      image_url TEXT,
      position TEXT NOT NULL DEFAULT 'top',
      size INTEGER NOT NULL DEFAULT 100,
      animation TEXT NOT NULL DEFAULT 'bob',
      premium_only BOOLEAN NOT NULL DEFAULT true,
      active BOOLEAN NOT NULL DEFAULT true,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_profile_stickers_active
      ON profile_stickers(active, sort_order, created_at);
    -- 0.0.155: favorite contacts (starred chats, per user) and
    -- message translation cache (same text+language translated once).
    CREATE TABLE IF NOT EXISTS favorite_contacts (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      contact_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, contact_id)
    );
    ALTER TABLE users ADD COLUMN IF NOT EXISTS hide_last_seen BOOLEAN NOT NULL DEFAULT false;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS read_receipts BOOLEAN NOT NULL DEFAULT true;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
    ALTER TABLE groups ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';
    ALTER TABLE groups ADD COLUMN IF NOT EXISTS invite_code TEXT;
    ALTER TABLE groups ADD COLUMN IF NOT EXISTS only_admins_add BOOLEAN NOT NULL DEFAULT false;
    ALTER TABLE group_members ADD COLUMN IF NOT EXISTS is_admin BOOLEAN NOT NULL DEFAULT false;
    ALTER TABLE stories ADD COLUMN IF NOT EXISTS story_text TEXT;
    ALTER TABLE stories ADD COLUMN IF NOT EXISTS bg_color TEXT;
    CREATE TABLE IF NOT EXISTS chat_settings (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      partner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      archived BOOLEAN NOT NULL DEFAULT false,
      pinned BOOLEAN NOT NULL DEFAULT false,
      marked_unread BOOLEAN NOT NULL DEFAULT false,
      disappearing_hours INTEGER NOT NULL DEFAULT 0,
      wallpaper TEXT,
      PRIMARY KEY (user_id, partner_id)
    );
    CREATE TABLE IF NOT EXISTS message_marks (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL DEFAULT 'dm',
      message_id INTEGER NOT NULL,
      mark TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, kind, message_id, mark)
    );
    CREATE TABLE IF NOT EXISTS story_views (
      story_id INTEGER NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (story_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS translation_cache (
      cache_key TEXT PRIMARY KEY,
      target_lang TEXT NOT NULL,
      translated_text TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- 0.01.156: complete per-user settings (JSONB), restricted list,
    -- tag review, search/watch history, account deactivation.
    CREATE TABLE IF NOT EXISTS user_settings (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      settings JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS restricted_users (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      restricted_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, restricted_id)
    );
    CREATE TABLE IF NOT EXISTS tag_reviews (
      id SERIAL PRIMARY KEY,
      post_id INTEGER REFERENCES posts(id) ON DELETE CASCADE,
      tagged_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      tagger_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (post_id, tagged_user_id)
    );
    CREATE TABLE IF NOT EXISTS search_history (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      query TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS watch_history (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      post_id INTEGER REFERENCES posts(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (user_id, post_id)
    );
    ALTER TABLE users ADD COLUMN IF NOT EXISTS deactivated BOOLEAN NOT NULL DEFAULT false;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS date_of_birth TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS gender TEXT NOT NULL DEFAULT '';
    ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT NOT NULL DEFAULT '';

    CREATE TABLE IF NOT EXISTS custom_badges (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
      icon_url TEXT, color TEXT NOT NULL DEFAULT '#16a34a',
      category TEXT NOT NULL DEFAULT 'special', rarity TEXT NOT NULL DEFAULT 'rare',
      active BOOLEAN NOT NULL DEFAULT true, created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS badge_history (
      id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      badge_id TEXT NOT NULL, action TEXT NOT NULL, actor_id INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE user_badges ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;

    CREATE TABLE IF NOT EXISTS user_decorations (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      deco_id TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'shop',
      expires_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, deco_id)
    );
    CREATE TABLE IF NOT EXISTS deco_favorites (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      deco_id TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, deco_id)
    );
    CREATE TABLE IF NOT EXISTS deco_usage (
      deco_id TEXT PRIMARY KEY, uses INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS animated_avatars (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT 'animated',
      premium_only BOOLEAN NOT NULL DEFAULT false,
      status TEXT NOT NULL DEFAULT 'draft',
      original_url TEXT, cutout_url TEXT, animated_url TEXT, thumbnail_url TEXT,
      format TEXT, settings JSONB NOT NULL DEFAULT '{}'::jsonb,
      sticker_id TEXT,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS fcm_tokens (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      platform TEXT NOT NULL DEFAULT 'android',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_fcm_tokens_user ON fcm_tokens (user_id);
    CREATE TABLE IF NOT EXISTS fcm_sent (
      dedupe_key TEXT PRIMARY KEY,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS coin_balances (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      balance INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS coin_transactions (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      delta INTEGER NOT NULL, balance_after INTEGER NOT NULL,
      type TEXT NOT NULL, ref TEXT, note TEXT,
      actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_coin_tx_user ON coin_transactions (user_id, id DESC);
    CREATE TABLE IF NOT EXISTS shop_items (
      id SERIAL PRIMARY KEY,
      slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '', category TEXT NOT NULL,
      price_coins INTEGER NOT NULL DEFAULT 0,
      premium_only BOOLEAN NOT NULL DEFAULT false,
      status TEXT NOT NULL DEFAULT 'published',
      featured BOOLEAN NOT NULL DEFAULT false,
      limited_until TIMESTAMPTZ, purchase_limit INTEGER,
      exclusive BOOLEAN NOT NULL DEFAULT false,
      image_url TEXT, video_url TEXT, effect TEXT, colors TEXT,
      equip_type TEXT NOT NULL, equip_id TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS user_inventory (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      item_id INTEGER NOT NULL REFERENCES shop_items(id) ON DELETE CASCADE,
      source TEXT NOT NULL DEFAULT 'purchase',
      equipped BOOLEAN NOT NULL DEFAULT false,
      revoked BOOLEAN NOT NULL DEFAULT false, revoke_reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, item_id)
    );
    CREATE TABLE IF NOT EXISTS item_gifts (
      id SERIAL PRIMARY KEY,
      from_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      to_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      item_id INTEGER NOT NULL REFERENCES shop_items(id) ON DELETE CASCADE,
      message TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS item_bans (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      item_id INTEGER NOT NULL REFERENCES shop_items(id) ON DELETE CASCADE,
      reason TEXT, active BOOLEAN NOT NULL DEFAULT true,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, item_id)
    );
    CREATE TABLE IF NOT EXISTS coin_requests (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      amount INTEGER NOT NULL, note TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      decided_at TIMESTAMPTZ
    );
    ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_effect TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS name_color TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_bg TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_bg_video TEXT;
`;

// Partial unique indexes are created separately and best-effort: if a
// legacy live database already contains duplicates, index creation
// would fail and must not stop the server booting (app-level checks
// still enforce the rules; an admin can clean duplicates and the
// index will be created on the next boot).
// 0.01.167: call event cards. These ALTERs target base-schema tables
// (messages/calls) that a simulated old-schema test DB may not have
// yet, so they run best-effort like the partial indexes: on the real
// live DB both tables exist and the columns are added; a failure is
// logged, never fatal to boot.
const BEST_EFFORT_MIGRATION_SQL = [
  'ALTER TABLE messages ADD COLUMN IF NOT EXISTS call_event TEXT',
  'ALTER TABLE calls ADD COLUMN IF NOT EXISTS answered_at TIMESTAMPTZ',
  'ALTER TABLE calls ADD COLUMN IF NOT EXISTS duration_sec INTEGER',
];

const PARTIAL_INDEX_SQL = [
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_trxid_unique
     ON payment_requests(trxid) WHERE status <> 'rejected'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_one_pending
     ON payment_requests(user_id) WHERE status = 'pending'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_reports_one_open
     ON reports(reporter_id, target_type, target_id) WHERE status = 'open'`,
];

async function applyMigrations(query) {
  await query(MIGRATIONS_SQL);
  for (const sql of BEST_EFFORT_MIGRATION_SQL) {
    try {
      await query(sql);
    } catch (err) {
      console.warn('[rivo] best-effort migration skipped:', err.message);
    }
  }
  for (const sql of PARTIAL_INDEX_SQL) {
    try {
      await query(sql);
    } catch (err) {
      console.warn('[rivo] could not create partial unique index (legacy duplicates?):', err.message);
    }
  }
}

async function applySchema(query) {
  await query(BASE_SCHEMA_SQL);
  await applyMigrations(query);
}

module.exports = { createDb, applySchema, applyMigrations };
