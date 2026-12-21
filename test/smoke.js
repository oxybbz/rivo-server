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

const assert = require('assert');
const { io: ioClient } = require('socket.io-client');
const { createApp } = require('../src/app');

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

  const { server, close } = await createApp({ verifyGoogleToken });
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

    console.log(`\n[smoke] ALL ${passed} CHECKS PASSED`);
  } finally {
    await close();
  }
}

main().catch((err) => {
  console.error('\n[smoke] FAILED:', err.message);
  process.exit(1);
});
