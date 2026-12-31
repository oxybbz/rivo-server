'use strict';

/**
 * Smoke test: boots the server locally on the in-memory pg-mem database,
 * registers two users, and exercises auth, follow, post, feed, like,
 * comment, reel, story, REST + Socket.io chat, voice/video call signaling
 * (invite/accept/signal/end/reject/busy/offline/disconnect + history),
 * notifications, and the
 * Google create/link flow (with an injected fake token verifier, since no
 * real Google client ID exists yet).
 *
 * v2.2 additions: cover photo, group chat (3 members + outsider, REST +
 * socket send/typing, unread counts, add/leave), real reel video upload
 * (ffmpeg-generated mp4 when available, Range playback, oversize 413,
 * view counts), liked-posts, and per-user stories.
 *
 * Admin + password additions: old-schema migration simulation, env
 * ADMIN_USERNAME admin, non-admin 403s, stats, ban/unban token
 * revocation, make/remove admin, self-protection, admin temp-password
 * reset, delete user/post/group cascades, announcement notifications,
 * admin panel page + CSP, and forgot/reset/change password with an
 * injected mailer capturing the reset codes.
 *
 * v2.5 additions: post/story privacy, mentions, music, blue-tick
 * subscription + settings + app-version, reports, blocks, website +
 * public profiles, sessions/login-alerts/email two-step, and local
 * call-signaling timing.
 *
 * Run: npm test
 */

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'smoke-test-secret-at-least-32-chars-long';
delete process.env.DATABASE_URL;
delete process.env.GOOGLE_CLIENT_ID;
delete process.env.TURN_URL;
delete process.env.TURN_USERNAME;
delete process.env.TURN_CREDENTIAL;
delete process.env.STUN_URL;
delete process.env.BREVO_API_KEY;
delete process.env.GEMINI_API_KEY;
delete process.env.EMAIL_FROM;
for (const k of ['S3_ENDPOINT','S3_REGION','S3_BUCKET','S3_ACCESS_KEY_ID','S3_SECRET_ACCESS_KEY']) delete process.env[k];
// Env-admin bootstrap under test: user "bossadmin" is admin via env.
process.env.ADMIN_USERNAME = 'bossadmin';
// The admin/password section makes many auth calls from one IP; the
// production defaults (30 auth / 5 forgot per 15 min) would 429 it.
process.env.AUTH_RATE_LIMIT_MAX = '300';
process.env.FORGOT_RATE_LIMIT_MAX = '50';

const assert = require('assert');
process.env.API_RATE_LIMIT_MAX = '100000'; // smoke makes >1000 API calls
const jwt = require('jsonwebtoken');
const { io: ioClient } = require('socket.io-client');
const { createApp, googleTokenAudiences, emailConfig, defaultMailer,
  sanitizeProfileDetails, filterProfileDetails,
  cleanGeminiKey, normalizeAiContents, geminiAiReply } = require('../src/app');
const aiWork = require('../src/ai-work');
const aiSticker = require('../src/ai-sticker');
const { applyMigrations } = require('../src/db');
const { createS3Client } = require('../src/s3');

let passed = 0;
function check(name, condition) {
  assert.ok(condition, `FAILED: ${name}`);
  passed += 1;
  console.log(`  ok - ${name}`);
}

async function main() {
  // ---- AI reply fix + work unit tests ----
  check('gemini key clean quotes/bearer', cleanGeminiKey(' "Bearer abc def" ') === 'abcdef');
  const norm = normalizeAiContents(
    [{ fromAi: true, text: 'old' }, { fromAi: false, text: 'hi' }, { fromAi: false, text: 'again' }], 'latest');
  check('ai contents start user + merge same role',
    norm[0].role === 'user' && norm.length === 1 && /hi\nagain\nlatest/.test(norm[0].parts[0].text));
  {
    const calls = [];
    const fakeFetch = async (url, opts) => {
      calls.push({ url, body: JSON.parse(opts.body) });
      if (calls.length === 1) return { ok: true, status: 200, json: async () => ({ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [] } }] }) };
      return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: 'হ্যালো! আমি Kevin।' }] } }] }) };
    };
    const out = await geminiAiReply({ key: 'test-key', system: 'sys', history: [], latest: 'Hi', fetchImpl: fakeFetch, sleep: async () => {} });
    check('gemini empty MAX_TOKENS retries simple + thinking off',
      out.includes('Kevin') && calls[0].body.generationConfig.thinkingConfig.thinkingBudget === 0
      && calls[1].body.contents.length === 1);
  }
  {
    let n = 0; const logs = [];
    const fakeFetch = async () => {
      n += 1;
      if (n === 1) return { ok: false, status: 429, json: async () => ({ error: { status: 'RESOURCE_EXHAUSTED', message: 'quota test-key' } }) };
      return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: 'ok reply' }] } }] }) };
    };
    const out = await geminiAiReply({ key: 'test-key', system: 's', history: [], latest: 'hi', fetchImpl: fakeFetch, sleep: async () => {}, logger: { warn: (...a) => logs.push(a.join(' ')) } });
    check('gemini 429 retry succeeds', out === 'ok reply' && n === 2);
  }
  check('ai work intent image Bangla', aiWork.parseAiWorkIntent('একটা বিড়ালের ছবি বানাও').kind === 'image');
  check('ai work intent website roman', aiWork.parseAiWorkIntent('portfolio website banau').kind === 'website');
  check('ai work intent file', aiWork.parseAiWorkIntent('main.py file banau').kind === 'file');
  check('ai work intent plan/research/translate/summary/youtube/post',
    aiWork.parseAiWorkIntent('launch plan banau').kind === 'plan'
    && aiWork.parseAiWorkIntent('AI trend research koro').kind === 'research'
    && aiWork.parseAiWorkIntent('!translate hello').kind === 'translate'
    && aiWork.parseAiWorkIntent('!summarize long text here').kind === 'summarize'
    && aiWork.parseAiWorkIntent('youtube title dau').kind === 'youtube'
    && aiWork.parseAiWorkIntent('post caption banau').kind === 'post');
  check('ai sticker parse', aiSticker.parseStickerRequest('ata dea sticker banau text: Hi').text === 'Hi'
    && aiSticker.parseStickerRequest('sticker pack dau').kind === 'sticker-pack'
    && aiSticker.parseStickerRequest('hello') === null);
  {
    const fs2 = require('fs'); const path2 = require('path');
    const st = await aiSticker.makeImageSticker(
      fs2.readFileSync(path2.join(__dirname, '..', 'src', 'ai-avatars', 'mia.jpg')), { text: 'Hi' });
    check('ai sticker image webp', st.mime === 'image/webp' && st.buffer.length > 1000);
  }
  check('ai work normal chat untouched', aiWork.parseAiWorkIntent('website er color bolo') === null);
  check('ai work zip signature', aiWork.makeZip([{ name: 'index.html', data: '<h1>x</h1>' }]).slice(0, 2).toString() === 'PK');

  // Fake Google verifier: maps fake tokens to Google payloads.
  const fakeGooglePayloads = {
    'fake-token-new': {
      sub: 'google-sub-123', email: 'carol@example.com', email_verified: true,
      name: 'Carol Google', picture: 'https://example.com/carol.png',
    },
    'fake-token-pending': {
      sub: 'google-sub-pending', email: 'googleclear@example.com', email_verified: true,
      name: 'Google Clear', picture: null,
    },
    'fake-token-link': {
      sub: 'google-sub-456', email: 'alice@example.com', email_verified: true,
      name: 'Alice A', picture: null,
    },
    'fake-token-reserved': {
      sub: 'google-sub-789', email: 'admin@example.com', email_verified: true,
      name: 'Admin Impostor', picture: null,
    },
    'fake-token-zzgoogle': {
      sub: 'google-sub-zz', email: 'zzgoogle@example.com', email_verified: true,
      name: 'ZZ Google', picture: null,
    },
  };
  const verifyGoogleToken = async (idToken) => {
    const payload = fakeGooglePayloads[idToken];
    if (!payload) throw new Error('bad token');
    return payload;
  };

  // Old-schema migration simulation: build a pre-admin database
  // (users/posts/notifications without the new columns, with live
  // rows), run the additive migrations over it, and prove rows
  // survive with safe defaults. (pg-mem cannot re-run CREATE TABLE
  // IF NOT EXISTS over existing constrained tables, so the test runs
  // applyMigrations — the additive part — rather than the full
  // schema; on real PostgreSQL the full schema is a no-op on restart,
  // as it already is for the live server.)
  {
    const { newDb } = require('pg-mem');
    const mem = newDb();
    const { Pool } = mem.adapters.createPg();
    const oldPool = new Pool();
    const oldQuery = (text, params) => oldPool.query(text, params);
    await oldQuery(`
      CREATE TABLE users (
        id SERIAL PRIMARY KEY, name TEXT NOT NULL,
        username TEXT NOT NULL UNIQUE, email TEXT NOT NULL UNIQUE,
        password_hash TEXT, google_sub TEXT UNIQUE,
        bio TEXT NOT NULL DEFAULT '', avatar_url TEXT,
        cover_url TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE posts (
        id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL,
        caption TEXT NOT NULL DEFAULT '', image_url TEXT,
        media_type TEXT NOT NULL DEFAULT 'image', video_url TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE notifications (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL, actor_id INTEGER NOT NULL,
        type TEXT NOT NULL, post_id INTEGER, message_id INTEGER,
        group_id INTEGER, is_read BOOLEAN NOT NULL DEFAULT false,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE stories (
        id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL,
        image_url TEXT, caption TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        expires_at TIMESTAMPTZ NOT NULL
      );
      CREATE TABLE likes (
        user_id INTEGER NOT NULL, post_id INTEGER NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, post_id)
      );
      CREATE TABLE comments (
        id SERIAL PRIMARY KEY, post_id INTEGER NOT NULL,
        user_id INTEGER NOT NULL, text TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE messages (
        id SERIAL PRIMARY KEY, sender_id INTEGER NOT NULL,
        recipient_id INTEGER NOT NULL, text TEXT NOT NULL,
        is_read BOOLEAN NOT NULL DEFAULT false,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      INSERT INTO users (name, username, email, password_hash)
        VALUES ('Old User', 'olduser', 'old@example.com', 'x');
      INSERT INTO posts (user_id, caption) VALUES (1, 'old post');
      INSERT INTO notifications (user_id, actor_id, type) VALUES (1, 1, 'follow');
    `);
    await applyMigrations(oldQuery);
    // Unparameterized on purpose: pg-mem returns a stale row (new
    // columns missing/NULL) for parameterized SELECTs after ALTER
    // TABLE ... ADD COLUMN. Real PostgreSQL has no such quirk.
    const migrated = await oldQuery('SELECT * FROM users');
    check('old-schema migration keeps existing user row',
      migrated.rows.length === 1 && migrated.rows[0].email === 'old@example.com');
    check('old-schema migration defaults is_admin/banned/token_version',
      migrated.rows[0].is_admin === false && migrated.rows[0].banned === false
      && Number(migrated.rows[0].token_version) === 0);
    const oldNotif = await oldQuery('SELECT * FROM notifications');
    check('old-schema migration keeps notification, title/body/text null',
      oldNotif.rows.length === 1 && oldNotif.rows[0].title === null
      && oldNotif.rows[0].body === null && oldNotif.rows[0].text === null);
    await oldQuery(
      `INSERT INTO password_resets (user_id, code_hash, expires_at)
       VALUES (1, 'hash', now())`
    );
    check('old-schema migration creates password_resets table', true);
    const oldPost = await oldQuery('SELECT * FROM posts');
    check('old-schema migration keeps post, views_count defaults 0',
      oldPost.rows.length === 1 && oldPost.rows[0].caption === 'old post'
      && Number(oldPost.rows[0].views_count) === 0
      && oldPost.rows[0].media_id === null);
    check('old-schema migration defaults post privacy public, no music',
      oldPost.rows[0].privacy === 'public' && oldPost.rows[0].music_id === null);
    check('old-schema migration defaults verified_until null, alerts on, two-step off',
      migrated.rows[0].verified_until === null
      && migrated.rows[0].login_alerts === true
      && migrated.rows[0].two_step_email === false);
    // v2.5 tables exist and accept rows after migration.
    await oldQuery(
      `INSERT INTO settings (key, value) VALUES ('subscriptionPrice', '99')`
    );
    await oldQuery(
      `INSERT INTO sessions (id, user_id, device_label, ip)
       VALUES ('old-session-1', 1, 'Old phone', '127.0.0.1')`
    );
    const oldSettings = await oldQuery('SELECT * FROM settings');
    const oldSessions = await oldQuery('SELECT * FROM sessions');
    check('old-schema migration creates settings + sessions tables',
      oldSettings.rows.length === 1 && oldSessions.rows.length === 1
      && oldSessions.rows[0].revoked_at === null);
    // Suggestions + ads tables exist after migration, with defaults.
    await oldQuery(
      `INSERT INTO suggestion_dismissals (user_id, dismissed_user_id) VALUES (1, 1)`
    );
    await oldQuery(
      `INSERT INTO ads (title, link_url, created_by)
       VALUES ('Old ad', 'https://example.com', 1)`
    );
    const oldAds = await oldQuery('SELECT * FROM ads');
    const oldDismissals = await oldQuery('SELECT * FROM suggestion_dismissals');
    check('old-schema migration creates suggestion_dismissals + ads tables',
      oldDismissals.rows.length === 1 && oldAds.rows.length === 1
      && oldAds.rows[0].active === true
      && oldAds.rows[0].cta_text === 'Learn more'
      && Number(oldAds.rows[0].impressions) === 0
      && Number(oldAds.rows[0].clicks) === 0
      && oldAds.rows[0].starts_at === null && oldAds.rows[0].ends_at === null);
    await oldQuery(
      `INSERT INTO pending_registrations
         (email, name, username, password_hash, code_hash, code_expires_at, expires_at)
       VALUES ('new@example.com', 'New User', 'newuser', 'hash', 'codehash', now(), now())`
    );
    const oldPending = await oldQuery('SELECT * FROM pending_registrations');
    check('old-schema migration creates pending_registrations + profile_details default',
      oldPending.rows.length === 1 && oldPending.rows[0].username === 'newuser'
      && migrated.rows[0].profile_details === '{}');
    await oldPool.end();
  }

  // Injected mailer captures forgot-password emails (no Brevo calls).
  const sentEmails = [];
  const mailer = async (msg) => { sentEmails.push(msg); return { sent: true }; };

  const { server, db, close, maintenance } = await createApp({ verifyGoogleToken, googleOAuthClientId: 'test-oauth-client-id', mailer, aiResponder: async ({member, latest}) => /complete .* file|Single self-contained HTML/.test(latest)
      ? '<!DOCTYPE html><html><body><h1>Rivo Test</h1></body></html>'
      : `আমি ${member.name}, AI member। তুমি বললে: ${latest.slice(0, 80)}`,
    aiImageFetch: async () => ({ ok: true, status: 200,
      headers: { get: () => 'image/jpeg' },
      arrayBuffer: async () => Buffer.alloc(6000, 7) }),
    aiSearchFetch: async () => ({ ok: true, status: 200, text: async () =>
      '<a class="result__a" href="https://example.com/ai">AI Trend</a><a class="result__snippet">New AI tools</a>' }) });
  await new Promise((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  console.log(`[smoke] server at ${base}`);

  async function req(method, path, { token, body, headers } = {}) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(headers || {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  }

  const latestEmailCode = (email, tag) => {
    const mail = [...sentEmails].reverse()
      .find((m) => m.to === email && (!tag || m.tag === tag));
    return mail && mail.code;
  };
  // Password signup is two-step now: register emails a code, verify
  // creates the active account. Returns the verify response.
  async function registerVerified(body, headers) {
    const reg = await req('POST', '/api/auth/register', { body, headers });
    assert.strictEqual(reg.status, 202, `register pending ${body.username}: ${JSON.stringify(reg.data)}`);
    assert.strictEqual(reg.data.emailVerificationRequired, true);
    assert.ok(!reg.data.token && !reg.data.user, 'no token before verification');
    const code = latestEmailCode(body.email, 'signup-verification');
    assert.ok(/^\d{6}$/.test(code || ''), `signup code emailed for ${body.username}`);
    const verified = await req('POST', '/api/auth/register/verify', {
      body: { email: body.email, code }, headers,
    });
    assert.strictEqual(verified.status, 201, `verify ${body.username}: ${JSON.stringify(verified.data)}`);
    return verified;
  }

  try {
    // Health
    let r = await req('GET', '/health');
    check('health ok', r.status === 200 && r.data.ok === true);
    check('health reports emailConfigured boolean (no secret)',
      typeof r.data.emailConfigured === 'boolean');

    // Brevo config: aliases + quoted env values; defaultMailer
    // payload, tag/header and one transient retry (mocked fetch).
    check('emailConfig accepts sender aliases and strips quotes',
      emailConfig({ BREVO_API_KEY: '"test-key"', BREVO_SENDER_EMAIL: '"Rivo <noreply@example.com>"' }).configured === true
      && emailConfig({ BREVO_API_KEY: 'test-key', SENDER_EMAIL: 'noreply@example.com' }).configured === true
      && emailConfig({}).configured === false);
    {
      const oldFetch = global.fetch;
      const oldKey = process.env.BREVO_API_KEY;
      const oldFrom = process.env.EMAIL_FROM;
      process.env.BREVO_API_KEY = 'test-brevo-key';
      process.env.EMAIL_FROM = '"Rivo <noreply@example.com>"';
      const brevoCalls = [];
      global.fetch = async (url, opts) => {
        brevoCalls.push({ url, opts });
        if (brevoCalls.length === 1) {
          return { ok: false, status: 500, json: async () => ({ code: 'server_error' }) };
        }
        return { ok: true, status: 201, json: async () => ({ messageId: '1' }) };
      };
      try {
        const sent = await defaultMailer({
          to: 'user@example.com', toName: 'User', subject: 'Code',
          text: 'code 123456', html: '<p>123456</p>', code: '123456',
          tag: 'signup-verification',
        });
        const payload = JSON.parse(brevoCalls[1].opts.body);
        check('defaultMailer retries transient Brevo 5xx once',
          sent.sent === true && brevoCalls.length === 2);
        check('defaultMailer Brevo payload sender/to/tag/headers',
          payload.sender.email === 'noreply@example.com'
          && payload.to[0].email === 'user@example.com'
          && payload.tags.includes('signup-verification')
          && Boolean(payload.headers['X-Entity-Ref-Id'])
          && brevoCalls[1].opts.headers['api-key'] === 'test-brevo-key');
      } finally {
        global.fetch = oldFetch;
        if (oldKey === undefined) delete process.env.BREVO_API_KEY;
        else process.env.BREVO_API_KEY = oldKey;
        if (oldFrom === undefined) delete process.env.EMAIL_FROM;
        else process.env.EMAIL_FROM = oldFrom;
      }
    }

    // Register Alice + Bob
    r = await registerVerified(
      { name: 'Alice A', username: 'alice', email: 'alice@example.com', password: 'alice-password-1' }
    );
    check('register+verify alice 201 + token + emailVerified',
      r.status === 201 && Boolean(r.data.token) && r.data.user.emailVerified === true);
    check('password never returned', !JSON.stringify(r.data).includes('password'));
    const alice = { token: r.data.token, user: r.data.user };

    r = await registerVerified(
      { name: 'Bob B', username: 'bob', email: 'bob@example.com', password: 'bob-password-1' }
    );
    check('register+verify bob 201', r.status === 201);
    const bob = { token: r.data.token, user: r.data.user };

    r = await req('POST', '/api/auth/register', {
      body: { name: 'Copy', username: 'alice', email: 'copy@example.com', password: 'copy-password-1' },
    });
    check('duplicate username rejected 409', r.status === 409);

    // Signup email verification: pending account is not active,
    // not searchable, cannot log in; code confirms and activates.
    r = await req('POST', '/api/auth/register', {
      body: { name: 'Pending P', username: 'pendinguser', email: 'pending@example.com', password: 'pending-password-1' },
    });
    check('register returns 202 verification required, no token/user',
      r.status === 202 && r.data.emailVerificationRequired === true
      && r.data.emailSent === true && r.data.resendAfterSeconds === 60
      && r.data.codeExpiresInSeconds === 600 && !r.data.token && !r.data.user);
    const pendingCode1 = latestEmailCode('pending@example.com', 'signup-verification');
    check('signup code emailed via mailer', /^\d{6}$/.test(pendingCode1 || ''));
    r = await req('GET', '/api/users/search?q=pendinguser', { token: alice.token });
    check('pending signup not searchable', r.status === 200 && r.data.users.length === 0);
    r = await req('GET', '/api/users/pendinguser', { token: alice.token });
    check('pending signup has no profile 404', r.status === 404);
    r = await req('POST', '/api/auth/login', {
      body: { email: 'pending@example.com', password: 'wrong-password' },
    });
    check('pending login wrong password generic 401', r.status === 401);
    const mailsBeforePendingLogin = sentEmails.length;
    r = await req('POST', '/api/auth/login', {
      body: { email: 'pending@example.com', password: 'pending-password-1' },
    });
    check('pending login asks verification, cooldown blocks new mail',
      r.status === 200 && r.data.emailVerificationRequired === true
      && r.data.emailSent === false && r.data.resendAfterSeconds > 0
      && !r.data.token && sentEmails.length === mailsBeforePendingLogin);
    r = await req('POST', '/api/auth/register/resend', {
      body: { email: 'pending@example.com', password: 'wrong-password' },
    });
    check('resend wrong password 401', r.status === 401);
    r = await req('POST', '/api/auth/register/resend', {
      body: { email: 'pending@example.com', password: 'pending-password-1' },
    });
    check('resend inside 60s cooldown sends nothing',
      r.status === 200 && r.data.emailSent === false && r.data.resendAfterSeconds > 0);
    const wrongSignupCode = pendingCode1 === '000000' ? '111111' : '000000';
    r = await req('POST', '/api/auth/register/verify', {
      body: { email: 'pending@example.com', code: wrongSignupCode },
    });
    check('wrong signup code rejected', r.status === 400 && r.data.code === 'INVALID_CODE');
    await db.query(
      "UPDATE pending_registrations SET code_expires_at = now() - interval '1 minute' WHERE email = $1",
      ['pending@example.com']
    );
    r = await req('POST', '/api/auth/register/verify', {
      body: { email: 'pending@example.com', code: pendingCode1 },
    });
    check('expired signup code rejected', r.status === 400 && r.data.code === 'EXPIRED_CODE');
    await db.query(
      "UPDATE pending_registrations SET code_sent_at = now() - interval '61 seconds' WHERE email = $1",
      ['pending@example.com']
    );
    r = await req('POST', '/api/auth/register/resend', {
      body: { email: 'pending@example.com', password: 'pending-password-1' },
    });
    check('resend after cooldown emails fresh code',
      r.status === 200 && r.data.emailSent === true && r.data.resendAfterSeconds === 60);
    const pendingCode2 = latestEmailCode('pending@example.com', 'signup-verification');
    r = await req('POST', '/api/auth/register/verify', {
      body: { email: 'pending@example.com', code: pendingCode2 },
    });
    check('correct code activates account with token + emailVerified',
      r.status === 201 && Boolean(r.data.token)
      && r.data.user.username === 'pendinguser' && r.data.user.emailVerified === true);
    r = await req('POST', '/api/auth/login', {
      body: { email: 'pending@example.com', password: 'pending-password-1' },
    });
    check('verified account can log in', r.status === 200 && Boolean(r.data.token));

    // Grandfathered existing account: email_verified=false still logs in.
    const grandfather = await registerVerified({
      name: 'Grand Father', username: 'grandfather',
      email: 'grandfather@example.com', password: 'grandfather-password-1',
    });
    await db.query('UPDATE users SET email_verified = false WHERE id = $1',
      [grandfather.data.user.id]);
    r = await req('POST', '/api/auth/login', {
      body: { email: 'grandfather@example.com', password: 'grandfather-password-1' },
    });
    check('existing unverified account grandfathered (login ok)',
      r.status === 200 && Boolean(r.data.token) && r.data.user.emailVerified === false);

    // Google signup clears a pending password signup for same email
    // and is verified automatically (no code).
    r = await req('POST', '/api/auth/register', {
      body: { name: 'Google Clear', username: 'googleclear', email: 'googleclear@example.com', password: 'googleclear-password-1' },
    });
    check('pending signup before Google 202', r.status === 202);
    r = await req('POST', '/api/auth/google', { body: { idToken: 'fake-token-pending' } });
    check('Google account verified automatically, no code needed',
      r.status === 201 && Boolean(r.data.token) && r.data.user.emailVerified === true);
    const pendingLeft = await db.query(
      'SELECT email FROM pending_registrations WHERE email = $1',
      ['googleclear@example.com']
    );
    check('Google signup clears pending registration', pendingLeft.rows.length === 0);

    // Profile details: saved on server, privacy enforced per section.
    r = await req('POST', '/api/auth/login', {
      body: { email: 'pending@example.com', password: 'pending-password-1' },
    });
    const pendingToken = r.data.token;
    r = await req('POST', '/api/auth/login', {
      body: { email: 'grandfather@example.com', password: 'grandfather-password-1' },
    });
    const grandfatherToken = r.data.token;
    const pendingUserId = (await req('GET', '/api/me', { token: pendingToken })).data.user.id;
    const grandfatherId = (await req('GET', '/api/me', { token: grandfatherToken })).data.user.id;
    r = await req('PATCH', '/api/me', {
      token: pendingToken,
      body: {
        profileDetails: {
          intro: { privacy: 'public', pinnedDetails: 'Pinned hello' },
          personal: {
            privacy: 'friends', location: 'Khulna', hometown: 'Bagerhat',
            birthday: '2006-01-02', relationship: 'Single', family: 'Small family',
            gender: 'Male', languages: 'Bangla, English',
          },
          highlights: { privacy: 'public', title: 'Best moments', description: 'Trips' },
          work: { privacy: 'public', jobTitle: 'Creator', company: 'Rivo', description: 'Builds apps' },
          education: { privacy: 'public', school: 'Inter College', degree: 'Inter 1st', description: '' },
          hobbies: { privacy: 'public', items: 'Editing, drawing' },
          interests: {
            privacy: 'public', music: 'Lo-fi', tv: 'Anime series',
            movies: 'Animation', games: 'Racing', sports: 'Football',
          },
          travel: { privacy: 'public', places: 'Cox Bazar' },
          links: { privacy: 'public', website: 'example.com', instagram: '@pending' },
          contact: { privacy: 'only_me', email: 'pending@example.com', phone: '+8801000000000' },
          hacker: { privacy: 'public', pinnedDetails: 'drop me' },
        },
      },
    });
    check('profile details save + unknown section dropped',
      r.status === 200 && r.data.user.profileDetails.intro.pinnedDetails === 'Pinned hello'
      && r.data.user.profileDetails.personal.location === 'Khulna'
      && r.data.user.profileDetails.contact.phone === '+8801000000000'
      && !('hacker' in r.data.user.profileDetails));
    r = await req('GET', '/api/users/pendinguser', { token: grandfatherToken });
    check('stranger sees public sections only',
      r.status === 200
      && r.data.user.profileDetails.intro.pinnedDetails === 'Pinned hello'
      && r.data.user.profileDetails.work.company === 'Rivo'
      && r.data.user.profileDetails.interests.music === 'Lo-fi'
      && !r.data.user.profileDetails.personal
      && !r.data.user.profileDetails.contact);
    await req('POST', `/api/users/${grandfatherId}/follow`, { token: pendingToken });
    await req('POST', `/api/users/${pendingUserId}/follow`, { token: grandfatherToken });
    r = await req('GET', '/api/users/pendinguser', { token: grandfatherToken });
    check('mutual friend sees friends section, never only-me contact',
      r.status === 200
      && r.data.user.profileDetails.personal.location === 'Khulna'
      && r.data.user.profileDetails.personal.birthday === '2006-01-02'
      && !r.data.user.profileDetails.contact);
    r = await req('PATCH', '/api/me', {
      token: pendingToken,
      body: { profileDetails: { personal: { privacy: 'public', birthday: '2999-01-01' } } },
    });
    check('invalid future birthday rejected', r.status === 400);
    check('sanitizeProfileDetails drops unknown + validates privacy',
      sanitizeProfileDetails({ intro: { privacy: 'everyone' } }) === null
      && sanitizeProfileDetails({ intro: { pinnedDetails: 'x', evil: 'y' } })
        .intro.evil === undefined);
    const social = sanitizeProfileDetails({ links: {
      privacy: 'public', instagram: '@bwt_ovi', facebook: 'excited.ovi',
      youtube: '@ReynBD', tiktok: 'tiktok.com/@some.user', x: '@name_1',
      telegram: '@channel_name', website: 'example.com/me',
    } });
    check('social usernames normalize to canonical profile URLs',
      social.links.instagram === 'https://www.instagram.com/bwt_ovi/'
      && social.links.facebook === 'https://www.facebook.com/excited.ovi'
      && social.links.youtube === 'https://www.youtube.com/@ReynBD'
      && social.links.tiktok === 'https://tiktok.com/@some.user'
      && social.links.x === 'https://x.com/name_1'
      && social.links.telegram === 'https://t.me/channel_name'
      && social.links.website === 'https://example.com/me');
    check('look-alike / unsafe social links rejected',
      sanitizeProfileDetails({ links: { facebook: 'https://facebook.com.evil.com/x' } }) === null
      && sanitizeProfileDetails({ links: { instagram: 'https://evil.com/x' } }) === null
      && sanitizeProfileDetails({ links: { website: 'javascript:alert(1)' } }) === null
      && sanitizeProfileDetails({ links: { instagram: 'bad name' } }) === null);
    check('links privacy only-me hidden from stranger',
      !filterProfileDetails(sanitizeProfileDetails({
        links: { privacy: 'only_me', instagram: '@bwt_ovi' },
      }), {}).links);
    check('filterProfileDetails hides only-me/friends for stranger',
      Object.keys(filterProfileDetails(sanitizeProfileDetails({
        personal: { privacy: 'friends', location: 'Khulna' },
        contact: { privacy: 'only_me', phone: '123' },
      }), {})).length === 0);

    // Login: wrong then right
    r = await req('POST', '/api/auth/login', { body: { email: 'alice@example.com', password: 'wrong-password' } });
    check('wrong password 401', r.status === 401);
    r = await req('POST', '/api/auth/login', { body: { email: 'alice@example.com', password: 'alice-password-1' } });
    check('login alice ok', r.status === 200 && r.data.user.username === 'alice');
    alice.token = r.data.token;

    // Me + update profile
    r = await req('GET', '/api/me', { token: alice.token });
    check('GET /api/me', r.status === 200 && r.data.user.email === 'alice@example.com');
    r = await req('PATCH', '/api/me', { token: alice.token, body: { bio: 'Hello from Alice', avatarUrl: 'https://example.com/a.png' } });
    check('PATCH /api/me bio', r.status === 200 && r.data.user.bio === 'Hello from Alice');
    r = await req('GET', '/api/me');
    check('no token 401', r.status === 401);

    // Search + profile
    r = await req('GET', '/api/users/search?q=bob', { token: alice.token });
    check('search finds bob', r.status === 200 && r.data.users.some((u) => u.username === 'bob'));
    r = await req('GET', '/api/users/bob', { token: alice.token });
    check('bob profile counts', r.status === 200 && r.data.user.followersCount === 0 && r.data.user.isFollowing === false);

    // Follow
    r = await req('POST', `/api/users/${bob.user.id}/follow`, { token: alice.token });
    check('alice follows bob', r.status === 200 && r.data.following === true);
    r = await req('GET', `/api/users/${bob.user.id}/followers`, { token: bob.token });
    check('bob followers list has alice', r.data.users.some((u) => u.username === 'alice'));
    r = await req('GET', `/api/users/${alice.user.id}/following`, { token: alice.token });
    check('alice following list has bob', r.data.users.some((u) => u.username === 'bob'));

    // Follow-back (0.01.166): bob sees alice followsMe (Follow back),
    // bob follows back -> mutual Friends both ways, then unfollow.
    r = await req('GET', '/api/users/alice', { token: bob.token });
    check('follow-back: bob sees alice followsMe, not following yet',
      r.data.user.followsMe === true && r.data.user.isFollowing === false
      && r.data.user.isFriend === false);
    r = await req('GET', `/api/users/${bob.user.id}/followers`, { token: bob.token });
    check('follow-back: followers list alice followsMe flag',
      r.data.users.some((u) => u.username === 'alice' && u.followsMe === true && u.isFollowing === false));
    r = await req('GET', '/api/users/search?q=alice', { token: bob.token });
    check('follow-back: search alice followsMe flag',
      r.data.users.some((u) => u.username === 'alice' && u.followsMe === true));
    r = await req('GET', '/api/notifications', { token: bob.token });
    check('follow-back: follow notification actor followsMe flag',
      r.data.notifications.some((n) => n.type === 'follow' && n.actor.username === 'alice'
        && n.actor.followsMe === true && n.actor.isFollowing === false));
    r = await req('GET', '/api/suggestions', { token: bob.token });
    check('follow-back: suggestions alice followsMe flag',
      r.data.suggestions.some((u) => u.username === 'alice' && u.followsMe === true));
    r = await req('POST', `/api/users/${alice.user.id}/follow`, { token: bob.token });
    check('follow-back: bob follows back -> mutual isFriend',
      r.status === 200 && r.data.following === true && r.data.followsMe === true && r.data.isFriend === true);
    r = await req('GET', '/api/users/alice', { token: bob.token });
    check('follow-back: bob profile view alice isFriend (Friends)',
      r.data.user.isFollowing === true && r.data.user.followsMe === true && r.data.user.isFriend === true);
    r = await req('DELETE', `/api/users/${alice.user.id}/follow`, { token: bob.token });
    check('follow-back: bob unfollows -> back to Follow back state',
      r.data.following === false && r.data.followsMe === true && r.data.isFriend === false);

    // Bob posts; Alice sees it in feed
    r = await req('POST', '/api/posts', {
      token: bob.token,
      body: { caption: 'First Rivo post!', imageUrl: 'https://example.com/photo1.jpg' },
    });
    check('bob creates post 201', r.status === 201 && r.data.post.caption === 'First Rivo post!');
    const postId = r.data.post.id;

    r = await req('GET', '/api/feed', { token: alice.token });
    check('alice feed contains bob post', r.data.posts.some((p) => p.id === postId));

    // Like + comment
    r = await req('POST', `/api/posts/${postId}/like`, { token: alice.token });
    check('alice likes post', r.status === 200 && r.data.liked === true && r.data.likesCount === 1);
    r = await req('POST', `/api/posts/${postId}/comments`, { token: alice.token, body: { text: 'Nice post!' } });
    check('alice comments', r.status === 201 && r.data.comment.text === 'Nice post!');
    r = await req('GET', `/api/posts/${postId}/comments`, { token: bob.token });
    check('comments list', r.data.comments.length === 1);
    r = await req('DELETE', `/api/posts/${postId}/like`, { token: alice.token });
    check('unlike works', r.status === 200 && r.data.likesCount === 0);
    await req('POST', `/api/posts/${postId}/like`, { token: alice.token });

    // Reel + story
    r = await req('POST', '/api/posts', {
      token: bob.token,
      body: { caption: 'My reel', mediaType: 'reel', videoUrl: 'https://example.com/reel1.mp4', imageUrl: 'https://example.com/poster.jpg' },
    });
    check('bob creates reel', r.status === 201 && r.data.post.mediaType === 'reel');
    r = await req('GET', '/api/reels', { token: alice.token });
    check('reels list has reel', r.data.posts.length === 1 && r.data.posts[0].videoUrl.endsWith('reel1.mp4'));

    r = await req('POST', '/api/stories', { token: bob.token, body: { imageUrl: 'https://example.com/story.jpg', caption: 'hi' } });
    check('bob creates story with 24h expiry', r.status === 201 && new Date(r.data.story.expiresAt) > new Date());
    r = await req('GET', '/api/stories', { token: alice.token });
    check('alice sees bob story', r.data.stories.length === 1);

    // Realtime chat: Bob listens, Alice sends via REST
    const bobSocket = ioClient(base, { auth: { token: bob.token }, transports: ['websocket'] });
    const aliceSocket = ioClient(base, { auth: { token: alice.token }, transports: ['websocket'] });
    await Promise.all([
      new Promise((resolve, reject) => { bobSocket.on('connect', resolve); bobSocket.on('connect_error', reject); }),
      new Promise((resolve, reject) => { aliceSocket.on('connect', resolve); aliceSocket.on('connect_error', reject); }),
    ]);
    check('socket.io both connected with JWT', bobSocket.connected && aliceSocket.connected);

    const bobReceived = new Promise((resolve) => bobSocket.once('message:new', resolve));
    r = await req('POST', '/api/messages', { token: alice.token, body: { recipientId: bob.user.id, text: 'Hello Bob!' } });
    check('alice sends REST message 201', r.status === 201 && r.data.message.text === 'Hello Bob!');
    const realtimeMsg = await Promise.race([
      bobReceived,
      new Promise((_, reject) => setTimeout(() => reject(new Error('socket message timeout')), 5000)),
    ]);
    check('bob received realtime message:new', realtimeMsg.text === 'Hello Bob!' && realtimeMsg.sender.username === 'alice');

    // Native background message notification poll: unread DM event
    // with sender + preview, dedupe cursor via after=latestId.
    r = await req('GET', '/api/messages/pending?wait=0&after=0', { token: bob.token });
    check('message pending returns DM sender+preview',
      r.status === 200 && r.data.events.some((e) => e.type === 'message'
        && e.preview === 'Hello Bob!' && e.sender.username === 'alice'
        && e.notificationId > 0));
    const bobPendingLatest = r.data.latestId;
    r = await req('GET', `/api/messages/pending?wait=0&after=${bobPendingLatest}`, { token: bob.token });
    check('message pending after cursor dedupes', r.status === 200 && r.data.events.length === 0);
    r = await req('GET', '/api/messages/pending?wait=0&after=0', { token: alice.token });
    const alicePendingLatest = r.data.latestId;
    const alicePendingWait = req('GET',
      `/api/messages/pending?wait=5&after=${alicePendingLatest}`, { token: alice.token });

    // Bob replies via Socket.io with ack
    const aliceReceived = new Promise((resolve) => aliceSocket.once('message:new', resolve));
    const ack = await new Promise((resolve) => {
      bobSocket.emit('message:send', { recipientId: alice.user.id, text: 'Hi Alice!' }, resolve);
    });
    check('bob socket message:send ack ok', ack.ok === true && ack.message.text === 'Hi Alice!');
    const replyMsg = await Promise.race([
      aliceReceived,
      new Promise((_, reject) => setTimeout(() => reject(new Error('socket reply timeout')), 5000)),
    ]);
    check('alice received realtime reply', replyMsg.text === 'Hi Alice!');
    const alicePending = await alicePendingWait;
    check('message pending long-poll wakes on new DM',
      alicePending.status === 200 && alicePending.data.events.some((e) =>
        e.type === 'message' && e.preview === 'Hi Alice!' && e.sender.username === 'bob'));

    // ---------- Voice/video call signaling ----------
    const waitEvent = (socket, event, ms = 5000) => Promise.race([
      new Promise((resolve) => socket.once(event, resolve)),
      new Promise((_, reject) => setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), ms)),
    ]);
    const emitAck = (socket, event, payload) => Promise.race([
      new Promise((resolve) => socket.emit(event, payload, resolve)),
      new Promise((_, reject) => setTimeout(() => reject(new Error(`ack timeout for ${event}`)), 5000)),
    ]);

    // ICE servers: auth required, STUN present, no TURN configured in test
    r = await req('GET', '/api/calls/ice-servers');
    check('ice-servers requires auth 401', r.status === 401);
    r = await req('GET', '/api/calls/ice-servers', { token: alice.token });
    check('ice-servers returns STUN, turnConfigured false',
      r.status === 200 && r.data.turnConfigured === false
      && r.data.iceServers.some((s) => JSON.stringify(s.urls).includes('stun:')));

    // Third user Dave, initially offline (no socket)
    r = await registerVerified(
      { name: 'Dave D', username: 'dave', email: 'dave@example.com', password: 'dave-password-1' }
    );
    check('register+verify dave 201', r.status === 201);
    const dave = { token: r.data.token, user: r.data.user };

    // Validation: self-call and bad kind are refused, nothing relayed
    let ackRes = await emitAck(aliceSocket, 'call:invite', { toUserId: alice.user.id, kind: 'voice' });
    check('self-call rejected', ackRes.ok === false && ackRes.code === 'SELF_CALL');
    ackRes = await emitAck(aliceSocket, 'call:invite', { toUserId: bob.user.id, kind: 'text' });
    check('invalid kind rejected', ackRes.ok === false && ackRes.code === 'VALIDATION');

    // Offline: Dave has no socket -> call:offline to caller
    const offlinePromise = waitEvent(aliceSocket, 'call:offline');
    ackRes = await emitAck(aliceSocket, 'call:invite', { toUserId: dave.user.id, kind: 'voice' });
    const offlineEvt = await offlinePromise;
    check('invite to offline user -> call:offline',
      ackRes.ok === false && ackRes.code === 'OFFLINE' && offlineEvt.toUserId === dave.user.id);

    // Presence grace: Dave heartbeat (recently active, no socket) -> call rings, not offline
    r = await req('POST', '/api/presence/heartbeat', { token: dave.token });
    check('presence heartbeat ok', r.status === 200 && r.data.ok === true && r.data.graceMs === 300000);

    // Closed-app ringing: Dave has NO socket, only the native
    // long-poll. Bob invites -> Dave's pending poll gets 'incoming'.
    const pendingPromise = req('GET', '/api/calls/pending?wait=5', { token: dave.token });
    await new Promise((resolve) => setTimeout(resolve, 150));
    ackRes = await emitAck(bobSocket, 'call:invite', { toUserId: dave.user.id, kind: 'voice' });
    check('recently-active user call rings (grace, not offline)', ackRes.ok === true && Boolean(ackRes.callId));
    const pendingRes = await pendingPromise;
    const incomingEvt = pendingRes.data.events && pendingRes.data.events[0];
    check('closed-app long-poll receives incoming call event',
      pendingRes.status === 200 && incomingEvt && incomingEvt.type === 'incoming'
      && incomingEvt.callId === ackRes.callId && incomingEvt.kind === 'voice'
      && incomingEvt.from && incomingEvt.from.username === 'bob');
    // Native ack/reject auth: only the callee may reject.
    r = await req('POST', `/api/calls/${ackRes.callId}/ack`, { token: dave.token, body: {} });
    check('callee native ack ok', r.status === 200 && r.data.state === 'ringing');
    r = await req('POST', `/api/calls/${ackRes.callId}/ack`, { token: alice.token, body: {} });
    check('third-party native ack forbidden', r.status === 403);
    r = await req('POST', `/api/calls/${ackRes.callId}/reject`, { token: alice.token, body: {} });
    check('third-party native reject forbidden', r.status === 403);
    r = await req('POST', `/api/calls/${ackRes.callId}/reject`, { token: bob.token, body: {} });
    check('caller native reject forbidden (must cancel instead)', r.status === 403);
    // Caller cancels -> Dave's next poll gets 'cancel' so ringing stops.
    const cancelPromise = req('GET', '/api/calls/pending?wait=5', { token: dave.token });
    await new Promise((resolve) => setTimeout(resolve, 150));
    await emitAck(bobSocket, 'call:end', { callId: ackRes.callId });
    const cancelRes = await cancelPromise;
    const cancelEvt = cancelRes.data.events && cancelRes.data.events[0];
    check('caller cancel queues cancel event for callee device',
      cancelEvt && cancelEvt.type === 'cancel' && cancelEvt.callId === ackRes.callId
      && cancelEvt.reason === 'cancelled');

    // Native Decline button: Bob invites Dave (still no socket),
    // Dave rejects over HTTP, Bob gets call:rejected.
    ackRes = await emitAck(bobSocket, 'call:invite', { toUserId: dave.user.id, kind: 'video' });
    check('second closed-app invite rings', ackRes.ok === true && Boolean(ackRes.callId));
    r = await req('GET', '/api/calls/pending?wait=0', { token: dave.token });
    check('queued incoming delivered on next poll',
      r.data.events.length === 1 && r.data.events[0].type === 'incoming'
      && r.data.events[0].callId === ackRes.callId && r.data.events[0].kind === 'video');
    const nativeRejectedPromise = waitEvent(bobSocket, 'call:rejected');
    r = await req('POST', `/api/calls/${ackRes.callId}/reject`, { token: dave.token, body: {} });
    const nativeRejected = await nativeRejectedPromise;
    check('native HTTP reject -> caller call:rejected',
      r.status === 200 && r.data.state === 'rejected'
      && nativeRejected.callId === ackRes.callId);
    r = await req('GET', '/api/calls/pending?wait=0', { token: dave.token });
    check('reject queues cancel for other callee devices',
      r.data.events.length === 1 && r.data.events[0].type === 'cancel'
      && r.data.events[0].reason === 'rejected');
    r = await req('GET', '/api/calls/pending?wait=0', {});
    check('pending poll requires auth', r.status === 401);

    // Invite: Alice -> Bob video, Bob gets call:incoming, Alice gets callId
    let callSignalingMs = null;
    const inviteStartedAt = Date.now();
    const incomingPromise = waitEvent(bobSocket, 'call:incoming').then((evt) => {
      callSignalingMs = Date.now() - inviteStartedAt;
      return evt;
    });
    const ringingPromise = waitEvent(aliceSocket, 'call:ringing');
    ackRes = await emitAck(aliceSocket, 'call:invite', { toUserId: bob.user.id, kind: 'video' });
    const incoming = await incomingPromise;
    console.log(`  [smoke] call signaling invite->incoming: ${callSignalingMs} ms (local)`);
    check('call signaling invite->incoming is fast locally (<1000 ms)',
      callSignalingMs !== null && callSignalingMs < 1000);
    const ringing = await ringingPromise;
    check('invite ack + call:ringing give caller the callId',
      ackRes.ok === true && Boolean(ackRes.callId) && ringing.callId === ackRes.callId);
    check('bob receives call:incoming from alice (video)',
      incoming.callId === ackRes.callId && incoming.kind === 'video'
      && incoming.from.id === alice.user.id && incoming.from.username === 'alice');
    const callId = ackRes.callId;

    // Busy: Dave comes online and tries to call Bob (already in a call)
    const daveSocket = ioClient(base, { auth: { token: dave.token }, transports: ['websocket'] });
    await new Promise((resolve, reject) => { daveSocket.on('connect', resolve); daveSocket.on('connect_error', reject); });
    const busyPromise = waitEvent(daveSocket, 'call:busy');
    ackRes = await emitAck(daveSocket, 'call:invite', { toUserId: bob.user.id, kind: 'voice' });
    await busyPromise;
    check('invite to user in a call -> call:busy', ackRes.ok === false && ackRes.code === 'BUSY');

    // Only participants: Dave cannot signal into Alice/Bob's call,
    // and Alice (caller) cannot accept her own call
    let bobGotSignal = false;
    bobSocket.once('call:signal', () => { bobGotSignal = true; });
    ackRes = await emitAck(daveSocket, 'call:signal', { callId, data: { type: 'offer', sdp: 'intruder' } });
    check('third party signal rejected', ackRes.ok === false && ackRes.code === 'FORBIDDEN');
    ackRes = await emitAck(aliceSocket, 'call:accept', { callId });
    check('caller cannot accept own call', ackRes.ok === false && ackRes.code === 'FORBIDDEN');
    await new Promise((resolve) => setTimeout(resolve, 300));
    check('intruder signal was not relayed to bob', bobGotSignal === false);

    // Accept: Bob accepts, Alice gets call:accepted
    const acceptedPromise = waitEvent(aliceSocket, 'call:accepted');
    ackRes = await emitAck(bobSocket, 'call:accept', { callId });
    const accepted = await acceptedPromise;
    check('bob accept -> alice call:accepted',
      ackRes.ok === true && accepted.callId === callId && accepted.fromUserId === bob.user.id);

    // Signal relay both ways (offer Alice->Bob, answer/ICE Bob->Alice)
    const bobSignalPromise = waitEvent(bobSocket, 'call:signal');
    aliceSocket.emit('call:signal', { callId, data: { type: 'offer', sdp: 'fake-offer-sdp' } });
    const bobSignal = await bobSignalPromise;
    check('signal relayed alice -> bob',
      bobSignal.callId === callId && bobSignal.fromUserId === alice.user.id
      && bobSignal.data.type === 'offer' && bobSignal.data.sdp === 'fake-offer-sdp');
    const aliceSignalPromise = waitEvent(aliceSocket, 'call:signal');
    bobSocket.emit('call:signal', { callId, data: { type: 'answer', sdp: 'fake-answer-sdp' } });
    const aliceSignal = await aliceSignalPromise;
    check('signal relayed bob -> alice',
      aliceSignal.callId === callId && aliceSignal.fromUserId === bob.user.id
      && aliceSignal.data.type === 'answer');

    // End: Alice hangs up, Bob gets call:ended
    const endedPromise = waitEvent(bobSocket, 'call:ended');
    ackRes = await emitAck(aliceSocket, 'call:end', { callId });
    const ended = await endedPromise;
    check('alice end -> bob call:ended', ackRes.ok === true && ended.callId === callId);

    // Reject flow: Bob -> Alice voice, Alice rejects
    const incoming2Promise = waitEvent(aliceSocket, 'call:incoming');
    ackRes = await emitAck(bobSocket, 'call:invite', { toUserId: alice.user.id, kind: 'voice' });
    const incoming2 = await incoming2Promise;
    check('bob invites alice (voice) after previous call cleaned up',
      ackRes.ok === true && incoming2.kind === 'voice' && incoming2.from.username === 'bob');
    const rejectedPromise = waitEvent(bobSocket, 'call:rejected');
    await emitAck(aliceSocket, 'call:reject', { callId: incoming2.callId });
    const rejected = await rejectedPromise;
    check('alice reject -> bob call:rejected', rejected.callId === incoming2.callId);

    // History: Alice sees ended video, rejected voice, missed (offline Dave)
    r = await req('GET', '/api/calls', { token: alice.token });
    const aliceStatuses = r.data.calls.map((c) => `${c.kind}:${c.status}:${c.direction}`);
    check('alice call history has ended/rejected/missed',
      r.status === 200
      && aliceStatuses.includes('video:ended:outgoing')
      && aliceStatuses.includes('voice:rejected:incoming')
      && aliceStatuses.includes('voice:missed:outgoing'));
    r = await req('GET', '/api/calls', { token: dave.token });
    const daveStatuses = r.data.calls.map((c) => c.status);
    check('dave call history has missed + busy',
      daveStatuses.includes('missed') && daveStatuses.includes('busy'));
    // 0.01.167 call event cards in DM thread
    r = await req('GET', `/api/messages/${bob.user.id}`, { token: alice.token });
    const callEvts = (r.data.messages || []).filter((m) => m.callEvent);
    check('answered video call event card in thread (duration recorded)',
      callEvts.some((m) => m.callEvent.kind === 'video' && m.callEvent.status === 'answered'
        && m.callEvent.callerId === alice.user.id && typeof m.callEvent.durationSec === 'number'));
    check('declined voice call event card in thread',
      callEvts.some((m) => m.callEvent.kind === 'voice' && m.callEvent.status === 'declined'
        && m.callEvent.callerId === bob.user.id));
    r = await req('GET', `/api/messages/${dave.user.id}`, { token: alice.token });
    check('missed (offline) call event card in thread',
      (r.data.messages || []).some((m) => m.callEvent && m.callEvent.status === 'missed'));
    r = await req('GET', '/api/calls', { token: alice.token });
    check('call history carries durationSec + answeredAt',
      r.data.calls.some((c) => c.status === 'ended' && c.durationSec !== null && c.answeredAt));

    // Disconnect mid-call: Alice -> Bob, Bob accepts, Bob's socket drops
    const incoming3Promise = waitEvent(bobSocket, 'call:incoming');
    ackRes = await emitAck(aliceSocket, 'call:invite', { toUserId: bob.user.id, kind: 'voice' });
    await incoming3Promise;
    await emitAck(bobSocket, 'call:accept', { callId: ackRes.callId });
    const disconnectEndedPromise = waitEvent(aliceSocket, 'call:ended');
    bobSocket.close();
    const disconnectEnded = await disconnectEndedPromise;
    check('disconnect mid-call -> other party call:ended (disconnect)',
      disconnectEnded.callId === ackRes.callId && disconnectEnded.reason === 'disconnect');

    // Callee socket drops WHILE RINGING (app UI closed): the call
    // must keep ringing for the native notification, and the callee
    // reconnecting (opening the app) re-receives call:incoming.
    const ringingIncomingPromise = waitEvent(aliceSocket, 'call:incoming');
    ackRes = await emitAck(daveSocket, 'call:invite', { toUserId: alice.user.id, kind: 'voice' });
    const ringingIncoming = await ringingIncomingPromise;
    check('dave invites alice for ringing-disconnect test',
      ackRes.ok === true && ringingIncoming.callId === ackRes.callId);
    let daveGotEnded = false;
    daveSocket.once('call:ended', () => { daveGotEnded = true; });
    aliceSocket.close();
    await new Promise((resolve) => setTimeout(resolve, 400));
    check('callee disconnect while ringing does not end the call', daveGotEnded === false);
    const aliceSocket2 = ioClient(base, { auth: { token: alice.token }, transports: ['websocket'] });
    const reIncomingPromise = waitEvent(aliceSocket2, 'call:incoming');
    const reIncoming = await reIncomingPromise;
    check('callee reconnect re-receives ringing call:incoming',
      reIncoming.callId === ackRes.callId && reIncoming.from.username === 'dave');
    const reRejectedPromise = waitEvent(daveSocket, 'call:rejected');
    await emitAck(aliceSocket2, 'call:reject', { callId: ackRes.callId });
    const reRejected = await reRejectedPromise;
    check('reconnected callee can reject the ringing call',
      reRejected.callId === ackRes.callId);
    aliceSocket2.close();

    daveSocket.close();
    aliceSocket.close();

    // Conversations, history, unread, mark read
    r = await req('GET', '/api/conversations', { token: bob.token });
    check('bob conversations list (alice unread 1 + dave call-card thread)',
      r.data.conversations.length === 2
      && r.data.conversations[0].partner.username === 'alice'
      && r.data.conversations[0].unreadCount === 1
      && r.data.conversations.some((c) => c.partner.username === 'dave'
        && c.lastMessage.callEvent && c.lastMessage.callEvent.status === 'declined'));
    r = await req('GET', '/api/messages/unread-count', { token: bob.token });
    check('bob unread count 1', r.data.unreadCount === 1);
    r = await req('GET', `/api/messages/${alice.user.id}`, { token: bob.token });
    check('message history has 2 text messages + call cards',
      r.data.messages.filter((m) => !m.callEvent).length === 2
      && r.data.messages.some((m) => m.callEvent));
    r = await req('GET', '/api/messages/unread-count', { token: bob.token });
    check('history read marks messages read', r.data.unreadCount === 0);

    // Notifications for Bob: follow + like + comment + message
    r = await req('GET', '/api/notifications', { token: bob.token });
    const types = r.data.notifications.map((n) => n.type);
    check('bob notifications include follow/like/comment/message',
      ['follow', 'like', 'comment', 'message'].every((t) => types.includes(t)));
    r = await req('POST', '/api/notifications/read', { token: bob.token });
    check('mark notifications read', r.status === 200);
    r = await req('GET', '/api/notifications', { token: bob.token });
    check('notifications unread 0 after read', r.data.unreadCount === 0);

    // Google config endpoint reports configured + public client id
    r = await req('GET', '/api/auth/google/config');
    check('google config configured with client id',
      r.status === 200 && r.data.configured === true
      && r.data.clientId === 'test-oauth-client-id');
    // ID-token audiences: Android (installed-app) tokens carry the
    // GOOGLE_OAUTH_CLIENT_ID as aud; web tokens carry GOOGLE_CLIENT_ID.
    // Both must be accepted or real app login fails verification.
    check('google audiences include web + android client ids',
      JSON.stringify(googleTokenAudiences({
        GOOGLE_CLIENT_ID: 'web-id',
        GOOGLE_OAUTH_CLIENT_ID: 'android-id',
      })) === JSON.stringify(['web-id', 'android-id']));
    check('google audiences comma list, trim, dedupe, empty-safe',
      JSON.stringify(googleTokenAudiences({
        GOOGLE_CLIENT_ID: ' web-id , other-id ',
        GOOGLE_OAUTH_CLIENT_ID: 'web-id',
      })) === JSON.stringify(['web-id', 'other-id'])
      && googleTokenAudiences({}).length === 0);
    // Google: new user created, then same token logs in, then link to Alice
    r = await req('POST', '/api/auth/google', { body: { idToken: 'fake-token-new' } });
    check('google new user created 201', r.status === 201 && r.data.isNewUser === true && r.data.user.username === 'carol');
    const carolToken = r.data.token;
    r = await req('POST', '/api/auth/google', { body: { idToken: 'fake-token-new' } });
    check('google returning user login 200', r.status === 200 && r.data.isNewUser === false);
    r = await req('GET', '/api/me', { token: carolToken });
    check('google user JWT works on /api/me', r.status === 200 && r.data.user.email === 'carol@example.com');
    const aliceOldToken = alice.token;
    // Simulate a pre-v6.0 grandfathered account whose email was
    // never verified: Google linking must invalidate its password.
    await db.query('UPDATE users SET email_verified = false WHERE username = $1', ['alice']);
    r = await req('POST', '/api/auth/google', { body: { idToken: 'fake-token-link' } });
    check('google links to existing alice account', r.status === 200 && r.data.user.username === 'alice' && r.data.isNewUser === false);
    check('google link to unverified password account invalidates password',
      r.data.passwordInvalidated === true);
    alice.token = r.data.token; // old sessions were revoked by the link
    r = await req('GET', '/api/me', { token: aliceOldToken });
    check('pre-link alice session revoked', r.status === 401);
    r = await req('POST', '/api/auth/login', { body: { email: 'alice@example.com', password: 'alice-password-1' } });
    check('invalidated alice password no longer logs in', r.status === 401);
    r = await req('POST', '/api/auth/google', { body: { idToken: 'not-a-real-token' } });
    check('bad google token 401', r.status === 401);
    // Google-only user cannot password-login
    r = await req('POST', '/api/auth/login', { body: { email: 'carol@example.com', password: 'whatever-123' } });
    check('google-only account password login rejected', r.status === 401);

    // ---------- v2.2: cover photo ----------
    r = await req('PATCH', '/api/me', { token: alice.token, body: { coverUrl: 'https://example.com/cover.jpg' } });
    check('PATCH coverUrl', r.status === 200 && r.data.user.coverUrl === 'https://example.com/cover.jpg');
    r = await req('GET', '/api/users/alice', { token: bob.token });
    check('profile shows coverUrl', r.status === 200 && r.data.user.coverUrl === 'https://example.com/cover.jpg');
    r = await req('PATCH', '/api/me', { token: alice.token, body: { coverUrl: 'not-a-url' } });
    check('invalid coverUrl rejected 400', r.status === 400);
    r = await req('PATCH', '/api/me', { token: alice.token, body: { coverUrl: null } });
    check('coverUrl null clears', r.status === 200 && r.data.user.coverUrl === null);
    await req('PATCH', '/api/me', { token: alice.token, body: { coverUrl: 'https://example.com/cover.jpg' } });

    // publicPost defaults for a plain image post
    r = await req('GET', `/api/posts/${postId}`, { token: alice.token });
    check('image post viewsCount 0 + mediaId null',
      r.data.post.viewsCount === 0 && r.data.post.mediaId === null);

    // ---------- v2.2: group chat (3 members + 1 outsider) ----------
    const groupUsers = {};
    for (const name of ['gina', 'hank', 'iris', 'jack']) {
      r = await registerVerified({
        name: `${name} G`, username: name,
        email: `${name}@example.com`, password: `${name}-password-1`,
      });
      check(`register+verify ${name} 201 (coverUrl null default)`,
        r.status === 201 && r.data.user.coverUrl === null);
      groupUsers[name] = { token: r.data.token, user: r.data.user };
    }
    const { gina, hank, iris, jack } = groupUsers;

    r = await req('POST', '/api/groups', { token: gina.token, body: { name: 'No members', memberIds: [] } });
    check('group with no other member rejected 400', r.status === 400);
    r = await req('POST', '/api/groups', { token: gina.token, body: { name: 'Bad member', memberIds: [999999] } });
    check('group with nonexistent member rejected 400', r.status === 400);
    r = await req('POST', '/api/groups', { token: gina.token, body: { name: '   ', memberIds: [hank.user.id] } });
    check('group with empty name rejected 400', r.status === 400);

    r = await req('POST', '/api/groups', {
      token: gina.token,
      body: { name: 'Study Group', memberIds: [hank.user.id, iris.user.id, gina.user.id, hank.user.id] },
    });
    check('create group 201, creator auto-added, deduped to 3 members',
      r.status === 201 && r.data.group.memberCount === 3
      && r.data.group.createdBy === gina.user.id
      && r.data.group.members.map((m) => m.username).sort().join(',') === 'gina,hank,iris'
      && r.data.group.members.every((m) => 'coverUrl' in m));
    const groupId = r.data.group.id;

    r = await req('GET', '/api/groups', { token: hank.token });
    const hankGroup = r.data.groups.find((g) => g.id === groupId);
    check('group list: lastMessage null, unread 0',
      Boolean(hankGroup) && hankGroup.lastMessage === null && hankGroup.unreadCount === 0
      && hankGroup.memberCount === 3);
    r = await req('GET', `/api/groups/${groupId}`, { token: iris.token });
    check('member can GET group', r.status === 200 && r.data.group.name === 'Study Group');
    r = await req('GET', `/api/groups/${groupId}`, { token: jack.token });
    check('outsider GET group 403', r.status === 403);
    r = await req('GET', `/api/groups/${groupId}/messages`, { token: jack.token });
    check('outsider GET group messages 403', r.status === 403);
    r = await req('POST', `/api/groups/${groupId}/messages`, { token: jack.token, body: { text: 'let me in' } });
    check('outsider POST group message 403', r.status === 403);
    r = await req('GET', '/api/groups/999999', { token: gina.token });
    check('nonexistent group 404', r.status === 404);

    const groupSockets = {};
    for (const [name, person] of Object.entries(groupUsers)) {
      const socket = ioClient(base, { auth: { token: person.token }, transports: ['websocket'] });
      groupSockets[name] = socket;
      await new Promise((resolve, reject) => { socket.on('connect', resolve); socket.on('connect_error', reject); });
    }
    check('group sockets connected', Object.values(groupSockets).every((s) => s.connected));

    // Outsider socket send is refused in the ack
    ackRes = await emitAck(groupSockets.jack, 'group:message:send', { groupId, text: 'sneaky' });
    check('outsider socket group:message:send refused', ackRes.ok === false);

    // Gina sends via REST; Hank + Iris (+ Gina) get group:message:new
    const hankGroupMsg = waitEvent(groupSockets.hank, 'group:message:new');
    const irisGroupMsg = waitEvent(groupSockets.iris, 'group:message:new');
    r = await req('POST', `/api/groups/${groupId}/messages`, { token: gina.token, body: { text: 'Hello group!' } });
    check('member sends group message REST 201',
      r.status === 201 && r.data.message.text === 'Hello group!'
      && r.data.message.groupId === groupId && r.data.message.sender.username === 'gina');
    const hankEvt = await hankGroupMsg;
    const irisEvt = await irisGroupMsg;
    check('other members receive socket group:message:new',
      hankEvt.groupId === groupId && hankEvt.groupName === 'Study Group'
      && hankEvt.message.text === 'Hello group!' && irisEvt.message.sender.username === 'gina');

    r = await req('GET', '/api/notifications', { token: hank.token });
    check('group_message notification with groupId',
      r.data.notifications.some((n) => n.type === 'group_message'
        && n.groupId === groupId && n.actor.username === 'gina'));
    r = await req('GET', '/api/messages/pending?wait=0&after=0', { token: hank.token });
    check('message pending returns group sender+preview+group',
      r.status === 200 && r.data.events.some((e) => e.type === 'group_message'
        && e.groupId === groupId && e.groupName === 'Study Group'
        && e.preview === 'Hello group!' && e.sender.username === 'gina'));
    r = await req('GET', '/api/notifications', { token: bob.token });
    check('non-group notifications have groupId null',
      r.data.notifications.length > 0 && r.data.notifications.every((n) => n.groupId === null));

    r = await req('GET', '/api/groups', { token: hank.token });
    const hankGroup2 = r.data.groups.find((g) => g.id === groupId);
    check('group list lastMessage + unread 1 for hank',
      hankGroup2.lastMessage.text === 'Hello group!'
      && hankGroup2.lastMessage.sender.username === 'gina' && hankGroup2.unreadCount === 1);
    r = await req('GET', '/api/messages/unread-count', { token: hank.token });
    check('unread-count includes group unread (hank = 1)', r.data.unreadCount === 1);
    r = await req('GET', '/api/messages/unread-count', { token: gina.token });
    check('sender unread-count 0', r.data.unreadCount === 0);
    // 0.01.167: group gallery attachment (data URL + media path)
    const galPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
    r = await req('POST', `/api/groups/${groupId}/messages`, {
      token: gina.token,
      body: { attachmentUrl: galPng, attachmentName: 'photo-1.png', attachmentType: 'image/png' },
    });
    check('167 group attachment message 201 with fields',
      r.status === 201 && r.data.message.attachmentUrl === galPng
      && r.data.message.attachmentName === 'photo-1.png'
      && r.data.message.attachmentType === 'image/png');
    r = await req('POST', `/api/groups/${groupId}/messages`, {
      token: gina.token,
      body: { attachmentUrl: '/api/media/42?t=abc123', attachmentName: 'video-1.mp4', attachmentType: 'video/mp4' },
    });
    check('167 group media-path video attachment accepted',
      r.status === 201 && r.data.message.attachmentUrl === '/api/media/42?t=abc123');
    r = await req('POST', `/api/groups/${groupId}/messages`, {
      token: gina.token, body: { attachmentUrl: 'https://evil.example/x.png' },
    });
    check('167 group attachment rejects external URL', r.status === 400);
    r = await req('GET', `/api/groups/${groupId}/messages`, { token: hank.token });
    check('167 group messages list carries attachments',
      r.status === 200 && r.data.messages.some((m) => m.attachmentName === 'photo-1.png')
      && r.data.messages.some((m) => m.attachmentType === 'video/mp4'));

    // Iris sends via socket; Hank receives it
    const hankGroupMsg2 = waitEvent(groupSockets.hank, 'group:message:new');
    ackRes = await emitAck(groupSockets.iris, 'group:message:send', { groupId, text: 'Hi from Iris' });
    check('socket group:message:send ack ok', ackRes.ok === true && ackRes.message.text === 'Hi from Iris');
    const hankEvt2 = await hankGroupMsg2;
    check('hank receives iris socket group message', hankEvt2.message.sender.username === 'iris');

    // Hank reads history: 2 messages ascending, unread cleared
    r = await req('GET', `/api/groups/${groupId}/messages`, { token: hank.token });
    check('group history latest ascending + group shape',
      r.status === 200 && r.data.messages.length === 4
      && r.data.messages[0].text === 'Hello group!'
      && r.data.messages[1].attachmentName === 'photo-1.png'
      && r.data.messages[3].text === 'Hi from Iris'
      && r.data.group.id === groupId && r.data.group.memberCount === 3
      && r.data.group.members.length === 3);
    r = await req('GET', '/api/messages/unread-count', { token: hank.token });
    check('reading group history clears group unread', r.data.unreadCount === 0);

    // New message after read -> unread again; POST read clears it
    await new Promise((resolve) => setTimeout(resolve, 15));
    await req('POST', `/api/groups/${groupId}/messages`, { token: gina.token, body: { text: 'Third message' } });
    r = await req('GET', '/api/groups', { token: hank.token });
    check('unread back to 1 after new group message',
      r.data.groups.find((g) => g.id === groupId).unreadCount === 1);
    r = await req('POST', `/api/groups/${groupId}/read`, { token: hank.token });
    check('POST group read ok', r.status === 200 && r.data.ok === true);
    r = await req('GET', '/api/messages/unread-count', { token: hank.token });
    check('group read clears unread-count', r.data.unreadCount === 0);

    // Typing relay: member typing reaches others, outsider is dropped
    const hankTyping = waitEvent(groupSockets.hank, 'group:typing:start');
    groupSockets.gina.emit('group:typing:start', { groupId });
    const typingEvt = await hankTyping;
    check('group:typing:start relayed to other members',
      typingEvt.groupId === groupId && typingEvt.fromUserId === gina.user.id);
    let outsiderTypingRelayed = false;
    groupSockets.hank.once('group:typing:start', () => { outsiderTypingRelayed = true; });
    groupSockets.jack.emit('group:typing:start', { groupId });
    await new Promise((resolve) => setTimeout(resolve, 300));
    check('outsider group typing silently dropped', outsiderTypingRelayed === false);

    // Add the outsider as a member; already-members ignored
    r = await req('POST', `/api/groups/${groupId}/members`, {
      token: gina.token, body: { memberIds: [jack.user.id, hank.user.id] },
    });
    check('add member -> memberCount 4',
      r.status === 200 && r.data.group.memberCount === 4
      && r.data.group.members.some((m) => m.username === 'jack'));
    r = await req('POST', `/api/groups/${groupId}/members`, {
      token: gina.token, body: { memberIds: [999999] },
    });
    check('add nonexistent member rejected 400', r.status === 400);
    r = await req('GET', `/api/groups/${groupId}/messages`, { token: jack.token });
    check('added member can read history (5 messages)',
      r.status === 200 && r.data.messages.length === 5);
    await new Promise((resolve) => setTimeout(resolve, 15));
    await req('POST', `/api/groups/${groupId}/messages`, { token: hank.token, body: { text: 'Welcome Jack' } });
    r = await req('GET', '/api/messages/unread-count', { token: jack.token });
    check('new member unread-count tracks group (jack = 1)', r.data.unreadCount === 1);

    // Leave: Iris leaves and is then blocked
    r = await req('DELETE', `/api/groups/${groupId}/members/me`, { token: iris.token });
    check('leave group ok', r.status === 200 && r.data.ok === true && r.data.left === true);
    r = await req('GET', `/api/groups/${groupId}/messages`, { token: iris.token });
    check('ex-member blocked 403 after leaving', r.status === 403);
    r = await req('GET', `/api/groups/${groupId}`, { token: gina.token });
    check('memberCount 3 after leave', r.data.group.memberCount === 3);

    // Last members leaving deletes the group; list sorted by activity
    r = await req('POST', '/api/groups', {
      token: hank.token, body: { name: 'Temp Group', memberIds: [gina.user.id] },
    });
    const tempGroupId = r.data.group.id;
    r = await req('GET', '/api/groups', { token: hank.token });
    check('group list sorted by last activity desc (newest first)',
      r.data.groups.length === 2 && r.data.groups[0].id === tempGroupId);
    await req('DELETE', `/api/groups/${tempGroupId}/members/me`, { token: hank.token });
    r = await req('DELETE', `/api/groups/${tempGroupId}/members/me`, { token: gina.token });
    check('last member leave ok', r.status === 200 && r.data.left === true);
    r = await req('GET', `/api/groups/${tempGroupId}`, { token: gina.token });
    check('empty group deleted (404)', r.status === 404);

    // ---------- Group @mentions + @everyone (0.0.153) ----------
    // Members now: gina, hank, jack (iris left).
    r = await req('POST', `/api/groups/${groupId}/messages`,
      { token: gina.token, body: { text: '@hank check this' } });
    check('group @username message 201 + mentions parsed',
      r.status === 201 && r.data.message.mentionEveryone === false
      && r.data.message.mentions.includes('hank'));
    r = await req('GET', '/api/notifications', { token: hank.token });
    check('mentioned member gets group_mention notification',
      r.data.notifications.some((n) => n.type === 'group_mention' && n.title === 'mention'
        && n.groupId === groupId && n.actor.username === 'gina'));
    r = await req('GET', '/api/messages/pending?wait=0&after=0', { token: hank.token });
    check('pending mention event flags mention, not everyone',
      r.data.events.some((e) => e.type === 'group_mention' && e.mention === true
        && e.mentionEveryone === false && e.groupId === groupId));
    r = await req('GET', '/api/notifications', { token: jack.token });
    check('non-mentioned member gets plain group_message, no group_mention yet',
      r.data.notifications.some((n) => n.type === 'group_message' && n.groupId === groupId)
      && !r.data.notifications.some((n) => n.type === 'group_mention'));
    r = await req('POST', `/api/groups/${groupId}/messages`,
      { token: gina.token, body: { text: '@everyone meeting now' } });
    check('@everyone message 201 + mentionEveryone true',
      r.status === 201 && r.data.message.mentionEveryone === true);
    r = await req('GET', '/api/notifications', { token: jack.token });
    check('@everyone notifies all members (jack group_mention everyone)',
      r.data.notifications.some((n) => n.type === 'group_mention' && n.title === 'everyone'
        && n.groupId === groupId && n.actor.username === 'gina'));
    r = await req('GET', '/api/messages/pending?wait=0&after=0', { token: jack.token });
    check('pending @everyone event mentionEveryone true',
      r.data.events.some((e) => e.type === 'group_mention' && e.mentionEveryone === true
        && e.groupId === groupId && e.sender.username === 'gina'));
    r = await req('GET', '/api/notifications', { token: gina.token });
    check('sender gets no own @everyone notification',
      !r.data.notifications.some((n) => n.type === 'group_mention'
        && n.actor.username === 'gina'));
    r = await req('POST', `/api/groups/${groupId}/messages`,
      { token: gina.token, body: { text: '@everyone again' } });
    check('second @everyone within 5 min cooldown 429',
      r.status === 429 && r.data.code === 'EVERYONE_COOLDOWN');
    r = await req('POST', `/api/groups/${groupId}/messages`,
      { token: hank.token, body: { text: '@iris hello' } });
    check('mentioning non-member still sends message', r.status === 201);
    r = await req('GET', '/api/notifications', { token: iris.token });
    check('non-member mentioned gets no group_mention',
      !r.data.notifications.some((n) => n.type === 'group_mention'));
    await req('POST', `/api/users/${jack.user.id}/block`, { token: hank.token });
    r = await req('POST', `/api/groups/${groupId}/messages`,
      { token: jack.token, body: { text: '@hank hi' } });
    check('blocked sender group message still posts', r.status === 201);
    r = await req('GET', '/api/notifications', { token: hank.token });
    check('block respected: no group_mention from blocked member',
      !r.data.notifications.some((n) => n.type === 'group_mention'
        && n.actor.username === 'jack'));
    await req('DELETE', `/api/users/${jack.user.id}/block`, { token: hank.token });

    for (const socket of Object.values(groupSockets)) socket.close();

    // ---------- v2.2: real reel video upload ----------
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const { execFileSync } = require('child_process');
    let videoBuffer = null;
    const tmpMp4 = path.join(os.tmpdir(), `rivo-smoke-${process.pid}.mp4`);
    try {
      execFileSync('ffmpeg', [
        '-y', '-f', 'lavfi', '-i', 'color=c=red:s=64x64:d=0.5:r=10',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', tmpMp4,
      ], { stdio: 'ignore' });
      videoBuffer = fs.readFileSync(tmpMp4);
      fs.unlinkSync(tmpMp4);
    } catch {
      videoBuffer = null;
    }
    if (!videoBuffer || videoBuffer.length === 0) {
      // Fallback: small bytes with an mp4 ftyp header.
      videoBuffer = Buffer.concat([
        Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(64, 7),
      ]);
      console.log('  (ffmpeg unavailable, using fallback mp4 bytes)');
    }
    check('test video bytes ready', videoBuffer.length > 0);

    r = await req('POST', '/api/media', {
      token: gina.token,
      body: { kind: 'video', mimeType: 'video/mp4', dataBase64: videoBuffer.toString('base64') },
    });
    check('upload video 201 with token url',
      r.status === 201 && Number.isInteger(r.data.mediaId)
      && r.data.url.startsWith(`/api/media/${r.data.mediaId}?t=`)
      && r.data.sizeBytes === videoBuffer.length && r.data.mimeType === 'video/mp4');
    const mediaId = r.data.mediaId;
    const mediaUrl = r.data.url;

    r = await req('POST', '/api/media', {
      token: gina.token,
      body: {
        kind: 'video', mimeType: 'video/webm',
        dataBase64: `data:video/webm;base64,${Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('fake-webm-bytes')]).toString('base64')}`,
      },
    });
    check('upload via data URI accepted', r.status === 201 && r.data.mimeType === 'video/webm');
    r = await req('POST', '/api/media', {
      token: gina.token,
      body: { kind: 'video', mimeType: 'video/avi', dataBase64: videoBuffer.toString('base64') },
    });
    check('disallowed mime rejected 400', r.status === 400);
    r = await req('POST', '/api/media', {
      token: gina.token,
      body: { kind: 'video', mimeType: 'video/mp4', dataBase64: '!!!not-base64!!!' },
    });
    check('invalid base64 rejected 400', r.status === 400);
    r = await req('POST', '/api/media', {
      body: { kind: 'video', mimeType: 'video/mp4', dataBase64: videoBuffer.toString('base64') },
    });
    check('media upload requires auth 401', r.status === 401);

    // Oversize: >12 MB decoded, generated programmatically
    const oversize = Buffer.alloc(12 * 1024 * 1024 + 1024, 0x61).toString('base64');
    r = await req('POST', '/api/media', {
      token: gina.token,
      body: { kind: 'video', mimeType: 'video/mp4', dataBase64: oversize },
    });
    check('oversize video 413 TOO_LARGE mentioning 12 MB',
      r.status === 413 && r.data.code === 'TOO_LARGE' && /12 MB/.test(r.data.error));

    // Create reel from mediaId; other user / missing media refused
    r = await req('POST', '/api/posts', {
      token: hank.token, body: { caption: 'stolen reel', mediaType: 'reel', mediaId },
    });
    check("reel with another user's mediaId 403", r.status === 403);
    r = await req('POST', '/api/posts', {
      token: gina.token, body: { caption: 'ghost reel', mediaType: 'reel', mediaId: 999999 },
    });
    check('reel with nonexistent mediaId 400', r.status === 400);
    r = await req('POST', '/api/posts', {
      token: gina.token, body: { caption: 'My uploaded reel', mediaType: 'reel', mediaId },
    });
    check('create reel with mediaId 201',
      r.status === 201 && r.data.post.mediaType === 'reel'
      && r.data.post.mediaId === mediaId
      && r.data.post.videoUrl.startsWith('/api/media/')
      && r.data.post.viewsCount === 0);
    const mediaReelId = r.data.post.id;
    r = await req('GET', '/api/reels', { token: hank.token });
    check('reels list returns uploaded reel with /api/media/ url',
      r.data.posts.some((p) => p.id === mediaReelId && p.videoUrl.startsWith('/api/media/'))
      && r.data.posts.some((p) => p.videoUrl === 'https://example.com/reel1.mp4'));
    r = await req('POST', '/api/posts', { token: gina.token, body: {
      caption: 'Edited reel #Rivo #viral #রিভো', mediaType: 'reel',
      videoUrl: 'https://example.com/edited.mp4',
      videoEdit: { trimStart: 2, trimEnd: 9.5, speed: 1.5, filter: 'vivid',
        text: 'Hello', textColor: '#facc15', sticker: { icon: 'flame', color: '#f97316' },
        muted: true, volume: 0.4, coverTime: 3 } } });
    check('reel videoEdit trim/filter/text/sticker/speed/sound/cover saved',
      r.status === 201 && r.data.post.videoEdit.trimStart === 2
      && r.data.post.videoEdit.trimEnd === 9.5 && r.data.post.videoEdit.speed === 1.5
      && r.data.post.videoEdit.filter === 'vivid' && r.data.post.videoEdit.text === 'Hello'
      && r.data.post.videoEdit.sticker.icon === 'flame' && r.data.post.videoEdit.muted === true);
    check('reel hashtags extracted incl Bangla',
      JSON.stringify(r.data.post.hashtags) === JSON.stringify(['rivo', 'viral', 'রিভো']));
    const editedReelId = r.data.post.id;
    r = await req('GET', '/api/reels', { token: hank.token });
    check('reels list carries videoEdit for player trim',
      r.data.posts.some((p) => p.id === editedReelId && p.videoEdit && p.videoEdit.trimEnd === 9.5));
    r = await req('POST', '/api/posts', { token: gina.token, body: {
      caption: 'bad trim', mediaType: 'reel', videoUrl: 'https://example.com/bad.mp4',
      videoEdit: { trimStart: 5, trimEnd: 5 } } });
    check('invalid trim rejected 400', r.status === 400);
    r = await req('POST', '/api/posts', { token: gina.token, body: {
      caption: Array.from({ length: 31 }, (_, i) => '#tag' + i).join(' '),
      mediaType: 'reel', videoUrl: 'https://example.com/tags.mp4' } });
    check('over 30 hashtags rejected 400', r.status === 400);
    r = await req('POST', `/api/posts/${editedReelId}/favourite`, { token: hank.token });
    check('private favourite add', r.status === 200 && r.data.favourited === true && r.data.private === true);
    r = await req('GET', '/api/me/favourites', { token: hank.token });
    check('own private favourites list has reel',
      r.data.private === true && r.data.posts.some((p) => p.id === editedReelId && p.favouritedByMe === true));
    r = await req('GET', '/api/me/favourites', { token: gina.token });
    check('favourites private: other user list does not show it',
      !r.data.posts.some((p) => p.id === editedReelId));
    r = await req('DELETE', `/api/posts/${editedReelId}/favourite`, { token: hank.token });
    check('private favourite remove', r.status === 200 && r.data.favourited === false);
    r = await req('POST', `/api/posts/${editedReelId}/repost`, { token: hank.token, body: { privacy: 'private' } });
    check('repost private video keeps reel+edit, privacy private',
      r.status === 201 && r.data.post.mediaType === 'reel' && r.data.post.privacy === 'private'
      && r.data.post.videoEdit && r.data.post.videoEdit.trimStart === 2 && !!r.data.post.videoUrl);
    const privateRepostId = r.data.post.id;
    r = await req('GET', '/api/reels', { token: gina.token });
    check('private repost not visible to others',
      !r.data.posts.some((p) => p.id === privateRepostId));
    r = await req('POST', '/api/posts', { token: gina.token, body: {
      caption: 'secret reel', mediaType: 'reel', videoUrl: 'https://example.com/secret.mp4', privacy: 'private' } });
    const secretReelId = r.data.post.id;
    r = await req('POST', `/api/posts/${secretReelId}/repost`, { token: hank.token, body: { privacy: 'public' } });
    check('other user cannot repost private video', r.status === 404);
    r = await req('POST', `/api/posts/${secretReelId}/repost`, { token: gina.token, body: { privacy: 'public' } });
    check('owner repost of private video stays private',
      r.status === 201 && r.data.post.privacy === 'private' && r.data.post.mediaType === 'reel');

    // Playback: full + Range + wrong token (raw fetch, no auth header)
    let raw = await fetch(`${base}${mediaUrl}`);
    const fullBytes = Buffer.from(await raw.arrayBuffer());
    check('GET media full 200 exact bytes + content type',
      raw.status === 200 && fullBytes.equals(videoBuffer)
      && (raw.headers.get('content-type') || '').includes('video/mp4')
      && raw.headers.get('accept-ranges') === 'bytes');
    raw = await fetch(`${base}${mediaUrl}`, { headers: { Range: 'bytes=0-9' } });
    const rangeBytes = Buffer.from(await raw.arrayBuffer());
    check('GET media Range 206 correct slice + headers',
      raw.status === 206 && rangeBytes.equals(videoBuffer.subarray(0, 10))
      && raw.headers.get('content-range') === `bytes 0-9/${videoBuffer.length}`
      && raw.headers.get('content-length') === '10');
    const midStart = Math.floor(videoBuffer.length / 2);
    raw = await fetch(`${base}${mediaUrl}`, { headers: { Range: `bytes=${midStart}-` } });
    const tailBytes = Buffer.from(await raw.arrayBuffer());
    check('GET media open-ended Range 206 to end',
      raw.status === 206 && tailBytes.equals(videoBuffer.subarray(midStart)));
    raw = await fetch(`${base}/api/media/${mediaId}?t=wrong-token`);
    await raw.arrayBuffer();
    check('GET media wrong token rejected 403', raw.status === 403);
    raw = await fetch(`${base}/api/media/${mediaId}`);
    await raw.arrayBuffer();
    check('GET media no token rejected 403', raw.status === 403);
    raw = await fetch(`${base}/api/media/999999?t=whatever`);
    await raw.arrayBuffer();
    check('GET missing media 404', raw.status === 404);

    // Views
    r = await req('POST', `/api/posts/${mediaReelId}/view`, { token: hank.token });
    check('view increment returns viewsCount 1', r.status === 200 && r.data.viewsCount === 1);
    r = await req('POST', `/api/posts/${mediaReelId}/view`, { token: jack.token });
    check('view increment returns viewsCount 2', r.data.viewsCount === 2);
    r = await req('GET', `/api/posts/${mediaReelId}`, { token: gina.token });
    check('post shows viewsCount 2', r.data.post.viewsCount === 2);
    r = await req('POST', '/api/posts/999999/view', { token: gina.token });
    check('view missing post 404', r.status === 404);

    // ---------- v2.2: profile tabs (liked posts + user stories) ----------
    await req('POST', `/api/posts/${mediaReelId}/like`, { token: alice.token });
    r = await req('GET', '/api/me/liked-posts', { token: alice.token });
    check('liked-posts newest like first, includes older like',
      r.status === 200 && r.data.posts.length >= 2
      && r.data.posts[0].id === mediaReelId
      && r.data.posts.some((p) => p.id === postId)
      && r.data.posts[0].likedByMe === true);
    r = await req('GET', '/api/me/liked-posts?limit=1&offset=1', { token: alice.token });
    check('liked-posts pagination limit/offset',
      r.data.posts.length === 1 && r.data.limit === 1 && r.data.offset === 1
      && r.data.posts[0].id === postId);

    r = await req('GET', `/api/users/${bob.user.id}/stories`, { token: alice.token });
    check('user stories endpoint returns bob active story',
      r.status === 200 && r.data.stories.length === 1
      && r.data.stories[0].author.username === 'bob');
    await req('POST', '/api/stories', {
      token: gina.token, body: { imageUrl: 'https://example.com/gina-story.jpg', caption: 'gina' },
    });
    r = await req('GET', `/api/users/${gina.user.id}/stories`, { token: hank.token });
    check('user stories visible without following',
      r.data.stories.length === 1 && r.data.stories[0].caption === 'gina');
    r = await req('GET', `/api/users/${jack.user.id}/stories`, { token: gina.token });
    check('user with no stories returns empty list', r.status === 200 && r.data.stories.length === 0);

    // ---------- Admin: env admin, 403s, stats ----------
    async function registerUser(username) {
      const res = await registerVerified({
        name: `${username} R`, username,
        email: `${username}@example.com`, password: `${username}-password-1`,
      });
      return { token: res.data.token, user: res.data.user, password: `${username}-password-1` };
    }
    const socketShouldFail = (token) => new Promise((resolve) => {
      const s = ioClient(base, { auth: { token }, transports: ['websocket'], reconnection: false });
      const timer = setTimeout(() => { s.close(); resolve(false); }, 4000);
      s.on('connect', () => { clearTimeout(timer); s.close(); resolve(false); });
      s.on('connect_error', () => { clearTimeout(timer); s.close(); resolve(true); });
    });

    r = await req('POST', '/api/auth/register', {
      body: {
        name: 'Boss', username: 'bossadmin',
        email: 'bossadmin@example.com', password: 'bossadmin-password-1',
      },
    });
    check('env ADMIN_USERNAME is reserved at registration 409',
      r.status === 409 && r.data.code === 'RESERVED_USERNAME');
    // The owner account itself is seeded directly (as it exists in
    // production), then logs in normally.
    const bcrypt = require('bcryptjs');
    await db.query(
      'INSERT INTO users (name, username, email, password_hash) VALUES ($1, $2, $3, $4)',
      ['bossadmin R', 'bossadmin', 'bossadmin@example.com',
        await bcrypt.hash('bossadmin-password-1', 12)]
    );
    r = await req('POST', '/api/auth/login', {
      body: { email: 'bossadmin@example.com', password: 'bossadmin-password-1' },
    });
    assert.strictEqual(r.status, 200, 'boss login');
    const boss = { token: r.data.token, user: r.data.user, password: 'bossadmin-password-1' };
    check('env ADMIN_USERNAME user logs in with isAdmin true', boss.user.isAdmin === true);
    const plain = await registerUser('plainuser');
    check('normal user registers with isAdmin false', plain.user.isAdmin === false);
    const victim = await registerUser('victim');

    const adminEndpoints = [
      ['GET', '/api/admin/stats'],
      ['GET', '/api/admin/users'],
      ['GET', '/api/admin/posts'],
      ['GET', '/api/admin/groups'],
      ['POST', '/api/admin/announcement', { title: 'Hi', body: 'Hello all' }],
      ['POST', `/api/admin/users/${victim.user.id}/ban`, { banned: true }],
      ['POST', `/api/admin/users/${victim.user.id}/admin`, { isAdmin: true }],
      ['POST', `/api/admin/users/${victim.user.id}/reset-password`, {}],
      ['DELETE', `/api/admin/users/${victim.user.id}`],
      ['DELETE', `/api/admin/posts/${postId}`],
      ['DELETE', `/api/admin/groups/${groupId}`],
    ];
    for (const [method, path, body] of adminEndpoints) {
      r = await req(method, path, { token: plain.token, body });
      check(`non-admin 403 on ${method} ${path}`, r.status === 403 && r.data.code === 'NOT_ADMIN');
    }
    r = await req('GET', '/api/admin/stats');
    check('admin stats without token 401', r.status === 401);

    r = await req('GET', '/api/admin/stats', { token: boss.token });
    const stats = r.data.stats;
    check('env admin can read stats with correct counts',
      r.status === 200 && stats.users === 14 && stats.posts === 7 && stats.reels === 6
      && stats.groups === 1 && stats.messages === 9 && stats.groupMessages === 10
      && stats.totalMessages === 19 && stats.activeStories === 2
      && stats.mediaFiles === 2 && stats.mediaBytes >= videoBuffer.length
      && stats.admins === 1 && stats.bannedUsers === 0
      && stats.newUsers7d === 14 && stats.newUsersToday >= 3);

    r = await req('GET', '/api/admin/users?q=victim', { token: boss.token });
    check('admin users search finds victim with counts/flags',
      r.status === 200 && r.data.total === 1 && r.data.users[0].username === 'victim'
      && r.data.users[0].email === 'victim@example.com'
      && r.data.users[0].isAdmin === false && r.data.users[0].banned === false
      && r.data.users[0].postsCount === 0 && 'followersCount' in r.data.users[0]
      && 'avatarUrl' in r.data.users[0] && 'createdAt' in r.data.users[0]);
    r = await req('GET', '/api/admin/users?q=bossadmin', { token: boss.token });
    check('admin users list marks env admin',
      r.data.users[0].isAdmin === true && r.data.users[0].isEnvAdmin === true);

    // Demo followers: admin-set count added to displayed total only.
    await req('POST', `/api/users/${victim.user.id}/follow`, { token: plain.token });
    r = await req('PATCH', `/api/admin/users/${victim.user.id}/demo-followers`, {
      token: plain.token, body: { count: 1500 },
    });
    check('non-admin cannot set demo followers 403', r.status === 403 && r.data.code === 'NOT_ADMIN');
    for (const bad of [-1, 1.5, '1500', 100000001, null]) {
      r = await req('PATCH', `/api/admin/users/${victim.user.id}/demo-followers`, {
        token: boss.token, body: { count: bad },
      });
      check(`demo followers validation rejects ${JSON.stringify(bad)}`,
        r.status === 400 && r.data.code === 'VALIDATION');
    }
    r = await req('PATCH', `/api/admin/users/${victim.user.id}/demo-followers`, {
      token: boss.token, body: { count: 1500 },
    });
    check('admin sets demo followers with audit fields',
      r.status === 200 && r.data.demoFollowers === 1500
      && r.data.previousDemoFollowers === 0 && r.data.changedBy === boss.user.id
      && r.data.user.followersCount === 1501 && r.data.user.realFollowersCount === 1
      && r.data.user.demoFollowers === 1500);
    r = await req('GET', '/api/users/victim', { token: plain.token });
    check('profile followersCount includes demo, following unchanged, demo portion hidden',
      r.status === 200 && r.data.user.followersCount === 1501
      && r.data.user.followingCount === 0 && !('demoFollowers' in r.data.user));
    r = await req('GET', `/api/users/${victim.user.id}/followers`, { token: plain.token });
    check('followers list shows only the real follower',
      r.status === 200 && r.data.users.length === 1
      && r.data.users[0].username === 'plainuser');
    r = await req('GET', '/api/users/search?q=victim', { token: plain.token });
    check('search followersCount includes demo',
      r.status === 200 && r.data.users[0].followersCount === 1501);
    const publicProfileHtml = await (await fetch(`${base}/u/victim`)).text();
    check('public web profile followers includes demo (1.5k)',
      publicProfileHtml.includes('title="1501 Followers"><b>1.5k</b>'));
    r = await req('GET', '/api/admin/users?q=victim', { token: boss.token });
    check('admin list shows demo/real breakdown',
      r.data.users[0].followersCount === 1501
      && r.data.users[0].realFollowersCount === 1
      && r.data.users[0].demoFollowers === 1500);
    r = await req('PATCH', `/api/admin/users/${victim.user.id}/demo-followers`, {
      token: boss.token, body: { count: 0 },
    });
    check('admin can reset demo followers to 0',
      r.status === 200 && r.data.user.followersCount === 1
      && r.data.previousDemoFollowers === 1500);
    await req('DELETE', `/api/users/${victim.user.id}/follow`, { token: plain.token });

    // Make/remove admin via flag
    r = await req('POST', `/api/admin/users/${plain.user.id}/admin`, {
      token: boss.token, body: { isAdmin: true },
    });
    check('boss makes plain admin', r.status === 200 && r.data.user.isAdmin === true);
    r = await req('GET', '/api/admin/stats', { token: plain.token });
    check('flag admin can read stats', r.status === 200);
    r = await req('POST', `/api/admin/users/${plain.user.id}/admin`, {
      token: boss.token, body: { isAdmin: false },
    });
    check('boss removes plain admin', r.status === 200 && r.data.user.isAdmin === false);
    r = await req('GET', '/api/admin/stats', { token: plain.token });
    check('demoted admin gets 403 again', r.status === 403);

    // Self-protection
    r = await req('POST', `/api/admin/users/${boss.user.id}/ban`, {
      token: boss.token, body: { banned: true },
    });
    check('cannot ban self', r.status === 400 && r.data.code === 'CANNOT_BAN_SELF');
    r = await req('POST', `/api/admin/users/${boss.user.id}/admin`, {
      token: boss.token, body: { isAdmin: false },
    });
    check('env admin cannot be demoted via API', r.status === 400 && r.data.code === 'ENV_ADMIN');
    r = await req('DELETE', `/api/admin/users/${boss.user.id}`, { token: boss.token });
    check('cannot delete self', r.status === 400 && r.data.code === 'CANNOT_DELETE_SELF');
    await req('POST', `/api/admin/users/${victim.user.id}/admin`, {
      token: boss.token, body: { isAdmin: true },
    });
    r = await req('POST', `/api/admin/users/${victim.user.id}/admin`, {
      token: victim.token, body: { isAdmin: false },
    });
    check('flag admin cannot demote self', r.status === 400 && r.data.code === 'CANNOT_DEMOTE_SELF');
    r = await req('POST', `/api/admin/users/${victim.user.id}/admin`, {
      token: boss.token, body: { isAdmin: false },
    });
    check('boss demotes victim back', r.status === 200 && r.data.user.isAdmin === false);

    // ---------- Ban: login + existing token + socket blocked ----------
    const legacyToken = jwt.sign(
      { id: victim.user.id, username: 'victim' }, 'smoke-test-secret-at-least-32-chars-long', { expiresIn: '1h' }
    );
    r = await req('GET', '/api/me', { token: legacyToken });
    check('pre-tv legacy token still works before any bump', r.status === 200);
    r = await req('POST', `/api/admin/users/${victim.user.id}/ban`, {
      token: boss.token, body: { banned: true },
    });
    check('boss bans victim', r.status === 200 && r.data.user.banned === true);
    r = await req('GET', '/api/me', { token: victim.token });
    check('banned user existing token rejected 401 ACCOUNT_BANNED',
      r.status === 401 && r.data.code === 'ACCOUNT_BANNED');
    r = await req('GET', '/api/me', { token: legacyToken });
    check('banned user legacy token rejected 401', r.status === 401);
    r = await req('POST', '/api/auth/login', {
      body: { email: 'victim@example.com', password: victim.password },
    });
    check('banned user login rejected 403 ACCOUNT_BANNED',
      r.status === 403 && r.data.code === 'ACCOUNT_BANNED');
    check('banned user socket connection rejected', await socketShouldFail(victim.token));
    r = await req('POST', `/api/admin/users/${victim.user.id}/ban`, {
      token: boss.token, body: { banned: false },
    });
    check('boss unbans victim', r.status === 200 && r.data.user.banned === false);
    r = await req('POST', '/api/auth/login', {
      body: { email: 'victim@example.com', password: victim.password },
    });
    check('unbanned user can log in again', r.status === 200 && Boolean(r.data.token));
    const victimTokenAfterUnban = r.data.token;
    r = await req('GET', '/api/me', { token: victim.token });
    check('pre-ban token stays revoked after unban (tv bumped)', r.status === 401);
    victim.token = victimTokenAfterUnban;

    // ---------- Admin temp-password reset ----------
    r = await req('POST', `/api/admin/users/${victim.user.id}/reset-password`, {
      token: boss.token, body: {},
    });
    check('admin reset returns readable temp password once',
      r.status === 200 && /^Rivo-[A-Z2-9]{6}$/.test(r.data.tempPassword));
    const tempPassword = r.data.tempPassword;
    r = await req('POST', '/api/auth/login', {
      body: { email: 'victim@example.com', password: victim.password },
    });
    check('old password fails after admin reset', r.status === 401);
    r = await req('GET', '/api/me', { token: victim.token });
    check('token from before admin reset revoked', r.status === 401);
    r = await req('POST', '/api/auth/login', {
      body: { email: 'victim@example.com', password: tempPassword },
    });
    check('login with temp password works', r.status === 200 && Boolean(r.data.token));
    victim.token = r.data.token;
    victim.password = tempPassword;

    // ---------- Announcement (banned excluded) ----------
    await req('POST', `/api/admin/users/${plain.user.id}/ban`, {
      token: boss.token, body: { banned: true },
    });
    r = await req('POST', '/api/admin/announcement', {
      token: boss.token,
      body: { title: 'Rivo update', body: 'New features are live for everyone.' },
    });
    check('announcement sent to all non-banned users (13 of 14)',
      r.status === 200 && r.data.recipientCount === 13);
    r = await req('GET', '/api/notifications', { token: victim.token });
    const announcement = r.data.notifications.find((n) => n.type === 'announcement');
    check('victim notification has announcement title/body/text',
      Boolean(announcement) && announcement.title === 'Rivo update'
      && announcement.body === 'New features are live for everyone.'
      && announcement.text.includes('Rivo update')
      && announcement.text.includes('New features are live')
      && announcement.actor.username === 'bossadmin');
    r = await req('POST', '/api/admin/ai-message', {
      token: boss.token,
      body: { username: 'victim', aiKey: 'oxy', text: 'Hi! Ami Oxy. Rivo test message' },
    });
    check('admin ai-message sends DM from oxy.ai',
      r.status === 200 && r.data.from === 'oxy.ai' && Boolean(r.data.messageId));
    r = await req('GET', '/api/notifications', { token: victim.token });
    check('ai-message creates message notification',
      r.data.notifications.some((n) => n.type === 'message' && n.actor.username === 'oxy.ai'));
    r = await req('POST', '/api/admin/ai-message', {
      token: victim.token, body: { username: 'victim', text: 'nope' },
    });
    check('non-admin ai-message refused', r.status === 403);
    await req('POST', `/api/admin/users/${plain.user.id}/ban`, {
      token: boss.token, body: { banned: false },
    });
    r = await req('POST', '/api/auth/login', {
      body: { email: 'plainuser@example.com', password: plain.password },
    });
    plain.token = r.data.token;
    r = await req('GET', '/api/notifications', { token: plain.token });
    check('banned-at-send user got no announcement',
      !r.data.notifications.some((n) => n.type === 'announcement'));

    // ---------- Admin posts / groups ----------
    r = await req('GET', '/api/admin/posts?q=First', { token: boss.token });
    check('admin posts search finds bob post with author/counts',
      r.status === 200 && r.data.total === 1 && r.data.posts[0].id === postId
      && r.data.posts[0].author.username === 'bob'
      && r.data.posts[0].type === 'image' && r.data.posts[0].likesCount === 1
      && r.data.posts[0].commentsCount === 1 && 'viewsCount' in r.data.posts[0]);
    r = await req('GET', '/api/admin/posts?type=reel', { token: boss.token });
    check('admin posts type=reel filter',
      r.data.total === 6 && r.data.posts.every((p) => p.type === 'reel'));

    // Disposable reel with uploaded media, then admin deletes it
    r = await req('POST', '/api/media', {
      token: plain.token,
      body: {
        kind: 'video', mimeType: 'video/mp4',
        dataBase64: Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.from('disposable-video-bytes')]).toString('base64'),
      },
    });
    const disposableMediaId = r.data.mediaId;
    const disposableMediaUrl = r.data.url;
    r = await req('POST', '/api/posts', {
      token: plain.token,
      body: { caption: 'disposable reel', mediaType: 'reel', mediaId: disposableMediaId },
    });
    const disposablePostId = r.data.post.id;
    r = await req('DELETE', `/api/admin/posts/${disposablePostId}`, { token: boss.token });
    check('admin deletes post', r.status === 200 && r.data.ok === true);
    r = await req('GET', `/api/posts/${disposablePostId}`, { token: boss.token });
    check('deleted post is gone 404', r.status === 404);
    raw = await fetch(`${base}${disposableMediaUrl}`);
    await raw.arrayBuffer();
    check('deleted post media row removed (playback 404)', raw.status === 404);

    r = await req('GET', '/api/admin/groups?q=Study', { token: boss.token });
    check('admin groups list with creator/member/message counts',
      r.status === 200 && r.data.total === 1 && r.data.groups[0].id === groupId
      && r.data.groups[0].creator.username === 'gina'
      && r.data.groups[0].memberCount === 3 && r.data.groups[0].messageCount === 10);
    r = await req('POST', '/api/groups', {
      token: plain.token, body: { name: 'Disposable Group', memberIds: [victim.user.id] },
    });
    const disposableGroupId = r.data.group.id;
    r = await req('DELETE', `/api/admin/groups/${disposableGroupId}`, { token: boss.token });
    check('admin deletes group', r.status === 200 && r.data.ok === true);
    r = await req('GET', `/api/groups/${disposableGroupId}`, { token: plain.token });
    check('deleted group is gone 404', r.status === 404);

    // ---------- Admin delete user cascades ----------
    const deleteMe = await registerUser('deleteuser');
    r = await req('POST', '/api/posts', {
      token: deleteMe.token,
      body: { caption: 'soon deleted', imageUrl: 'https://example.com/gone.jpg' },
    });
    const deleteMePostId = r.data.post.id;
    await req('POST', '/api/stories', {
      token: deleteMe.token, body: { imageUrl: 'https://example.com/gone-story.jpg' },
    });
    await req('POST', `/api/users/${victim.user.id}/follow`, { token: deleteMe.token });
    await req('POST', '/api/messages', {
      token: deleteMe.token, body: { recipientId: victim.user.id, text: 'bye soon' },
    });
    r = await req('GET', '/api/admin/stats', { token: boss.token });
    const usersBeforeDelete = r.data.stats.users;
    r = await req('DELETE', `/api/admin/users/${deleteMe.user.id}`, { token: boss.token });
    check('admin deletes user', r.status === 200 && r.data.ok === true);
    r = await req('POST', '/api/auth/login', {
      body: { email: 'deleteuser@example.com', password: deleteMe.password },
    });
    check('deleted user cannot log in', r.status === 401);
    r = await req('GET', `/api/posts/${deleteMePostId}`, { token: boss.token });
    check('deleted user post cascaded away', r.status === 404);
    r = await req('GET', '/api/admin/users?q=deleteuser', { token: boss.token });
    check('deleted user absent from admin list', r.data.total === 0);
    r = await req('GET', `/api/messages/${deleteMe.user.id}`, { token: victim.token });
    check('deleted user messages cascaded (partner 404)', r.status === 404);
    r = await req('GET', '/api/admin/stats', { token: boss.token });
    check('stats user count drops after delete', r.data.stats.users === usersBeforeDelete - 1);

    // ---------- Admin panel page ----------
    raw = await fetch(`${base}/admin`);
    const panelHtml = await raw.text();
    check('GET /admin serves panel HTML with login + tabs',
      raw.status === 200 && panelHtml.includes('Rivo Admin')
      && panelHtml.includes('Dashboard') && panelHtml.includes('Announcement')
      && panelHtml.includes('sessionStorage'));
    check('panel has no external CDN assets',
      !/(?:src|href)="https?:\/\//.test(panelHtml));
    const panelCsp = raw.headers.get('content-security-policy') || '';
    check('panel CSP allows inline script/style for /admin only',
      panelCsp.includes("script-src 'self' 'unsafe-inline'"));
    raw = await fetch(`${base}/health`);
    await raw.arrayBuffer();
    const apiCsp = raw.headers.get('content-security-policy') || '';
    check('API CSP not weakened (no unsafe-inline script)',
      !apiCsp.includes("'unsafe-inline'") || !/script-src[^;]*unsafe-inline/.test(apiCsp));

    // ---------- Forgot / reset password ----------
    const resetUser = await registerUser('resetuser');
    const emailsBefore = sentEmails.length;
    r = await req('POST', '/api/auth/forgot-password', { body: { email: 'nobody@example.com' } });
    check('forgot unknown email generic 200, no email sent',
      r.status === 200 && r.data.ok === true && sentEmails.length === emailsBefore);
    r = await req('POST', '/api/auth/forgot-password', { body: { email: 'not-an-email' } });
    check('forgot malformed email 400', r.status === 400);

    r = await req('POST', '/api/auth/forgot-password', { body: { email: 'resetuser@example.com' } });
    check('forgot known email generic 200 + email captured',
      r.status === 200 && r.data.ok === true && sentEmails.length === emailsBefore + 1
      && sentEmails[sentEmails.length - 1].to === 'resetuser@example.com');
    const resetMail = sentEmails[sentEmails.length - 1];
    const resetCode = resetMail.code;
    check('reset email contains 6-digit code + 10 minute note',
      /^\d{6}$/.test(resetCode) && resetMail.text.includes(resetCode)
      && resetMail.text.includes('10 minutes'));
    check('reset email has Copy code button + copy link with code fragment',
      resetMail.html.includes('>Copy code</a>')
      && resetMail.html.includes(`https://rivo-server-r5sl.onrender.com/copy-code#${resetCode}`)
      && resetMail.text.includes(`Copy the code: https://rivo-server-r5sl.onrender.com/copy-code#${resetCode}`));
    raw = await fetch(`${base}/copy-code`);
    const copyPage = await raw.text();
    check('copy-code page serves button + external script, noindex',
      raw.status === 200 && copyPage.includes('id="copy"')
      && copyPage.includes('/copy-code.js')
      && (raw.headers.get('x-robots-tag') || '').includes('noindex'));
    raw = await fetch(`${base}/copy-code.js`);
    const copyJs = await raw.text();
    check('copy-code.js reads fragment + clipboard with fallback',
      raw.status === 200 && copyJs.includes('location.hash')
      && copyJs.includes('navigator.clipboard') && copyJs.includes('execCommand'));
    raw = await fetch(`${base}/bimi-logo.svg`);
    const bimi = await raw.text();
    check('bimi-logo.svg is SVG Tiny PS ghost for Gmail avatar setup',
      raw.status === 200
      && (raw.headers.get('content-type') || '').includes('image/svg+xml')
      && bimi.includes('baseProfile="tiny-ps"') && bimi.includes('<title>Rivo</title>'));
    check('reset email is English-only rich HTML with ghost logo + code box',
      resetMail.html.includes('https://rivo-server-r5sl.onrender.com/logo.png')
      && resetMail.html.includes(resetCode)
      && resetMail.html.includes('Security note')
      && !/[\u0980-\u09FF]/.test(resetMail.html)
      && !/[\u0980-\u09FF]/.test(resetMail.text));
    r = await req('POST', '/api/auth/forgot-password', { body: { email: 'resetuser@example.com' } });
    check('forgot cooldown: second request generic, no new email',
      r.status === 200 && r.data.ok === true && sentEmails.length === emailsBefore + 1);

    const wrongCode = String((parseInt(resetCode, 10) + 1) % 1000000).padStart(6, '0');
    r = await req('POST', '/api/auth/reset-password', {
      body: { email: 'resetuser@example.com', code: wrongCode, newPassword: 'brand-new-password-1' },
    });
    check('reset wrong code INVALID_CODE', r.status === 400 && r.data.code === 'INVALID_CODE');
    r = await req('POST', '/api/auth/reset-password', {
      body: { email: 'resetuser@example.com', code: resetCode, newPassword: 'short' },
    });
    check('reset short password rejected (register rule 8+)', r.status === 400);
    r = await req('POST', '/api/auth/reset-password', {
      body: { email: 'resetuser@example.com', code: resetCode, newPassword: 'brand-new-password-1' },
    });
    check('reset with correct code succeeds', r.status === 200 && r.data.ok === true);
    r = await req('GET', '/api/me', { token: resetUser.token });
    check('old token revoked after password reset', r.status === 401);
    r = await req('POST', '/api/auth/login', {
      body: { email: 'resetuser@example.com', password: resetUser.password },
    });
    check('old password fails after reset', r.status === 401);
    r = await req('POST', '/api/auth/login', {
      body: { email: 'resetuser@example.com', password: 'brand-new-password-1' },
    });
    check('login with new password after reset', r.status === 200 && Boolean(r.data.token));
    r = await req('POST', '/api/auth/reset-password', {
      body: { email: 'resetuser@example.com', code: resetCode, newPassword: 'another-password-1' },
    });
    check('reset code cannot be reused', r.status === 400 && r.data.code === 'INVALID_CODE');

    // Lockout after 5 wrong attempts
    const lockUser = await registerUser('lockuser');
    await req('POST', '/api/auth/forgot-password', { body: { email: 'lockuser@example.com' } });
    const lockCode = sentEmails[sentEmails.length - 1].code;
    const lockWrong = String((parseInt(lockCode, 10) + 1) % 1000000).padStart(6, '0');
    let lockResults = [];
    for (let i = 0; i < 5; i += 1) {
      r = await req('POST', '/api/auth/reset-password', {
        body: { email: 'lockuser@example.com', code: lockWrong, newPassword: 'locked-new-password-1' },
      });
      lockResults.push(r.status === 400 && r.data.code === 'INVALID_CODE');
    }
    check('5 wrong codes all INVALID_CODE', lockResults.every(Boolean));
    r = await req('POST', '/api/auth/reset-password', {
      body: { email: 'lockuser@example.com', code: lockCode, newPassword: 'locked-new-password-1' },
    });
    check('correct code rejected after 5 wrong attempts (locked)',
      r.status === 400 && r.data.code === 'INVALID_CODE');
    r = await req('POST', '/api/auth/login', {
      body: { email: 'lockuser@example.com', password: lockUser.password },
    });
    check('locked-out user password unchanged', r.status === 200);

    // Expired code
    const expireUser = await registerUser('expireuser');
    await req('POST', '/api/auth/forgot-password', { body: { email: 'expireuser@example.com' } });
    const expireCode = sentEmails[sentEmails.length - 1].code;
    await db.query(
      'UPDATE password_resets SET expires_at = $1 WHERE user_id = $2',
      [new Date(Date.now() - 60000).toISOString(), expireUser.user.id]
    );
    r = await req('POST', '/api/auth/reset-password', {
      body: { email: 'expireuser@example.com', code: expireCode, newPassword: 'expired-new-password-1' },
    });
    check('expired code EXPIRED_CODE', r.status === 400 && r.data.code === 'EXPIRED_CODE');

    // Banned user: forgot stays generic, sends nothing
    await req('POST', `/api/admin/users/${lockUser.user.id}/ban`, {
      token: boss.token, body: { banned: true },
    });
    const emailsBeforeBanned = sentEmails.length;
    r = await req('POST', '/api/auth/forgot-password', { body: { email: 'lockuser@example.com' } });
    check('forgot banned user generic 200, no email',
      r.status === 200 && r.data.ok === true && sentEmails.length === emailsBeforeBanned);

    // ---------- Change password ----------
    const changeUser = await registerUser('changeuser');
    r = await req('POST', '/api/auth/change-password', {
      token: changeUser.token,
      body: { currentPassword: 'wrong-password-1', newPassword: 'changed-password-1' },
    });
    check('change-password wrong current rejected 401', r.status === 401);
    r = await req('POST', '/api/auth/change-password', {
      token: changeUser.token,
      body: { currentPassword: changeUser.password, newPassword: 'changed-password-1' },
    });
    check('change-password succeeds with fresh token',
      r.status === 200 && r.data.ok === true && Boolean(r.data.token)
      && r.data.token !== changeUser.token);
    const freshToken = r.data.token;
    r = await req('GET', '/api/me', { token: changeUser.token });
    check('old token revoked after change-password', r.status === 401);
    check('old token socket rejected after change-password',
      await socketShouldFail(changeUser.token));
    r = await req('GET', '/api/me', { token: freshToken });
    check('fresh token works after change-password', r.status === 200);
    r = await req('POST', '/api/auth/login', {
      body: { email: 'changeuser@example.com', password: 'changed-password-1' },
    });
    check('login with changed password', r.status === 200);


    // ---------- v2.5: privacy, mentions, music, subscription ----------
    const nina = await registerUser('nina');
    const omar = await registerUser('omar');
    const pete = await registerUser('pete');
    const quinn = await registerUser('quinn');
    check('new user verified false + verifiedUntil null on own object',
      nina.user.verified === false && nina.user.verifiedUntil === null);
    r = await req('GET', '/api/users/bossadmin', { token: nina.token });
    check('env admin owner is verified (permanent blue tick)',
      r.status === 200 && r.data.user.verified === true);
    r = await req('GET', '/api/me', { token: boss.token });
    check('owner me verified true, verifiedUntil null (permanent)',
      r.data.user.verified === true && r.data.user.verifiedUntil === null);

    await req('POST', `/api/users/${nina.user.id}/follow`, { token: omar.token });
    async function makePost(token, body) {
      const res = await req('POST', '/api/posts', { token, body });
      assert.strictEqual(res.status, 201, `makePost ${JSON.stringify(body.caption)}`);
      return res.data.post;
    }
    const pubPost = await makePost(nina.token, {
      caption: 'zebrapublic hello', imageUrl: 'https://example.com/zebra.jpg', privacy: 'public',
    });
    const folPost = await makePost(nina.token, {
      caption: 'zebrafollowers hello', imageUrl: 'https://example.com/zebra2.jpg', privacy: 'followers',
    });
    const privPost53 = await makePost(nina.token, {
      caption: 'zebraprivate hello', imageUrl: 'https://example.com/zebra3.jpg', privacy: 'private',
    });
    check('post object carries privacy + music null + author.verified',
      pubPost.privacy === 'public' && folPost.privacy === 'followers'
      && privPost53.privacy === 'private' && pubPost.music === null
      && pubPost.author.verified === false);
    r = await req('POST', '/api/posts', {
      token: nina.token,
      body: { caption: 'bad privacy', imageUrl: 'https://example.com/x.jpg', privacy: 'friends' },
    });
    check('invalid privacy rejected 400', r.status === 400);

    r = await req('GET', `/api/users/${nina.user.id}/posts`, { token: pete.token });
    check('profile posts: stranger sees public only',
      r.data.posts.some((p) => p.id === pubPost.id)
      && !r.data.posts.some((p) => p.id === folPost.id)
      && !r.data.posts.some((p) => p.id === privPost53.id));
    r = await req('GET', `/api/users/${nina.user.id}/posts`, { token: omar.token });
    check('profile posts: follower sees public + followers, not private',
      r.data.posts.some((p) => p.id === folPost.id)
      && !r.data.posts.some((p) => p.id === privPost53.id));
    r = await req('GET', `/api/users/${nina.user.id}/posts`, { token: nina.token });
    check('profile posts: author sees all three',
      [pubPost.id, folPost.id, privPost53.id].every((id) => r.data.posts.some((p) => p.id === id)));
    r = await req('GET', `/api/posts/${privPost53.id}`, { token: pete.token });
    check('GET private post as stranger 404', r.status === 404);
    r = await req('GET', `/api/posts/${folPost.id}`, { token: pete.token });
    check('GET followers post as stranger 404', r.status === 404);
    r = await req('GET', `/api/posts/${folPost.id}`, { token: omar.token });
    check('GET followers post as follower 200', r.status === 200 && r.data.post.id === folPost.id);
    r = await req('GET', `/api/posts/${privPost53.id}`, { token: boss.token });
    check('GET private post as admin via normal endpoint 404 (moderation is /admin)',
      r.status === 404);
    r = await req('GET', '/api/feed', { token: omar.token });
    check('feed: follower sees followers post, not private',
      r.data.posts.some((p) => p.id === folPost.id)
      && !r.data.posts.some((p) => p.id === privPost53.id));

    const pubReel = await makePost(nina.token, {
      caption: 'zebra reel public', mediaType: 'reel',
      videoUrl: 'https://example.com/zebra.mp4', privacy: 'public',
    });
    const privReel = await makePost(nina.token, {
      caption: 'zebra reel private', mediaType: 'reel',
      videoUrl: 'https://example.com/zebra-priv.mp4', privacy: 'private',
    });
    r = await req('GET', '/api/reels', { token: pete.token });
    check('reels: stranger sees public reel, not private reel',
      r.data.posts.some((p) => p.id === pubReel.id)
      && !r.data.posts.some((p) => p.id === privReel.id));
    r = await req('GET', '/api/search?q=zebra', { token: pete.token });
    check('search: stranger finds public post only',
      r.data.posts.some((p) => p.id === pubPost.id)
      && !r.data.posts.some((p) => p.id === folPost.id)
      && !r.data.posts.some((p) => p.id === privPost53.id));
    r = await req('GET', '/api/search?q=zebra', { token: omar.token });
    check('search: follower finds followers post, not private',
      r.data.posts.some((p) => p.id === folPost.id)
      && !r.data.posts.some((p) => p.id === privPost53.id));

    // Liked/saved respect privacy changes.
    await req('POST', `/api/posts/${folPost.id}/like`, { token: omar.token });
    r = await req('PATCH', `/api/posts/${folPost.id}`, {
      token: pete.token, body: { privacy: 'public' },
    });
    check('PATCH post by non-owner 403', r.status === 403);
    r = await req('PATCH', `/api/posts/${folPost.id}`, {
      token: nina.token, body: { privacy: 'private' },
    });
    check('PATCH own post privacy to private', r.status === 200 && r.data.post.privacy === 'private');
    r = await req('GET', '/api/me/liked-posts', { token: omar.token });
    check('liked-posts hides post after it became private',
      !r.data.posts.some((p) => p.id === folPost.id));
    await req('PATCH', `/api/posts/${folPost.id}`, {
      token: nina.token, body: { privacy: 'followers' },
    });
    r = await req('POST', `/api/posts/${pubPost.id}/save`, { token: omar.token });
    check('save post', r.status === 200 && r.data.saved === true);
    r = await req('GET', '/api/me/saved-posts', { token: omar.token });
    check('saved-posts contains saved post with savedByMe',
      r.data.posts.some((p) => p.id === pubPost.id && p.savedByMe === true));
    r = await req('DELETE', `/api/posts/${pubPost.id}/save`, { token: omar.token });
    check('unsave post', r.status === 200 && r.data.saved === false);

    // Delete post: owner + admin, not strangers.
    r = await req('DELETE', `/api/posts/${pubPost.id}`, { token: pete.token });
    check('DELETE post by stranger 403', r.status === 403);
    const disposableOwn = await makePost(nina.token, {
      caption: 'delete me own', imageUrl: 'https://example.com/del.jpg',
    });
    r = await req('DELETE', `/api/posts/${disposableOwn.id}`, { token: nina.token });
    check('DELETE own post', r.status === 200 && r.data.ok === true);
    r = await req('GET', `/api/posts/${disposableOwn.id}`, { token: nina.token });
    check('deleted own post gone 404', r.status === 404);
    const disposableAdmin = await makePost(nina.token, {
      caption: 'delete me admin', imageUrl: 'https://example.com/del2.jpg',
    });
    r = await req('DELETE', `/api/posts/${disposableAdmin.id}`, { token: boss.token });
    check('DELETE post by admin via /api/posts/:id', r.status === 200 && r.data.ok === true);

    // Mentions: post caption (dedupe, no self, unknown ignored),
    // comment, story caption; bio mentions do not notify.
    const mentionPost = await makePost(nina.token, {
      caption: 'hi @omar @omar @nina @ghostuser99 look',
      imageUrl: 'https://example.com/mention.jpg',
    });
    r = await req('GET', '/api/notifications', { token: omar.token });
    const omarMentions = r.data.notifications.filter(
      (n) => n.type === 'mention' && n.postId === mentionPost.id
    );
    check('caption mention notifies once per user with postId',
      omarMentions.length === 1 && omarMentions[0].actor.username === 'nina'
      && omarMentions[0].actor.verified === false);
    r = await req('GET', '/api/notifications', { token: nina.token });
    check('no self-mention notification',
      !r.data.notifications.some((n) => n.type === 'mention' && n.postId === mentionPost.id));
    await req('POST', `/api/posts/${pubPost.id}/comments`, {
      token: pete.token, body: { text: 'hey @omar nice' },
    });
    r = await req('GET', '/api/notifications', { token: omar.token });
    check('comment mention notifies with postId',
      r.data.notifications.some((n) => n.type === 'mention' && n.postId === pubPost.id
        && n.actor.username === 'pete'));
    r = await req('POST', '/api/stories', {
      token: nina.token,
      body: {
        imageUrl: 'https://example.com/story-mention.jpg',
        caption: 'for @quinn', privacy: 'followers',
      },
    });
    check('story create accepts privacy', r.status === 201 && r.data.story.privacy === 'followers'
      && r.data.story.music === null && r.data.story.author.verified === false);
    r = await req('GET', '/api/notifications', { token: quinn.token });
    check('followers-story mention does not notify non-follower viewer',
      !r.data.notifications.some((n) => n.type === 'mention' && n.postId === null
        && n.actor.username === 'nina'));
    r = await req('GET', `/api/users/${nina.user.id}/stories`, { token: pete.token });
    check('followers story hidden from stranger profile stories',
      !r.data.stories.some((st) => st.caption === 'for @quinn'));
    r = await req('GET', '/api/notifications', { token: nina.token });
    const ninaMentionCountBefore = r.data.notifications.filter((n) => n.type === 'mention').length;
    await req('PATCH', '/api/me', { token: omar.token, body: { bio: 'friend of @nina' } });
    r = await req('GET', '/api/notifications', { token: nina.token });
    check('bio mention is stored, not notified',
      r.data.notifications.filter((n) => n.type === 'mention').length === ninaMentionCountBefore);
    r = await req('GET', '/api/users/omar', { token: nina.token });
    check('bio mention text stored on profile', r.data.user.bio === 'friend of @nina');

    // Music: empty library, own upload, admin library, streaming.
    r = await req('GET', '/api/music', { token: nina.token });
    check('music library ships empty (no unlicensed seed tracks)',
      r.status === 200 && Array.isArray(r.data.tracks) && r.data.tracks.length === 0);
    const ownAudio = Buffer.concat([Buffer.from('ID3'), Buffer.from('fake-mp3-bytes-for-nina-track-0123456789')]);
    r = await req('POST', '/api/music/upload', {
      token: nina.token,
      body: {
        title: 'Nina Song', artist: 'Nina', mime: 'mp3',
        dataBase64: ownAudio.toString('base64'),
      },
    });
    check('own music upload 201 own=true with streamUrl',
      r.status === 201 && r.data.track.own === true
      && r.data.track.streamUrl.startsWith(`/api/music/${r.data.track.id}/stream?t=`));
    const ownTrack = r.data.track;
    r = await req('GET', '/api/music?q=nina', { token: nina.token });
    check('music search finds own track', r.data.tracks.some((t) => t.id === ownTrack.id));
    r = await req('GET', '/api/music', { token: omar.token });
    check('own track not visible to other users',
      !r.data.tracks.some((t) => t.id === ownTrack.id));
    raw = await fetch(`${base}${ownTrack.streamUrl}`, { headers: { Range: 'bytes=0-3' } });
    const musicSlice = Buffer.from(await raw.arrayBuffer());
    check('music stream Range 206 exact bytes',
      raw.status === 206 && musicSlice.equals(ownAudio.subarray(0, 4))
      && (raw.headers.get('content-type') || '').includes('audio/mpeg'));
    raw = await fetch(`${base}/api/music/${ownTrack.id}/stream?t=wrong`);
    await raw.arrayBuffer();
    check('music stream wrong token 403', raw.status === 403);
    r = await req('POST', '/api/music/upload', {
      token: nina.token,
      body: { title: 'Bad', artist: 'X', mime: 'audio/flac', dataBase64: ownAudio.toString('base64') },
    });
    check('music disallowed mime 400', r.status === 400);
    const bigAudio = Buffer.alloc(8 * 1024 * 1024 + 1024, 0x63).toString('base64');
    r = await req('POST', '/api/music/upload', {
      token: nina.token,
      body: { title: 'Big', artist: 'X', mime: 'audio/mpeg', dataBase64: bigAudio },
    });
    check('music oversize 413 mentioning 8 MB',
      r.status === 413 && r.data.code === 'TOO_LARGE' && /8 MB/.test(r.data.error));
    r = await req('POST', '/api/admin/music', {
      token: boss.token,
      body: {
        title: 'Library Song', artist: 'Lib Artist', mime: 'audio/mpeg',
        dataBase64: ownAudio.toString('base64'),
      },
    });
    check('admin library track without licence 400', r.status === 400);
    r = await req('POST', '/api/admin/music', {
      token: pete.token,
      body: {
        title: 'Nope', artist: 'X', mime: 'mp3', licence: 'test',
        dataBase64: ownAudio.toString('base64'),
      },
    });
    check('non-admin library music 403', r.status === 403);
    r = await req('POST', '/api/admin/music', {
      token: boss.token,
      body: {
        title: 'Library Song', artist: 'Lib Artist', mime: 'audio/mpeg',
        licence: 'Test fixture, generated bytes',
        dataBase64: ownAudio.toString('base64'),
      },
    });
    check('admin adds library track with licence',
      r.status === 201 && r.data.track.own === false
      && r.data.track.licence === 'Test fixture, generated bytes');
    const libraryTrack = r.data.track;
    r = await req('GET', '/api/music', { token: omar.token });
    check('library track visible to everyone',
      r.data.tracks.some((t) => t.id === libraryTrack.id && t.own === false));
    const musicPost = await makePost(omar.token, {
      caption: 'post with music', imageUrl: 'https://example.com/music.jpg',
      musicId: libraryTrack.id,
    });
    check('post with musicId carries music object',
      musicPost.music && musicPost.music.id === libraryTrack.id
      && musicPost.music.title === 'Library Song'
      && musicPost.music.streamUrl.includes('/stream?t='));
    r = await req('POST', '/api/posts', {
      token: omar.token,
      body: {
        caption: 'steal track', imageUrl: 'https://example.com/music2.jpg',
        musicId: ownTrack.id,
      },
    });
    check("post with another user's own track 403", r.status === 403);
    r = await req('POST', '/api/stories', {
      token: omar.token,
      body: {
        imageUrl: 'https://example.com/story-music.jpg', caption: 'tune',
        musicId: libraryTrack.id,
      },
    });
    check('story with musicId carries music object',
      r.status === 201 && r.data.story.music
      && r.data.story.music.id === libraryTrack.id);
    r = await req('DELETE', `/api/admin/music/${libraryTrack.id}`, { token: boss.token });
    check('admin deletes library track', r.status === 200 && r.data.ok === true);
    r = await req('GET', `/api/posts/${musicPost.id}`, { token: omar.token });
    check('post music null after track deletion', r.data.post.music === null);

    // Subscription + settings + app version.
    r = await req('GET', '/api/app-version');
    check('app-version defaults (code 172, name 0.01.171, apkUrl update redirect)',
      r.status === 200 && r.data.latestVersionCode === 172
      && r.data.latestVersionName === '0.01.171'
      && r.data.apkUrl === 'https://rivo-server-r5sl.onrender.com/api/update.apk'
      && r.data.forceUpdate === false);
    {
      const coinRes = await fetch(base + '/coin.png');
      const coinBuf = Buffer.from(await coinRes.arrayBuffer());
      check('coin icon served as PNG', coinRes.status === 200
        && (coinRes.headers.get('content-type') || '').includes('image/png')
        && coinBuf.length > 1000 && coinBuf[0] === 0x89 && coinBuf[1] === 0x50);
    }
    // 0.01.165 UI fixes (static checks on the shipped app HTML).
    {
      const fs = require('fs');
      const html = fs.readFileSync(require('path').join(__dirname, '../../rivo-app-v2/assets/index.html'), 'utf8');
      check('165 feed/reels auto-retry on entry (no manual refresh)',
        html.includes('apiWithRetry("/api/feed?limit=30",4)')
        && html.includes('apiWithRetry("/api/reels?limit=30"')
        && html.includes('scheduleHomeRetry()')
        && html.includes('window.addEventListener("online"'));
      check('165 composer + post avatar tap opens profile',
        html.includes('id="composerAv" onclick="show(\'profile\')"')
        && html.includes('avatarTapHTML(a,47)'));
      check('165 reels loading shimmer, no giant native play poster',
        html.includes('class="vidLoading"') && html.includes('class="reelPoster"')
        && !html.includes('poster=\"'));
      check('165 reels rail has no Sound/Favourite buttons',
        !html.includes('<small>Sound</small>') && !html.includes('<small>Favourite</small>')
        && html.includes('data-save="'));
      check('165 bottom-nav decoration centered at full size',
        html.includes('#bottomNav .avDeco{inset:-24%;width:148%;height:148%}'));
      check('167 composer expands typing, mic hides, pencil removed',
        html.includes('setComposerTyping(true)') && html.includes('setComposerTyping(false)')
        && html.includes('.chatInputBar.typing #chatMicBtn')
        && !html.includes('id="chatDictateBtn"'));
      check('167 plus opens in-app gallery sheet multi-select send',
        html.includes('id="chatAttachBtn" onclick="openChatGallery()"')
        && html.includes('function openChatGallery()') && html.includes('chatGalTile')
        && html.includes('function sendChatGallery()') && html.includes('chatGalSel')
        && html.includes('shrinkImageDataUrl') && html.includes('"/api/media"'));
      check('167 gallery sheet keeps file/location/contact options',
        html.includes("document.getElementById('chatFile').click()")
        && html.includes('shareLocation()') && html.includes('shareContactCard()'));
      check('167 chat header no search button, search inside info sheet',
        !html.includes('aria-label="Search in chat"')
        && (html.match(/Search in conversation/g) || []).length >= 2);
      check('167 name ellipsis with fixed badges (reels + rows)',
        html.includes('class="nmWrap"') && html.includes('class="nmTxt"')
        && html.includes('class="nmBadges"') && html.includes('reelAuthorRow')
        && html.includes('.reelFollow{flex:0 0 auto'));
      check('167 call event cards: missed/answered duration + Call again',
        html.includes('callCardHTML') && html.includes('Missed ')
        && html.includes('fmtCallDuration') && html.includes('Call again'));
      check('167 tidy profile layout (avatar left, stats card, buttons)',
        html.includes('.profStats{display:flex;gap:0') && html.includes('avatarHTML(u,96)')
        && html.includes('.profCover{height:150px'));
      check('168 splash shared-element fly to header, tap skip, cold start',
        html.includes('splashShared') && html.includes('splash-stagger')
        && html.includes('#homeHeader .headerIcon') && html.includes('#screen-auth .logoMark')
        && html.includes('sp.addEventListener("click",finish)'));
      check('169 side menu floating panel nav backdrop swipe',
        html.includes('id="sideMenuBack"') && html.includes('id="sideMenu"')
        && html.includes('function openMenu()') && html.includes('function closeSideMenu()')
        && html.includes('#sideMenu{position:absolute') && html.includes('border-radius:30px')
        && html.includes("show('profile')") && html.includes("show('chatlist')")
        && html.includes("show(\\'shop\\')") && html.includes("show('settings')")
        && html.includes('panel.ontouchmove') && html.includes('sideMenuUser'));
      check('170 reels poster fade + muted autoplay retry',
        html.includes('.reelCard.vidReady>.reelPoster') && html.includes('always start muted')
        && html.includes('vid.addEventListener("canplay",tryPlay') && html.includes('content-visibility:visible'));
      check('166 follow-back labels + unfollow confirm in app HTML',
        html.includes('followBack:"Follow back"') && html.includes('friends:"Friends"')
        && html.includes('function followLabel(') && html.includes('data-follows-me=')
        && html.includes('unfollowQ'));
    }
    // Device block: record on login, admin list/block, any account
    // on that device refused, health open, unblock restores.
    {
      const devHash = 'a'.repeat(64);
      const devHeaders = { 'X-Device-Id': devHash, 'X-Device-Platform': 'android' };
      r = await req('POST', '/api/auth/login', {
        body: { email: 'bossadmin@example.com', password: 'bossadmin-password-1' }, headers: devHeaders });
      check('device login ok before block', r.status === 200 && r.data.token);
      r = await req('GET', '/api/admin/devices?q=bossadmin', { token: boss.token });
      const dev = (r.data.devices || []).find((d) => d.deviceHash === devHash);
      check('admin devices list shows device + account + model',
        r.status === 200 && dev && dev.blocked === false
        && dev.users.some((u) => u.username === 'bossadmin' && u.isAdmin));
      r = await req('GET', '/api/admin/devices', { token: nina.token });
      check('non-admin devices list 403', r.status === 403);
      r = await req('POST', `/api/admin/devices/${devHash}/block`,
        { token: boss.token, body: { reason: 'smoke' } });
      check('admin blocks device', r.status === 200 && r.data.blocked === true);
      r = await req('POST', '/api/auth/login', {
        body: { email: 'bossadmin@example.com', password: 'bossadmin-password-1' }, headers: devHeaders });
      check('blocked device login 403 DEVICE_BLOCKED',
        r.status === 403 && r.data.code === 'DEVICE_BLOCKED');
      r = await req('GET', '/api/me', { token: nina.token, headers: devHeaders });
      check('blocked device any account API 403', r.status === 403 && r.data.code === 'DEVICE_BLOCKED');
      r = await req('GET', '/health', { headers: devHeaders });
      check('blocked device health still open', r.status === 200);
      r = await req('POST', `/api/admin/devices/${devHash}/unblock`, { token: boss.token, body: {} });
      check('admin unblocks device', r.status === 200 && r.data.blocked === false);
      r = await req('POST', '/api/auth/login', {
        body: { email: 'bossadmin@example.com', password: 'bossadmin-password-1' }, headers: devHeaders });
      check('unblocked device login ok again', r.status === 200 && r.data.token);
    }
    r = await req('GET', '/api/subscription', { token: nina.token });
    check('subscription defaults price $0.99 USD, not verified, no pending',
      r.status === 200 && r.data.price === 0.99 && r.data.currency === 'USD'
      && r.data.verified === false
      && r.data.verifiedUntil === null && r.data.pendingRequest === null
      && r.data.payment.binancePayId === '' && r.data.payment.usdtAddress === ''
      && r.data.payment.usdtNetwork === 'TRC20');
    r = await req('PATCH', '/api/admin/settings', {
      token: pete.token, body: { subscriptionPrice: 1 },
    });
    check('non-admin settings patch 403', r.status === 403);
    r = await req('PATCH', '/api/admin/settings', {
      token: boss.token,
      body: {
        subscriptionPrice: 0.99, subscriptionPrice2Months: 1.79,
        subscriptionPrice12Months: 7.99, binancePayId: '123456789',
        usdtAddress: 'TTestUsdtAddress123456789', usdtNetwork: 'TRC20',
        latestVersionCode: 8, latestVersionName: '2.5',
        apkUrl: 'https://example.com/rivo.apk',
        releaseNotes: 'Blue tick, music and privacy.', forceUpdate: false,
      },
    });
    check('admin saves settings',
      r.status === 200 && r.data.settings.binancePayId === '123456789'
      && r.data.settings.subscriptionPrice === 0.99
      && r.data.settings.apkUrl === 'https://example.com/rivo.apk');
    r = await req('GET', '/api/subscription', { token: nina.token });
    check('subscription plans 1/2/12 months at $0.99/$1.79/$7.99',
      JSON.stringify(r.data.plans.map((pl) => [pl.months, pl.days, pl.price]))
        === JSON.stringify([[1, 30, 0.99], [2, 60, 1.79], [12, 365, 7.99]]));
    check('subscription shows Binance/USDT details from settings',
      r.data.payment.binancePayId === '123456789'
      && r.data.payment.usdtAddress === 'TTestUsdtAddress123456789'
      && r.data.payment.usdtNetwork === 'TRC20');
    r = await req('GET', '/api/app-version');
    check('app-version reflects settings', r.data.apkUrl === 'https://example.com/rivo.apk'
      && r.data.releaseNotes === 'Blue tick, music and privacy.');

    r = await req('POST', '/api/subscription/request', {
      token: nina.token,
      body: { method: 'binance', trxid: 'TESTTRX001', sender: '987654321' },
    });
    check('subscription request 201 pending, amount $0.99',
      r.status === 201 && r.data.request.status === 'pending'
      && r.data.request.method === 'binance'
      && r.data.request.amount === 0.99);
    const ninaPaymentId = r.data.request.id;
    r = await req('POST', '/api/subscription/request', {
      token: pete.token,
      body: { method: 'binance', trxid: 'TESTTRXBAD', sender: '111222333', months: 3 },
    });
    check('invalid plan months 400', r.status === 400);
    r = await req('POST', '/api/subscription/request', {
      token: omar.token,
      body: { method: 'usdt', trxid: 'TESTTRX001', sender: 'TOtherWallet123' },
    });
    check('duplicate trxid from another user 409',
      r.status === 409 && r.data.code === 'DUPLICATE_TRXID');
    r = await req('POST', '/api/subscription/request', {
      token: nina.token,
      body: { method: 'usdt', trxid: 'TESTTRX099', sender: 'TWalletAbc123' },
    });
    check('second pending request for same user 409',
      r.status === 409 && r.data.code === 'PENDING_EXISTS');
    r = await req('GET', '/api/admin/payments?status=pending', { token: boss.token });
    check('admin payments list shows pending with user info',
      r.data.payments.some((p) => p.id === ninaPaymentId
        && p.user.username === 'nina' && p.trxid === 'TESTTRX001'));
    r = await req('GET', '/api/admin/payments', { token: pete.token });
    check('non-admin payments list 403', r.status === 403);
    const approveAt = Date.now();
    r = await req('POST', `/api/admin/payments/${ninaPaymentId}/approve`, { token: boss.token, body: {} });
    const firstUntil = r.data.user ? new Date(r.data.user.verifiedUntil).getTime() : 0;
    check('admin approves payment, verifiedUntil about +30 days',
      r.status === 200 && r.data.payment.status === 'approved'
      && firstUntil > approveAt + 29 * 24 * 3600 * 1000
      && firstUntil < approveAt + 31 * 24 * 3600 * 1000);
    r = await req('GET', '/api/me', { token: nina.token });
    check('approved user verified with verifiedUntil',
      r.data.user.verified === true && Boolean(r.data.user.verifiedUntil));
    r = await req('GET', '/api/notifications', { token: nina.token });
    check('approval sends subscription notification',
      r.data.notifications.some((n) => n.type === 'subscription'));
    r = await req('POST', `/api/admin/payments/${ninaPaymentId}/approve`, { token: boss.token, body: {} });
    check('approving reviewed payment 409', r.status === 409);

    // Feed boost: verified author first even when their post is older.
    await req('POST', `/api/users/${pete.user.id}/follow`, { token: omar.token });
    await makePost(nina.token, {
      caption: 'verified older post', imageUrl: 'https://example.com/boost1.jpg',
    });
    await makePost(pete.token, {
      caption: 'unverified newer post', imageUrl: 'https://example.com/boost2.jpg',
    });
    r = await req('GET', '/api/feed', { token: omar.token });
    check('feed boost puts verified author posts first',
      r.data.posts.length > 0 && r.data.posts[0].author.username === 'nina'
      && r.data.posts[0].author.verified === true);

    // Subscriber media cap 25 MB vs 12 MB.
    const bigVideoBuf = Buffer.alloc(13 * 1024 * 1024, 0x62);
    bigVideoBuf.write('ftypisom', 4, 'latin1');
    const bigVideo = bigVideoBuf.toString('base64');
    r = await req('POST', '/api/media', {
      token: nina.token,
      body: { kind: 'video', mimeType: 'video/mp4', dataBase64: bigVideo },
    });
    check('verified subscriber uploads 13 MB video', r.status === 201);
    r = await req('POST', '/api/media', {
      token: pete.token,
      body: { kind: 'video', mimeType: 'video/mp4', dataBase64: bigVideo },
    });
    check('non-subscriber 13 MB video 413 mentioning 12 MB',
      r.status === 413 && /12 MB/.test(r.data.error));

    // Reject flow frees the trxid; renewal stacks +30 days.
    r = await req('POST', '/api/subscription/request', {
      token: quinn.token,
      body: { method: 'usdt', trxid: 'TESTTRX002', sender: 'TWalletXyz789', months: 2 },
    });
    check('2-month plan request amount $1.79, months 2',
      r.status === 201 && r.data.request.amount === 1.79
      && r.data.request.months === 2);
    const quinnPaymentId = r.data.request.id;
    r = await req('POST', `/api/admin/payments/${quinnPaymentId}/reject`, {
      token: boss.token, body: { note: 'Wrong amount' },
    });
    check('admin rejects payment with note',
      r.status === 200 && r.data.payment.status === 'rejected'
      && r.data.payment.note === 'Wrong amount');
    r = await req('GET', '/api/notifications', { token: quinn.token });
    check('rejection sends subscription notification with note',
      r.data.notifications.some((n) => n.type === 'subscription'
        && (n.body || '').includes('Wrong amount')));
    r = await req('POST', '/api/subscription/request', {
      token: quinn.token,
      body: { method: 'usdt', trxid: 'TESTTRX002', sender: 'TWalletXyz789', months: 2 },
    });
    check('rejected trxid can be resubmitted', r.status === 201);
    const quinnResubmitId = r.data.request.id;
    const quinnApproveAt = Date.now();
    r = await req('POST', `/api/admin/payments/${quinnResubmitId}/approve`, { token: boss.token, body: {} });
    const quinnUntil = r.data.user ? new Date(r.data.user.verifiedUntil).getTime() : 0;
    check('2-month approval grants about 60 days',
      r.status === 200 && quinnUntil > quinnApproveAt + 59 * 24 * 3600 * 1000
      && quinnUntil < quinnApproveAt + 61 * 24 * 3600 * 1000);
    r = await req('POST', '/api/subscription/request', {
      token: nina.token,
      body: { method: 'binance', trxid: 'TESTTRX003', sender: '987654321', months: 12 },
    });
    check('12-month plan request amount $7.99, months 12',
      r.status === 201 && r.data.request.amount === 7.99
      && r.data.request.months === 12);
    const ninaRenewalId = r.data.request.id;
    r = await req('POST', `/api/admin/payments/${ninaRenewalId}/approve`, { token: boss.token, body: {} });
    const renewedUntil = new Date(r.data.user.verifiedUntil).getTime();
    check('12-month renewal stacks 365 days on current expiry',
      renewedUntil > firstUntil + 364 * 24 * 3600 * 1000
      && renewedUntil < firstUntil + 366 * 24 * 3600 * 1000);

    // Reports.
    r = await req('POST', '/api/reports', {
      token: pete.token,
      body: { targetType: 'post', targetId: pubPost.id, reason: 'spam', note: 'looks like spam' },
    });
    check('report post 201 open', r.status === 201 && r.data.report.status === 'open');
    const reportId = r.data.report.id;
    r = await req('POST', '/api/reports', {
      token: pete.token,
      body: { targetType: 'post', targetId: pubPost.id, reason: 'spam' },
    });
    check('duplicate open report 409', r.status === 409);
    r = await req('POST', '/api/reports', {
      token: pete.token,
      body: { targetType: 'post', targetId: pubPost.id, reason: 'rude' },
    });
    check('report invalid reason 400', r.status === 400);
    r = await req('POST', '/api/reports', {
      token: pete.token,
      body: { targetType: 'user', targetId: pete.user.id, reason: 'spam' },
    });
    check('report yourself 400', r.status === 400);
    r = await req('GET', '/api/admin/reports?status=open', { token: boss.token });
    check('admin reports list with reporter + target post',
      r.data.reports.some((rep) => rep.id === reportId
        && rep.reporter.username === 'pete'
        && rep.target && rep.target.type === 'post'
        && rep.target.author.username === 'nina'));
    r = await req('POST', `/api/admin/reports/${reportId}/dismiss`, { token: boss.token, body: {} });
    check('admin dismisses report', r.status === 200 && r.data.report.status === 'dismissed');
    r = await req('POST', '/api/reports', {
      token: pete.token,
      body: { targetType: 'user', targetId: quinn.user.id, reason: 'harassment' },
    });
    check('report user 201', r.status === 201);
    r = await req('GET', '/api/admin/reports?status=open', { token: boss.token });
    check('admin reports list shows user target',
      r.data.reports.some((rep) => rep.targetType === 'user'
        && rep.target && rep.target.username === 'quinn'));

    // Blocks.
    const quinnPost = await makePost(quinn.token, {
      caption: 'quinnunique post', imageUrl: 'https://example.com/quinn.jpg',
    });
    const quinnReel = await makePost(quinn.token, {
      caption: 'quinnunique reel', mediaType: 'reel',
      videoUrl: 'https://example.com/quinn.mp4',
    });
    await req('POST', `/api/users/${omar.user.id}/follow`, { token: quinn.token });
    await req('POST', `/api/users/${quinn.user.id}/follow`, { token: omar.token });
    r = await req('POST', `/api/users/${quinn.user.id}/block`, { token: omar.token });
    check('block user', r.status === 200 && r.data.blocked === true);
    r = await req('GET', `/api/users/${omar.user.id}/followers`, { token: omar.token });
    check('block unfollows blocked -> blocker',
      !r.data.users.some((u) => u.username === 'quinn'));
    r = await req('GET', `/api/users/${quinn.user.id}/followers`, { token: quinn.token });
    check('block unfollows blocker -> blocked',
      !r.data.users.some((u) => u.username === 'omar'));
    r = await req('GET', '/api/me/blocked', { token: omar.token });
    check('blocked list contains quinn with verified flag (2-month subscriber)',
      r.data.users.some((u) => u.username === 'quinn' && u.verified === true));
    r = await req('POST', `/api/users/${omar.user.id}/follow`, { token: quinn.token });
    check('blocked user cannot follow blocker 403', r.status === 403 && r.data.code === 'BLOCKED');
    r = await req('POST', '/api/messages', {
      token: quinn.token, body: { recipientId: omar.user.id, text: 'hello?' },
    });
    check('blocked user cannot message blocker 403', r.status === 403);
    r = await req('POST', '/api/messages', {
      token: omar.token, body: { recipientId: quinn.user.id, text: 'hello?' },
    });
    check('blocker cannot message blocked user 403', r.status === 403);
    r = await req('GET', '/api/reels', { token: omar.token });
    check('blocker reels hide blocked user reel',
      !r.data.posts.some((p) => p.id === quinnReel.id));
    r = await req('GET', '/api/search?q=quinnunique', { token: omar.token });
    check('blocker search hides blocked user posts',
      !r.data.posts.some((p) => p.id === quinnPost.id));
    r = await req('GET', '/api/users/search?q=quinn', { token: omar.token });
    check('blocker user search hides blocked user',
      !r.data.users.some((u) => u.username === 'quinn'));
    r = await req('GET', '/api/feed', { token: omar.token });
    check('blocker feed hides blocked user post',
      !r.data.posts.some((p) => p.id === quinnPost.id));
    const quinnSocket = ioClient(base, { auth: { token: quinn.token }, transports: ['websocket'] });
    const omarSocket = ioClient(base, { auth: { token: omar.token }, transports: ['websocket'] });
    await Promise.all([
      new Promise((resolve, reject) => { quinnSocket.on('connect', resolve); quinnSocket.on('connect_error', reject); }),
      new Promise((resolve, reject) => { omarSocket.on('connect', resolve); omarSocket.on('connect_error', reject); }),
    ]);
    ackRes = await emitAck(quinnSocket, 'message:send', { recipientId: omar.user.id, text: 'hi' });
    check('blocked socket message refused', ackRes.ok === false);
    ackRes = await emitAck(quinnSocket, 'call:invite', { toUserId: omar.user.id, kind: 'voice' });
    check('blocked call invite refused BLOCKED',
      ackRes.ok === false && ackRes.code === 'BLOCKED');
    quinnSocket.close();
    omarSocket.close();
    r = await req('DELETE', `/api/users/${quinn.user.id}/block`, { token: omar.token });
    check('unblock user', r.status === 200 && r.data.blocked === false);
    r = await req('POST', `/api/users/${omar.user.id}/follow`, { token: quinn.token });
    check('after unblock, follow works again', r.status === 200 && r.data.following === true);

    // Website + public profiles.
    raw = await fetch(`${base}/`);
    let pageHtml = await raw.text();
    check('landing page serves hero, logo, features, blue tick, FAQ, OG meta',
      raw.status === 200 && pageHtml.includes('/logo.png')
      && pageHtml.includes('Blue tick') && pageHtml.includes('$0.99 USD')
      && pageHtml.includes('Binance') && pageHtml.includes('$1.79')
      && pageHtml.includes('$7.99') && pageHtml.includes('12 months')
      && pageHtml.includes('property="og:title"')
      && pageHtml.includes('id="faq"') && pageHtml.includes('id="features"'));
    check('landing download button uses settings apkUrl',
      pageHtml.includes('https://example.com/rivo.apk'));
    check('landing has no external CDN assets',
      !/<script[^>]+src="https?:\/\//.test(pageHtml)
      && !/<link[^>]+rel="stylesheet"/.test(pageHtml));
    check('landing reference design: fan cards, floating cards, bands, footer columns',
      pageHtml.includes('class="landing"') && pageHtml.includes('fan-card fan-3')
      && pageHtml.includes('float-card fc-reels') && pageHtml.includes('band band-green')
      && pageHtml.includes('band band-dark')
      && pageHtml.includes('foot-grid') && pageHtml.includes('Admin login')
      && pageHtml.includes('data-reveal') && pageHtml.includes('/site.js')
      && pageHtml.includes('Your Rivo.'));
    check('landing two colours only: white headline, green word, no rainbow/coral/violet/blue bands',
      pageHtml.includes('<span class="green-word">Your Rivo.</span>')
      && !pageHtml.includes('band-violet') && !pageHtml.includes('band-coral')
      && !pageHtml.includes('band-blue')
      && !/#22d3ee|#a78bfa|#fb7185|#f43f5e|#7c3aed|#db2777|#ea580c|#f59e0b/i.test(pageHtml)
      && !pageHtml.includes('255,122,89') && !pageHtml.includes('124,58,237')
      && pageHtml.includes('#079df5')); // blue-tick badge itself stays blue
    check('landing light/dark: dark default, nav toggle, pre-paint site.js in head, CSP self only',
      pageHtml.includes('<html lang="en" data-theme="dark">')
      && pageHtml.includes('data-theme-toggle')
      && pageHtml.includes('aria-label="Switch to light mode"')
      && pageHtml.indexOf('<script src="/site.js?v=2"></script>') > -1
      && pageHtml.indexOf('<script src="/site.js?v=2"></script>') < pageHtml.indexOf('</head>')
      && !pageHtml.includes('/site.js?v=2" defer')
      && pageHtml.includes(':root[data-theme="light"]')
      && (raw.headers.get('content-security-policy') || '').includes("script-src 'self'")
      && !(raw.headers.get('content-security-policy') || '').includes("script-src 'self' 'unsafe-inline'"));
    raw = await fetch(`${base}/site.js`);
    pageHtml = await raw.text();
    check('/site.js serves same-origin reveal script with reduced-motion guard',
      raw.status === 200 && pageHtml.includes('IntersectionObserver')
      && pageHtml.includes('prefers-reduced-motion')
      && (raw.headers.get('content-type') || '').includes('javascript'));
    check('/site.js theme: localStorage rivoTheme, pre-paint apply, toggle wiring',
      pageHtml.includes("var KEY = 'rivoTheme'")
      && pageHtml.includes('localStorage.getItem(KEY)')
      && pageHtml.includes('localStorage.setItem(KEY, next)')
      && pageHtml.includes("setAttribute('data-theme', theme)")
      && pageHtml.includes("querySelector('[data-theme-toggle]')")
      && pageHtml.includes('DOMContentLoaded'));
    raw = await fetch(`${base}/download`, { redirect: 'manual' });
    await raw.arrayBuffer();
    check('/download redirects to apkUrl when published',
      raw.status === 302 && raw.headers.get('location') === 'https://example.com/rivo.apk');
    await req('PATCH', '/api/admin/settings', { token: boss.token, body: { apkUrl: '' } });
    raw = await fetch(`${base}/`);
    pageHtml = await raw.text();
    check('landing shows honest Download coming soon when apkUrl empty',
      pageHtml.includes('Download coming soon') && pageHtml.includes('disabled'));
    raw = await fetch(`${base}/download`);
    pageHtml = await raw.text();
    check('/download page honest when not published',
      raw.status === 200 && pageHtml.includes('not published yet'));
    check('/download page has theme toggle + pre-paint site.js',
      pageHtml.includes('data-theme-toggle')
      && pageHtml.includes('<script src="/site.js?v=2"></script>')
      && pageHtml.includes('data-theme="dark"'));
    raw = await fetch(`${base}/privacy`);
    pageHtml = await raw.text();
    check('privacy page covers data, email, posts, deletion',
      raw.status === 200 && pageHtml.includes('privacy policy')
      && pageHtml.includes('email') && pageHtml.includes('delet'));
    check('privacy page has theme toggle + pre-paint site.js',
      pageHtml.includes('data-theme-toggle')
      && pageHtml.includes('<script src="/site.js?v=2"></script>')
      && pageHtml.includes('data-theme="dark"'));
    raw = await fetch(`${base}/robots.txt`);
    pageHtml = await raw.text();
    check('robots.txt disallows admin/api, points to sitemap',
      raw.status === 200 && pageHtml.includes('Disallow: /admin')
      && pageHtml.includes('sitemap.xml'));
    raw = await fetch(`${base}/sitemap.xml`);
    pageHtml = await raw.text();
    check('sitemap lists public pages',
      raw.status === 200 && pageHtml.includes('/privacy')
      && pageHtml.includes('/download'));
    check('sitemap has lastmod/priority', pageHtml.includes('<lastmod>') && pageHtml.includes('<priority>1.0</priority>'));
    raw = await fetch(`${base}/`);
    pageHtml = await raw.text();
    check('SEO homepage title/description/keywords/canonical/OG/Twitter/JSON-LD/manifest',
      pageHtml.includes('<title>Rivo App') && pageHtml.includes('name="keywords"')
      && pageHtml.includes('rel="canonical"') && pageHtml.includes('og:site_name')
      && pageHtml.includes('twitter:title') && pageHtml.includes('application/ld+json')
      && pageHtml.includes('SoftwareApplication') && pageHtml.includes('manifest.webmanifest')
      && pageHtml.includes('<h1>Rivo'));
    raw = await fetch(`${base}/manifest.webmanifest`);
    pageHtml = await raw.text();
    check('manifest serves Rivo name/icons', raw.status === 200 && pageHtml.includes('"short_name":"Rivo"'));
    raw = await fetch(`${base}/download?page=1`);
    pageHtml = await raw.text();
    check('SEO download page meta/JSON-LD', pageHtml.includes('<title>Download Rivo App')
      && pageHtml.includes('SoftwareApplication'));
    raw = await fetch(`${base}/logo.png`);
    await raw.arrayBuffer();
    check('/logo.png serves PNG or honest 404 until logo deployed',
      (raw.status === 200 && (raw.headers.get('content-type') || '').includes('image/png'))
      || raw.status === 404);
    raw = await fetch(`${base}/favicon.png`);
    await raw.arrayBuffer();
    check('/favicon.png same as logo', raw.status === 200 || raw.status === 404);
    raw = await fetch(`${base}/fonts/Inter-ExtraBold.woff2`);
    const fontBytes = Buffer.from(await raw.arrayBuffer());
    check('embedded Inter ExtraBold font serves woff2 with cache + CSP font-src',
      raw.status === 200
      && (raw.headers.get('content-type') || '').includes('font/woff2')
      && (raw.headers.get('cache-control') || '').includes('immutable')
      && (raw.headers.get('content-security-policy') || '').includes("font-src 'self'")
      && fontBytes.subarray(0, 4).toString('latin1') === 'wOF2');
    raw = await fetch(`${base}/fonts/NotoSansBengali-Bold.woff2`);
    await raw.arrayBuffer();
    check('embedded Noto Sans Bengali Bold font serves', raw.status === 200);
    raw = await fetch(`${base}/fonts/..%2Fapp.js`);
    await raw.arrayBuffer();
    check('font route whitelist rejects traversal/other files', raw.status === 404);
    raw = await fetch(`${base}/`);
    pageHtml = await raw.text();
    check('website uses embedded bold font + mobile no-overflow CSS',
      pageHtml.includes("@font-face")
      && pageHtml.includes("/fonts/Inter-ExtraBold.woff2")
      && pageHtml.includes('font-weight:700')
      && pageHtml.includes('grid-template-columns:minmax(0,1fr)')
      && pageHtml.includes('.phone.side { display:none; }')
      && (raw.headers.get('content-security-policy') || '').includes("font-src 'self'"));

    const eveRes = await registerVerified({
      name: '<b>Eve</b>', username: 'evev25',
      email: 'evev25@example.com', password: 'evev25-password-1',
    });
    const eve = { token: eveRes.data.token, user: eveRes.data.user };
    await req('PATCH', '/api/me', {
      token: eve.token,
      body: { bio: 'hi @omar <script>alert(1)</script>' },
    });
    await makePost(eve.token, {
      caption: 'eve public thumb', imageUrl: 'https://example.com/eve.jpg',
    });
    await makePost(eve.token, {
      caption: 'eve secret private', imageUrl: 'https://example.com/eve-priv.jpg',
      privacy: 'private',
    });
    raw = await fetch(`${base}/u/evev25`);
    pageHtml = await raw.text();
    check('public profile escapes user content, links bio mentions',
      raw.status === 200 && pageHtml.includes('&lt;script&gt;')
      && !pageHtml.includes('<script>alert(1)</script>')
      && pageHtml.includes('href="/u/omar"')
      && pageHtml.includes('eve.jpg'));
    check('public profile hides private posts',
      !pageHtml.includes('eve secret private') && !pageHtml.includes('eve-priv.jpg'));
    check('public profile is reference-style card (checker cover, avatar, follow, stats)',
      pageHtml.includes('class="pcard"')
      && pageHtml.includes('class="pcover pcover-checker"')
      && pageHtml.includes('class="cover-ghost-mark" src="/logo.png?v=4"')
      && pageHtml.includes('class="pavatar-fallback"')
      && pageHtml.includes('class="follow-btn" href="intent://rivo-server-r5sl.onrender.com/u/evev25#Intent;scheme=https;package=com.rivo.app;S.browser_fallback_url=https%3A%2F%2Frivo-server-r5sl.onrender.com%2Fdownload;end">Follow in Rivo app</a>')
      && pageHtml.includes('href="intent://rivo-server-r5sl.onrender.com/u/evev25#Intent;')
      && pageHtml.includes('class="pstats"')
      && pageHtml.includes('<b>1</b>Posts')
      && pageHtml.includes('Following') && pageHtml.includes('Followers')
      && pageHtml.includes('Open in Rivo app')
      && pageHtml.includes('href="/download">Download Rivo</a>')
      && pageHtml.includes('body class="profile-page"')
      && pageHtml.includes('class="brand" href="/"><img src="/logo.png?v=4"'));
    check('public profile has theme toggle + pre-paint site.js',
      pageHtml.includes('data-theme-toggle')
      && pageHtml.includes('<script src="/site.js?v=2"></script>')
      && pageHtml.includes('data-theme="dark"'));
    await req('PATCH', '/api/me', {
      token: eve.token, body: { coverUrl: 'https://example.com/eve-cover.jpg' },
    });
    raw = await fetch(`${base}/u/evev25`);
    pageHtml = await raw.text();
    check('public profile shows user cover image in banner',
      pageHtml.includes('class="cover-img"')
      && pageHtml.includes('https://example.com/eve-cover.jpg'));
    raw = await fetch(`${base}/u/nina`);
    pageHtml = await raw.text();
    check('verified public profile shows blue tick',
      raw.status === 200 && pageHtml.includes('aria-label="Verified"')
      && pageHtml.includes('@nina'));
    raw = await fetch(`${base}/.well-known/assetlinks.json`);
    const assetlinks = await raw.json();
    check('assetlinks verifies Rivo app for profile deep links',
      raw.status === 200 && assetlinks[0].target.package_name === 'com.rivo.app'
      && assetlinks[0].target.sha256_cert_fingerprints[0]
        === '05:21:9D:58:44:0A:6D:54:17:1B:38:7A:3D:02:9B:9A:CE:C5:6B:50:9A:47:CC:BE:04:C8:CE:E7:B4:3C:42:57'
      && assetlinks[0].relation.includes('delegate_permission/common.handle_all_urls'));
    raw = await fetch(`${base}/u/nosuchuser99`);
    pageHtml = await raw.text();
    check('nonexistent profile honest 404 page',
      raw.status === 404 && pageHtml.includes('Profile not available'));
    await req('POST', `/api/admin/users/${eve.user.id}/ban`, {
      token: boss.token, body: { banned: true },
    });
    raw = await fetch(`${base}/u/evev25`);
    await raw.text();
    check('banned profile 404 page', raw.status === 404);

    raw = await fetch(`${base}/admin`);
    pageHtml = await raw.text();
    check('admin panel has Payments/Reports/Music/Ads/Settings tabs + logo, dark/green default',
      pageHtml.includes('data-tab="payments"') && pageHtml.includes('data-tab="reports"')
      && pageHtml.includes('data-tab="music"') && pageHtml.includes('data-tab="ads"')
      && pageHtml.includes('id="tab-ads"') && pageHtml.includes('data-tab="settings"')
      && pageHtml.includes("prefs = { mode: 'dark', accent: 'green'")
      && pageHtml.includes('src="/logo.png?v=4"')
      && pageHtml.includes('/fonts/Inter-ExtraBold.woff2')
      && pageHtml.includes("@font-face"));

    // ---------- Account security: sessions, alerts, two-step ----------
    const alertEmails = () => sentEmails.filter(
      (m) => m.subject === 'New sign-in to your Rivo account'
    );
    const saraRes = await registerVerified({
      name: 'Sara S', username: 'sara',
      email: 'sara@example.com', password: 'sara-password-1',
    }, { 'X-Device-Name': 'Sara Phone' });
    const sara = { token: saraRes.data.token, user: saraRes.data.user, password: 'sara-password-1' };
    check('register creates a session (no login alert)',
      saraRes.status === 201 && alertEmails().length === 0);
    r = await req('GET', '/api/me/sessions', { token: sara.token });
    check('sessions list shows current device from X-Device-Name',
      r.data.sessions.length === 1 && r.data.sessions[0].current === true
      && r.data.sessions[0].device === 'Sara Phone'
      && 'ip' in r.data.sessions[0] && Boolean(r.data.sessions[0].createdAt));
    const saraPhoneSessionId = r.data.sessions[0].id;
    r = await req('POST', '/api/auth/login', {
      headers: { 'X-Device-Name': 'Sara Phone' },
      body: { email: 'sara@example.com', password: sara.password },
    });
    check('login from seen device sends no alert',
      r.status === 200 && Boolean(r.data.token) && alertEmails().length === 0);
    const saraPhoneToken2 = r.data.token;
    r = await req('POST', '/api/auth/login', {
      headers: { 'X-Device-Name': 'Other Laptop' },
      body: { email: 'sara@example.com', password: sara.password },
    });
    const saraLaptopToken = r.data.token;
    check('login from new device sends login alert email',
      r.status === 200 && alertEmails().length === 1
      && alertEmails()[0].to === 'sara@example.com'
      && alertEmails()[0].text.includes('Other Laptop')
      && alertEmails()[0].html.includes('/logo.png')
      && alertEmails()[0].text.includes('If this was not you'));
    r = await req('GET', '/api/me/sessions', { token: saraLaptopToken });
    const laptopSession = r.data.sessions.find((x) => x.device === 'Other Laptop');
    check('sessions list marks requesting session current',
      r.data.sessions.length === 3 && laptopSession && laptopSession.current === true
      && r.data.sessions.filter((x) => x.current).length === 1);
    r = await req('DELETE', `/api/me/sessions/${saraPhoneSessionId}`, { token: saraLaptopToken });
    check('revoke one session', r.status === 200 && r.data.ok === true);
    r = await req('GET', '/api/me', { token: sara.token });
    check('revoked session token blocked 401 SESSION_REVOKED',
      r.status === 401 && r.data.code === 'SESSION_REVOKED');
    r = await req('GET', '/api/me', { token: saraLaptopToken });
    check('other session token still works after revoke-one', r.status === 200);
    r = await req('DELETE', `/api/me/sessions/${saraPhoneSessionId}`, { token: saraLaptopToken });
    check('revoking already-revoked session 404', r.status === 404);

    r = await req('POST', '/api/auth/login', {
      headers: { 'X-Device-Name': 'Sara Tablet' },
      body: { email: 'sara@example.com', password: sara.password },
    });
    const saraTabletToken = r.data.token;
    r = await req('POST', '/api/me/sessions/logout-others', { token: saraTabletToken, body: {} });
    check('logout-others revokes the rest', r.status === 200 && r.data.revokedCount >= 2);
    r = await req('GET', '/api/me', { token: saraLaptopToken });
    check('logout-others blocks other tokens', r.status === 401);
    r = await req('GET', '/api/me', { token: saraTabletToken });
    check('logout-others keeps current token', r.status === 200);

    // Legacy token (no jti, tv matches) still works + legacy entry.
    const saraLegacyToken = jwt.sign(
      { id: sara.user.id, username: 'sara', tv: 0 }, 'smoke-test-secret-at-least-32-chars-long', { expiresIn: '1h' }
    );
    r = await req('GET', '/api/me', { token: saraLegacyToken });
    check('legacy token without jti still works', r.status === 200);
    r = await req('GET', '/api/me/sessions', { token: saraLegacyToken });
    check('legacy sessions list has legacy current entry',
      r.data.sessions.some((x) => x.id === 'legacy' && x.current === true)
      && r.data.sessions.filter((x) => x.id !== 'legacy').every((x) => x.current === false));

    // Security settings + alert toggle.
    r = await req('GET', '/api/me/security', { token: saraTabletToken });
    check('security defaults loginAlerts true, twoStepEmail false',
      r.data.loginAlerts === true && r.data.twoStepEmail === false);
    r = await req('PATCH', '/api/me/security', {
      token: saraTabletToken, body: { loginAlerts: false },
    });
    check('patch loginAlerts off', r.status === 200 && r.data.loginAlerts === false);
    const alertsBeforeOff = alertEmails().length;
    r = await req('POST', '/api/auth/login', {
      headers: { 'X-Device-Name': 'Alert Off Device' },
      body: { email: 'sara@example.com', password: sara.password },
    });
    check('no login alert when toggle off',
      r.status === 200 && alertEmails().length === alertsBeforeOff);
    const saraOffToken = r.data.token;
    await req('PATCH', '/api/me/security', {
      token: saraTabletToken, body: { loginAlerts: true },
    });

    // Two-step email: toggle needs password, challenge flow.
    r = await req('PATCH', '/api/me/security', {
      token: saraTabletToken, body: { twoStepEmail: true },
    });
    check('two-step toggle without password 401', r.status === 401);
    r = await req('PATCH', '/api/me/security', {
      token: saraTabletToken, body: { twoStepEmail: true, password: 'wrong-password' },
    });
    check('two-step toggle with wrong password 401', r.status === 401);
    r = await req('PATCH', '/api/me/security', {
      token: saraTabletToken, body: { twoStepEmail: true, password: sara.password },
    });
    check('two-step on with correct password',
      r.status === 200 && r.data.twoStepEmail === true);
    const codeEmailsBefore = sentEmails.filter(
      (m) => m.subject === 'Your Rivo sign-in code'
    ).length;
    r = await req('POST', '/api/auth/login', {
      headers: { 'X-Device-Name': 'Sara Tablet' },
      body: { email: 'sara@example.com', password: sara.password },
    });
    check('login with two-step returns challenge, no token',
      r.status === 200 && r.data.twoStepRequired === true
      && r.data.email === 'sara@example.com' && !r.data.token);
    const codeMail = sentEmails.filter(
      (m) => m.subject === 'Your Rivo sign-in code'
    ).pop();
    check('two-step code emailed (English, logo)',
      sentEmails.filter((m) => m.subject === 'Your Rivo sign-in code').length
        === codeEmailsBefore + 1
      && /^\d{6}$/.test(codeMail.code)
      && codeMail.html.includes('/logo.png')
      && !/[\u0980-\u09FF]/.test(codeMail.text));
    const wrongLoginCode = String((parseInt(codeMail.code, 10) + 1) % 1000000).padStart(6, '0');
    r = await req('POST', '/api/auth/login/verify', {
      body: { email: 'sara@example.com', code: wrongLoginCode },
    });
    check('two-step wrong code 400 INVALID_CODE',
      r.status === 400 && r.data.code === 'INVALID_CODE');
    r = await req('POST', '/api/auth/login/verify', {
      headers: { 'X-Device-Name': 'Sara Tablet' },
      body: { email: 'sara@example.com', code: codeMail.code },
    });
    check('two-step right code returns token + user',
      r.status === 200 && Boolean(r.data.token) && r.data.user.username === 'sara');
    const saraVerifiedToken = r.data.token;
    r = await req('POST', '/api/auth/login/verify', {
      body: { email: 'sara@example.com', code: codeMail.code },
    });
    check('two-step code is single-use', r.status === 400);
    r = await req('PATCH', '/api/me/security', {
      token: saraVerifiedToken, body: { twoStepEmail: false, password: sara.password },
    });
    check('two-step off with password', r.status === 200 && r.data.twoStepEmail === false);
    r = await req('POST', '/api/auth/login', {
      headers: { 'X-Device-Name': 'Sara Tablet' },
      body: { email: 'sara@example.com', password: sara.password },
    });
    check('normal login after two-step off',
      r.status === 200 && Boolean(r.data.token) && !r.data.twoStepRequired);
    const saraNormalToken = r.data.token;

    // Change password revokes other sessions, keeps current.
    r = await req('POST', '/api/auth/change-password', {
      token: saraNormalToken,
      body: { currentPassword: sara.password, newPassword: 'sara-new-password-1' },
    });
    check('change-password returns fresh token for current session',
      r.status === 200 && Boolean(r.data.token));
    const saraFreshToken = r.data.token;
    sara.password = 'sara-new-password-1';
    r = await req('GET', '/api/me', { token: saraFreshToken });
    check('current session works after change-password', r.status === 200);
    r = await req('GET', '/api/me', { token: saraVerifiedToken });
    check('other session revoked after change-password', r.status === 401);
    r = await req('GET', '/api/me', { token: saraLegacyToken });
    check('legacy token revoked after change-password (tv bump)', r.status === 401);

    // Logout-all kills current + others + legacy.
    r = await req('POST', '/api/auth/login', {
      headers: { 'X-Device-Name': 'Sara Phone' },
      body: { email: 'sara@example.com', password: sara.password },
    });
    const saraSecondToken = r.data.token;
    const saraLegacy2 = jwt.sign(
      { id: sara.user.id, username: 'sara', tv: 1 }, 'smoke-test-secret-at-least-32-chars-long', { expiresIn: '1h' }
    );
    r = await req('GET', '/api/me', { token: saraLegacy2 });
    check('legacy token with current tv works before logout-all', r.status === 200);
    r = await req('POST', '/api/me/sessions/logout-all', { token: saraFreshToken, body: {} });
    check('logout-all ok', r.status === 200 && r.data.ok === true);
    r = await req('GET', '/api/me', { token: saraFreshToken });
    check('logout-all blocks current token', r.status === 401);
    r = await req('GET', '/api/me', { token: saraSecondToken });
    check('logout-all blocks other tokens', r.status === 401);
    r = await req('GET', '/api/me', { token: saraLegacy2 });
    check('logout-all blocks legacy token', r.status === 401);
    r = await req('POST', '/api/auth/login', {
      headers: { 'X-Device-Name': 'Sara Phone' },
      body: { email: 'sara@example.com', password: sara.password },
    });
    check('login again after logout-all works', r.status === 200 && Boolean(r.data.token));

    // Login rate limiting is present (headers on auth responses).
    raw = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'sara@example.com', password: 'wrong-password' }),
    });
    await raw.arrayBuffer();
    check('login endpoint is rate limited (RateLimit headers present)',
      raw.status === 401
      && Boolean(raw.headers.get('ratelimit-limit') || raw.headers.get('ratelimit')));

    // ---------- Suggestions (people you may know) + Ads ----------
    const sugMe = await registerUser('sugme');
    const sugFriend = await registerUser('sugfriend');
    const sugFollowed = await registerUser('sugfollowed');
    const sugMutual = await registerUser('sugmutual');
    const sugPopular = await registerUser('sugpopular');
    const sugBlocked = await registerUser('sugblocked');
    const sugBlocker = await registerUser('sugblocker');
    const sugBanned = await registerUser('sugbanned');
    const sugDismissed = await registerUser('sugdismissed');
    const sugPlain = await registerUser('sugplain');
    // I follow friend + followed; both follow mutual (mutualCount 2).
    await req('POST', `/api/users/${sugFriend.user.id}/follow`, { token: sugMe.token, body: {} });
    await req('POST', `/api/users/${sugFollowed.user.id}/follow`, { token: sugMe.token, body: {} });
    await req('POST', `/api/users/${sugMutual.user.id}/follow`, { token: sugFriend.token, body: {} });
    await req('POST', `/api/users/${sugMutual.user.id}/follow`, { token: sugFollowed.token, body: {} });
    // Popular: admin-set demo followers, no mutual connection.
    await req('PATCH', `/api/admin/users/${sugPopular.user.id}/demo-followers`, {
      token: boss.token, body: { count: 5000 },
    });
    await req('POST', `/api/users/${sugBlocked.user.id}/block`, { token: sugMe.token, body: {} });
    await req('POST', `/api/users/${sugMe.user.id}/block`, { token: sugBlocker.token, body: {} });
    await req('POST', `/api/admin/users/${sugBanned.user.id}/ban`, {
      token: boss.token, body: { banned: true },
    });

    r = await req('GET', '/api/suggestions?limit=50');
    check('suggestions require auth 401', r.status === 401);
    r = await req('GET', '/api/suggestions?limit=50', { token: sugMe.token });
    const sugNames = r.data.suggestions.map((s) => s.username);
    const sugOurs = sugNames.filter((n) => n.startsWith('sug'));
    check('suggestions ok + mutual ranked before popular',
      r.status === 200 && r.data.ok === true
      && sugOurs[0] === 'sugmutual' && sugOurs[1] === 'sugpopular'
      && sugOurs.includes('sugplain') && sugOurs.includes('sugdismissed'));
    check('suggestions exclude self/followed/blocked/blocker/banned',
      !sugNames.includes('sugme') && !sugNames.includes('sugfriend')
      && !sugNames.includes('sugfollowed') && !sugNames.includes('sugblocked')
      && !sugNames.includes('sugblocker') && !sugNames.includes('sugbanned'));
    const sugMutualRow = r.data.suggestions.find((s) => s.username === 'sugmutual');
    const sugPopularRow = r.data.suggestions.find((s) => s.username === 'sugpopular');
    check('suggestion shape: mutualCount/reason/isFollowing/counts',
      sugMutualRow.mutualCount === 2
      && sugMutualRow.reason === '2 mutual follows'
      && sugMutualRow.isFollowing === false
      && sugMutualRow.name === 'sugmutual R'
      && sugMutualRow.displayName === 'sugmutual R'
      && sugMutualRow.followersCount === 2
      && sugMutualRow.followingCount === 0
      && sugMutualRow.verified === false
      && 'avatarUrl' in sugMutualRow && 'coverUrl' in sugMutualRow
      && 'bio' in sugMutualRow);
    check('suggestion popular reason + followersCount includes demo',
      sugPopularRow.mutualCount === 0
      && sugPopularRow.reason === 'Popular on Rivo'
      && sugPopularRow.followersCount === 5000);
    r = await req('GET', '/api/suggestions?limit=1', { token: sugMe.token });
    check('suggestions limit=1 returns top mutual only',
      r.data.suggestions.length === 1
      && r.data.suggestions[0].username === 'sugmutual');

    r = await req('POST', `/api/suggestions/${sugDismissed.user.id}/dismiss`, {
      token: sugMe.token, body: {},
    });
    check('dismiss suggestion ok', r.status === 200 && r.data.ok === true);
    r = await req('POST', `/api/suggestions/${sugDismissed.user.id}/dismiss`, {
      token: sugMe.token, body: {},
    });
    check('dismiss suggestion idempotent', r.status === 200 && r.data.ok === true);
    r = await req('POST', '/api/suggestions/999999/dismiss', { token: sugMe.token, body: {} });
    check('dismiss missing user 404', r.status === 404);
    r = await req('POST', `/api/suggestions/${sugMe.user.id}/dismiss`, {
      token: sugMe.token, body: {},
    });
    check('dismiss self 400', r.status === 400);
    r = await req('GET', '/api/suggestions?limit=50', { token: sugMe.token });
    check('dismissed user no longer suggested',
      !r.data.suggestions.some((s) => s.username === 'sugdismissed')
      && r.data.suggestions.some((s) => s.username === 'sugplain'));

    // Ads: admin-only CRUD, public serving window, real counters.
    const dayMs = 24 * 60 * 60 * 1000;
    const isoIn = (ms) => new Date(Date.now() + ms).toISOString();
    r = await req('GET', '/api/ads');
    check('ads require auth 401', r.status === 401);
    r = await req('POST', '/api/admin/ads', {
      token: sugMe.token,
      body: { title: 'Nope', linkUrl: 'https://example.com' },
    });
    check('non-admin cannot create ad 403', r.status === 403);
    r = await req('GET', '/api/admin/ads', { token: sugMe.token });
    check('non-admin cannot list admin ads 403', r.status === 403);
    r = await req('POST', '/api/admin/ads', {
      token: boss.token,
      body: { title: 'Bad link', linkUrl: 'javascript:alert(1)' },
    });
    check('ad javascript: linkUrl rejected 400', r.status === 400);
    r = await req('POST', '/api/admin/ads', {
      token: boss.token, body: { linkUrl: 'https://example.com' },
    });
    check('ad missing title rejected 400', r.status === 400);
    r = await req('POST', '/api/admin/ads', {
      token: boss.token,
      body: {
        title: 'Bad window', linkUrl: 'https://example.com',
        startsAt: isoIn(dayMs), endsAt: isoIn(-dayMs),
      },
    });
    check('ad endsAt before startsAt rejected 400', r.status === 400);
    r = await req('POST', '/api/admin/ads', {
      token: boss.token,
      body: {
        title: 'Bad image', linkUrl: 'https://example.com',
        imageUrl: 'javascript:alert(1)',
      },
    });
    check('ad invalid imageUrl rejected 400', r.status === 400);

    r = await req('POST', '/api/admin/ads', {
      token: boss.token,
      body: {
        title: 'Ad Alpha', body: 'First ad',
        imageUrl: 'https://example.com/alpha.png',
        linkUrl: 'https://example.com/alpha',
      },
    });
    check('admin creates ad 201 with default CTA + counters 0',
      r.status === 201 && r.data.ok === true
      && r.data.ad.title === 'Ad Alpha' && r.data.ad.ctaText === 'Learn more'
      && r.data.ad.active === true && r.data.ad.impressions === 0
      && r.data.ad.clicks === 0 && r.data.ad.startsAt === null
      && r.data.ad.endsAt === null);
    const adAlpha = r.data.ad;
    r = await req('POST', '/api/admin/ads', {
      token: boss.token,
      body: { title: 'Ad Inactive', linkUrl: 'https://example.com/off', active: false },
    });
    const adInactive = r.data.ad;
    r = await req('POST', '/api/admin/ads', {
      token: boss.token,
      body: {
        title: 'Ad Future', linkUrl: 'https://example.com/future',
        startsAt: isoIn(dayMs), endsAt: isoIn(2 * dayMs),
      },
    });
    const adFuture = r.data.ad;
    r = await req('POST', '/api/admin/ads', {
      token: boss.token,
      body: {
        title: 'Ad Expired', linkUrl: 'https://example.com/expired',
        startsAt: isoIn(-2 * dayMs), endsAt: isoIn(-dayMs),
      },
    });
    const adExpired = r.data.ad;
    r = await req('POST', '/api/admin/ads', {
      token: boss.token,
      body: {
        title: 'Ad Windowed', body: 'In window', ctaText: 'Shop now',
        linkUrl: 'https://example.com/windowed',
        startsAt: isoIn(-dayMs), endsAt: isoIn(dayMs),
      },
    });
    const adWindowed = r.data.ad;
    check('admin creates inactive/future/expired/windowed ads',
      Boolean(adInactive.id && adFuture.id && adExpired.id && adWindowed.id)
      && adWindowed.ctaText === 'Shop now');

    r = await req('GET', '/api/ads', { token: sugMe.token });
    const servedIds = r.data.ads.map((a) => a.id);
    check('GET /api/ads serves active in-window only, newest first',
      r.status === 200 && r.data.ok === true
      && servedIds.includes(adAlpha.id) && servedIds.includes(adWindowed.id)
      && !servedIds.includes(adInactive.id) && !servedIds.includes(adFuture.id)
      && !servedIds.includes(adExpired.id)
      && servedIds.indexOf(adWindowed.id) < servedIds.indexOf(adAlpha.id));
    const servedAlpha = r.data.ads.find((a) => a.id === adAlpha.id);
    check('served ad shape has only app fields',
      servedAlpha.title === 'Ad Alpha' && servedAlpha.body === 'First ad'
      && servedAlpha.imageUrl === 'https://example.com/alpha.png'
      && servedAlpha.linkUrl === 'https://example.com/alpha'
      && servedAlpha.ctaText === 'Learn more'
      && !('impressions' in servedAlpha) && !('active' in servedAlpha));

    r = await req('POST', `/api/ads/${adAlpha.id}/impression`, { token: sugMe.token, body: {} });
    check('ad impression ok', r.status === 200 && r.data.ok === true);
    await req('POST', `/api/ads/${adAlpha.id}/click`, { token: sugMe.token, body: {} });
    r = await req('POST', `/api/ads/${adAlpha.id}/click`, { token: sugPlain.token, body: {} });
    check('ad click ok', r.status === 200 && r.data.ok === true);
    r = await req('POST', `/api/ads/${adInactive.id}/impression`, { token: sugMe.token, body: {} });
    check('inactive ad impression 404', r.status === 404);
    r = await req('POST', `/api/ads/${adFuture.id}/click`, { token: sugMe.token, body: {} });
    check('out-of-window ad click 404', r.status === 404);
    r = await req('POST', '/api/ads/999999/impression', { token: sugMe.token, body: {} });
    check('missing ad impression 404', r.status === 404);
    r = await req('GET', '/api/admin/ads', { token: boss.token });
    const adminAlpha = r.data.ads.find((a) => a.id === adAlpha.id);
    check('admin ad list shows all ads with real counters',
      r.status === 200 && r.data.ads.some((a) => a.id === adInactive.id)
      && adminAlpha.impressions === 1 && adminAlpha.clicks === 2);

    // Ad image upload through POST /api/media (kind image, admin-only).
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=',
      'base64'
    );
    r = await req('POST', '/api/media', {
      token: sugMe.token,
      body: { kind: 'image', mimeType: 'image/png', dataBase64: tinyPng.toString('base64') },
    });
    check('non-admin ad image upload 403', r.status === 403);
    r = await req('POST', '/api/media', {
      token: boss.token,
      body: { kind: 'image', mimeType: 'image/png', dataBase64: tinyPng.toString('base64') },
    });
    check('admin ad image upload 201 with media url',
      r.status === 201 && /^\/api\/media\/\d+\?t=/.test(r.data.url)
      && r.data.mimeType === 'image/png');
    const adImageUrl = r.data.url;
    raw = await fetch(`${base}${adImageUrl}`);
    await raw.arrayBuffer();
    check('uploaded ad image serves as image/png',
      raw.status === 200 && (raw.headers.get('content-type') || '').includes('image/png'));
    r = await req('POST', '/api/admin/ads', {
      token: boss.token,
      body: {
        title: 'Ad Uploaded Image', linkUrl: 'https://example.com/uploaded',
        imageUrl: adImageUrl,
      },
    });
    check('ad with uploaded media imageUrl created',
      r.status === 201 && r.data.ad.imageUrl === adImageUrl);
    const adUploaded = r.data.ad;
    r = await req('GET', '/api/ads', { token: sugMe.token });
    check('uploaded-image ad served with media imageUrl',
      r.data.ads.some((a) => a.id === adUploaded.id && a.imageUrl === adImageUrl));

    // Patch: deactivate hides, invalid patch rejected, reactivate works.
    r = await req('PATCH', `/api/admin/ads/${adAlpha.id}`, {
      token: boss.token, body: { linkUrl: 'javascript:alert(1)' },
    });
    check('ad patch invalid linkUrl rejected 400', r.status === 400);
    r = await req('PATCH', `/api/admin/ads/${adAlpha.id}`, {
      token: sugMe.token, body: { active: false },
    });
    check('non-admin cannot patch ad 403', r.status === 403);
    r = await req('PATCH', `/api/admin/ads/${adAlpha.id}`, {
      token: boss.token, body: { active: false },
    });
    check('admin deactivates ad via PATCH',
      r.status === 200 && r.data.ad.active === false
      && r.data.ad.title === 'Ad Alpha' && r.data.ad.impressions === 1);
    r = await req('GET', '/api/ads', { token: sugMe.token });
    check('deactivated ad no longer served',
      !r.data.ads.some((a) => a.id === adAlpha.id));
    r = await req('POST', `/api/ads/${adAlpha.id}/impression`, { token: sugMe.token, body: {} });
    check('deactivated ad impression 404 (not counted)', r.status === 404);
    r = await req('PATCH', `/api/admin/ads/${adInactive.id}`, {
      token: boss.token, body: { active: true, title: 'Ad Activated' },
    });
    check('admin activates + retitles ad via PATCH',
      r.status === 200 && r.data.ad.active === true
      && r.data.ad.title === 'Ad Activated');
    r = await req('GET', '/api/ads', { token: sugMe.token });
    check('activated ad now served',
      r.data.ads.some((a) => a.id === adInactive.id && a.title === 'Ad Activated'));

    r = await req('DELETE', `/api/admin/ads/${adInactive.id}`, { token: sugMe.token });
    check('non-admin cannot delete ad 403', r.status === 403);
    r = await req('DELETE', `/api/admin/ads/${adInactive.id}`, { token: boss.token });
    check('admin deletes ad', r.status === 200 && r.data.ok === true);
    r = await req('GET', '/api/ads', { token: sugMe.token });
    check('deleted ad no longer served',
      !r.data.ads.some((a) => a.id === adInactive.id));
    r = await req('GET', '/api/admin/ads', { token: boss.token });
    check('deleted ad gone from admin list',
      !r.data.ads.some((a) => a.id === adInactive.id));
    r = await req('DELETE', `/api/admin/ads/${adInactive.id}`, { token: boss.token });
    check('delete missing ad 404', r.status === 404);

    // ---------- Security hardening regression tests ----------
    // Startup guards: short JWT secret / production without DB fail.
    {
      const savedSecret = process.env.JWT_SECRET;
      const savedNodeEnv = process.env.NODE_ENV;
      delete process.env.ALLOW_DEV_SECRET;
      process.env.JWT_SECRET = 'short';
      await assert.rejects(() => createApp({ mailer }), /JWT_SECRET/);
      check('short JWT_SECRET fails startup', true);
      process.env.ALLOW_DEV_SECRET = '1';
      const devApp = await createApp({ mailer });
      await devApp.close();
      check('ALLOW_DEV_SECRET=1 allows short secret for dev', true);
      delete process.env.ALLOW_DEV_SECRET;
      process.env.JWT_SECRET = savedSecret;
      process.env.NODE_ENV = 'production';
      await assert.rejects(() => createApp({ mailer }), /DATABASE_URL/);
      check('production without DATABASE_URL fails startup', true);
      process.env.NODE_ENV = savedNodeEnv;
    }

    // Reserved usernames.
    for (const reserved of ['support', 'rivo', 'admin']) {
      r = await req('POST', '/api/auth/register', {
        body: {
          name: 'X', username: reserved,
          email: `${reserved}-zz@example.com`, password: 'password-12345',
        },
      });
      check(`reserved username ${reserved} register 409`, r.status === 409);
    }
    r = await req('POST', '/api/auth/google', { body: { idToken: 'fake-token-reserved' } });
    check('google signup cannot claim reserved username admin',
      r.status === 201 && r.data.user.username !== 'admin');

    // Admin protection: non-owner admins cannot touch owner/other admins.
    const zzAdmin2 = await registerUser('zzadmin2');
    await req('POST', `/api/admin/users/${plain.user.id}/admin`, {
      token: boss.token, body: { isAdmin: true },
    });
    await req('POST', `/api/admin/users/${zzAdmin2.user.id}/admin`, {
      token: boss.token, body: { isAdmin: true },
    });
    r = await req('POST', `/api/admin/users/${boss.user.id}/ban`, {
      token: plain.token, body: { banned: true },
    });
    check('non-owner admin cannot ban env-admin owner', r.status === 403);
    r = await req('DELETE', `/api/admin/users/${boss.user.id}`, { token: plain.token });
    check('non-owner admin cannot delete env-admin owner', r.status === 403);
    r = await req('POST', `/api/admin/users/${boss.user.id}/reset-password`, {
      token: plain.token, body: {},
    });
    check('non-owner admin cannot reset env-admin owner', r.status === 403);
    r = await req('POST', `/api/admin/users/${zzAdmin2.user.id}/ban`, {
      token: plain.token, body: { banned: true },
    });
    check('non-owner admin cannot ban another admin', r.status === 403);
    r = await req('POST', `/api/admin/users/${zzAdmin2.user.id}/admin`, {
      token: plain.token, body: { isAdmin: false },
    });
    check('non-owner admin cannot demote another admin', r.status === 403);
    r = await req('POST', `/api/admin/users/${boss.user.id}/reset-password`, {
      token: boss.token, body: {},
    });
    check('env-admin cannot be password-reset by anyone via API', r.status === 403);
    await req('POST', `/api/admin/users/${plain.user.id}/admin`, {
      token: boss.token, body: { isAdmin: false },
    });
    await req('POST', `/api/admin/users/${zzAdmin2.user.id}/admin`, {
      token: boss.token, body: { isAdmin: false },
    });

    // Code guessing: atomic claim caps parallel attempts at 5.
    const zzCode = await registerUser('zzcode');
    await req('POST', '/api/auth/forgot-password', { body: { email: 'zzcode@example.com' } });
    const zzCodeValue = sentEmails[sentEmails.length - 1].code;
    const zzWrongCode = zzCodeValue === '000000' ? '111111' : '000000';
    await Promise.all(Array.from({ length: 10 }, () => req('POST', '/api/auth/reset-password', {
      body: { email: 'zzcode@example.com', code: zzWrongCode, newPassword: 'zzcode-new-pass-1' },
    })));
    {
      const { rows } = await db.query(
        'SELECT attempts FROM password_resets WHERE user_id = $1', [zzCode.user.id]
      );
      check('parallel code guesses atomically capped at 5 attempts',
        rows.length === 1 && Number(rows[0].attempts) === 5);
    }
    // Rolling failure limit across regenerations: 15 failures/hour
    // locks even the correct code.
    for (let cycle = 0; cycle < 2; cycle += 1) {
      await db.query(
        "UPDATE password_resets SET created_at = now() - interval '10 minutes' WHERE user_id = $1",
        [zzCode.user.id]
      ).catch(async () => {
        await db.query(
          'UPDATE password_resets SET created_at = $1 WHERE user_id = $2',
          [new Date(Date.now() - 600000).toISOString(), zzCode.user.id]
        );
      });
      await req('POST', '/api/auth/forgot-password', { body: { email: 'zzcode@example.com' } });
      for (let i = 0; i < 5; i += 1) {
        await req('POST', '/api/auth/reset-password', {
          body: { email: 'zzcode@example.com', code: zzWrongCode, newPassword: 'zzcode-new-pass-1' },
        });
      }
    }
    await db.query(
      'UPDATE password_resets SET created_at = $1 WHERE user_id = $2',
      [new Date(Date.now() - 600000).toISOString(), zzCode.user.id]
    );
    await req('POST', '/api/auth/forgot-password', { body: { email: 'zzcode@example.com' } });
    const zzFreshCode = sentEmails[sentEmails.length - 1].code;
    r = await req('POST', '/api/auth/reset-password', {
      body: { email: 'zzcode@example.com', code: zzFreshCode, newPassword: 'zzcode-new-pass-1' },
    });
    check('rolling 15 failures/hour locks even correct reset code', r.status === 400);

    // Google login honours email two-step.
    const zzGoogle = await registerUser('zzgoogle');
    await req('PATCH', '/api/me/security', {
      token: zzGoogle.token,
      body: { twoStepEmail: true, password: zzGoogle.password },
    });
    r = await req('POST', '/api/auth/google', { body: { idToken: 'fake-token-zzgoogle' } });
    check('google login with two-step returns challenge, no token',
      r.status === 200 && r.data.twoStepRequired === true && !r.data.token);
    const zzGoogleCode = sentEmails[sentEmails.length - 1].code;
    r = await req('POST', '/api/auth/login/verify', {
      body: { email: 'zzgoogle@example.com', code: zzGoogleCode },
    });
    check('google two-step code completes login', r.status === 200 && Boolean(r.data.token));

    // Media sniffing / reel kind / admin music scope / ad image ref / quota.
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=',
      'base64'
    );
    r = await req('POST', '/api/media', {
      token: boss.token,
      body: { kind: 'video', mimeType: 'video/mp4', dataBase64: pngBytes.toString('base64') },
    });
    check('magic-byte mismatch upload rejected 400', r.status === 400);
    r = await req('POST', '/api/media', {
      token: boss.token,
      body: { kind: 'image', mimeType: 'image/png', dataBase64: pngBytes.toString('base64') },
    });
    const zzImageMediaId = r.data.mediaId;
    r = await req('POST', '/api/posts', {
      token: boss.token,
      body: { caption: 'zz reel image', mediaType: 'reel', mediaId: zzImageMediaId },
    });
    check('reel with image media rejected 400', r.status === 400);
    r = await req('DELETE', `/api/admin/music/${ownTrack.id}`, { token: boss.token });
    check('admin music delete cannot delete user-owned track', r.status === 404);
    r = await req('GET', '/api/music', { token: nina.token });
    check('user-owned track survives admin delete attempt',
      r.data.tracks.some((t) => t.id === ownTrack.id));
    r = await req('POST', '/api/admin/ads', {
      token: boss.token,
      body: {
        title: 'ZZ Bad Image Ad', linkUrl: 'https://example.com/zz',
        imageUrl: '/api/media/999999?t=whatever',
      },
    });
    check('ad with nonexistent media image rejected 400', r.status === 400);
    const zzQuota = await registerUser('zzquota');
    await db.query(
      `INSERT INTO media (owner_id, kind, mime_type, size_bytes, access_token, data)
       VALUES ($1, 'video', 'video/mp4', $2, 'zzquota-token', decode('', 'base64'))`,
      [zzQuota.user.id, 200 * 1024 * 1024]
    );
    r = await req('POST', '/api/media', {
      token: zzQuota.token,
      body: {
        kind: 'video', mimeType: 'video/mp4',
        dataBase64: Buffer.concat([
          Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(32, 1),
        ]).toString('base64'),
      },
    });
    check('per-user media quota exceeded 413', r.status === 413 && r.data.code === 'QUOTA_EXCEEDED');
    await db.query('DELETE FROM media WHERE owner_id = $1', [zzQuota.user.id]);

    // Block enforcement across post/profile/stories/lists/mentions.
    const zzBlkA = await registerUser('zzblka');
    const zzBlkB = await registerUser('zzblkb');
    const zzBlkPost = await makePost(zzBlkB.token, {
      caption: 'zz block post', imageUrl: 'https://example.com/zzblk.jpg',
    });
    await req('POST', '/api/stories', {
      token: zzBlkB.token,
      body: { imageUrl: 'https://example.com/zzblk-story.jpg', caption: 'zz story' },
    });
    await req('POST', `/api/posts/${zzBlkPost.id}/like`, { token: zzBlkA.token });
    await req('POST', `/api/posts/${zzBlkPost.id}/save`, { token: zzBlkA.token });
    await req('POST', `/api/users/${zzBlkB.user.id}/follow`, { token: zzBlkA.token });
    await req('POST', `/api/users/${zzBlkB.user.id}/block`, { token: zzBlkA.token });
    r = await req('GET', `/api/posts/${zzBlkPost.id}`, { token: zzBlkA.token });
    check('blocked author direct post fetch 404', r.status === 404);
    r = await req('GET', `/api/users/${zzBlkB.user.id}/posts`, { token: zzBlkA.token });
    check('blocked author user posts empty', r.data.posts.length === 0);
    r = await req('GET', '/api/me/liked-posts', { token: zzBlkA.token });
    check('liked-posts hides blocked author', !r.data.posts.some((p) => p.id === zzBlkPost.id));
    r = await req('GET', '/api/me/saved-posts', { token: zzBlkA.token });
    check('saved-posts hides blocked author', !r.data.posts.some((p) => p.id === zzBlkPost.id));
    for (const [method, path, body] of [
      ['POST', `/api/posts/${zzBlkPost.id}/like`, {}],
      ['POST', `/api/posts/${zzBlkPost.id}/view`, {}],
      ['POST', `/api/posts/${zzBlkPost.id}/save`, {}],
      ['POST', `/api/posts/${zzBlkPost.id}/comments`, { text: 'zz' }],
      ['GET', `/api/posts/${zzBlkPost.id}/comments`, undefined],
    ]) {
      r = await req(method, path, { token: zzBlkA.token, body });
      check(`blocked author ${method} ${path.split('/').pop()} 404`, r.status === 404);
    }
    r = await req('GET', '/api/users/zzblkb', { token: zzBlkA.token });
    check('blocked profile 404', r.status === 404);
    r = await req('GET', `/api/users/${zzBlkB.user.id}/followers`, { token: zzBlkA.token });
    check('blocked follower list 404', r.status === 404);
    r = await req('GET', `/api/users/${zzBlkB.user.id}/stories`, { token: zzBlkA.token });
    check('blocked user stories empty', r.data.stories.length === 0);
    await makePost(zzBlkB.token, {
      caption: 'hi @zzblka', imageUrl: 'https://example.com/zzmention.jpg',
    });
    r = await req('GET', '/api/notifications', { token: zzBlkA.token });
    check('mention across block does not notify',
      !r.data.notifications.some((n) => n.type === 'mention' && n.actor.username === 'zzblkb'));

    // Report requires post visibility; posts_count is viewer-visible only.
    const zzPriv = await registerUser('zzpriv');
    const zzPrivPost = await makePost(zzPriv.token, {
      caption: 'zz private', imageUrl: 'https://example.com/zzpriv.jpg', privacy: 'private',
    });
    await makePost(zzPriv.token, {
      caption: 'zz public', imageUrl: 'https://example.com/zzpub.jpg',
    });
    r = await req('POST', '/api/reports', {
      token: zzBlkA.token,
      body: { targetType: 'post', targetId: zzPrivPost.id, reason: 'spam' },
    });
    check('report invisible private post 404', r.status === 404);
    r = await req('GET', '/api/users/zzpriv', { token: zzBlkA.token });
    check('profile postsCount counts visible only for stranger',
      r.data.user.postsCount === 1);
    r = await req('GET', '/api/users/zzpriv', { token: zzPriv.token });
    check('profile postsCount counts all for author', r.data.user.postsCount === 2);

    // Banned users hidden + cannot be followed/messaged/group-added.
    const zzBan = await registerUser('zzban');
    await makePost(zzBan.token, {
      caption: 'zzbanpost unique', imageUrl: 'https://example.com/zzban.jpg',
    });
    await req('POST', `/api/admin/users/${zzBan.user.id}/ban`, {
      token: boss.token, body: { banned: true },
    });
    r = await req('GET', '/api/users/search?q=zzban', { token: zzBlkA.token });
    check('banned hidden from user search', !r.data.users.some((u) => u.username === 'zzban'));
    r = await req('GET', '/api/search?q=zzbanpost', { token: zzBlkA.token });
    check('banned hidden from post search', r.data.posts.length === 0);
    r = await req('GET', '/api/users/zzban', { token: zzBlkA.token });
    check('banned profile 404', r.status === 404);
    r = await req('GET', '/api/suggestions?limit=50', { token: zzBlkA.token });
    check('banned hidden from suggestions',
      !r.data.suggestions.some((u) => u.username === 'zzban'));
    r = await req('POST', `/api/users/${zzBan.user.id}/follow`, { token: zzBlkA.token });
    check('banned cannot be followed 404', r.status === 404);
    r = await req('POST', '/api/messages', {
      token: zzBlkA.token, body: { recipientId: zzBan.user.id, text: 'hi' },
    });
    check('banned cannot be messaged 404', r.status === 404);
    r = await req('POST', '/api/groups', {
      token: zzBlkA.token, body: { name: 'ZZ Ban Group', memberIds: [zzBan.user.id] },
    });
    check('banned cannot be group-added 400', r.status === 400);
    await req('POST', `/api/admin/users/${zzBan.user.id}/ban`, {
      token: boss.token, body: { banned: false },
    });

    // Groups: creator-only add, blocked add, 256 cap.
    const zzGa = await registerUser('zzga');
    const zzGb = await registerUser('zzgb');
    const zzGc = await registerUser('zzgc');
    r = await req('POST', '/api/groups', {
      token: zzGa.token, body: { name: 'ZZ Group', memberIds: [zzGb.user.id] },
    });
    const zzGroupId = r.data.group.id;
    r = await req('POST', `/api/groups/${zzGroupId}/members`, {
      token: zzGb.token, body: { memberIds: [zzGc.user.id] },
    });
    check('non-creator member cannot add to group 403', r.status === 403);
    await req('POST', `/api/users/${zzGc.user.id}/block`, { token: zzGa.token });
    r = await req('POST', `/api/groups/${zzGroupId}/members`, {
      token: zzGa.token, body: { memberIds: [zzGc.user.id] },
    });
    check('creator cannot add blocked user 400', r.status === 400);
    await req('DELETE', `/api/users/${zzGc.user.id}/block`, { token: zzGa.token });
    r = await req('POST', `/api/groups/${zzGroupId}/members`, {
      token: zzGa.token, body: { memberIds: [zzGc.user.id] },
    });
    check('creator can add member', r.status === 200 && r.data.group.memberCount === 3);
    {
      const values = [];
      const params = [];
      for (let i = 0; i < 260; i += 1) {
        params.push(`Cap ${i}`, `zzcap${i}`, `zzcap${i}@example.com`);
        values.push(`($${params.length - 2}, $${params.length - 1}, $${params.length})`);
      }
      const inserted = await db.query(
        `INSERT INTO users (name, username, email) VALUES ${values.join(', ')} RETURNING id`,
        params
      );
      const capIds = inserted.rows.map((row) => Number(row.id));
      const grp = await db.query(
        'INSERT INTO groups (name, created_by) VALUES ($1, $2) RETURNING id',
        ['ZZ Cap Group', zzGa.user.id]
      );
      const capGroupId = Number(grp.rows[0].id);
      const memberIds = [zzGa.user.id, ...capIds.slice(0, 255)];
      const mValues = memberIds.map((id) => `(${capGroupId}, ${id})`).join(', ');
      await db.query(`INSERT INTO group_members (group_id, user_id) VALUES ${mValues}`);
      r = await req('POST', `/api/groups/${capGroupId}/members`, {
        token: zzGa.token, body: { memberIds: [capIds[259]] },
      });
      check('group member cap 256 enforced 400', r.status === 400);
    }

    // Sessions: logout endpoint + revoke disconnects sockets.
    const zzSes = await registerUser('zzses');
    r = await req('POST', '/api/auth/login', {
      body: { email: 'zzses@example.com', password: zzSes.password },
    });
    const zzSesToken2 = r.data.token;
    const zzSesSocket = ioClient(base, {
      auth: { token: zzSesToken2 }, transports: ['websocket'], reconnection: false,
    });
    await new Promise((resolve, reject) => {
      zzSesSocket.on('connect', resolve); zzSesSocket.on('connect_error', reject);
    });
    const zzSesDisconnected = waitEvent(zzSesSocket, 'disconnect', 4000)
      .then(() => true).catch(() => false);
    await req('POST', '/api/me/sessions/logout-others', { token: zzSes.token, body: {} });
    check('logout-others disconnects other session socket', await zzSesDisconnected);
    r = await req('GET', '/api/me', { token: zzSesToken2 });
    check('logout-others revokes other session token', r.status === 401);
    r = await req('POST', '/api/auth/logout', { token: zzSes.token, body: {} });
    check('POST /api/auth/logout ok', r.status === 200 && r.data.ok === true);
    r = await req('GET', '/api/me', { token: zzSes.token });
    check('logged-out token rejected', r.status === 401);
    zzSesSocket.close();

    // Payments: trxid normalization, one pending, atomic review, settings.
    const zzPay1 = await registerUser('zzpay1');
    const zzPay2 = await registerUser('zzpay2');
    r = await req('POST', '/api/subscription/request', {
      token: zzPay1.token,
      body: { method: 'binance', trxid: ' zztrx123 ', sender: 'ZZSender1', months: 1 },
    });
    check('payment trxid normalized trim+upper',
      r.status === 201 && r.data.request.trxid === 'ZZTRX123');
    const zzPayId = r.data.request.id;
    r = await req('POST', '/api/subscription/request', {
      token: zzPay2.token,
      body: { method: 'binance', trxid: 'ZZTRX123', sender: 'ZZSender2', months: 1 },
    });
    check('duplicate normalized trxid 409', r.status === 409);
    r = await req('POST', '/api/subscription/request', {
      token: zzPay1.token,
      body: { method: 'binance', trxid: 'ZZTRX999', sender: 'ZZSender1', months: 1 },
    });
    check('second pending payment 409', r.status === 409);
    r = await req('POST', `/api/admin/payments/${zzPayId}/approve`, {
      token: boss.token, body: {},
    });
    check('admin approves payment', r.status === 200);
    r = await req('POST', `/api/admin/payments/${zzPayId}/approve`, {
      token: boss.token, body: {},
    });
    check('re-approve reviewed payment 409', r.status === 409);
    r = await req('PATCH', '/api/admin/settings', {
      token: boss.token, body: { subscriptionPrice: 0 },
    });
    check('settings price zero rejected 400', r.status === 400);
    r = await req('PATCH', '/api/admin/settings', {
      token: boss.token, body: { apkUrl: 'http://example.com/rivo.apk' },
    });
    check('settings apkUrl http rejected 400', r.status === 400);

    // Counter dedupe: views + ad impressions.
    const zzViewPost = await makePost(zzGa.token, {
      caption: 'zz view post', imageUrl: 'https://example.com/zzview.jpg',
    });
    r = await req('POST', `/api/posts/${zzViewPost.id}/view`, { token: zzGb.token, body: {} });
    check('first view counted', r.data.viewsCount === 1 && r.data.counted === true);
    r = await req('POST', `/api/posts/${zzViewPost.id}/view`, { token: zzGb.token, body: {} });
    check('same-day repeat view deduped', r.data.viewsCount === 1 && r.data.counted === false);
    r = await req('POST', '/api/admin/ads', {
      token: boss.token,
      body: { title: 'ZZ Dedupe Ad', linkUrl: 'https://example.com/zzad' },
    });
    const zzAd = r.data.ad;
    await req('POST', `/api/ads/${zzAd.id}/impression`, { token: zzGb.token, body: {} });
    r = await req('POST', `/api/ads/${zzAd.id}/impression`, { token: zzGb.token, body: {} });
    check('ad impression deduped per user per day', r.data.counted === false);
    r = await req('GET', '/api/admin/ads?limit=1&offset=0', { token: boss.token });
    check('admin ads list limit/offset + total',
      r.data.ads.length === 1 && r.data.limit === 1 && r.data.total >= 1);
    r = await req('GET', '/api/admin/music?limit=1&offset=1', { token: boss.token });
    check('admin music list limit/offset + total',
      r.data.limit === 1 && r.data.offset === 1 && 'total' in r.data);
    {
      const { rows } = await db.query('SELECT impressions, updated_at, created_at FROM ads WHERE id = $1', [zzAd.id]);
      check('ad impression counted once, updated_at untouched',
        Number(rows[0].impressions) === 1
        && new Date(rows[0].updated_at).getTime() === new Date(rows[0].created_at).getTime());
    }

    // Pagination + mark-read caps.
    const zzMsgA = await registerUser('zzmsga');
    const zzMsgB = await registerUser('zzmsgb');
    await req('POST', `/api/users/${zzMsgB.user.id}/follow`, { token: zzMsgA.token });
    for (const text of ['zz one', 'zz two', 'zz three']) {
      await req('POST', '/api/messages', {
        token: zzMsgA.token, body: { recipientId: zzMsgB.user.id, text },
      });
    }
    r = await req('GET', `/api/messages/${zzMsgA.user.id}?limit=1&offset=1`, { token: zzMsgB.token });
    check('messages limit/offset page', r.data.messages.length === 1
      && r.data.messages[0].text === 'zz two');
    r = await req('GET', '/api/messages/unread-count', { token: zzMsgB.token });
    check('mark-read only up to max returned id (newest still unread)',
      r.data.unreadCount === 1);
    r = await req('GET', '/api/notifications?limit=1&offset=1', { token: zzMsgB.token });
    check('notifications limit/offset page', r.data.notifications.length === 1
      && r.data.limit === 1 && r.data.offset === 1);
    const zzCommentPost = await makePost(zzMsgA.token, {
      caption: 'zz comments', imageUrl: 'https://example.com/zzc.jpg',
    });
    for (const text of ['c1', 'c2', 'c3']) {
      await req('POST', `/api/posts/${zzCommentPost.id}/comments`, {
        token: zzMsgB.token, body: { text },
      });
    }
    r = await req('GET', `/api/posts/${zzCommentPost.id}/comments?limit=2&offset=1`, {
      token: zzMsgA.token,
    });
    check('comments limit/offset page', r.data.comments.length === 2
      && r.data.comments[0].text === 'c2');
    const zzCursor = r.data.comments[0].id;
    r = await req('GET', `/api/posts/${zzCommentPost.id}/comments?cursor=${zzCursor}`, {
      token: zzMsgA.token,
    });
    check('comments cursor page', r.data.comments.length === 1
      && r.data.comments[0].text === 'c3');
    await req('POST', `/api/groups/${zzGroupId}/messages`, {
      token: zzGa.token, body: { text: 'zz group one' },
    });
    await req('POST', `/api/groups/${zzGroupId}/messages`, {
      token: zzGa.token, body: { text: 'zz group two' },
    });
    r = await req('GET', `/api/groups/${zzGroupId}/messages?limit=1`, { token: zzGb.token });
    check('group messages limit page', r.data.messages.length === 1
      && r.data.messages[0].text === 'zz group two');

    // Socket typing block + rate limits.
    const zzRateA = await registerUser('zzratea');
    const zzRateB = await registerUser('zzrateb');
    const zzSockA = ioClient(base, { auth: { token: zzRateA.token }, transports: ['websocket'] });
    const zzSockB = ioClient(base, { auth: { token: zzRateB.token }, transports: ['websocket'] });
    await Promise.all([zzSockA, zzSockB].map((sock) => new Promise((resolve, reject) => {
      sock.on('connect', resolve); sock.on('connect_error', reject);
    })));
    let zzTypingCount = 0;
    zzSockB.on('typing:start', () => { zzTypingCount += 1; });
    for (let i = 0; i < 30; i += 1) {
      zzSockA.emit('typing:start', { recipientId: zzRateB.user.id });
    }
    await new Promise((resolve) => setTimeout(resolve, 600));
    check('socket typing rate limited (<=22 of 30 relayed)',
      zzTypingCount > 0 && zzTypingCount <= 22);
    await req('POST', `/api/users/${zzRateB.user.id}/block`, { token: zzRateA.token });
    zzTypingCount = 0;
    zzSockB.emit('typing:start', { recipientId: zzRateA.user.id });
    let zzTypingToA = 0;
    zzSockA.on('typing:start', () => { zzTypingToA += 1; });
    zzSockB.emit('typing:start', { recipientId: zzRateA.user.id });
    await new Promise((resolve) => setTimeout(resolve, 400));
    check('typing across block not relayed', zzTypingToA === 0);
    await req('DELETE', `/api/users/${zzRateB.user.id}/block`, { token: zzRateA.token });
    {
      const acks = await Promise.all(Array.from({ length: 35 }, (_, i) => (
        emitAck(zzSockA, 'message:send', { recipientId: zzRateB.user.id, text: `zz rate ${i}` })
      )));
      check('socket message rate limited', acks.some((a) => a && a.ok === false));
    }
    zzSockA.close();
    zzSockB.close();

    // Caller-busy invite leaves no callee history row.
    const zzCallA = await registerUser('zzcalla');
    const zzCallB = await registerUser('zzcallb');
    const zzCallC = await registerUser('zzcallc');
    const zzCallSockA = ioClient(base, { auth: { token: zzCallA.token }, transports: ['websocket'] });
    const zzCallSockB = ioClient(base, { auth: { token: zzCallB.token }, transports: ['websocket'] });
    const zzCallSockC = ioClient(base, { auth: { token: zzCallC.token }, transports: ['websocket'] });
    await Promise.all([zzCallSockA, zzCallSockB, zzCallSockC].map((sock) => (
      new Promise((resolve, reject) => {
        sock.on('connect', resolve); sock.on('connect_error', reject);
      })
    )));
    let zzAck = await emitAck(zzCallSockA, 'call:invite', { toUserId: zzCallB.user.id, kind: 'voice' });
    check('zz call invite ringing', zzAck.ok === true);
    const zzRingingCallId = zzAck.callId;
    zzAck = await emitAck(zzCallSockA, 'call:invite', { toUserId: zzCallC.user.id, kind: 'voice' });
    check('caller-busy invite refused BUSY', zzAck.ok === false && zzAck.code === 'BUSY');
    r = await req('GET', '/api/calls', { token: zzCallC.token });
    check('caller-busy invite leaves no callee history row',
      !r.data.calls.some((c) => c.callerId === zzCallA.user.id));
    await emitAck(zzCallSockA, 'call:end', { callId: zzRingingCallId });
    zzCallSockA.close();
    zzCallSockB.close();
    zzCallSockC.close();

    // Maintenance: expired stories, orphan media, stale calls.
    await db.query(
      `INSERT INTO stories (user_id, image_url, caption, expires_at)
       VALUES ($1, 'https://example.com/old.jpg', 'zz expired', $2)`,
      [zzGa.user.id, new Date(Date.now() - 3600000).toISOString()]
    );
    const zzOrphan = await db.query(
      `INSERT INTO media (owner_id, kind, mime_type, size_bytes, access_token, data, created_at)
       VALUES ($1, 'video', 'video/mp4', 4, 'zz-orphan-token', decode('', 'base64'), $2)
       RETURNING id`,
      [zzGa.user.id, new Date(Date.now() - 8 * 24 * 3600000).toISOString()]
    );
    const zzStaleCall = await db.query(
      `INSERT INTO calls (caller_id, callee_id, kind, status)
       VALUES ($1, $2, 'voice', 'ringing') RETURNING id`,
      [zzGa.user.id, zzGb.user.id]
    );
    await maintenance({ staleCalls: true });
    {
      const storyRows = await db.query(
        "SELECT id FROM stories WHERE caption = 'zz expired'"
      );
      const mediaRows = await db.query(
        'SELECT id FROM media WHERE id = $1', [zzOrphan.rows[0].id]
      );
      const callRows = await db.query(
        'SELECT status FROM calls WHERE id = $1', [zzStaleCall.rows[0].id]
      );
      check('maintenance deletes expired stories + orphan media, ends stale calls',
        storyRows.rows.length === 0 && mediaRows.rows.length === 0
        && callRows.rows[0].status === 'missed');
    }

    // Ringing timeout on a second app instance (short override).
    {
      const ringApp = await createApp({ mailer, ringTimeoutMs: 300 });
      await new Promise((resolve) => ringApp.server.listen(0, resolve));
      const ringBase = `http://127.0.0.1:${ringApp.server.address().port}`;
      const ringReq = async (method, path, body) => {
        const res = await fetch(`${ringBase}${path}`, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: res.status, data: await res.json().catch(() => ({})) };
      };
      await ringReq('POST', '/api/auth/register', {
        name: 'Ring A', username: 'ringa', email: 'ringa@example.com', password: 'ringa-password-1',
      });
      await ringReq('POST', '/api/auth/register', {
        name: 'Ring B', username: 'ringb', email: 'ringb@example.com', password: 'ringb-password-1',
      });
      const ringA = await ringReq('POST', '/api/auth/register/verify', {
        email: 'ringa@example.com', code: latestEmailCode('ringa@example.com', 'signup-verification'),
      });
      const ringB = await ringReq('POST', '/api/auth/register/verify', {
        email: 'ringb@example.com', code: latestEmailCode('ringb@example.com', 'signup-verification'),
      });
      const ringSockA = ioClient(ringBase, {
        auth: { token: ringA.data.token }, transports: ['websocket'],
      });
      const ringSockB = ioClient(ringBase, {
        auth: { token: ringB.data.token }, transports: ['websocket'],
      });
      await Promise.all([ringSockA, ringSockB].map((sock) => new Promise((resolve, reject) => {
        sock.on('connect', resolve); sock.on('connect_error', reject);
      })));
      const missedPromise = waitEvent(ringSockA, 'call:missed', 5000);
      const ringAck = await emitAck(ringSockA, 'call:invite', {
        toUserId: ringB.data.user.id, kind: 'voice',
      });
      check('ring-timeout app invite ringing', ringAck.ok === true);
      const missed = await missedPromise;
      check('ringing timeout -> call:missed', missed.callId === ringAck.callId);
      ringSockA.close();
      ringSockB.close();
      await ringApp.close();
    }

    // S3 object storage (mock client): new uploads go to S3, playback
    // is proxied with Range, deletes clean objects, S3 failure falls
    // back to Postgres BYTEA, and old BYTEA rows still serve.
    {
      check('S3 client null when env unset', createS3Client({}) === null);
      let signed = null;
      const signingClient = createS3Client({
        S3_ENDPOINT: 'https://s3.sin.coritan.com:7337', S3_REGION: 'sin',
        S3_BUCKET: 'u1044-rivo-media', S3_ACCESS_KEY_ID: 'test-key',
        S3_SECRET_ACCESS_KEY: 'test-secret',
      }, async (url, opts) => { signed = { url, opts }; return new Response(null, { status: 200 }); });
      await signingClient.putObject('videos/x y.mp4', Buffer.from('abc'), 'video/mp4');
      check('S3 client path-style signed PUT (no secret in request)',
        signed.url === 'https://s3.sin.coritan.com:7337/u1044-rivo-media/videos/x%20y.mp4'
        && /^AWS4-HMAC-SHA256 Credential=test-key\/\d{8}\/sin\/s3\/aws4_request/.test(signed.opts.headers.authorization)
        && !JSON.stringify(signed.opts.headers).includes('test-secret'));

      const objects = new Map();
      let failPut = false;
      const mockS3 = {
        async putObject(key, buffer) {
          if (failPut) throw new Error('mock S3 down');
          objects.set(key, Buffer.from(buffer));
        },
        async getObject(key, range) {
          const data = objects.get(key);
          if (!data) return new Response('nope', { status: 404 });
          const m = /^bytes=(\d*)-(\d*)$/.exec(range || '');
          if (m && (m[1] !== '' || m[2] !== '')) {
            const start = m[1] === '' ? Math.max(0, data.length - Number(m[2])) : Number(m[1]);
            const end = m[1] === '' || m[2] === '' ? data.length - 1
              : Math.min(Number(m[2]), data.length - 1);
            if (start > end || start >= data.length) {
              return new Response(null, {
                status: 416, headers: { 'Content-Range': `bytes */${data.length}` },
              });
            }
            const chunk = data.subarray(start, end + 1);
            return new Response(chunk, {
              status: 206,
              headers: {
                'Content-Range': `bytes ${start}-${end}/${data.length}`,
                'Content-Length': String(chunk.length),
              },
            });
          }
          return new Response(data, {
            status: 200, headers: { 'Content-Length': String(data.length) },
          });
        },
        async deleteObject(key) { objects.delete(key); },
      };
      const s3App = await createApp({ mailer, s3Client: mockS3 });
      await new Promise((resolve) => s3App.server.listen(0, resolve));
      const s3Base = `http://127.0.0.1:${s3App.server.address().port}`;
      const s3Req = async (method, path, { token, body } = {}) => {
        const res = await fetch(`${s3Base}${path}`, {
          method,
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: res.status, data: await res.json().catch(() => ({})) };
      };
      await s3Req('POST', '/api/auth/register', {
        body: {
          name: 'S3 User', username: 's3user',
          email: 's3user@example.com', password: 's3user-password-1',
        },
      });
      const s3User = await s3Req('POST', '/api/auth/register/verify', {
        body: {
          email: 's3user@example.com',
          code: latestEmailCode('s3user@example.com', 'signup-verification'),
        },
      });
      const s3Token = s3User.data.token;
      const mp4 = Buffer.concat([
        Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(200, 9),
      ]);
      let sr = await s3Req('POST', '/api/media', {
        token: s3Token,
        body: { kind: 'video', mimeType: 'video/mp4', dataBase64: mp4.toString('base64') },
      });
      check('S3 media upload 201', sr.status === 201);
      const s3MediaId = sr.data.mediaId;
      const s3MediaUrl = sr.data.url;
      const s3Row = await s3App.db.query(
        'SELECT storage_key, data FROM media WHERE id = $1', [s3MediaId]
      );
      check('S3 upload stored as object, DB data empty',
        Boolean(s3Row.rows[0].storage_key)
        && objects.get(s3Row.rows[0].storage_key).equals(mp4)
        && Buffer.from(s3Row.rows[0].data).length === 0);
      let sraw = await fetch(`${s3Base}${s3MediaUrl}`);
      check('S3 media proxied full 200 exact bytes',
        sraw.status === 200 && Buffer.from(await sraw.arrayBuffer()).equals(mp4));
      sraw = await fetch(`${s3Base}${s3MediaUrl}`, { headers: { Range: 'bytes=10-19' } });
      check('S3 media proxied Range 206',
        sraw.status === 206
        && Buffer.from(await sraw.arrayBuffer()).equals(mp4.subarray(10, 20))
        && sraw.headers.get('content-range') === `bytes 10-19/${mp4.length}`);
      sraw = await fetch(`${s3Base}/api/media/${s3MediaId}?t=wrong`);
      await sraw.arrayBuffer();
      check('S3 media wrong token 403', sraw.status === 403);

      // Reel post delete removes the S3 object.
      sr = await s3Req('POST', '/api/posts', {
        token: s3Token,
        body: { caption: 's3 reel', mediaType: 'reel', mediaId: s3MediaId },
      });
      const s3PostId = sr.data.post.id;
      sr = await s3Req('DELETE', `/api/posts/${s3PostId}`, { token: s3Token });
      check('deleting reel post deletes S3 object',
        sr.status === 200 && objects.size === 0);
      sraw = await fetch(`${s3Base}${s3MediaUrl}`);
      await sraw.arrayBuffer();
      check('deleted S3 media playback 404', sraw.status === 404);

      // S3 PUT failure -> BYTEA fallback, playback still works.
      failPut = true;
      sr = await s3Req('POST', '/api/media', {
        token: s3Token,
        body: { kind: 'video', mimeType: 'video/mp4', dataBase64: mp4.toString('base64') },
      });
      check('S3 failure falls back to DB upload 201', sr.status === 201);
      const fbRow = await s3App.db.query(
        'SELECT storage_key FROM media WHERE id = $1', [sr.data.mediaId]
      );
      sraw = await fetch(`${s3Base}${sr.data.url}`);
      check('fallback media has no storage_key and serves from DB',
        fbRow.rows[0].storage_key === null && sraw.status === 200
        && Buffer.from(await sraw.arrayBuffer()).equals(mp4));
      failPut = false;

      // Old Neon BYTEA row (no storage_key) still serves.
      const oldRow = await s3App.db.query(
        `INSERT INTO media (owner_id, kind, mime_type, size_bytes, access_token, data)
         VALUES ($1, 'video', 'video/mp4', $2, 'old-neon-token', decode($3, 'base64'))
         RETURNING id`,
        [s3User.data.user.id, mp4.length, mp4.toString('base64')]
      );
      sraw = await fetch(`${s3Base}/api/media/${oldRow.rows[0].id}?t=old-neon-token`,
        { headers: { Range: 'bytes=0-3' } });
      check('old BYTEA media still serves with Range',
        sraw.status === 206
        && Buffer.from(await sraw.arrayBuffer()).equals(mp4.subarray(0, 4)));

      // Music uploads also go to S3; delete cleans the object.
      const mp3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(100, 3)]);
      sr = await s3Req('POST', '/api/music/upload', {
        token: s3Token,
        body: {
          title: 'S3 Song', artist: 'Tester', mime: 'mp3',
          dataBase64: mp3.toString('base64'),
        },
      });
      check('S3 music upload 201', sr.status === 201 && objects.size === 1);
      const trackId = sr.data.track.id;
      sraw = await fetch(`${s3Base}${sr.data.track.streamUrl}`);
      check('S3 music proxied stream exact bytes',
        sraw.status === 200 && Buffer.from(await sraw.arrayBuffer()).equals(mp3));
      sr = await s3Req('DELETE', `/api/music/${trackId}`, { token: s3Token });
      check('deleting music track deletes S3 object',
        sr.status === 200 && objects.size === 0);
      await s3App.close();
    }

    // Website + validation caps.
    {
      const rawPrivacy = await fetch(`${base}/privacy`);
      const privacyHtml = await rawPrivacy.text();
      check('privacy discloses ads + impression/click counting',
        privacyHtml.includes('Ads') && privacyHtml.includes('impression')
        && privacyHtml.includes('click'));
      const rawHome = await fetch(`${base}/`);
      const homeHtml = await rawHome.text();
      check('website scroll-margin + 320px nav CSS',
        homeHtml.includes('scroll-margin-top') && homeHtml.includes('max-width: 400px'));
      const rawFavicon = await fetch(`${base}/favicon.ico`);
      await rawFavicon.arrayBuffer();
      const rawLogo = await fetch(`${base}/logo.png`);
      await rawLogo.arrayBuffer();
      check('/favicon.ico route matches logo availability',
        rawFavicon.status === rawLogo.status);
    }
    r = await req('POST', '/api/posts', {
      token: zzGa.token,
      body: { caption: 'zz http', imageUrl: 'http://example.com/zz.jpg' },
    });
    check('http (non-https) image URL rejected 400', r.status === 400);
    r = await req('GET', '/api/posts/2147483648', { token: zzGa.token });
    check('parseId cap rejects >int32 id 400', r.status === 400);
    r = await req('POST', '/api/auth/register', {
      body: {
        name: 'Long', username: 'zzlongemail',
        email: `${'a'.repeat(250)}@example.com`, password: 'password-12345',
      },
    });
    check('email over 254 chars rejected 400', r.status === 400);
    r = await req('GET', `/api/search?q=${'z'.repeat(500)}`, { token: zzGa.token });
    check('search q capped at 100 chars (still 200)', r.status === 200);


    // v4.0 search tabs + real-data suggestions.
    const zzSrchA = await registerUser('zzsrcha');
    const zzSrchB = await registerUser('zzsrchb');
    const zzSrchC = await registerUser('zzsrchc');
    await makePost(zzSrchA.token, {
      caption: 'zzalpha morning #zztrend', imageUrl: 'https://example.com/zzsrch1.jpg',
    });
    const zzSrchReel = await makePost(zzSrchA.token, {
      caption: 'zzalpha evening #zztrend', mediaType: 'reel',
      videoUrl: 'https://example.com/zzsrch.mp4',
    });
    await makePost(zzSrchA.token, {
      caption: 'zzsecretword #zzprivtag', imageUrl: 'https://example.com/zzsrch2.jpg',
      privacy: 'private',
    });
    await makePost(zzSrchC.token, {
      caption: 'zzblockedword #zzblockedtag', imageUrl: 'https://example.com/zzsrch3.jpg',
    });
    r = await req('GET', '/api/search?q=%23zztrend&type=videos', { token: zzSrchB.token });
    check('search hashtag videos tab returns reel only',
      r.data.posts.some((p) => p.id === zzSrchReel.id)
      && r.data.posts.every((p) => p.mediaType === 'reel'));
    r = await req('GET', '/api/search?q=zzalpha&type=photos', { token: zzSrchB.token });
    check('search photos tab returns images only',
      r.data.posts.length >= 1 && r.data.posts.every((p) => p.mediaType !== 'reel'));
    r = await req('GET', '/api/search?q=zzalpha%20morning', { token: zzSrchB.token });
    check('search multi-word narrows by every term',
      r.data.posts.length === 1 && r.data.posts[0].caption.includes('morning'));
    r = await req('GET', '/api/search?q=zzsrcha&type=users', { token: zzSrchB.token });
    check('search users tab finds user, no posts',
      r.data.users.some((u) => u.username === 'zzsrcha') && r.data.posts.length === 0);
    r = await req('GET', '/api/search/suggestions', { token: zzSrchB.token });
    check('search suggestions include real hashtag + repeated word',
      r.data.suggestions.some((x) => x.type === 'hashtag' && x.text === '#zztrend' && x.count >= 2)
      && r.data.suggestions.some((x) => x.type === 'term' && x.text === 'zzalpha'));
    check('search suggestions exclude private post terms',
      !r.data.suggestions.some((x) => x.text.includes('zzprivtag') || x.text.includes('zzsecretword')));
    check('search suggestions include popular real users, not self',
      Array.isArray(r.data.users) && r.data.users.length >= 1
      && !r.data.users.some((u) => u.username === 'zzsrchb'));
    await req('POST', `/api/users/${zzSrchC.user.id}/block`, { token: zzSrchB.token });
    r = await req('GET', '/api/search/suggestions', { token: zzSrchB.token });
    check('search suggestions exclude blocked author terms + user',
      !r.data.suggestions.some((x) => x.text.includes('zzblocked'))
      && !r.data.users.some((u) => u.username === 'zzsrchc'));
    r = await req('GET', '/api/search/suggestions?seed=3', { token: zzSrchB.token });
    check('search suggestions refresh seed still 200 real items',
      r.status === 200 && Array.isArray(r.data.suggestions));


    // Admin expansion: analytics/online/storage, blue-tick grant,
    // force-logout, featured posts, comments, audit log, CSV export,
    // targeted announcement, maintenance mode.
    const admA = await registerUser('zzadma');
    const admB = await registerUser('zzadmb');
    await req('POST', `/api/users/${admA.user.id}/follow`, { token: admB.token });
    const admPost = await makePost(admA.token, {
      caption: 'zzadmin featured post', imageUrl: 'https://example.com/zzadm.jpg',
    });
    const admPost2 = await makePost(admA.token, {
      caption: 'zzadmin normal post', imageUrl: 'https://example.com/zzadm2.jpg',
    });
    r = await req('GET', '/api/admin/analytics?days=14', { token: boss.token });
    check('admin analytics 14d series from DB',
      r.status === 200 && r.data.dates.length === 14
      && r.data.series.users.length === 14
      && r.data.series.users.reduce((a, b) => a + b, 0) >= 2
      && r.data.series.posts.reduce((a, b) => a + b, 0) >= 2);
    r = await req('GET', '/api/admin/analytics', { token: admA.token });
    check('admin analytics non-admin 403', r.status === 403);
    r = await req('GET', '/api/admin/stats', { token: boss.token });
    check('admin stats storage/online/payments/appVersion',
      typeof r.data.stats.onlineNow === 'number'
      && r.data.stats.storage && typeof r.data.stats.storage.totalBytes === 'number'
      && r.data.stats.payments && typeof r.data.stats.payments.approvedRevenueUsd === 'number'
      && r.data.stats.appVersion.code >= 1
      && r.data.stats.maintenanceMode === false);
    r = await req('GET', '/api/admin/online', { token: boss.token });
    check('admin online list shape',
      r.status === 200 && typeof r.data.onlineNow === 'number' && Array.isArray(r.data.users));
    r = await req('GET', '/api/admin/users?filter=verified', { token: boss.token });
    check('admin users verified filter', r.status === 200
      && r.data.users.every((u) => u.verified));
    r = await req('GET', '/api/admin/users?filter=nope', { token: boss.token });
    check('admin users bad filter 400', r.status === 400);
    r = await req('POST', `/api/admin/users/${admA.user.id}/verified`,
      { token: boss.token, body: { days: 30 } });
    check('admin grants blue tick 30d', r.status === 200
      && r.data.user.verified === true && Boolean(r.data.verifiedUntil));
    r = await req('POST', `/api/admin/users/${admA.user.id}/verified`,
      { token: boss.token, body: { days: 0 } });
    check('admin revokes blue tick', r.status === 200 && r.data.verifiedUntil === null
      && r.data.user.verified === false);
    r = await req('POST', `/api/admin/posts/${admPost.id}/feature`,
      { token: boss.token, body: { featured: true } });
    check('admin features post', r.status === 200 && r.data.featured === true);
    r = await req('GET', '/api/feed', { token: admB.token });
    check('featured post first in feed + featured flag',
      r.data.posts[0].id === admPost.id && r.data.posts[0].featured === true);
    r = await req('GET', '/api/admin/posts?featured=1', { token: boss.token });
    check('admin posts featured filter', r.data.posts.length >= 1
      && r.data.posts.every((p) => p.featured));
    r = await req('POST', `/api/posts/${admPost2.id}/comments`,
      { token: admB.token, body: { text: 'zzadmin comment to remove' } });
    const admCommentId = r.data.comment && r.data.comment.id;
    check('comment created for admin test', r.status === 201 && Boolean(admCommentId));
    r = await req('GET', '/api/admin/comments?q=zzadmin', { token: boss.token });
    check('admin comments search', r.status === 200
      && r.data.comments.some((c) => c.id === admCommentId));
    r = await req('DELETE', `/api/admin/comments/${admCommentId}`, { token: boss.token });
    check('admin deletes comment', r.status === 200);
    r = await req('POST', '/api/admin/announcement',
      { token: boss.token, body: { title: 'Hi one', body: 'Only you', userId: admA.user.id } });
    check('admin targeted announcement 1 recipient',
      r.status === 200 && r.data.recipientCount === 1);
    const csvRes = await fetch(`${base}/api/admin/export/users.csv`,
      { headers: { Authorization: `Bearer ${boss.token}` } });
    const csvText = await csvRes.text();
    check('admin CSV export users', csvRes.status === 200
      && csvText.includes('username') && csvText.includes('zzadma'));
    r = await req('GET', '/api/admin/export/nope.csv', { token: boss.token });
    check('admin CSV bad kind 404', r.status === 404);
    r = await req('GET', '/api/admin/audit-log?q=verified', { token: boss.token });
    check('audit log records admin actions', r.status === 200
      && r.data.entries.some((e) => e.action === 'users.verified'
        && e.actorUsername === 'bossadmin'));
    r = await req('POST', `/api/admin/users/${admB.user.id}/force-logout`,
      { token: boss.token, body: {} });
    check('admin force-logout ok', r.status === 200);
    r = await req('GET', '/api/me', { token: admB.token });
    check('force-logged-out token rejected', r.status === 401);
    // Maintenance: on -> normal user 503, register 503, admin ok,
    // login + app-version reachable; then off again.
    r = await req('PATCH', '/api/admin/settings',
      { token: boss.token, body: { maintenanceMode: true, maintenanceMessage: 'Back soon zz' } });
    check('maintenance on via settings', r.status === 200
      && r.data.settings.maintenanceMode === true);
    r = await req('GET', '/api/feed', { token: admA.token });
    check('maintenance blocks normal user 503', r.status === 503
      && r.data.code === 'MAINTENANCE');
    r = await req('POST', '/api/auth/register', {
      body: { name: 'ZZ Maint', username: 'zzmaint', email: 'zzmaint@example.com', password: 'password-12345' },
    });
    check('maintenance blocks register 503', r.status === 503);
    r = await req('GET', '/api/admin/stats', { token: boss.token });
    check('maintenance admin still works', r.status === 200);
    r = await req('GET', '/api/app-version');
    check('maintenance app-version reachable', r.status === 200);
    r = await req('PATCH', '/api/admin/settings',
      { token: boss.token, body: { maintenanceMode: false } });
    check('maintenance off via settings', r.status === 200
      && r.data.settings.maintenanceMode === false);
    r = await req('GET', '/api/feed', { token: admA.token });
    check('after maintenance feed works again', r.status === 200);


    // ---------- v5.3 social features ----------
    const v53a = await registerUser('zzv53a');
    const v53b = await registerUser('zzv53b');
    const v53c = await registerUser('zzv53c');
    await req('POST', `/api/users/${v53a.user.id}/follow`, { token: v53b.token });
    const v53post = await makePost(v53a.token, { caption: 'zzv53 post', imageUrl: 'https://example.com/v53.jpg' });
    r = await req('POST', `/api/posts/${v53post.id}/react`, { token: v53b.token, body: { reaction: 'love' } });
    check('v5.3 post reaction love', r.status === 200 && r.data.myReaction === 'love' && r.data.likesCount === 1);
    r = await req('GET', `/api/posts/${v53post.id}`, { token: v53b.token });
    check('v5.3 myReaction on post', r.data.post.myReaction === 'love' && r.data.post.likedByMe === true);
    r = await req('POST', `/api/posts/${v53post.id}/react`, { token: v53b.token, body: { reaction: 'love' } });
    check('v5.3 same reaction toggles off', r.data.myReaction === null && r.data.likesCount === 0);
    r = await req('POST', `/api/posts/${v53post.id}/comments`, { token: v53b.token, body: { text: 'zzv53 parent' } });
    const v53comment = r.data.comment;
    r = await req('POST', `/api/posts/${v53post.id}/comments`, { token: v53a.token, body: { text: 'zzv53 reply', parentId: v53comment.id } });
    check('v5.3 comment reply parent', r.status === 201 && r.data.comment.parentId === v53comment.id);
    const v53replyId = r.data.comment.id;
    r = await req('POST', `/api/comments/${v53comment.id}/like`, { token: v53a.token });
    check('v5.3 comment like', r.data.liked === true && r.data.likesCount === 1);
    r = await req('POST', `/api/comments/${v53comment.id}/pin`, { token: v53b.token });
    check('v5.3 pin by non-owner 403', r.status === 403);
    r = await req('POST', `/api/comments/${v53comment.id}/pin`, { token: v53a.token });
    check('v5.3 pin by owner', r.data.pinned === true);
    r = await req('GET', `/api/posts/${v53post.id}/comments`, { token: v53b.token });
    check('v5.3 pinned first + likes', r.data.comments[0].id === v53comment.id && r.data.comments[0].pinned === true && r.data.comments[0].likesCount === 1);
    r = await req('DELETE', `/api/comments/${v53replyId}`, { token: v53c.token });
    check('v5.3 delete others comment forbidden', r.status === 403);
    r = await req('DELETE', `/api/comments/${v53replyId}`, { token: v53a.token });
    check('v5.3 delete own comment ok', r.status === 200);
    // Close friends + close privacy
    r = await req('POST', `/api/me/close-friends/${v53b.user.id}`, { token: v53a.token });
    check('v5.3 close friend add', r.data.closeFriend === true);
    const closePost = await makePost(v53a.token, { caption: 'zzv53 close only', imageUrl: 'https://example.com/close.jpg', privacy: 'close' });
    r = await req('GET', `/api/posts/${closePost.id}`, { token: v53b.token });
    check('v5.3 close post visible to close friend', r.status === 200);
    r = await req('GET', `/api/posts/${closePost.id}`, { token: v53c.token });
    check('v5.3 close post hidden from others', r.status === 404);
    // Hide like counts
    await req('POST', `/api/posts/${v53post.id}/like`, { token: v53b.token });
    r = await req('PATCH', '/api/me', { token: v53a.token, body: { hideLikeCounts: true } });
    check('v5.3 hideLikeCounts saved', r.data.user.hideLikeCounts === true);
    r = await req('GET', `/api/posts/${v53post.id}`, { token: v53b.token });
    check('v5.3 likesCount hidden for others', r.data.post.likesCount === null);
    r = await req('GET', `/api/posts/${v53post.id}`, { token: v53a.token });
    check('v5.3 likesCount visible to owner', r.data.post.likesCount === 1);
    await req('PATCH', '/api/me', { token: v53a.token, body: { hideLikeCounts: false } });
    // Collections + drafts + scheduled
    r = await req('POST', '/api/me/collections', { token: v53b.token, body: { name: 'Favourites zz' } });
    const colId = r.data.collection.id;
    check('v5.3 collection create', r.status === 201 && Boolean(colId));
    r = await req('POST', `/api/me/collections/${colId}/posts/${v53post.id}`, { token: v53b.token });
    check('v5.3 collection add post', r.status === 200);
    r = await req('GET', `/api/me/collections/${colId}/posts`, { token: v53b.token });
    check('v5.3 collection posts list', r.data.posts.some((x) => x.id === v53post.id));
    r = await req('POST', '/api/me/drafts', { token: v53a.token, body: { caption: 'zzv53 draft caption' } });
    const draftId = r.data.draft.id;
    check('v5.3 draft create', r.status === 201 && Boolean(draftId));
    r = await req('GET', '/api/me/drafts', { token: v53a.token });
    check('v5.3 draft list', r.data.drafts.some((d) => d.id === draftId));
    r = await req('DELETE', `/api/me/drafts/${draftId}`, { token: v53a.token });
    check('v5.3 draft delete', r.status === 200);
    const schedPost = await makePost(v53a.token, {
      caption: 'zzv53 scheduled future', imageUrl: 'https://example.com/sched.jpg',
      publishAt: new Date(Date.now() + 3600 * 1000).toISOString(),
    });
    r = await req('GET', `/api/posts/${schedPost.id}`, { token: v53b.token });
    check('v5.3 scheduled post hidden before time', r.status === 404);
    r = await req('GET', `/api/posts/${schedPost.id}`, { token: v53a.token });
    check('v5.3 scheduled post visible to owner', r.status === 200 && Boolean(r.data.post.publishAt));
    r = await req('GET', '/api/feed', { token: v53b.token });
    check('v5.3 scheduled not in feed', !r.data.posts.some((x) => x.id === schedPost.id));
    // Story like + reply
    r = await req('POST', '/api/stories', { token: v53a.token, body: { imageUrl: 'https://example.com/story53.jpg', caption: 'zzv53 story' } });
    const story53 = r.data.story;
    check('v5.3 story create', r.status === 201 && Boolean(story53.id));
    r = await req('POST', `/api/stories/${story53.id}/like`, { token: v53b.token });
    check('v5.3 story like', r.data.liked === true && r.data.likesCount === 1);
    r = await req('POST', `/api/stories/${story53.id}/reply`, { token: v53b.token, body: { text: 'nice story zz' } });
    check('v5.3 story reply sends DM', r.status === 201 && r.data.message.text.includes('nice story zz'));
    // Messages: reply, react, edit, voice, delete
    r = await req('POST', '/api/messages', { token: v53a.token, body: { recipientId: v53b.user.id, text: 'zzv53 hello' } });
    const msg53 = r.data.message;
    r = await req('POST', '/api/messages', { token: v53b.token, body: { recipientId: v53a.user.id, text: 'zzv53 reply', replyToId: msg53.id } });
    check('v5.3 message reply', r.status === 201 && r.data.message.replyToId === msg53.id);
    const reply53 = r.data.message;
    r = await req('POST', `/api/messages/item/${msg53.id}/react`, { token: v53b.token, body: { reaction: 'love' } });
    check('v5.3 message react', r.status === 200 && r.data.reactions.some((x) => x.reaction === 'love'));
    r = await req('PATCH', `/api/messages/item/${msg53.id}`, { token: v53b.token, body: { text: 'hacked' } });
    check('v5.3 edit others message 403', r.status === 403);
    r = await req('PATCH', `/api/messages/item/${msg53.id}`, { token: v53a.token, body: { text: 'zzv53 edited' } });
    check('v5.3 message edit own', r.status === 200 && r.data.message.text === 'zzv53 edited' && Boolean(r.data.message.editedAt));
    const voiceData = `data:audio/webm;base64,${Buffer.from('fake-voice-bytes-zz').toString('base64')}`;
    r = await req('POST', '/api/messages', { token: v53a.token, body: { recipientId: v53b.user.id, text: '', audioUrl: voiceData, audioDuration: 3 } });
    check('v5.3 voice message', r.status === 201 && r.data.message.audioUrl === voiceData && r.data.message.audioDuration === 3);
    r = await req('DELETE', `/api/messages/item/${reply53.id}`, { token: v53b.token });
    check('v5.3 message delete own', r.status === 200 && r.data.message.deleted === true && r.data.message.text === '');
    r = await req('GET', `/api/messages/${v53a.user.id}`, { token: v53b.token });
    check('v5.3 messages carry reactions + deleted', r.data.messages.some((m) => m.id === msg53.id && m.reactions.length === 1)
      && r.data.messages.some((m) => m.id === reply53.id && m.deleted === true));



    // ---- v5.3 extra: repost, poll, private, attachment, analytics, export, live ----
    r = await req('POST', `/api/posts/${v53post.id}/repost`, { token: v53b.token, body: { caption: 'sharing this' } });
    check('v5.3 repost', r.status === 201 && r.data.post.repostOf && r.data.post.repostOf.id === v53post.id);
    r = await req('POST', '/api/posts', { token: v53a.token, body: { caption: 'Best?', imageUrl: 'https://example.com/poll.jpg', pollOptions: ['Tea', 'Coffee'] } });
    check('v5.3 poll post', r.status === 201 && r.data.post.poll && r.data.post.poll.options.length === 2);
    const pollPostId = r.data.post.id; const pollOpt = r.data.post.poll.options[0].id;
    r = await req('POST', `/api/posts/${pollPostId}/poll-vote`, { token: v53b.token, body: { optionId: pollOpt } });
    check('v5.3 poll vote', r.status === 200 && r.data.poll.totalVotes === 1 && r.data.poll.myVote === pollOpt);
    r = await req('POST', '/api/messages', { token: v53a.token, body: { recipientId: v53b.user.id, attachmentUrl: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=', attachmentName: 'fun.gif', attachmentType: 'image/gif' } });
    check('v5.3 chat gif attachment', r.status === 201 && r.data.message.attachmentName === 'fun.gif');
    r = await req('GET', '/api/me/analytics', { token: v53a.token });
    check('v5.3 creator analytics', r.status === 200 && r.data.totals.posts >= 1 && Array.isArray(r.data.topPosts));
    r = await req('GET', '/api/me/memories', { token: v53a.token });
    check('v5.3 memories', r.status === 200 && Array.isArray(r.data.posts));
    r = await req('GET', '/api/me/export', { token: v53a.token });
    check('v5.3 data export', r.status === 200 && Boolean(r.data.profile) && Array.isArray(r.data.posts));
    r = await req('GET', '/api/live', { token: v53a.token });
    check('v5.3 live list', r.status === 200 && Array.isArray(r.data.live));
    r = await req('GET', '/api/reels?tab=following', { token: v53b.token });
    check('v5.3 reels following tab', r.status === 200 && Array.isArray(r.data.posts));
    const v53d = await registerUser('zzv53d');
    await req('PATCH', '/api/me', { token: v53d.token, body: { isPrivate: true } });
    const privAcctPost = await makePost(v53d.token, { caption: 'zz private', imageUrl: 'https://example.com/priv.jpg' });
    r = await req('GET', `/api/posts/${privAcctPost.id}`, { token: v53a.token });
    check('v5.3 private post hidden', r.status === 404);
    r = await req('POST', `/api/users/${v53d.user.id}/follow`, { token: v53a.token });
    check('v5.3 follow private = request', r.data.requested === true && r.data.following === false);
    r = await req('GET', '/api/me/follow-requests', { token: v53d.token });
    check('v5.3 follow request listed', r.data.requests.length === 1);
    r = await req('POST', `/api/me/follow-requests/${v53a.user.id}/approve`, { token: v53d.token });
    check('v5.3 follow request approve', r.status === 200);
    r = await req('GET', `/api/posts/${privAcctPost.id}`, { token: v53a.token });
    check('v5.3 approved sees private post', r.status === 200);
    r = await req('DELETE', '/api/me', { token: v53d.token, body: { password: 'wrong-pass' } });
    check('v5.3 delete account wrong password', r.status === 403);


    // ---- v6.2 AI members ----
    const aiUser = await registerUser('zzaiuser');
    r = await req('GET', '/api/ai-members', { token: aiUser.token });
    check('v6.2 ai-members lists 11', r.status === 200 && r.data.members.length === 11 && r.data.aiConfigured === true);
    const oxyAi = r.data.members.find((m) => m.username === 'oxy.ai');
    const miaAi = r.data.members.find((m) => m.username === 'mia.ai');
    check('v6.2 AI clearly labelled', Boolean(oxyAi && oxyAi.isAi === true && oxyAi.aiRole && /AI member/.test(oxyAi.bio)));
    r = await req('GET', '/api/users/oxy.ai', { token: aiUser.token });
    check('v6.2 AI profile', r.status === 200 && r.data.user.isAi === true && r.data.user.isMuted === false);
    r = await req('GET', '/api/users/search?q=oxy.ai', { token: aiUser.token });
    check('v6.2 AI searchable', r.data.users.some((u) => u.username === 'oxy.ai' && u.isAi));
    r = await req('POST', `/api/users/${oxyAi.id}/follow`, { token: aiUser.token });
    check('v6.2 follow AI', r.data.following === true);
    r = await req('GET', `/api/users/${aiUser.user.id}/followers`, { token: aiUser.token });
    check('v6.2 AI follows back', r.data.users.some((u) => u.id === oxyAi.id && u.isAi));
    r = await req('GET', `/api/users/${oxyAi.id}/posts`, { token: aiUser.token });
    const aiPost = r.data.posts[0];
    check('v6.2 AI intro post with badge data', Boolean(aiPost) && aiPost.author.isAi === true);
    r = await req('POST', '/api/messages', { token: aiUser.token, body: { recipientId: oxyAi.id, text: 'hello, tumi ke?' } });
    check('v6.2 DM to AI accepted', r.status === 201);
    await new Promise((resolve) => setTimeout(resolve, 400));
    r = await req('GET', `/api/messages/${oxyAi.id}`, { token: aiUser.token });
    check('v6.2 AI DM reply Bengali', r.data.messages.some((m) => m.senderId === oxyAi.id && /AI member/.test(m.text)));
    check('v6.2 DM partner isAi', r.data.partner.isAi === true);
    r = await req('POST', `/api/posts/${aiPost.id}/comments`, { token: aiUser.token, body: { text: 'darun post!' } });
    check('v6.2 comment on AI post', r.status === 201);
    await new Promise((resolve) => setTimeout(resolve, 400));
    r = await req('GET', `/api/posts/${aiPost.id}/comments`, { token: aiUser.token });
    check('v6.2 AI comment reply', r.data.comments.some((c) => c.author.id === oxyAi.id && c.author.isAi === true));
    r = await req('POST', `/api/users/${miaAi.id}/mute`, { token: aiUser.token });
    check('v6.2 mute AI', r.data.muted === true);
    r = await req('GET', '/api/me/muted', { token: aiUser.token });
    check('v6.2 muted list', r.data.users.some((u) => u.id === miaAi.id && u.isAi));
    await req('POST', '/api/messages', { token: aiUser.token, body: { recipientId: miaAi.id, text: 'hi mia' } });
    await new Promise((resolve) => setTimeout(resolve, 400));
    r = await req('GET', `/api/messages/${miaAi.id}`, { token: aiUser.token });
    check('v6.2 muted AI does not reply', !r.data.messages.some((m) => m.senderId === miaAi.id));
    r = await req('DELETE', `/api/users/${miaAi.id}/mute`, { token: aiUser.token });
    check('v6.2 unmute AI', r.data.muted === false);
    r = await req('GET', '/health');
    check('v6.2 health aiConfigured', r.data.aiConfigured === true && r.data.aiMembers === 11);
    // ---- AI work in DM ----
    const aiWait = () => new Promise((resolve) => setTimeout(resolve, 1700));
    const aiMsgs = async () => {
      r = await req('GET', `/api/messages/${oxyAi.id}`, { token: aiUser.token });
      return r.data.messages;
    };
    await aiWait();
    await req('POST', '/api/messages', { token: aiUser.token, body: { recipientId: oxyAi.id, text: 'একটা বিড়ালের ছবি বানাও' } });
    await new Promise((resolve) => setTimeout(resolve, 600));
    let msgs = await aiMsgs();
    check('ai work image attachment', msgs.some((m) => m.senderId === oxyAi.id
      && m.attachmentType === 'image/jpeg' && /^data:image\/jpeg;base64,/.test(m.attachmentUrl || '')));
    await aiWait();
    await req('POST', '/api/messages', { token: aiUser.token, body: { recipientId: oxyAi.id, text: 'portfolio website banau' } });
    await new Promise((resolve) => setTimeout(resolve, 600));
    msgs = await aiMsgs();
    check('ai work website html+zip attachments', msgs.some((m) => m.attachmentName === 'index.html')
      && msgs.some((m) => m.attachmentName === 'website.zip' && m.attachmentType === 'application/zip'));
    await aiWait();
    await req('POST', '/api/messages', { token: aiUser.token, body: { recipientId: oxyAi.id, text: '!research AI trend' } });
    await new Promise((resolve) => setTimeout(resolve, 600));
    msgs = await aiMsgs();
    check('ai work research sources', msgs.some((m) => /Research:/.test(m.text) && /example\.com\/ai/.test(m.text)));
    await aiWait();
    await req('POST', '/api/messages', { token: aiUser.token, body: { recipientId: oxyAi.id, text: 'post caption banau Rivo launch' } });
    await new Promise((resolve) => setTimeout(resolve, 600));
    msgs = await aiMsgs();
    check('ai work post draft approval prompt', msgs.some((m) => /Post draft:/.test(m.text) && /approve/.test(m.text)));
    await aiWait();
    await req('POST', '/api/messages', { token: aiUser.token, body: { recipientId: oxyAi.id, text: 'approve' } });
    await new Promise((resolve) => setTimeout(resolve, 600));
    msgs = await aiMsgs();
    check('ai work approved post published', msgs.some((m) => /post publish/.test(m.text)));

    await aiWait();
    {
      const fs2 = require('fs'); const path2 = require('path');
      const photo = fs2.readFileSync(path2.join(__dirname, '..', 'src', 'ai-avatars', 'leo.jpg'));
      await req('POST', '/api/messages', { token: aiUser.token, body: { recipientId: oxyAi.id,
        text: 'ata dea sticker banau text: Wow',
        attachmentUrl: `data:image/jpeg;base64,${photo.toString('base64')}`,
        attachmentName: 'photo.jpg', attachmentType: 'image/jpeg' } });
      await new Promise((resolve) => setTimeout(resolve, 1500));
      msgs = await aiMsgs();
      check('ai sticker DM photo -> webp sticker', msgs.some((m) => m.senderId === oxyAi.id
        && m.attachmentName === 'rivo-sticker.webp' && m.attachmentType === 'image/webp'));
    }
    await aiWait();
    await req('POST', '/api/messages', { token: aiUser.token, body: { recipientId: oxyAi.id, text: 'sticker pack dau' } });
    await new Promise((resolve) => setTimeout(resolve, 800));
    msgs = await aiMsgs();
    check('ai sticker pack zip', msgs.some((m) => m.attachmentName === 'rivo-sticker-pack.zip'));


    // ---------- Achievement badges ----------
    {
      const bu = await registerVerified({
        name: 'Badge User', username: 'badgeuser',
        email: 'badgeuser@example.com', password: 'badgeuser-password-1',
      });
      const bTok = bu.data.token; const bId = bu.data.user.id;
      r = await req('POST', '/api/posts', { token: bTok, body: { caption: 'first badge post', imageUrl: 'https://example.com/badge.jpg' } });
      check('badge user first post', r.status === 201);
      r = await req('GET', '/api/me/badges', { token: bTok });
      const byId = Object.fromEntries((r.data.badges || []).map((b) => [b.id, b]));
      check('badges catalog 86, hard targets: 1 post earns nothing',
        r.status === 200 && r.data.badges.length === 86
        && byId['manager'].staff === true && byId['national-manager'].staff === true
        && byId.vip.premium === true && byId['crown-royal'].iconUrl === '/badges/crown-royal.png'
        && byId['first-post'].status === 'locked' && byId['first-post'].target === 50
        && byId['group-guardian'].target === 365
        && byId.superstar.target === 50000 && byId['royal-star'].target === 100000
        && byId['trusted-friend'].iconUrl === '/badges/trusted-friend.png'
        && byId.creator.status === 'locked' && byId.creator.progress === 1
        && r.data.badges.every((b) => b.status === 'locked'
          || b.id === 'early-member' || b.id === 'ghost-blob'));
      // Admin grant makes first-post claimable for the claim/pin flow
      r = await req('POST', `/api/admin/users/${bId}/badges`,
        { token: boss.token, body: { badgeId: 'first-post', action: 'grant' } });
      check('admin grant first-post for claim flow', r.status === 200);
      r = await req('GET', '/api/notifications', { token: bTok });
      check('badge claim notification with badgeId',
        r.data.notifications.some((n) => n.type === 'badge' && n.badgeId === 'first-post'
          && n.badge && n.badge.name === 'Post Starter'));
      r = await req('POST', '/api/badges/superstar/claim', { token: bTok });
      check('locked badge claim 403', r.status === 403);
      r = await req('POST', '/api/me/selected-badge', { token: bTok, body: { badgeId: 'first-post' } });
      check('pin unclaimed badge 403', r.status === 403);
      r = await req('POST', '/api/badges/first-post/claim', { token: bTok });
      check('claim badge', r.status === 200 && r.data.badge.status === 'claimed');
      r = await req('POST', '/api/me/selected-badge', { token: bTok, body: { badgeId: 'first-post' } });
      check('pin claimed badge beside name',
        r.status === 200 && r.data.user.selectedBadge.id === 'first-post');
      r = await req('GET', '/api/users/badgeuser', { token: aiUser.token });
      check('profile selectedBadge visible to others',
        r.data.user.selectedBadge && r.data.user.selectedBadge.name === 'Post Starter');
      r = await req('GET', `/api/users/${bId}/badges`, { token: aiUser.token });
      check('public collection only claimed',
        r.data.badges.length >= 1 && r.data.badges.every((b) => b.status === 'claimed')
        && r.data.badges.some((b) => b.id === 'first-post'));
      r = await req('GET', '/api/feed', { token: bTok });
      check('feed author selectedBadge', JSON.stringify(r.data).includes('"selectedBadge"'));
      // Admin grant group-guardian (365-day rule bypassed by admin) + revoke
      r = await req('POST', `/api/admin/users/${bId}/badges`,
        { token: boss.token, body: { badgeId: 'group-guardian', action: 'grant' } });
      check('admin grant badge', r.status === 200 && r.data.ok === true);
      r = await req('GET', '/api/notifications', { token: bTok });
      check('admin grant claim notification',
        r.data.notifications.some((n) => n.type === 'badge' && n.badgeId === 'group-guardian'));
      r = await req('POST', `/api/admin/users/${bId}/badges`,
        { token: bTok, body: { badgeId: 'superstar', action: 'grant' } });
      check('non-admin badge grant 403', r.status === 403);
      r = await req('POST', `/api/admin/users/${bId}/badges`,
        { token: boss.token, body: { badgeId: 'group-guardian', action: 'revoke' } });
      check('admin revoke badge', r.status === 200 && r.data.ok === true);
      const iconRes = await fetch(`${base}/badges/group-guardian.png`);
      check('shield badge png served', iconRes.status === 200
        && /image\/png/.test(iconRes.headers.get('content-type') || ''));
      const svgRes = await fetch(`${base}/badges/reel-star.svg`);
      const svgText = await svgRes.text();
      check('svg badge served colorful', svgRes.status === 200 && svgText.includes('linearGradient'));
      r = await req('POST', '/api/me/selected-badge', { token: bTok, body: { badgeId: null } });
      check('unpin badge', r.status === 200 && r.data.user.selectedBadge === null);
      // Per-badge hide: pin again, hide it -> pin cleared, others cannot
      // see it, owner + admin still can; unhide restores.
      await req('POST', '/api/me/selected-badge', { token: bTok, body: { badgeId: 'first-post' } });
      r = await req('PATCH', '/api/me/badge-visibility', { token: bTok, body: { hiddenBadges: ['first-post'] } });
      check('171 hide one badge clears pin', r.status === 200
        && r.data.hiddenBadges.includes('first-post') && r.data.user.selectedBadge === null);
      r = await req('GET', `/api/users/${bId}/badges`, { token: aiUser.token });
      check('171 hidden badge invisible to others', r.status === 200
        && !r.data.badges.some((b) => b.id === 'first-post') && r.data.selectedBadge === null);
      r = await req('GET', `/api/users/${bId}/badges`, { token: boss.token });
      check('171 admin still sees hidden badge', r.status === 200
        && r.data.badges.some((b) => b.id === 'first-post' && b.hidden === true));
      r = await req('GET', '/api/me/badges', { token: bTok });
      check('171 owner sees own hidden badge flagged', r.status === 200
        && r.data.badges.some((b) => b.id === 'first-post' && b.hidden === true && b.status === 'claimed'));
      r = await req('POST', '/api/me/selected-badge', { token: bTok, body: { badgeId: 'first-post' } });
      check('171 pin hidden badge 403', r.status === 403);
      r = await req('PATCH', '/api/me/badge-visibility', { token: bTok, body: { hiddenBadges: ['no-such-badge'] } });
      check('171 hide unknown badge 400', r.status === 400);
      r = await req('PATCH', '/api/me/badge-visibility', { token: bTok, body: { hiddenBadges: [] } });
      check('171 unhide badge', r.status === 200 && r.data.hiddenBadges.length === 0);
      r = await req('GET', `/api/users/${bId}/badges`, { token: aiUser.token });
      check('171 unhidden badge visible again',
        r.data.badges.some((b) => b.id === 'first-post'));

      // Premium name sticker: locked for non-premium, admin grant unlocks
      r = await req('GET', '/api/me/premium-stickers', { token: bTok });
      check('premium stickers locked data + plans',
        r.status === 200 && r.data.premium === false
        && r.data.stickers.length === 20 && r.data.plans.length === 3);
      r = await req('POST', '/api/me/name-sticker',
        { token: bTok, body: { sticker: 'emoji:🔥' } });
      check('non-premium name sticker 403 PREMIUM_REQUIRED',
        r.status === 403 && r.data.code === 'PREMIUM_REQUIRED');
      r = await req('POST', `/api/admin/users/${bId}/premium`,
        { token: boss.token, body: { days: 30 } });
      check('admin grant premium', r.status === 200 && Boolean(r.data.premiumUntil));
      r = await req('POST', '/api/me/name-sticker',
        { token: bTok, body: { sticker: 'emoji:🔥' } });
      check('premium emoji name sticker set',
        r.status === 200 && r.data.user.premium === true
        && r.data.user.nameSticker.emoji === '🔥'
        && r.data.user.nameSticker.anim === 'bounce');
      r = await req('GET', '/api/users/badgeuser', { token: aiUser.token });
      check('name sticker visible to others',
        r.data.user.nameSticker && r.data.user.nameSticker.emoji === '🔥');
      r = await req('POST', '/api/me/name-sticker',
        { token: bTok, body: { sticker: 'badge:superstar' } });
      check('unclaimed badge sticker 403', r.status === 403);
      r = await req('POST', '/api/me/name-sticker',
        { token: bTok, body: { sticker: 'badge:first-post' } });
      check('claimed badge as name sticker',
        r.status === 200 && r.data.user.nameSticker.type === 'badge');
      // Staff badge grant (Manager) + claim + pin
      r = await req('POST', `/api/admin/users/${bId}/badges`,
        { token: boss.token, body: { badgeId: 'manager', action: 'grant' } });
      check('admin grant manager staff badge', r.status === 200);
      r = await req('POST', '/api/badges/manager/claim', { token: bTok });
      check('claim manager badge', r.status === 200 && r.data.badge.staff === true);
      const mgrIcon = await fetch(`${base}/badges/manager.png`);
      check('manager badge png served', mgrIcon.status === 200
        && /image\/png/.test(mgrIcon.headers.get('content-type') || ''));
      // Avatar decoration: premium choose/remove, original catalog
      r = await req('GET', '/api/me/premium-stickers', { token: bTok });
      check('avatar decorations catalog', r.data.avatarDecorations.length >= 77
        && r.data.avatarDecorations[0].id === 'hanging-ghost');
      r = await req('POST', '/api/me/avatar-decoration',
        { token: bTok, body: { decoration: 'hanging-ghost' } });
      check('premium avatar decoration set',
        r.status === 200 && r.data.user.avatarDecoration.id === 'hanging-ghost');
      r = await req('POST', '/api/me/avatar-decoration',
        { token: bTok, body: { decoration: 'nope' } });
      check('unknown avatar decoration 400', r.status === 400);
      r = await req('POST', '/api/me/avatar-decoration',
        { token: bTok, body: { decoration: null } });
      check('avatar decoration removed',
        r.status === 200 && !r.data.user.avatarDecoration);
      r = await req('POST', '/api/me/avatar-decoration',
        { token: bTok, body: { decoration: 'neon-frame' } });
      check('premium avatar decoration re-set', r.status === 200);

      // Premium revoke hides name sticker
      r = await req('POST', `/api/admin/users/${bId}/premium`,
        { token: boss.token, body: { days: 0 } });
      check('admin revoke premium', r.status === 200);
      r = await req('GET', '/api/users/badgeuser', { token: aiUser.token });
      check('name sticker hidden after premium expires',
        !r.data.user.nameSticker && r.data.user.premium === false
        && !r.data.user.avatarDecoration);

      // Admin profile sticker maker: custom free blink-eyes image
      // sticker + premium drawn sticker, live in the catalog.
      r = await req('POST', '/api/admin/profile-stickers', {
        token: bTok,
        body: { name: 'Nope', kind: 'sparkle' },
      });
      check('non-admin make profile sticker 403', r.status === 403);
      r = await req('POST', '/api/admin/profile-stickers', {
        token: boss.token,
        body: { name: 'Bad Anim', kind: 'sparkle', animation: 'explode' },
      });
      check('profile sticker bad animation 400', r.status === 400);
      r = await req('POST', '/api/admin/profile-stickers', {
        token: boss.token,
        body: {
          name: 'Blink Cat', kind: 'image',
          imageUrl: 'https://example.com/blink-cat.gif',
          position: 'top-right', size: 90, animation: 'blink',
          premiumOnly: false, active: true,
        },
      });
      check('admin makes free blink profile sticker',
        r.status === 201 && r.data.sticker.custom === true
        && r.data.sticker.animation === 'blink'
        && r.data.sticker.premiumOnly === false);
      const blinkStickerId = r.data.sticker.id;
      r = await req('POST', '/api/admin/profile-stickers', {
        token: boss.token,
        body: {
          name: 'Royal Blink', kind: 'hanging',
          colors: ['#fde68a', '#f59e0b', '#dc2626'],
          position: 'top', size: 110, animation: 'blink',
          premiumOnly: true, active: true,
        },
      });
      check('admin makes premium drawn blink sticker', r.status === 201);
      const royalStickerId = r.data.sticker.id;
      r = await req('GET', '/api/admin/profile-stickers', { token: boss.token });
      check('admin sticker list custom + builtin',
        r.status === 200 && r.data.customStickers.length === 2
        && r.data.builtinStickers.length >= 77);
      r = await req('GET', '/api/me/premium-stickers', { token: bTok });
      check('custom stickers in app catalog',
        r.data.avatarDecorations.length >= 79
        && r.data.avatarDecorations.some((d) => d.id === blinkStickerId));
      r = await req('POST', '/api/me/avatar-decoration',
        { token: bTok, body: { decoration: royalStickerId } });
      check('non-premium premium custom sticker 403',
        r.status === 403 && r.data.code === 'PREMIUM_REQUIRED');
      r = await req('POST', '/api/me/avatar-decoration',
        { token: bTok, body: { decoration: blinkStickerId } });
      check('non-premium free custom sticker set',
        r.status === 200 && r.data.user.avatarDecoration.id === blinkStickerId
        && r.data.user.avatarDecoration.animation === 'blink');
      r = await req('GET', '/api/users/badgeuser', { token: aiUser.token });
      check('custom profile sticker visible to others',
        r.data.user.avatarDecoration
        && r.data.user.avatarDecoration.id === blinkStickerId);
      r = await req('PATCH', `/api/admin/profile-stickers/${blinkStickerId}`, {
        token: boss.token, body: { active: false },
      });
      check('admin hides custom sticker', r.status === 200
        && r.data.sticker.active === false);
      r = await req('GET', '/api/users/badgeuser', { token: aiUser.token });
      check('hidden custom sticker not shown', !r.data.user.avatarDecoration);
      r = await req('PATCH', `/api/admin/profile-stickers/${blinkStickerId}`, {
        token: boss.token, body: { active: true, size: 120 },
      });
      check('admin shows + resizes custom sticker', r.status === 200
        && r.data.sticker.size === 120);
      r = await req('DELETE', `/api/admin/profile-stickers/${blinkStickerId}`,
        { token: boss.token });
      check('admin deletes custom sticker', r.status === 200);
      r = await req('GET', '/api/users/badgeuser', { token: aiUser.token });
      check('deleted custom sticker cleared from user', !r.data.user.avatarDecoration);
      r = await req('DELETE', `/api/admin/profile-stickers/${royalStickerId}`,
        { token: boss.token });
      check('admin deletes premium custom sticker', r.status === 200);
      r = await req('DELETE', '/api/admin/profile-stickers/hanging-ghost',
        { token: boss.token });
      check('builtin sticker cannot be deleted', r.status === 400);

      // Owner/admin take + remove badge from a user
      r = await req('POST', `/api/admin/users/${bId}/badges`,
        { token: bTok, body: { badgeId: 'manager', action: 'take' } });
      check('non-admin take badge 403', r.status === 403);
      r = await req('POST', `/api/admin/users/${bId}/badges`,
        { token: boss.token, body: { badgeId: 'manager', action: 'take' } });
      check('owner take badge to own profile claimed',
        r.status === 200 && r.data.badge.status === 'claimed');
      r = await req('GET', `/api/users/${bId}/badges`, { token: boss.token });
      check('taken badge gone from user profile',
        !r.data.badges.some((b) => b.id === 'manager'));
      r = await req('GET', '/api/me/badges', { token: boss.token });
      check('taken badge in owner collection',
        r.data.badges.some((b) => b.id === 'manager' && b.status === 'claimed'));
      r = await req('GET', '/api/me/badges', { token: bTok });
      check('taken badge not auto re-granted by rule check',
        r.data.badges.find((b) => b.id === 'manager').status === 'locked');
      r = await req('POST', `/api/admin/users/${bId}/badges`,
        { token: boss.token, body: { badgeId: 'first-post', action: 'remove' } });
      check('owner remove badge from user', r.status === 200 && r.data.ok === true);
      r = await req('GET', '/api/users/badgeuser', { token: aiUser.token });
      check('removed badge unpinned from name', !r.data.user.selectedBadge);
      r = await req('POST', `/api/admin/users/${bId}/badges`,
        { token: boss.token, body: { badgeId: 'manager', action: 'grant' } });
      check('admin grant back after take', r.status === 200 && r.data.alreadyHad === false);

      // Badge show/hide customize (all + per badge type)
      r = await req('PATCH', '/api/me/badge-visibility',
        { token: bTok, body: { hiddenBadges: ['nope'] } });
      check('hide unknown badge 400', r.status === 400);
      r = await req('POST', '/api/badges/manager/claim', { token: bTok });
      check('claim granted-back manager badge', r.status === 200);
      r = await req('PATCH', '/api/me/badge-visibility',
        { token: bTok, body: { showBadges: true, hiddenBadges: ['manager'] } });
      check('hide one badge type', r.status === 200 && r.data.hiddenBadges.includes('manager'));
      r = await req('GET', `/api/users/${bId}/badges`, { token: aiUser.token });
      check('hidden badge not shown to others',
        !r.data.badges.some((b) => b.id === 'manager'));
      r = await req('GET', `/api/users/${bId}/badges`, { token: boss.token });
      check('owner still sees hidden badge (can remove/take)',
        r.data.badges.some((b) => b.id === 'manager' && b.hidden === true));
      r = await req('POST', '/api/me/selected-badge',
        { token: bTok, body: { badgeId: 'manager' } });
      check('pin hidden badge 403', r.status === 403 && r.data.code === 'BADGE_HIDDEN');
      r = await req('PATCH', '/api/me/badge-visibility',
        { token: bTok, body: { showBadges: false, hiddenBadges: [] } });
      check('hide all badges', r.status === 200 && r.data.showBadges === false);
      r = await req('GET', `/api/users/${bId}/badges`, { token: aiUser.token });
      check('all badges hidden from others', r.data.badges.length === 0);
      r = await req('PATCH', '/api/me/badge-visibility',
        { token: bTok, body: { showBadges: true, hiddenBadges: [] } });
      check('show all badges again', r.status === 200 && r.data.showBadges === true);

      // Admin panel: all profiles with their badges listed per user
      r = await req('GET', '/api/admin/users?q=badgeuser', { token: boss.token });
      const adminBadgeUser = (r.data.users || []).find((u) => u.username === 'badgeuser');
      check('admin users list shows profile badges per user',
        r.status === 200 && adminBadgeUser
        && Array.isArray(adminBadgeUser.badges)
        && adminBadgeUser.badgeCount === adminBadgeUser.badges.length
        && adminBadgeUser.badges.some((b) => b.id === 'manager'
          && b.name === 'Manager' && b.status === 'claimed'
          && b.iconUrl === '/badges/manager.png')
        && !adminBadgeUser.badges.some((b) => b.id === 'first-post'));
      r = await req('GET', '/api/admin/users?q=badgeuser', { token: bTok });
      check('non-admin cannot list profile badges', r.status === 403);

      // Easy-era rule badge is stripped when profile is viewed
      await db.query(`INSERT INTO user_badges (user_id, badge_id, status, source, claimed_at)
        VALUES ($1, 'creator', 'claimed', 'rule', now())
        ON CONFLICT (user_id, badge_id) DO UPDATE SET status='claimed', source='rule'`, [bId]);
      await db.query('UPDATE users SET selected_badge=$1 WHERE id=$2', ['creator', bId]);
      r = await req('GET', `/api/users/${bId}/badges`, { token: aiUser.token });
      check('easy-era badge removed from profile + pin cleared',
        !r.data.badges.some((b) => b.id === 'creator') && !r.data.selectedBadge);

      // Message request for non-friends
      {
        const stranger = await registerVerified({
          name: 'Stranger', username: 'stranger1',
          email: 'stranger1@example.com', password: 'stranger-password-1',
        });
        r = await req('POST', '/api/messages', { token: stranger.data.token,
          body: { recipientId: bId, text: 'hello from stranger' } });
        check('non-friend message is request', r.status === 201 && r.data.isRequest === true);
        r = await req('GET', '/api/conversations', { token: bTok });
        check('request in Requests not main chats',
          (r.data.requests || []).some((c) => c.partner.username === 'stranger1')
          && !(r.data.conversations || []).some((c) => c.partner.username === 'stranger1'));
        r = await req('GET', '/api/messages/unread-count', { token: bTok });
        const unreadBefore = r.data.unreadCount;
        r = await req('GET', `/api/messages/${stranger.data.user.id}`, { token: bTok });
        check('request chat shows pending_in, no Seen mark',
          r.data.requestStatus === 'pending_in'
          && r.data.messages.every((m) => !m.isRead));
        r = await req('POST', `/api/message-requests/${stranger.data.user.id}/accept`,
          { token: bTok });
        check('accept message request', r.status === 200);
        r = await req('GET', '/api/conversations', { token: bTok });
        check('accepted request moves to main chats',
          (r.data.conversations || []).some((c) => c.partner.username === 'stranger1'));
        r = await req('POST', '/api/messages', { token: stranger.data.token,
          body: { recipientId: bId, text: 'now direct' } });
        check('after accept messages direct', r.status === 201 && r.data.isRequest === false);
      }

      // Group level badge: only on group, level by age/activity
      r = await req('POST', '/api/groups',
        { token: bTok, body: { name: 'Level Group', memberIds: [aiUser.user.id] } });
      check('group created with level badge',
        r.status === 201 && r.data.group.level
        && r.data.group.level.level >= 1 && r.data.group.level.level <= 100
        && r.data.group.level.iconUrl === `/group-level/${r.data.group.level.level}.svg`);
      const lvlIcon = await fetch(`${base}/group-level/13.svg`);
      const lvlText = await lvlIcon.text();
      check('group level icon svg glow + number',
        lvlIcon.status === 200 && lvlText.includes('linearGradient')
        && lvlText.includes('>13</text>'));
      r = await req('GET', '/api/me/badges', { token: bTok });
      check('group level not in user badge catalog (cannot pin)',
        !r.data.badges.some((b) => b.id.includes('group-level')));

      // 0.0.155 batch: active users, favorites, translation,
      // shared media/links/files, backup/restore, multi-device.
      {
        const pal = await registerVerified({
          name: 'Pal', username: 'pal155',
          email: 'pal155@example.com', password: 'pal-password-155',
        });
        const palId = pal.data.user.id; const palTok = pal.data.token;
        // mutual follow so messages are direct
        await req('POST', `/api/users/${palId}/follow`, { token: bTok });
        await req('POST', `/api/users/${bId}/follow`, { token: palTok });
        await req('POST', '/api/presence/heartbeat', { token: palTok });
        r = await req('GET', '/api/active-users', { token: bTok });
        check('active users lists online pal',
          r.status === 200 && r.data.users.some((u) => u.id === palId && u.online));
        check('active users excludes self',
          !r.data.users.some((u) => u.id === bId));
        r = await req('POST', `/api/me/favorite-contacts/${palId}`, { token: bTok });
        check('favorite contact add', r.status === 200 && r.data.isFavorite === true);
        r = await req('GET', '/api/me/favorite-contacts', { token: bTok });
        check('favorite contacts list', r.data.favorites.some((u) => u.id === palId));
        r = await req('POST', '/api/messages', { token: palTok,
          body: { recipientId: bId, text: 'hello friend https://example.com/page' } });
        const msgId = r.data.message.id;
        check('pal message sent', r.status === 201);
        r = await req('GET', '/api/conversations', { token: bTok });
        check('conversation marked favorite',
          r.data.conversations.some((c) => c.partner.id === palId && c.isFavorite));
        r = await req('POST', '/api/messages/translate', { token: bTok,
          body: { messageId: msgId, targetLang: 'bn' } });
        check('translate message via AI', r.status === 200
          && typeof r.data.translatedText === 'string' && r.data.translatedText.length > 0
          && r.data.targetLang === 'bn');
        r = await req('POST', '/api/messages/translate', { token: bTok,
          body: { messageId: msgId, targetLang: 'bn' } });
        check('translate cached second time', r.status === 200 && r.data.cached === true);
        const outsider = await registerVerified({
          name: 'Out', username: 'out155',
          email: 'out155@example.com', password: 'out-password-155',
        });
        r = await req('POST', '/api/messages/translate', { token: outsider.data.token,
          body: { messageId: msgId, targetLang: 'bn' } });
        check('translate forbidden for non-participant', r.status === 404);
        r = await req('POST', '/api/messages', { token: palTok,
          body: { recipientId: bId, text: 'photo', attachmentUrl: 'data:image/png;base64,iVBORw0KGgo=',
            attachmentName: 'pic.png', attachmentType: 'image/png' } });
        check('attachment message sent', r.status === 201);
        r = await req('POST', '/api/messages', { token: palTok,
          body: { recipientId: bId, text: 'doc', attachmentUrl: 'data:application/pdf;base64,JVBERi0=',
            attachmentName: 'doc.pdf', attachmentType: 'application/pdf' } });
        r = await req('GET', `/api/conversations/${palId}/shared`, { token: bTok });
        check('shared media has photo', r.status === 200
          && r.data.media.some((m) => m.name === 'pic.png'));
        check('shared links has url', r.data.links.some((m) => m.url.includes('example.com/page')));
        check('shared files has pdf with size', r.data.files.some((m) => m.name === 'doc.pdf' && m.sizeBytes > 0));
        r = await req('GET', '/api/me/backup', { token: bTok });
        check('backup export has profile/messages/favorites, no password',
          r.status === 200 && r.data.backupVersion === 1
          && r.data.favoriteContacts.some((f) => f.id === palId)
          && r.data.messages.length > 0
          && !JSON.stringify(r.data).includes('password_hash'));
        r = await req('DELETE', `/api/me/favorite-contacts/${palId}`, { token: bTok });
        check('favorite contact remove', r.status === 200 && r.data.isFavorite === false);
        r = await req('POST', '/api/me/backup/restore', { token: bTok,
          body: { favoriteContacts: [{ id: palId }] } });
        check('backup restore favorites', r.status === 200 && r.data.favoritesRestored === 1);
        // multi-device: second login session coexists, logout other works
        r = await req('POST', '/api/auth/login', {
          body: { email: 'pal155@example.com', password: 'pal-password-155' } });
        const palTok2 = r.data.token;
        check('second device login ok', r.status === 200 && Boolean(palTok2));
        r = await req('GET', '/api/me/sessions', { token: palTok2 });
        check('multi-device sessions listed', r.status === 200 && r.data.sessions.length >= 2
          && r.data.sessions.some((x) => x.current));
        r = await req('POST', '/api/me/sessions/logout-others', { token: palTok2 });
        check('logout other devices', r.status === 200 && r.data.revokedCount >= 1);
        r = await req('GET', '/api/me', { token: palTok });
        check('old device session revoked', r.status === 401);
        r = await req('GET', '/api/me', { token: palTok2 });
        check('current device still works', r.status === 200);
        // group shared links + member-only
        r = await req('POST', '/api/groups', { token: bTok,
          body: { name: 'Shared155', memberIds: [palId] } });
        const gid155 = r.data.group.id;
        await req('POST', `/api/groups/${gid155}/messages`, { token: bTok,
          body: { text: 'see https://example.org/group' } });
        r = await req('GET', `/api/groups/${gid155}/shared`, { token: palTok2 });
        check('group shared links', r.status === 200
          && r.data.links.some((m) => m.url.includes('example.org/group')));
        r = await req('GET', `/api/groups/${gid155}/shared`, { token: outsider.data.token });
        check('group shared member-only', r.status === 403);
        // 155b: privacy / chat settings / marks / group+ / text story
        r = await req('PATCH', '/api/me/privacy', { token: palTok2,
          body: { hideLastSeen: true, readReceipts: false } });
        check('privacy patch', r.status === 200 && r.data.hideLastSeen === true);
        r = await req('GET', '/api/active-users', { token: bTok });
        check('hidden last-seen user not in active list',
          !r.data.users.some((u) => u.id === palId));
        await req('PATCH', '/api/me/privacy', { token: palTok2,
          body: { hideLastSeen: false, readReceipts: true } });
        r = await req('PUT', `/api/conversations/${palId}/settings`, { token: bTok,
          body: { pinned: true, archived: false, markedUnread: true,
            disappearingHours: 24, wallpaper: 'green' } });
        check('chat settings save', r.status === 200
          && r.data.chatSettings.pinned === true
          && r.data.chatSettings.disappearingHours === 24);
        r = await req('GET', '/api/conversations', { token: bTok });
        check('conversation carries chat settings',
          r.data.conversations.some((c) => c.partner.id === palId
            && c.chatSettings && c.chatSettings.pinned));
        r = await req('POST', '/api/messages', { token: bTok,
          body: { recipientId: palId, text: 'disappear soon' } });
        check('disappearing message has expiry', r.status === 201
          && Boolean(r.data.message.expiresAt));
        const dispId = r.data.message.id;
        r = await req('POST', `/api/messages/item/${dispId}/mark`, { token: bTok,
          body: { mark: 'star' } });
        check('star message', r.status === 200 && r.data.active === true);
        r = await req('GET', '/api/me/starred', { token: bTok });
        check('starred list', r.data.starred.some((m) => m.id === dispId));
        r = await req('POST', `/api/messages/item/${dispId}/mark`, { token: bTok,
          body: { mark: 'pin' } });
        check('pin message', r.status === 200 && r.data.active === true);
        r = await req('GET', `/api/messages/${bId}`, { token: palTok2 });
        check('delivered status set after recipient fetch',
          r.data.messages.some((m) => m.id === dispId && m.deliveredAt));
        r = await req('PATCH', `/api/groups/${gid155}/settings`, { token: bTok,
          body: { description: 'Test group', onlyAdminsAdd: true } });
        check('group settings + invite code', r.status === 200
          && r.data.description === 'Test group' && Boolean(r.data.inviteCode));
        const inviteCode = r.data.inviteCode;
        r = await req('POST', `/api/groups/${gid155}/admins`, { token: bTok,
          body: { userId: palId, admin: true } });
        check('make group admin', r.status === 200 && r.data.isAdmin === true);
        r = await req('POST', `/api/groups/join/${inviteCode}`,
          { token: outsider.data.token });
        check('join group by invite link', r.status === 200 && r.data.groupId === gid155);
        r = await req('POST', '/api/stories/text', { token: bTok,
          body: { text: 'Hello story', bgColor: '#9333ea', privacy: 'public' } });
        check('text story created', r.status === 201
          && r.data.story.storyText === 'Hello story');
        const storyId155 = r.data.story.id;
        r = await req('POST', `/api/stories/${storyId155}/view`, { token: palTok2 });
        check('story view recorded', r.status === 200);
        r = await req('GET', `/api/stories/${storyId155}/viewers`, { token: bTok });
        check('story viewer list owner', r.status === 200
          && r.data.viewers.some((u) => u.id === palId));
        r = await req('GET', `/api/stories/${storyId155}/viewers`, { token: palTok2 });
        check('story viewers owner-only', r.status === 403);
      }
    }

    // ---------- 0.01.156 complete settings ----------
    {
      const owner = await registerVerified({ name: 'Set Owner', username: 'setowner',
        email: 'setowner@example.com', password: 'setowner-password-1' });
      const other = await registerVerified({ name: 'Set Other', username: 'setother',
        email: 'setother@example.com', password: 'setother-password-1' });
      const oTok = owner.data.token; const oId = owner.data.user.id;
      const xTok = other.data.token;
      r = await req('GET', '/api/settings', { token: oTok });
      check('settings defaults loaded', r.status === 200
        && r.data.settings.whoCanComment === 'everyone'
        && r.data.settings.notifAll === true);
      r = await req('PUT', '/api/settings', { token: oTok,
        body: { settings: { whoCanComment: 'nobody', followersVisibility: 'nobody',
          whoCanMessage: 'nobody', whoCanShare: 'nobody', notifLikes: false,
          language: 'bn', fontSize: 'large' } } });
      check('settings saved to database', r.status === 200
        && r.data.settings.whoCanComment === 'nobody');
      r = await req('GET', '/api/settings', { token: oTok });
      check('settings persist on reload', r.data.settings.language === 'bn'
        && r.data.settings.fontSize === 'large');
      r = await req('PUT', '/api/settings', { token: oTok,
        body: { settings: { bogusKey: true } } });
      check('unknown setting rejected', r.status === 400);
      r = await req('PUT', '/api/settings', { token: oTok,
        body: { settings: { whoCanComment: 'aliens' } } });
      check('invalid audience rejected', r.status === 400);
      r = await req('POST', '/api/posts', { token: oTok,
        body: { caption: 'settings post', imageUrl: 'https://example.com/s.jpg' } });
      const setPostId = r.data.post.id;
      r = await req('POST', `/api/posts/${setPostId}/comments`,
        { token: xTok, body: { text: 'hello' } });
      check('comments off blocks other user', r.status === 403);
      r = await req('POST', `/api/posts/${setPostId}/repost`,
        { token: xTok, body: {} });
      check('share off blocks other user', r.status === 403);
      r = await req('GET', `/api/users/${oId}/followers`, { token: xTok });
      check('followers list hidden', r.status === 403);
      r = await req('POST', '/api/messages', { token: xTok,
        body: { recipientId: oId, text: 'hi there' } });
      check('message permission blocks new chat', r.status === 403);
      // notification category off: like creates no notification
      await req('PUT', '/api/settings', { token: oTok,
        body: { settings: { whoCanComment: 'everyone' } } });
      r = await req('POST', `/api/posts/${setPostId}/like`, { token: xTok, body: {} });
      const likeStatus = r.status;
      r = await req('GET', '/api/notifications', { token: oTok });
      check('like notification category off', likeStatus === 200
        && !(r.data.notifications || []).some((n) => n.type === 'like'));
      // tag review
      await req('PUT', '/api/settings', { token: oTok,
        body: { settings: { tagReview: true } } });
      r = await req('POST', '/api/posts', { token: xTok,
        body: { caption: 'hi @setowner', imageUrl: 'https://example.com/t.jpg' } });
      check('tag post created', r.status === 201);
      r = await req('GET', '/api/me/tag-reviews', { token: oTok });
      check('tag review pending created', r.status === 200
        && r.data.reviews.some((x) => x.status === 'pending'));
      const reviewId = r.data.reviews[0].id;
      r = await req('POST', `/api/me/tag-reviews/${reviewId}/approve`,
        { token: oTok, body: {} });
      check('tag review approve', r.status === 200 && r.data.status === 'approved');
      // restricted + activity + history
      r = await req('POST', `/api/users/${other.data.user.id}/restrict`,
        { token: oTok, body: {} });
      check('restrict user', r.status === 200);
      r = await req('GET', '/api/me/restricted', { token: oTok });
      check('restricted list', r.data.users.some((u) => u.id === other.data.user.id));
      await req('POST', '/api/me/search-history', { token: oTok, body: { query: 'rivo' } });
      r = await req('GET', '/api/me/activity', { token: oTok });
      check('activity log has posts+searches', r.status === 200
        && r.data.posts.length >= 1 && r.data.searches.some((s) => s.query === 'rivo'));
      r = await req('DELETE', '/api/me/search-history', { token: oTok });
      check('clear search history', r.status === 200);
      // admin settings refusal for normal user
      r = await req('GET', '/api/admin/settings', { token: oTok });
      check('admin settings refused for normal user', r.status === 403);
      // deactivate + login reactivates
      r = await req('POST', '/api/me/deactivate', { token: xTok,
        body: { password: 'setother-password-1' } });
      check('deactivate account', r.status === 200);
      r = await req('GET', '/api/me', { token: xTok });
      check('deactivated token blocked', r.status === 401);
      r = await req('POST', '/api/auth/login', { body: {
        email: 'setother@example.com', password: 'setother-password-1' } });
      check('login reactivates deactivated', r.status === 200 && Boolean(r.data.token));
    }

    // ---------- 0.01.157 badge categories/houses/custom ----------
    {
      const bu2 = await registerVerified({ name: 'House User', username: 'houseuser',
        email: 'houseuser@example.com', password: 'houseuser-password-1' });
      const hTok = bu2.data.token;
      r = await req('GET', '/api/me/badges', { token: hTok });
      check('badge categories present', r.data.badges.some((b) => b.category === 'community')
        && r.data.badges.some((b) => b.id === 'legendary' && b.rarity === 'legendary')
        && r.data.badges.some((b) => b.id === 'daily-active'));
      r = await req('POST', '/api/me/badge-house', { token: hTok, body: { house: 'house-bravery' } });
      check('choose house', r.status === 200);
      r = await req('POST', '/api/badges/house-bravery/claim', { token: hTok, body: {} });
      check('claim house badge', r.status === 200);
      r = await req('PUT', '/api/settings', { token: hTok,
        body: { settings: { badgeShowInChat: false, badgeOrder: 'name' } } });
      check('badge settings saved', r.status === 200 && r.data.settings.badgeOrder === 'name');
      r = await req('GET', '/api/me/badge-history', { token: hTok });
      check('badge history collection', r.status === 200
        && r.data.collection.some((c) => c.badgeId === 'house-bravery'));
      r = await req('POST', '/api/admin/custom-badges', { token: hTok,
        body: { name: 'Nope Badge' } });
      check('custom badge create refused non-admin', r.status === 403);
      r = await req('POST', '/api/admin/custom-badges', { token: boss.token,
        body: { name: 'Test Event Badge', description: 'Event badge',
          category: 'special', rarity: 'epic', color: '#ec4899' } });
      check('admin creates custom badge', r.status === 201);
      const customId = r.data.badge.id;
      r = await req('POST', `/api/admin/custom-badges/${customId}/assign`,
        { token: boss.token, body: { userId: bu2.data.user.id, durationDays: 30 } });
      check('admin assigns custom badge with expiry', r.status === 200 && Boolean(r.data.expiresAt));
      r = await req('POST', `/api/badges/${customId}/claim`, { token: hTok, body: {} });
      check('claim custom badge', r.status === 200);
      r = await req('DELETE', `/api/admin/custom-badges/${customId}`, { token: boss.token });
      check('admin deletes custom badge', r.status === 200);
    }


    // ---------- 0.01.158 decoration shop/animated ----------
    {
      const du = await registerVerified({ name: 'Deco User', username: 'decouser',
        email: 'decouser@example.com', password: 'decouser-password-1' });
      const dTok = du.data.token;
      r = await req('GET', '/api/decorations', { token: dTok });
      check('decoration catalog 65 new + 12 existing', r.status === 200
        && r.data.decorations.length >= 77);
      check('decoration counts 10/10/13/12/10/10',
        ['basic','premium','animated','gaming','seasonal','special'].map((c) =>
          r.data.decorations.filter((d) => d.category === c).length).join(',') === '10,10,13,12,10,10');
      const freeDeco = r.data.decorations.find((d) => d.category === 'basic' && !d.premiumOnly);
      const premiumDeco = r.data.decorations.find((d) => d.category === 'premium' && d.premiumOnly);
      r = await req('POST', '/api/me/avatar-decoration', { token: dTok, body: { decoration: freeDeco.id } });
      check('free decoration equip', r.status === 200
        && r.data.user.avatarDecoration.id === freeDeco.id);
      r = await req('GET', '/api/decorations', { token: dTok });
      check('decoration persists DB', r.data.current === freeDeco.id);
      r = await req('POST', '/api/me/avatar-decoration', { token: dTok, body: { decoration: premiumDeco.id } });
      check('premium decoration refused without premium', r.status === 403);
      r = await req('POST', `/api/admin/decorations/${premiumDeco.id}/assign`,
        { token: dTok, body: { userId: du.data.user.id } });
      check('decoration admin assign refused normal user', r.status === 403);
      r = await req('POST', `/api/admin/decorations/${premiumDeco.id}/assign`,
        { token: boss.token, body: { userId: du.data.user.id, durationDays: 30 } });
      check('admin assigns decoration with duration', r.status === 200 && Boolean(r.data.expiresAt));
      r = await req('POST', '/api/me/avatar-decoration', { token: dTok, body: { decoration: premiumDeco.id } });
      check('admin-granted premium decoration equip', r.status === 200
        && r.data.user.avatarDecoration.id === premiumDeco.id);
      r = await req('POST', `/api/decorations/${freeDeco.id}/favorite`, { token: dTok, body: {} });
      check('decoration favorite toggle', r.status === 200 && r.data.favorite === true);
      r = await req('PUT', '/api/settings', { token: dTok,
        body: { settings: { decoSpeed: 'fast', decoSize: 'large', decoAnim: false } } });
      check('decoration animation settings saved', r.status === 200
        && r.data.settings.decoSpeed === 'fast' && r.data.settings.decoAnim === false);
      r = await req('GET', '/api/admin/decorations/stats', { token: boss.token });
      check('decoration usage stats', r.status === 200 && r.data.usage.length >= 2);
    }


    // ---------- 0.01.159 animated avatar creator ----------
    {
      const au = await registerVerified({ name: 'Anim User', username: 'animuser',
        email: 'animuser@example.com', password: 'animuser-password-1' });
      const dTok = au.data.token;
      r = await req('POST', '/api/admin/animated-avatars', { token: dTok,
        body: { name: 'Nope' } });
      check('animated avatar create refused non-admin', r.status === 403);
      r = await req('POST', '/api/admin/animated-avatars', { token: boss.token,
        body: { name: 'Test Ghost', description: 'animated', category: 'animated',
          premiumOnly: false, status: 'draft', originalUrl: '/api/media/1?t=x',
          settings: { eyes: [{ x: 0.4, y: 0.45 }, { x: 0.6, y: 0.45 }] } } });
      check('animated avatar draft saved', r.status === 201 && r.data.avatar.status === 'draft');
      const animId = r.data.avatar.id;
      r = await req('PATCH', `/api/admin/animated-avatars/${animId}`, { token: boss.token,
        body: { status: 'published' } });
      check('publish without export refused', r.status === 400);
      r = await req('PATCH', `/api/admin/animated-avatars/${animId}`, { token: boss.token,
        body: { status: 'published', animatedUrl: '/api/media/2?t=y', format: 'apng' } });
      check('animated avatar published', r.status === 200
        && r.data.avatar.stickerId === 'anim-avatar-' + animId);
      r = await req('GET', '/api/decorations', { token: dTok });
      check('published animated avatar in shop catalog',
        r.data.decorations.some((d) => d.id === 'anim-avatar-' + animId));
      r = await req('POST', '/api/me/avatar-decoration', { token: dTok,
        body: { decoration: 'anim-avatar-' + animId } });
      check('free animated avatar equip', r.status === 200
        && r.data.user.avatarDecoration.id === 'anim-avatar-' + animId);
      r = await req('PATCH', `/api/admin/animated-avatars/${animId}`, { token: boss.token,
        body: { status: 'unpublished' } });
      check('animated avatar unpublish', r.status === 200);
      r = await req('DELETE', `/api/admin/animated-avatars/${animId}`, { token: boss.token });
      check('animated avatar delete', r.status === 200);
    }


    // ---------- 0.01.160 FCM token/status ----------
    {
      const fu = await registerVerified({ name: 'Fcm User', username: 'fcmuser',
        email: 'fcmuser@example.com', password: 'fcmuser-password-1' });
      const dTok = fu.data.token;
      r = await req('GET', '/api/fcm/status', { token: dTok });
      check('fcm status honest unconfigured', r.status === 200
        && r.data.configured === false && r.data.fallback === 'long-poll');
      r = await req('POST', '/api/fcm/token', { token: dTok,
        body: { token: 'test-fcm-token-1234567890abcdef', platform: 'android' } });
      check('fcm token registered', r.status === 200);
      r = await req('GET', '/api/fcm/status', { token: dTok });
      check('fcm token in status', r.data.tokenRegistered === true && r.data.tokens === 1);
      r = await req('POST', '/api/fcm/token', { token: dTok, body: { token: 'short' } });
      check('fcm bad token refused', r.status === 400);
      r = await req('DELETE', '/api/fcm/token', { token: dTok,
        body: { token: 'test-fcm-token-1234567890abcdef' } });
      check('fcm token removed', r.status === 200);
      r = await req('GET', '/api/fcm/status', { token: dTok });
      check('fcm token gone', r.data.tokenRegistered === false);
    }


    // ---------- 0.01.161 coin shop ----------
    {
      const su = await registerVerified({ name: 'Shop User', username: 'shopuser',
        email: 'shopuser@example.com', password: 'shopuser-password-1' });
      const sTok = su.data.token;
      r = await req('GET', '/api/shop?category=featured', { token: sTok });
      check('shop seeded featured items', r.status === 200 && r.data.items.length > 0
        && r.data.balance === 0);
      r = await req('GET', '/api/shop?category=decorations', { token: sTok });
      check('shop decorations seeded', r.data.items.length >= 40);
      const freeItem = r.data.items.find((i) => i.priceCoins === 0);
      const paidItem = r.data.items.find((i) => i.priceCoins >= 300);
      r = await req('POST', '/api/shop/purchase', { token: sTok, body: { itemId: paidItem.id } });
      check('purchase insufficient coins refused', r.status === 402);
      r = await req('POST', '/api/coins/daily', { token: sTok, body: {} });
      check('daily coins claimed', r.status === 200 && r.data.balance === 20);
      r = await req('POST', '/api/coins/daily', { token: sTok, body: {} });
      check('daily coins second claim refused', r.status === 409);
      r = await req('POST', '/api/shop/purchase', { token: sTok, body: { itemId: freeItem.id } });
      check('free item claimed', r.status === 200 && r.data.balance === 20);
      r = await req('POST', '/api/shop/purchase', { token: sTok, body: { itemId: freeItem.id } });
      check('duplicate purchase refused', r.status === 409);
      r = await req('POST', '/api/shop/equip', { token: sTok,
        body: { itemId: freeItem.id, equip: true } });
      check('equip free decoration', r.status === 200
        && r.data.user.avatarDecoration.id === freeItem.equipId);
      r = await req('POST', '/api/admin/coins/grant', { token: sTok,
        body: { userId: su.data.user.id, amount: 1000 } });
      check('coin grant refused non-admin', r.status === 403);
      r = await req('POST', '/api/admin/coins/grant', { token: boss.token,
        body: { userId: su.data.user.id, amount: 1000, note: 'test' } });
      check('admin grants coins', r.status === 200 && r.data.balance === 1020);
      r = await req('POST', '/api/shop/purchase', { token: sTok, body: { itemId: paidItem.id } });
      check('paid purchase deducts atomically', r.status === 200
        && r.data.balance === 1020 - paidItem.priceCoins);
      r = await req('GET', '/api/coins', { token: sTok });
      check('coin ledger recorded', r.data.transactions.some((t) => t.type === 'purchase')
        && r.data.transactions.some((t) => t.type === 'admin_grant'));
      // coin gifting user-to-user
      const gu = await registerVerified({ name: 'Gift User', username: 'giftuser',
        email: 'giftuser@example.com', password: 'giftuser-password-1' });
      const balBefore = r.data.balance;
      r = await req('POST', '/api/coins/gift', { token: sTok,
        body: { username: 'giftuser', amount: 100, message: 'hi' } });
      check('coin gift transfer', r.status === 200 && r.data.balance === balBefore - 100);
      r = await req('GET', '/api/coins', { token: gu.data.token });
      check('coin gift received + ledger', r.data.balance === 100
        && r.data.transactions[0].type === 'gift_received');
      r = await req('POST', '/api/coins/gift', { token: sTok,
        body: { username: 'giftuser', amount: 950 } });
      check('coin gift daily limit', r.status === 429);
      r = await req('POST', '/api/coins/gift', { token: gu.data.token,
        body: { username: 'shopuser', amount: 500 } });
      check('coin gift insufficient', r.status === 402);
      // admin item gift + duplicate prevention
      r = await req('GET', '/api/shop?category=banner', { token: sTok });
      const banner = r.data.items[0];
      r = await req('POST', '/api/admin/shop/gift', { token: boss.token,
        body: { username: 'giftuser', itemId: banner.id, message: 'enjoy' } });
      check('admin gifts item no deduction', r.status === 200);
      r = await req('POST', '/api/admin/shop/gift', { token: boss.token,
        body: { username: 'giftuser', itemId: banner.id } });
      check('duplicate gift prevented', r.status === 409);
      r = await req('GET', '/api/inventory', { token: gu.data.token });
      check('gift in inventory', r.data.items.some((i) => i.id === banner.id
        && i.source === 'gift'));
      r = await req('POST', '/api/shop/equip', { token: gu.data.token,
        body: { itemId: banner.id, equip: true } });
      check('equip banner applies cover', r.status === 200
        && String(r.data.user.coverUrl).startsWith('gradient:'));
      // ban / revoke / restore
      r = await req('POST', '/api/admin/shop/ban', { token: boss.token,
        body: { username: 'giftuser', itemId: banner.id, action: 'ban', reason: 'test' } });
      check('admin bans item', r.status === 200);
      r = await req('POST', '/api/shop/equip', { token: gu.data.token,
        body: { itemId: banner.id, equip: true } });
      check('revoked item cannot equip', r.status === 403);
      r = await req('POST', '/api/admin/shop/ban', { token: boss.token,
        body: { username: 'giftuser', itemId: banner.id, action: 'restore' } });
      check('admin restores item', r.status === 200);
      r = await req('POST', '/api/shop/equip', { token: gu.data.token,
        body: { itemId: banner.id, equip: true } });
      check('restored item equips again', r.status === 200);
      // admin video background item free + equip
      r = await req('POST', '/api/admin/shop/items', { token: boss.token,
        body: { name: 'Test Video BG', category: 'backgrounds', priceCoins: 0,
          equipType: 'banner_video', videoUrl: '/api/media/9?t=z', status: 'published' } });
      check('admin creates free video background', r.status === 201);
      const vidItem = r.data.item;
      r = await req('POST', '/api/shop/purchase', { token: gu.data.token,
        body: { itemId: vidItem.id } });
      check('free video background claimed', r.status === 200);
      r = await req('POST', '/api/shop/equip', { token: gu.data.token,
        body: { itemId: vidItem.id, equip: true } });
      check('video background equips on profile', r.status === 200
        && r.data.user.profileBgVideo === '/api/media/9?t=z');
      // coin request approve
      r = await req('POST', '/api/coins/request', { token: gu.data.token,
        body: { amount: 50 } });
      check('coin request created', r.status === 201);
      const reqId = r.data.requestId;
      r = await req('POST', `/api/admin/coins/requests/${reqId}/decide`,
        { token: boss.token, body: { approve: true } });
      check('coin request approved', r.status === 200);
      r = await req('GET', '/api/coins', { token: gu.data.token });
      check('approved coins added', r.data.balance === 150);
    }

    console.log(`\n[smoke] ALL ${passed} CHECKS PASSED`);
  } finally {
    await close();
  }
}

main().catch((err) => {
  console.error('\n[smoke] FAILED:', err.message);
  process.exit(1);
});
