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
 * Run: npm test
 */

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'smoke-test-secret';
delete process.env.DATABASE_URL;
delete process.env.GOOGLE_CLIENT_ID;
delete process.env.TURN_URL;
delete process.env.TURN_USERNAME;
delete process.env.TURN_CREDENTIAL;
delete process.env.STUN_URL;
delete process.env.BREVO_API_KEY;
delete process.env.EMAIL_FROM;
// Env-admin bootstrap under test: user "bossadmin" is admin via env.
process.env.ADMIN_USERNAME = 'bossadmin';
// The admin/password section makes many auth calls from one IP; the
// production defaults (30 auth / 5 forgot per 15 min) would 429 it.
process.env.AUTH_RATE_LIMIT_MAX = '300';
process.env.FORGOT_RATE_LIMIT_MAX = '50';

const assert = require('assert');
const jwt = require('jsonwebtoken');
const { io: ioClient } = require('socket.io-client');
const { createApp } = require('../src/app');
const { applyMigrations } = require('../src/db');

let passed = 0;
function check(name, condition) {
  assert.ok(condition, `FAILED: ${name}`);
  passed += 1;
  console.log(`  ok - ${name}`);
}

async function main() {
  // Fake Google verifier: maps fake tokens to Google payloads.
  const fakeGooglePayloads = {
    'fake-token-new': {
      sub: 'google-sub-123', email: 'carol@example.com', email_verified: true,
      name: 'Carol Google', picture: 'https://example.com/carol.png',
    },
    'fake-token-link': {
      sub: 'google-sub-456', email: 'alice@example.com', email_verified: true,
      name: 'Alice A', picture: null,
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
    await oldPool.end();
  }

  // Injected mailer captures forgot-password emails (no Brevo calls).
  const sentEmails = [];
  const mailer = async (msg) => { sentEmails.push(msg); return { sent: true }; };

  const { server, db, close } = await createApp({ verifyGoogleToken, mailer });
  await new Promise((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  console.log(`[smoke] server at ${base}`);

  async function req(method, path, { token, body } = {}) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  }

  try {
    // Health
    let r = await req('GET', '/health');
    check('health ok', r.status === 200 && r.data.ok === true);

    // Register Alice + Bob
    r = await req('POST', '/api/auth/register', {
      body: { name: 'Alice A', username: 'alice', email: 'alice@example.com', password: 'alice-password-1' },
    });
    check('register alice 201 + token', r.status === 201 && Boolean(r.data.token));
    check('password never returned', !JSON.stringify(r.data).includes('password'));
    const alice = { token: r.data.token, user: r.data.user };

    r = await req('POST', '/api/auth/register', {
      body: { name: 'Bob B', username: 'bob', email: 'bob@example.com', password: 'bob-password-1' },
    });
    check('register bob 201', r.status === 201);
    const bob = { token: r.data.token, user: r.data.user };

    r = await req('POST', '/api/auth/register', {
      body: { name: 'Copy', username: 'alice', email: 'copy@example.com', password: 'copy-password-1' },
    });
    check('duplicate username rejected 409', r.status === 409);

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
    r = await req('POST', '/api/auth/register', {
      body: { name: 'Dave D', username: 'dave', email: 'dave@example.com', password: 'dave-password-1' },
    });
    check('register dave 201', r.status === 201);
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

    // Invite: Alice -> Bob video, Bob gets call:incoming, Alice gets callId
    const incomingPromise = waitEvent(bobSocket, 'call:incoming');
    const ringingPromise = waitEvent(aliceSocket, 'call:ringing');
    ackRes = await emitAck(aliceSocket, 'call:invite', { toUserId: bob.user.id, kind: 'video' });
    const incoming = await incomingPromise;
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

    daveSocket.close();
    aliceSocket.close();

    // Conversations, history, unread, mark read
    r = await req('GET', '/api/conversations', { token: bob.token });
    check('bob conversations list', r.data.conversations.length === 1
      && r.data.conversations[0].partner.username === 'alice'
      && r.data.conversations[0].unreadCount === 1);
    r = await req('GET', '/api/messages/unread-count', { token: bob.token });
    check('bob unread count 1', r.data.unreadCount === 1);
    r = await req('GET', `/api/messages/${alice.user.id}`, { token: bob.token });
    check('message history has 2 messages', r.data.messages.length === 2);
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

    // Google: new user created, then same token logs in, then link to Alice
    r = await req('POST', '/api/auth/google', { body: { idToken: 'fake-token-new' } });
    check('google new user created 201', r.status === 201 && r.data.isNewUser === true && r.data.user.username === 'carol');
    const carolToken = r.data.token;
    r = await req('POST', '/api/auth/google', { body: { idToken: 'fake-token-new' } });
    check('google returning user login 200', r.status === 200 && r.data.isNewUser === false);
    r = await req('GET', '/api/me', { token: carolToken });
    check('google user JWT works on /api/me', r.status === 200 && r.data.user.email === 'carol@example.com');
    r = await req('POST', '/api/auth/google', { body: { idToken: 'fake-token-link' } });
    check('google links to existing alice account', r.status === 200 && r.data.user.username === 'alice' && r.data.isNewUser === false);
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
      r = await req('POST', '/api/auth/register', {
        body: {
          name: `${name} G`, username: name,
          email: `${name}@example.com`, password: `${name}-password-1`,
        },
      });
      check(`register ${name} 201 (coverUrl null default)`,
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

    // Iris sends via socket; Hank receives it
    const hankGroupMsg2 = waitEvent(groupSockets.hank, 'group:message:new');
    ackRes = await emitAck(groupSockets.iris, 'group:message:send', { groupId, text: 'Hi from Iris' });
    check('socket group:message:send ack ok', ackRes.ok === true && ackRes.message.text === 'Hi from Iris');
    const hankEvt2 = await hankGroupMsg2;
    check('hank receives iris socket group message', hankEvt2.message.sender.username === 'iris');

    // Hank reads history: 2 messages ascending, unread cleared
    r = await req('GET', `/api/groups/${groupId}/messages`, { token: hank.token });
    check('group history latest ascending + group shape',
      r.status === 200 && r.data.messages.length === 2
      && r.data.messages[0].text === 'Hello group!' && r.data.messages[1].text === 'Hi from Iris'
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
    check('added member can read history (3 messages)',
      r.status === 200 && r.data.messages.length === 3);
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
        dataBase64: `data:video/webm;base64,${Buffer.from('fake-webm-bytes').toString('base64')}`,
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
      const res = await req('POST', '/api/auth/register', {
        body: {
          name: `${username} R`, username,
          email: `${username}@example.com`, password: `${username}-password-1`,
        },
      });
      assert.strictEqual(res.status, 201, `register ${username}`);
      return { token: res.data.token, user: res.data.user, password: `${username}-password-1` };
    }
    const socketShouldFail = (token) => new Promise((resolve) => {
      const s = ioClient(base, { auth: { token }, transports: ['websocket'], reconnection: false });
      const timer = setTimeout(() => { s.close(); resolve(false); }, 4000);
      s.on('connect', () => { clearTimeout(timer); s.close(); resolve(false); });
      s.on('connect_error', () => { clearTimeout(timer); s.close(); resolve(true); });
    });

    const boss = await registerUser('bossadmin');
    check('env ADMIN_USERNAME user registers with isAdmin true', boss.user.isAdmin === true);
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
      r.status === 200 && stats.users === 11 && stats.posts === 3 && stats.reels === 2
      && stats.groups === 1 && stats.messages === 2 && stats.groupMessages === 4
      && stats.totalMessages === 6 && stats.activeStories === 2
      && stats.mediaFiles === 2 && stats.mediaBytes >= videoBuffer.length
      && stats.admins === 1 && stats.bannedUsers === 0
      && stats.newUsers7d === 11 && stats.newUsersToday >= 3);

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
      { id: victim.user.id, username: 'victim' }, 'smoke-test-secret', { expiresIn: '1h' }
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
    check('announcement sent to all non-banned users (10 of 11)',
      r.status === 200 && r.data.recipientCount === 10);
    r = await req('GET', '/api/notifications', { token: victim.token });
    const announcement = r.data.notifications.find((n) => n.type === 'announcement');
    check('victim notification has announcement title/body/text',
      Boolean(announcement) && announcement.title === 'Rivo update'
      && announcement.body === 'New features are live for everyone.'
      && announcement.text.includes('Rivo update')
      && announcement.text.includes('New features are live')
      && announcement.actor.username === 'bossadmin');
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
      r.data.total === 2 && r.data.posts.every((p) => p.type === 'reel'));

    // Disposable reel with uploaded media, then admin deletes it
    r = await req('POST', '/api/media', {
      token: plain.token,
      body: {
        kind: 'video', mimeType: 'video/mp4',
        dataBase64: Buffer.from('disposable-video-bytes').toString('base64'),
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
      && r.data.groups[0].memberCount === 3 && r.data.groups[0].messageCount === 4);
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

    console.log(`\n[smoke] ALL ${passed} CHECKS PASSED`);
  } finally {
    await close();
  }
}

main().catch((err) => {
  console.error('\n[smoke] FAILED:', err.message);
  process.exit(1);
});
