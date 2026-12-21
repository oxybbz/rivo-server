'use strict';

const crypto = require('crypto');
const http = require('http');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { Server } = require('socket.io');
const { createDb } = require('./db');

const USERNAME_RE = /^[a-z0-9_.]{3,30}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_IMAGE_CHARS = 2800000; // ~2.1 MB decoded base64 image
const MAX_VIDEO_BYTES = 12 * 1024 * 1024; // 12 MB decoded reel video cap
const VIDEO_MIME_TYPES = ['video/mp4', 'video/webm', 'video/quicktime'];
const MAX_GROUP_MEMBERS_PER_REQUEST = 100;

function fail(res, status, code, message) {
  return res.status(status).json({ error: message, code });
}

function wrap(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function publicUser(row, { includeEmail = false } = {}) {
  if (!row) return null;
  const user = {
    id: Number(row.id),
    name: row.name,
    username: row.username,
    bio: row.bio || '',
    avatarUrl: row.avatar_url || null,
    coverUrl: row.cover_url || null,
    createdAt: row.created_at,
  };
  if (includeEmail) user.email = row.email;
  if (row.posts_count !== undefined) user.postsCount = Number(row.posts_count);
  if (row.followers_count !== undefined) user.followersCount = Number(row.followers_count);
  if (row.following_count !== undefined) user.followingCount = Number(row.following_count);
  if (row.is_following !== undefined) user.isFollowing = Boolean(row.is_following);
  return user;
}

function publicPost(row) {
  return {
    id: Number(row.id),
    caption: row.caption || '',
    imageUrl: row.image_url || null,
    mediaType: row.media_type,
    videoUrl: row.video_url || null,
    mediaId: row.media_id ? Number(row.media_id) : null,
    viewsCount: Number(row.views_count || 0),
    createdAt: row.created_at,
    likesCount: Number(row.likes_count || 0),
    commentsCount: Number(row.comments_count || 0),
    likedByMe: Boolean(row.liked_by_me),
    author: {
      id: Number(row.author_id),
      name: row.author_name,
      username: row.author_username,
      avatarUrl: row.author_avatar_url || null,
    },
  };
}

function publicMessage(row) {
  return {
    id: Number(row.id),
    senderId: Number(row.sender_id),
    recipientId: Number(row.recipient_id),
    text: row.text,
    isRead: Boolean(row.is_read),
    createdAt: row.created_at,
  };
}

function isValidImageValue(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_IMAGE_CHARS) return false;
  if (/^https?:\/\/\S+$/.test(value)) return value.length <= 2048;
  return /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(value);
}

function isValidHttpUrl(value) {
  return typeof value === 'string' && value.length <= 2048 && /^https?:\/\/\S+$/.test(value);
}

function pagination(req) {
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
  return { limit, offset };
}

function parseId(value) {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function publicGroupMessage(row, senderRow) {
  return {
    id: Number(row.id),
    groupId: Number(row.group_id),
    senderId: Number(row.sender_id),
    text: row.text,
    createdAt: row.created_at,
    sender: publicUser(senderRow),
  };
}

/**
 * Validate a memberIds array from a request body: must be an array of
 * positive integer ids. Dedupes and drops `excludeId` (the caller, who
 * is added separately / is already a member). Returns { ids } or
 * { error }.
 */
function parseMemberIds(value, excludeId) {
  if (!Array.isArray(value)) return { error: 'memberIds must be an array of user ids' };
  if (value.length > MAX_GROUP_MEMBERS_PER_REQUEST) {
    return { error: `memberIds must contain at most ${MAX_GROUP_MEMBERS_PER_REQUEST} ids` };
  }
  const ids = [];
  for (const item of value) {
    const id = parseId(item);
    if (!id) return { error: 'memberIds must contain only valid user ids' };
    if (id !== Number(excludeId) && !ids.includes(id)) ids.push(id);
  }
  return { ids };
}

/** Default Google ID-token verifier (real Google library). Tests may inject a fake. */
async function defaultVerifyGoogleToken(idToken) {
  const clientIds = (process.env.GOOGLE_CLIENT_ID || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (clientIds.length === 0) {
    const err = new Error('Google login is not configured on this server');
    err.code = 'GOOGLE_NOT_CONFIGURED';
    throw err;
  }
  const { OAuth2Client } = require('google-auth-library');
  const client = new OAuth2Client();
  const ticket = await client.verifyIdToken({ idToken, audience: clientIds });
  return ticket.getPayload();
}

async function createApp(options = {}) {
  if (!process.env.JWT_SECRET) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('JWT_SECRET environment variable is required in production');
    }
    process.env.JWT_SECRET = 'dev-only-insecure-secret-change-me';
    console.warn('[rivo] WARNING: JWT_SECRET not set, using a dev-only secret. Set JWT_SECRET in .env');
  }
  const verifyGoogleToken = options.verifyGoogleToken || defaultVerifyGoogleToken;
  const googleConfigured = Boolean(options.verifyGoogleToken || process.env.GOOGLE_CLIENT_ID);

  const db = await createDb();
  const { query } = db;

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(helmet({ crossOriginResourcePolicy: false }));
  const corsOrigins = (process.env.CORS_ORIGIN || '*').split(',').map((s) => s.trim()).filter(Boolean);
  app.use(cors({ origin: corsOrigins.includes('*') ? '*' : corsOrigins }));
  // 18 MB so a 12 MB video sent as base64 (~16 MB of JSON) fits.
  // Image values keep their own much smaller validation cap
  // (MAX_IMAGE_CHARS); the decoded video cap is enforced in /api/media.
  app.use(express.json({ limit: '18mb' }));

  const server = http.createServer(app);
  const io = new Server(server, {
    cors: { origin: corsOrigins.includes('*') ? '*' : corsOrigins },
    maxHttpBufferSize: 1e6,
  });

  function signToken(user) {
    return jwt.sign(
      { id: Number(user.id), username: user.username },
      process.env.JWT_SECRET,
      { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }
    );
  }

  function verifyToken(token) {
    return jwt.verify(token, process.env.JWT_SECRET);
  }

  function auth(req, res, next) {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return fail(res, 401, 'NO_TOKEN', 'Missing Authorization: Bearer <token>');
    try {
      const payload = verifyToken(token);
      req.userId = Number(payload.id);
      return next();
    } catch {
      return fail(res, 401, 'BAD_TOKEN', 'Invalid or expired token');
    }
  }

  async function getUserById(id) {
    const { rows } = await query('SELECT * FROM users WHERE id = $1', [id]);
    return rows[0] || null;
  }

  async function notify(userId, actorId, type, postId = null, messageId = null, groupId = null) {
    if (Number(userId) === Number(actorId)) return null;
    const { rows } = await query(
      `INSERT INTO notifications (user_id, actor_id, type, post_id, message_id, group_id)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [userId, actorId, type, postId, messageId, groupId]
    );
    const row = rows[0];
    const actor = await getUserById(actorId);
    const payload = {
      id: Number(row.id),
      type: row.type,
      postId: row.post_id ? Number(row.post_id) : null,
      messageId: row.message_id ? Number(row.message_id) : null,
      groupId: row.group_id ? Number(row.group_id) : null,
      isRead: Boolean(row.is_read),
      createdAt: row.created_at,
      actor: publicUser(actor),
    };
    io.to(`user:${userId}`).emit('notification:new', payload);
    return payload;
  }

  async function sendMessage(senderId, recipientId, text) {
    const { rows } = await query(
      `INSERT INTO messages (sender_id, recipient_id, text)
       VALUES ($1, $2, $3) RETURNING *`,
      [senderId, recipientId, text]
    );
    const message = publicMessage(rows[0]);
    const sender = await getUserById(senderId);
    message.sender = publicUser(sender);
    io.to(`user:${recipientId}`).emit('message:new', message);
    io.to(`user:${senderId}`).emit('message:new', message);
    await notify(recipientId, senderId, 'message', null, message.id);
    return message;
  }

  // ---------- Group chat helpers ----------
  async function getGroupById(id) {
    const { rows } = await query('SELECT * FROM groups WHERE id = $1', [id]);
    return rows[0] || null;
  }

  async function getGroupMembers(groupId) {
    const { rows } = await query(
      `SELECT u.* FROM group_members gm JOIN users u ON u.id = gm.user_id
       WHERE gm.group_id = $1 ORDER BY gm.joined_at ASC, u.id ASC`,
      [groupId]
    );
    return rows;
  }

  function publicGroup(row, memberRows, extra = {}) {
    return {
      id: Number(row.id),
      name: row.name,
      createdBy: Number(row.created_by),
      memberCount: memberRows.length,
      members: memberRows.map((r) => publicUser(r)),
      createdAt: row.created_at,
      ...extra,
    };
  }

  /**
   * Resolve a group the user belongs to. Returns { group } or sends the
   * error response (400 bad id / 404 no such group / 403 not a member)
   * and returns null.
   */
  async function requireGroupMember(req, res) {
    const groupId = parseId(req.params.id);
    if (!groupId) {
      fail(res, 400, 'VALIDATION', 'Invalid group id');
      return null;
    }
    const group = await getGroupById(groupId);
    if (!group) {
      fail(res, 404, 'NOT_FOUND', 'Group not found');
      return null;
    }
    const { rows } = await query(
      'SELECT group_id FROM group_members WHERE group_id = $1 AND user_id = $2',
      [groupId, req.userId]
    );
    if (rows.length === 0) {
      fail(res, 403, 'FORBIDDEN', 'You are not a member of this group');
      return null;
    }
    return { group };
  }

  async function isGroupMember(groupId, userId) {
    const { rows } = await query(
      'SELECT group_id FROM group_members WHERE group_id = $1 AND user_id = $2',
      [groupId, userId]
    );
    return rows.length > 0;
  }

  // All ids must exist. Dynamic placeholders (not ANY($1)) because
  // pg-mem cannot cast an array parameter to int[].
  async function usersExist(ids) {
    if (ids.length === 0) return true;
    const placeholders = ids.map((_, i) => `$${i + 1}`).join(', ');
    const { rows } = await query(`SELECT id FROM users WHERE id IN (${placeholders})`, ids);
    return rows.length === ids.length;
  }

  async function addGroupMembers(groupId, userIds) {
    for (const userId of userIds) {
      // ON CONFLICT DO NOTHING: already-members are ignored.
      await query(
        `INSERT INTO group_members (group_id, user_id) VALUES ($1, $2)
         ON CONFLICT DO NOTHING`,
        [groupId, userId]
      );
    }
  }

  // Unread = messages after my last_read_at (all of them if I have
  // never read) not sent by me.
  async function groupUnreadCount(userId, groupId = null) {
    const params = groupId ? [userId, groupId] : [userId];
    const { rows } = await query(
      `SELECT COUNT(*) AS c FROM group_messages gm
       JOIN group_members me ON me.group_id = gm.group_id AND me.user_id = $1
       WHERE gm.sender_id <> $1
         AND (me.last_read_at IS NULL OR gm.created_at > me.last_read_at)
         ${groupId ? 'AND gm.group_id = $2' : ''}`,
      params
    );
    return Number(rows[0].c);
  }

  async function markGroupRead(groupId, userId) {
    await query(
      'UPDATE group_members SET last_read_at = now() WHERE group_id = $1 AND user_id = $2',
      [groupId, userId]
    );
  }

  async function sendGroupMessage(senderId, group, text) {
    const { rows } = await query(
      `INSERT INTO group_messages (group_id, sender_id, text)
       VALUES ($1, $2, $3) RETURNING *`,
      [group.id, senderId, text]
    );
    const sender = await getUserById(senderId);
    const message = publicGroupMessage(rows[0], sender);
    const members = await getGroupMembers(group.id);
    const payload = { message, groupId: Number(group.id), groupName: group.name };
    for (const member of members) {
      io.to(`user:${member.id}`).emit('group:message:new', payload);
    }
    for (const member of members) {
      if (Number(member.id) !== Number(senderId)) {
        await notify(member.id, senderId, 'group_message', null, null, group.id);
      }
    }
    await markGroupRead(group.id, senderId);
    return message;
  }

  // ---------- Voice/video calls: WebRTC signaling state ----------
  // Signaling only: audio/video flows peer-to-peer via WebRTC in the app;
  // the server relays invite/accept/reject/end and SDP/ICE payloads.
  // Active calls live in memory on this single instance (see README):
  // callId -> { callId, callerId, calleeId, kind, state, startedAt, ... }
  const activeCalls = new Map();
  const activeCallByUser = new Map(); // userId -> callId (for busy checks)
  const onlineSockets = new Map(); // userId -> Set of socket ids

  function isUserOnline(userId) {
    const sockets = onlineSockets.get(Number(userId));
    return Boolean(sockets && sockets.size > 0);
  }

  function briefUser(row) {
    return row
      ? { id: Number(row.id), name: row.name, username: row.username }
      : null;
  }

  function callPayload(call, fromUserId, extra = {}) {
    const from = Number(fromUserId) === call.callerId ? call.callerInfo : call.calleeInfo;
    return {
      callId: call.callId,
      kind: call.kind,
      from,
      fromUserId: Number(fromUserId),
      callerId: call.callerId,
      calleeId: call.calleeId,
      ...extra,
    };
  }

  // Call-history rows are best-effort: a history write failure must never
  // break live signaling, so DB errors here are logged, not thrown.
  async function insertCallRow(callerId, calleeId, kind, status, ended = false) {
    try {
      const { rows } = await query(
        `INSERT INTO calls (caller_id, callee_id, kind, status, ended_at)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [callerId, calleeId, kind, status, ended ? new Date().toISOString() : null]
      );
      return Number(rows[0].id);
    } catch (err) {
      console.error('[rivo] call history insert failed:', err.message);
      return null;
    }
  }

  async function updateCallRow(call, status, ended = false) {
    try {
      const dbId = call.dbId || (call.dbPromise ? await call.dbPromise : null);
      if (!dbId) return;
      await query(
        'UPDATE calls SET status = $1, ended_at = $2 WHERE id = $3',
        [status, ended ? new Date().toISOString() : null, dbId]
      );
    } catch (err) {
      console.error('[rivo] call history update failed:', err.message);
    }
  }

  function cleanupCall(call) {
    activeCalls.delete(call.callId);
    if (activeCallByUser.get(call.callerId) === call.callId) activeCallByUser.delete(call.callerId);
    if (activeCallByUser.get(call.calleeId) === call.callId) activeCallByUser.delete(call.calleeId);
  }

  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: Number(process.env.AUTH_RATE_LIMIT_MAX || 30),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many attempts, try again later', code: 'RATE_LIMITED' },
  });
  app.use('/api', rateLimit({
    windowMs: 15 * 60 * 1000,
    max: Number(process.env.API_RATE_LIMIT_MAX || 1000),
    // Video playback (GET /api/media/:id, token-protected) makes many
    // Range requests per view and must not eat the API budget — on a
    // shared/mobile IP that would break playback for everyone.
    skip: (req) => req.method === 'GET' && /^\/media\/\d+$/.test(req.path),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests, try again later', code: 'RATE_LIMITED' },
  }));

  app.get('/', (req, res) => {
    res.json({ service: 'rivo-server', ok: true, docs: 'See API.md' });
  });
  app.get('/health', (req, res) => {
    res.json({ ok: true, service: 'rivo-server', db: db.mode, googleLoginConfigured: googleConfigured, time: new Date().toISOString() });
  });

  // ---------- Auth: email + password (primary) ----------
  app.post('/api/auth/register', authLimiter, wrap(async (req, res) => {
    const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
    const username = typeof req.body.username === 'string' ? req.body.username.trim().toLowerCase() : '';
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    if (name.length < 1 || name.length > 60) return fail(res, 400, 'VALIDATION', 'name must be 1-60 characters');
    if (!USERNAME_RE.test(username)) return fail(res, 400, 'VALIDATION', 'username must be 3-30 chars: a-z 0-9 . _');
    if (!EMAIL_RE.test(email)) return fail(res, 400, 'VALIDATION', 'email is not valid');
    if (password.length < 8 || password.length > 128) return fail(res, 400, 'VALIDATION', 'password must be 8-128 characters');

    const existing = await query('SELECT id, username, email FROM users WHERE username = $1 OR email = $2', [username, email]);
    if (existing.rows.length > 0) {
      const clash = existing.rows[0].username === username ? 'username' : 'email';
      return fail(res, 409, 'ALREADY_EXISTS', `${clash} is already taken`);
    }
    const passwordHash = await bcrypt.hash(password, 12);
    const { rows } = await query(
      `INSERT INTO users (name, username, email, password_hash)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [name, username, email, passwordHash]
    );
    const user = rows[0];
    return res.status(201).json({ token: signToken(user), user: publicUser(user, { includeEmail: true }) });
  }));

  app.post('/api/auth/login', authLimiter, wrap(async (req, res) => {
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    if (!EMAIL_RE.test(email) || !password) return fail(res, 400, 'VALIDATION', 'email and password are required');
    const { rows } = await query('SELECT * FROM users WHERE email = $1', [email]);
    const user = rows[0];
    // Generic error: do not reveal whether the email exists or is Google-only.
    if (!user || !user.password_hash || !(await bcrypt.compare(password, user.password_hash))) {
      return fail(res, 401, 'BAD_CREDENTIALS', 'Invalid email or password');
    }
    return res.json({ token: signToken(user), user: publicUser(user, { includeEmail: true }) });
  }));

  // ---------- Auth: Google ID token (ready, needs GOOGLE_CLIENT_ID + native app sign-in) ----------
  app.post('/api/auth/google', authLimiter, wrap(async (req, res) => {
    const idToken = typeof req.body.idToken === 'string' ? req.body.idToken : '';
    if (!idToken) return fail(res, 400, 'VALIDATION', 'idToken is required');
    let payload;
    try {
      payload = await verifyGoogleToken(idToken);
    } catch (err) {
      if (err && err.code === 'GOOGLE_NOT_CONFIGURED') {
        return fail(res, 503, 'GOOGLE_NOT_CONFIGURED', 'Google login is not configured on this server yet');
      }
      return fail(res, 401, 'BAD_GOOGLE_TOKEN', 'Google ID token could not be verified');
    }
    const googleSub = payload && payload.sub ? String(payload.sub) : '';
    const email = payload && payload.email ? String(payload.email).trim().toLowerCase() : '';
    const emailVerified = payload && (payload.email_verified === true || payload.email_verified === 'true');
    if (!googleSub || !EMAIL_RE.test(email) || !emailVerified) {
      return fail(res, 401, 'BAD_GOOGLE_TOKEN', 'Google account email is missing or not verified');
    }

    let { rows } = await query('SELECT * FROM users WHERE google_sub = $1', [googleSub]);
    let user = rows[0] || null;

    if (!user) {
      ({ rows } = await query('SELECT * FROM users WHERE email = $1', [email]));
      user = rows[0] || null;
      if (user) {
        // Link Google to the existing email+password account.
        ({ rows } = await query(
          `UPDATE users SET google_sub = $1,
             avatar_url = COALESCE(avatar_url, $2)
           WHERE id = $3 RETURNING *`,
          [googleSub, payload.picture || null, user.id]
        ));
        user = rows[0];
      }
    }

    if (!user) {
      // New Google user: auto-generate a unique username from the email.
      let base = email.split('@')[0].toLowerCase().replace(/[^a-z0-9_.]/g, '_').replace(/^[_.]+|[_.]+$/g, '');
      if (base.length < 3) base = `rivo_${base}`.replace(/_+$/, '');
      base = base.slice(0, 24) || 'rivo_user';
      let username = base;
      for (let n = 2; ; n += 1) {
        const taken = await query('SELECT id FROM users WHERE username = $1', [username]);
        if (taken.rows.length === 0) break;
        username = `${base}_${n}`.slice(0, 30);
      }
      const name = (payload.name && String(payload.name).trim().slice(0, 60)) || username;
      ({ rows } = await query(
        `INSERT INTO users (name, username, email, password_hash, google_sub, avatar_url)
         VALUES ($1, $2, $3, NULL, $4, $5) RETURNING *`,
        [name, username, email, googleSub, payload.picture || null]
      ));
      user = rows[0];
      return res.status(201).json({ token: signToken(user), user: publicUser(user, { includeEmail: true }), isNewUser: true });
    }

    return res.json({ token: signToken(user), user: publicUser(user, { includeEmail: true }), isNewUser: false });
  }));

  // ---------- Profile ----------
  // LEFT JOIN aggregates (not correlated subqueries) so the same SQL runs
  // on real PostgreSQL and on the pg-mem local fallback.
  const profileSelect = `
    SELECT u.*,
      COALESCE(pc.c, 0) AS posts_count,
      COALESCE(fer.c, 0) AS followers_count,
      COALESCE(fing.c, 0) AS following_count,
      (mf.follower_id IS NOT NULL) AS is_following
    FROM users u
    LEFT JOIN (SELECT user_id, COUNT(*) AS c FROM posts GROUP BY user_id) pc ON pc.user_id = u.id
    LEFT JOIN (SELECT following_id, COUNT(*) AS c FROM follows GROUP BY following_id) fer ON fer.following_id = u.id
    LEFT JOIN (SELECT follower_id, COUNT(*) AS c FROM follows GROUP BY follower_id) fing ON fing.follower_id = u.id
    LEFT JOIN follows mf ON mf.follower_id = $ME AND mf.following_id = u.id`;

  app.get('/api/me', auth, wrap(async (req, res) => {
    const sql = `${profileSelect.replaceAll('$ME', '$2')} WHERE u.id = $1`;
    const { rows } = await query(sql, [req.userId, req.userId]);
    if (!rows[0]) return fail(res, 404, 'NOT_FOUND', 'User not found');
    return res.json({ user: publicUser(rows[0], { includeEmail: true }) });
  }));

  app.patch('/api/me', auth, wrap(async (req, res) => {
    const me = await getUserById(req.userId);
    if (!me) return fail(res, 404, 'NOT_FOUND', 'User not found');
    let { name, bio, avatarUrl, coverUrl } = req.body;
    name = name === undefined ? me.name : (typeof name === 'string' ? name.trim() : '');
    bio = bio === undefined ? me.bio : (typeof bio === 'string' ? bio.trim() : null);
    avatarUrl = avatarUrl === undefined ? me.avatar_url : avatarUrl;
    coverUrl = coverUrl === undefined ? me.cover_url : coverUrl;
    if (name.length < 1 || name.length > 60) return fail(res, 400, 'VALIDATION', 'name must be 1-60 characters');
    if (bio === null || bio.length > 300) return fail(res, 400, 'VALIDATION', 'bio must be at most 300 characters');
    if (avatarUrl !== null && avatarUrl !== '' && !isValidImageValue(avatarUrl)) {
      return fail(res, 400, 'VALIDATION', 'avatarUrl must be an http(s) URL or a small base64 data image');
    }
    if (coverUrl !== null && coverUrl !== '' && !isValidImageValue(coverUrl)) {
      return fail(res, 400, 'VALIDATION', 'coverUrl must be an http(s) URL or a small base64 data image');
    }
    const { rows } = await query(
      'UPDATE users SET name = $1, bio = $2, avatar_url = $3, cover_url = $4 WHERE id = $5 RETURNING *',
      [name, bio, avatarUrl || null, coverUrl || null, req.userId]
    );
    return res.json({ user: publicUser(rows[0], { includeEmail: true }) });
  }));

  app.get('/api/users/search', auth, wrap(async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (!q) return res.json({ users: [] });
    const like = `%${q.replace(/[%_\\]/g, '\\$&')}%`;
    const sql = `${profileSelect.replaceAll('$ME', '$3')}
      WHERE u.id <> $3 AND (u.username ILIKE $1 OR u.name ILIKE $2)
      ORDER BY u.username ASC LIMIT 30`;
    const { rows } = await query(sql, [like, like, req.userId]);
    return res.json({ users: rows.map((r) => publicUser(r)) });
  }));

  app.get('/api/users/:username', auth, wrap(async (req, res) => {
    const username = String(req.params.username).toLowerCase();
    const sql = `${profileSelect.replaceAll('$ME', '$2')} WHERE u.username = $1`;
    const { rows } = await query(sql, [username, req.userId]);
    if (!rows[0]) return fail(res, 404, 'NOT_FOUND', 'User not found');
    const user = publicUser(rows[0]);
    user.isMe = Number(rows[0].id) === req.userId;
    return res.json({ user });
  }));

  app.post('/api/users/:id/follow', auth, wrap(async (req, res) => {
    const targetId = parseId(req.params.id);
    if (!targetId) return fail(res, 400, 'VALIDATION', 'Invalid user id');
    if (targetId === req.userId) return fail(res, 400, 'VALIDATION', 'You cannot follow yourself');
    const target = await getUserById(targetId);
    if (!target) return fail(res, 404, 'NOT_FOUND', 'User not found');
    const { rows } = await query(
      `INSERT INTO follows (follower_id, following_id) VALUES ($1, $2)
       ON CONFLICT DO NOTHING RETURNING follower_id`,
      [req.userId, targetId]
    );
    if (rows.length > 0) await notify(targetId, req.userId, 'follow');
    return res.json({ following: true });
  }));

  app.delete('/api/users/:id/follow', auth, wrap(async (req, res) => {
    const targetId = parseId(req.params.id);
    if (!targetId) return fail(res, 400, 'VALIDATION', 'Invalid user id');
    await query('DELETE FROM follows WHERE follower_id = $1 AND following_id = $2', [req.userId, targetId]);
    return res.json({ following: false });
  }));

  async function followList(req, res, kind) {
    const userId = parseId(req.params.id);
    if (!userId) return fail(res, 400, 'VALIDATION', 'Invalid user id');
    const joinOn = kind === 'followers' ? 'f.follower_id = u.id AND f.following_id = $1' : 'f.following_id = u.id AND f.follower_id = $1';
    const sql = `${profileSelect.replaceAll('$ME', '$2')}
      JOIN follows f ON ${joinOn}
      ORDER BY f.created_at DESC LIMIT 100`;
    const { rows } = await query(sql, [userId, req.userId]);
    return res.json({ users: rows.map((r) => publicUser(r)) });
  }
  app.get('/api/users/:id/followers', auth, wrap((req, res) => followList(req, res, 'followers')));
  app.get('/api/users/:id/following', auth, wrap((req, res) => followList(req, res, 'following')));

  // ---------- Posts / feed / reels ----------
  const postSelect = `
    SELECT p.*, u.name AS author_name, u.username AS author_username,
      u.avatar_url AS author_avatar_url, p.user_id AS author_id,
      COALESCE(lc.c, 0) AS likes_count,
      COALESCE(cc.c, 0) AS comments_count,
      (ml.user_id IS NOT NULL) AS liked_by_me
    FROM posts p
    JOIN users u ON u.id = p.user_id
    LEFT JOIN (SELECT post_id, COUNT(*) AS c FROM likes GROUP BY post_id) lc ON lc.post_id = p.id
    LEFT JOIN (SELECT post_id, COUNT(*) AS c FROM comments GROUP BY post_id) cc ON cc.post_id = p.id
    LEFT JOIN likes ml ON ml.post_id = p.id AND ml.user_id = $ME`;

  app.post('/api/posts', auth, wrap(async (req, res) => {
    const caption = typeof req.body.caption === 'string' ? req.body.caption.trim() : '';
    const mediaType = req.body.mediaType === 'reel' ? 'reel' : 'image';
    const imageUrl = req.body.imageUrl || null;
    let videoUrl = req.body.videoUrl || null;
    let mediaId = null;
    if (caption.length > 2200) return fail(res, 400, 'VALIDATION', 'caption must be at most 2200 characters');
    if (mediaType === 'image' && !isValidImageValue(imageUrl)) {
      return fail(res, 400, 'VALIDATION', 'imageUrl is required (http(s) URL or small base64 data image)');
    }
    if (mediaType === 'reel' && req.body.mediaId !== undefined && req.body.mediaId !== null) {
      // Reel from an uploaded video (POST /api/media). Takes precedence
      // over videoUrl when both are sent.
      mediaId = parseId(req.body.mediaId);
      if (!mediaId) return fail(res, 400, 'VALIDATION', 'mediaId is not valid');
      const media = await query(
        'SELECT id, owner_id, access_token FROM media WHERE id = $1',
        [mediaId]
      );
      if (!media.rows[0]) return fail(res, 400, 'VALIDATION', 'mediaId does not exist');
      if (Number(media.rows[0].owner_id) !== req.userId) {
        return fail(res, 403, 'FORBIDDEN', 'That media belongs to another user');
      }
      videoUrl = `/api/media/${mediaId}?t=${media.rows[0].access_token}`;
    } else if (mediaType === 'reel' && !isValidHttpUrl(videoUrl)) {
      return fail(res, 400, 'VALIDATION', 'videoUrl (http/https) or mediaId is required for a reel');
    }
    if (imageUrl && !isValidImageValue(imageUrl)) return fail(res, 400, 'VALIDATION', 'imageUrl is not valid or too large');
    const { rows } = await query(
      `INSERT INTO posts (user_id, caption, image_url, media_type, video_url, media_id)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [req.userId, caption, imageUrl, mediaType, videoUrl, mediaId]
    );
    const sql = `${postSelect.replaceAll('$ME', '$2')} WHERE p.id = $1`;
    const found = await query(sql, [rows[0].id, req.userId]);
    return res.status(201).json({ post: publicPost(found.rows[0]) });
  }));

  app.get('/api/feed', auth, wrap(async (req, res) => {
    const { limit, offset } = pagination(req);
    const sql = `${postSelect.replaceAll('$ME', '$1')}
      WHERE p.user_id = $1 OR p.user_id IN (SELECT following_id FROM follows WHERE follower_id = $1)
      ORDER BY p.created_at DESC, p.id DESC LIMIT $2 OFFSET $3`;
    const { rows } = await query(sql, [req.userId, limit, offset]);
    return res.json({ posts: rows.map(publicPost), limit, offset });
  }));

  app.get('/api/me/liked-posts', auth, wrap(async (req, res) => {
    const { limit, offset } = pagination(req);
    const sql = `${postSelect.replaceAll('$ME', '$1')}
      JOIN likes lk ON lk.post_id = p.id AND lk.user_id = $1
      ORDER BY lk.created_at DESC, p.created_at DESC, p.id DESC LIMIT $2 OFFSET $3`;
    const { rows } = await query(sql, [req.userId, limit, offset]);
    return res.json({ posts: rows.map(publicPost), limit, offset });
  }));

  app.get('/api/reels', auth, wrap(async (req, res) => {
    const { limit, offset } = pagination(req);
    const sql = `${postSelect.replaceAll('$ME', '$1')}
      WHERE p.media_type = 'reel'
      ORDER BY p.created_at DESC, p.id DESC LIMIT $2 OFFSET $3`;
    const { rows } = await query(sql, [req.userId, limit, offset]);
    return res.json({ posts: rows.map(publicPost), limit, offset });
  }));

  app.get('/api/users/:id/posts', auth, wrap(async (req, res) => {
    const userId = parseId(req.params.id);
    if (!userId) return fail(res, 400, 'VALIDATION', 'Invalid user id');
    const { limit, offset } = pagination(req);
    const sql = `${postSelect.replaceAll('$ME', '$2')}
      WHERE p.user_id = $1
      ORDER BY p.created_at DESC, p.id DESC LIMIT $3 OFFSET $4`;
    const { rows } = await query(sql, [userId, req.userId, limit, offset]);
    return res.json({ posts: rows.map(publicPost), limit, offset });
  }));

  app.get('/api/posts/:id', auth, wrap(async (req, res) => {
    const postId = parseId(req.params.id);
    if (!postId) return fail(res, 400, 'VALIDATION', 'Invalid post id');
    const sql = `${postSelect.replaceAll('$ME', '$2')} WHERE p.id = $1`;
    const { rows } = await query(sql, [postId, req.userId]);
    if (!rows[0]) return fail(res, 404, 'NOT_FOUND', 'Post not found');
    return res.json({ post: publicPost(rows[0]) });
  }));

  async function getPostOwner(postId) {
    const { rows } = await query('SELECT id, user_id FROM posts WHERE id = $1', [postId]);
    return rows[0] || null;
  }

  app.post('/api/posts/:id/like', auth, wrap(async (req, res) => {
    const postId = parseId(req.params.id);
    if (!postId) return fail(res, 400, 'VALIDATION', 'Invalid post id');
    const post = await getPostOwner(postId);
    if (!post) return fail(res, 404, 'NOT_FOUND', 'Post not found');
    const { rows } = await query(
      `INSERT INTO likes (user_id, post_id) VALUES ($1, $2)
       ON CONFLICT DO NOTHING RETURNING user_id`,
      [req.userId, postId]
    );
    if (rows.length > 0) await notify(post.user_id, req.userId, 'like', postId);
    const count = await query('SELECT COUNT(*) AS c FROM likes WHERE post_id = $1', [postId]);
    return res.json({ liked: true, likesCount: Number(count.rows[0].c) });
  }));

  app.post('/api/posts/:id/view', auth, wrap(async (req, res) => {
    const postId = parseId(req.params.id);
    if (!postId) return fail(res, 400, 'VALIDATION', 'Invalid post id');
    const { rows } = await query(
      'UPDATE posts SET views_count = COALESCE(views_count, 0) + 1 WHERE id = $1 RETURNING views_count',
      [postId]
    );
    if (!rows[0]) return fail(res, 404, 'NOT_FOUND', 'Post not found');
    return res.json({ viewsCount: Number(rows[0].views_count) });
  }));

  app.delete('/api/posts/:id/like', auth, wrap(async (req, res) => {
    const postId = parseId(req.params.id);
    if (!postId) return fail(res, 400, 'VALIDATION', 'Invalid post id');
    await query('DELETE FROM likes WHERE user_id = $1 AND post_id = $2', [req.userId, postId]);
    const count = await query('SELECT COUNT(*) AS c FROM likes WHERE post_id = $1', [postId]);
    return res.json({ liked: false, likesCount: Number(count.rows[0].c) });
  }));

  app.get('/api/posts/:id/comments', auth, wrap(async (req, res) => {
    const postId = parseId(req.params.id);
    if (!postId) return fail(res, 400, 'VALIDATION', 'Invalid post id');
    const { rows } = await query(
      `SELECT c.*, u.name AS author_name, u.username AS author_username, u.avatar_url AS author_avatar_url
       FROM comments c JOIN users u ON u.id = c.user_id
       WHERE c.post_id = $1 ORDER BY c.created_at ASC, c.id ASC LIMIT 200`,
      [postId]
    );
    return res.json({
      comments: rows.map((r) => ({
        id: Number(r.id),
        postId: Number(r.post_id),
        text: r.text,
        createdAt: r.created_at,
        author: { id: Number(r.user_id), name: r.author_name, username: r.author_username, avatarUrl: r.author_avatar_url || null },
      })),
    });
  }));

  app.post('/api/posts/:id/comments', auth, wrap(async (req, res) => {
    const postId = parseId(req.params.id);
    if (!postId) return fail(res, 400, 'VALIDATION', 'Invalid post id');
    const text = typeof req.body.text === 'string' ? req.body.text.trim() : '';
    if (text.length < 1 || text.length > 1000) return fail(res, 400, 'VALIDATION', 'text must be 1-1000 characters');
    const post = await getPostOwner(postId);
    if (!post) return fail(res, 404, 'NOT_FOUND', 'Post not found');
    const { rows } = await query(
      'INSERT INTO comments (post_id, user_id, text) VALUES ($1, $2, $3) RETURNING *',
      [postId, req.userId, text]
    );
    await notify(post.user_id, req.userId, 'comment', postId);
    const me = await getUserById(req.userId);
    return res.status(201).json({
      comment: {
        id: Number(rows[0].id),
        postId,
        text: rows[0].text,
        createdAt: rows[0].created_at,
        author: publicUser(me),
      },
    });
  }));

  // ---------- Media upload / playback (reel videos) ----------
  // Videos are stored as BYTEA in Postgres (12 MB decoded cap). The
  // playback URL carries an unguessable access token because a video
  // element cannot send an Authorization header.
  app.post('/api/media', auth, wrap(async (req, res) => {
    const kind = req.body.kind;
    if (kind !== 'video') return fail(res, 400, 'VALIDATION', "kind must be 'video'");
    let dataBase64 = typeof req.body.dataBase64 === 'string' ? req.body.dataBase64.trim() : '';
    let mimeType = typeof req.body.mimeType === 'string' ? req.body.mimeType.trim().toLowerCase() : '';
    const dataUri = /^data:([^;,]+);base64,(.*)$/s.exec(dataBase64);
    if (dataUri) {
      const uriMime = dataUri[1].trim().toLowerCase();
      if (mimeType && mimeType !== uriMime) {
        return fail(res, 400, 'VALIDATION', 'mimeType does not match the data URI type');
      }
      mimeType = uriMime;
      dataBase64 = dataUri[2];
    }
    if (!VIDEO_MIME_TYPES.includes(mimeType)) {
      return fail(res, 400, 'VALIDATION', `mimeType must be one of: ${VIDEO_MIME_TYPES.join(', ')}`);
    }
    // Tolerate whitespace/newlines (some encoders insert them), then
    // require a strict base64 charset.
    const compact = dataBase64.replace(/\s+/g, '');
    if (!compact || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
      return fail(res, 400, 'VALIDATION', 'dataBase64 must be valid base64');
    }
    const padding = compact.endsWith('==') ? 2 : compact.endsWith('=') ? 1 : 0;
    const approxBytes = Math.floor((compact.length * 3) / 4) - padding;
    if (approxBytes > MAX_VIDEO_BYTES) {
      return fail(res, 413, 'TOO_LARGE', 'Video is too large (max 12 MB)');
    }
    const buffer = Buffer.from(compact, 'base64');
    if (buffer.length === 0) return fail(res, 400, 'VALIDATION', 'dataBase64 must not be empty');
    if (buffer.length > MAX_VIDEO_BYTES) {
      return fail(res, 413, 'TOO_LARGE', 'Video is too large (max 12 MB)');
    }
    // Reject non-canonical base64 that Buffer.from silently tolerated.
    if (buffer.toString('base64').replace(/=+$/, '') !== compact.replace(/=+$/, '')) {
      return fail(res, 400, 'VALIDATION', 'dataBase64 must be valid base64');
    }
    const accessToken = crypto.randomBytes(24).toString('hex');
    // decode(..., 'base64') stores the true binary bytes in the BYTEA
    // column on real PostgreSQL; db.js registers the same function for
    // pg-mem, whose raw-Buffer parameter handling corrupts binary data.
    const { rows } = await query(
      `INSERT INTO media (owner_id, kind, mime_type, size_bytes, access_token, data)
       VALUES ($1, $2, $3, $4, $5, decode($6, 'base64'))
       RETURNING id, size_bytes, mime_type, access_token`,
      [req.userId, kind, mimeType, buffer.length, accessToken, buffer.toString('base64')]
    );
    const row = rows[0];
    return res.status(201).json({
      mediaId: Number(row.id),
      url: `/api/media/${Number(row.id)}?t=${row.access_token}`,
      sizeBytes: Number(row.size_bytes),
      mimeType: row.mime_type,
    });
  }));

  app.get('/api/media/:id', wrap(async (req, res) => {
    const mediaId = parseId(req.params.id);
    if (!mediaId) return fail(res, 404, 'NOT_FOUND', 'Media not found');
    const { rows } = await query(
      'SELECT id, mime_type, size_bytes, access_token, data FROM media WHERE id = $1',
      [mediaId]
    );
    const row = rows[0];
    if (!row) return fail(res, 404, 'NOT_FOUND', 'Media not found');
    const token = typeof req.query.t === 'string' ? req.query.t : '';
    const expected = Buffer.from(String(row.access_token));
    const given = Buffer.from(token);
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
      return fail(res, 403, 'FORBIDDEN', 'Invalid media access token');
    }
    const data = Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data);
    const total = data.length;
    res.setHeader('Content-Type', row.mime_type);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, max-age=3600');

    const range = typeof req.headers.range === 'string' ? req.headers.range.trim() : '';
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (range && match && (match[1] !== '' || match[2] !== '')) {
      let start;
      let end;
      if (match[1] === '') {
        // Suffix range: last N bytes.
        const suffix = Number(match[2]);
        if (suffix === 0) {
          res.setHeader('Content-Range', `bytes */${total}`);
          return fail(res, 416, 'RANGE_NOT_SATISFIABLE', 'Range not satisfiable');
        }
        start = Math.max(0, total - suffix);
        end = total - 1;
      } else {
        start = Number(match[1]);
        end = match[2] === '' ? total - 1 : Math.min(Number(match[2]), total - 1);
      }
      if (start > end || start >= total) {
        res.setHeader('Content-Range', `bytes */${total}`);
        return fail(res, 416, 'RANGE_NOT_SATISFIABLE', 'Range not satisfiable');
      }
      const chunk = data.subarray(start, end + 1);
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Content-Length': chunk.length,
      });
      return res.end(chunk);
    }
    res.writeHead(200, { 'Content-Length': total });
    return res.end(data);
  }));

  // ---------- Stories (24h) ----------
  app.post('/api/stories', auth, wrap(async (req, res) => {
    const imageUrl = req.body.imageUrl || null;
    const caption = typeof req.body.caption === 'string' ? req.body.caption.trim() : '';
    if (!isValidImageValue(imageUrl)) return fail(res, 400, 'VALIDATION', 'imageUrl is required (http(s) URL or small base64 data image)');
    if (caption.length > 300) return fail(res, 400, 'VALIDATION', 'caption must be at most 300 characters');
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const { rows } = await query(
      `INSERT INTO stories (user_id, image_url, caption, expires_at)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [req.userId, imageUrl, caption, expiresAt]
    );
    const me = await getUserById(req.userId);
    return res.status(201).json({
      story: {
        id: Number(rows[0].id), imageUrl: rows[0].image_url, caption: rows[0].caption,
        createdAt: rows[0].created_at, expiresAt: rows[0].expires_at, author: publicUser(me),
      },
    });
  }));

  app.get('/api/stories', auth, wrap(async (req, res) => {
    const { rows } = await query(
      `SELECT s.*, u.name AS author_name, u.username AS author_username, u.avatar_url AS author_avatar_url
       FROM stories s JOIN users u ON u.id = s.user_id
       WHERE s.expires_at > now()
         AND (s.user_id = $1 OR s.user_id IN (SELECT following_id FROM follows WHERE follower_id = $1))
       ORDER BY s.created_at DESC LIMIT 100`,
      [req.userId]
    );
    return res.json({
      stories: rows.map((r) => ({
        id: Number(r.id), imageUrl: r.image_url, caption: r.caption,
        createdAt: r.created_at, expiresAt: r.expires_at,
        author: { id: Number(r.user_id), name: r.author_name, username: r.author_username, avatarUrl: r.author_avatar_url || null },
      })),
    });
  }));

  // Profile tab: one user's active stories (follow not required).
  app.get('/api/users/:id/stories', auth, wrap(async (req, res) => {
    const userId = parseId(req.params.id);
    if (!userId) return fail(res, 400, 'VALIDATION', 'Invalid user id');
    const { rows } = await query(
      `SELECT s.*, u.name AS author_name, u.username AS author_username, u.avatar_url AS author_avatar_url
       FROM stories s JOIN users u ON u.id = s.user_id
       WHERE s.expires_at > now() AND s.user_id = $1
       ORDER BY s.created_at DESC LIMIT 100`,
      [userId]
    );
    return res.json({
      stories: rows.map((r) => ({
        id: Number(r.id), imageUrl: r.image_url, caption: r.caption,
        createdAt: r.created_at, expiresAt: r.expires_at,
        author: { id: Number(r.user_id), name: r.author_name, username: r.author_username, avatarUrl: r.author_avatar_url || null },
      })),
    });
  }));

  // ---------- Chat ----------
  app.get('/api/conversations', auth, wrap(async (req, res) => {
    const { rows } = await query(
      `SELECT * FROM messages
       WHERE sender_id = $1 OR recipient_id = $1
       ORDER BY created_at DESC, id DESC LIMIT 1000`,
      [req.userId]
    );
    const byPartner = new Map();
    for (const row of rows) {
      const partnerId = Number(row.sender_id) === req.userId ? Number(row.recipient_id) : Number(row.sender_id);
      if (!byPartner.has(partnerId)) {
        byPartner.set(partnerId, { partnerId, lastMessage: publicMessage(row), unreadCount: 0 });
      }
      if (Number(row.recipient_id) === req.userId && !row.is_read) {
        byPartner.get(partnerId).unreadCount += 1;
      }
    }
    const conversations = [];
    for (const conv of byPartner.values()) {
      const partner = await getUserById(conv.partnerId);
      conversations.push({ partner: publicUser(partner), lastMessage: conv.lastMessage, unreadCount: conv.unreadCount });
    }
    return res.json({ conversations });
  }));

  app.get('/api/messages/unread-count', auth, wrap(async (req, res) => {
    const { rows } = await query(
      'SELECT COUNT(*) AS c FROM messages WHERE recipient_id = $1 AND is_read = false',
      [req.userId]
    );
    const groupUnread = await groupUnreadCount(req.userId);
    return res.json({ unreadCount: Number(rows[0].c) + groupUnread });
  }));

  app.get('/api/messages/:userId', auth, wrap(async (req, res) => {
    const partnerId = parseId(req.params.userId);
    if (!partnerId) return fail(res, 400, 'VALIDATION', 'Invalid user id');
    const partner = await getUserById(partnerId);
    if (!partner) return fail(res, 404, 'NOT_FOUND', 'User not found');
    const { rows } = await query(
      `SELECT * FROM messages
       WHERE (sender_id = $1 AND recipient_id = $2) OR (sender_id = $2 AND recipient_id = $1)
       ORDER BY created_at DESC, id DESC LIMIT 100`,
      [req.userId, partnerId]
    );
    await query(
      'UPDATE messages SET is_read = true WHERE sender_id = $1 AND recipient_id = $2 AND is_read = false',
      [partnerId, req.userId]
    );
    const messages = rows.reverse().map(publicMessage);
    return res.json({ partner: publicUser(partner), messages });
  }));

  app.post('/api/messages/:userId/read', auth, wrap(async (req, res) => {
    const partnerId = parseId(req.params.userId);
    if (!partnerId) return fail(res, 400, 'VALIDATION', 'Invalid user id');
    await query(
      'UPDATE messages SET is_read = true WHERE sender_id = $1 AND recipient_id = $2 AND is_read = false',
      [partnerId, req.userId]
    );
    return res.json({ ok: true });
  }));

  app.post('/api/messages', auth, wrap(async (req, res) => {
    const recipientId = parseId(req.body.recipientId);
    const text = typeof req.body.text === 'string' ? req.body.text.trim() : '';
    if (!recipientId) return fail(res, 400, 'VALIDATION', 'recipientId is required');
    if (recipientId === req.userId) return fail(res, 400, 'VALIDATION', 'You cannot message yourself');
    if (text.length < 1 || text.length > 2000) return fail(res, 400, 'VALIDATION', 'text must be 1-2000 characters');
    const recipient = await getUserById(recipientId);
    if (!recipient) return fail(res, 404, 'NOT_FOUND', 'Recipient not found');
    const message = await sendMessage(req.userId, recipientId, text);
    return res.status(201).json({ message });
  }));

  // ---------- Group chat ----------
  app.post('/api/groups', auth, wrap(async (req, res) => {
    const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
    if (name.length < 1 || name.length > 60) {
      return fail(res, 400, 'VALIDATION', 'name must be 1-60 characters');
    }
    const parsed = parseMemberIds(req.body.memberIds, req.userId);
    if (parsed.error) return fail(res, 400, 'VALIDATION', parsed.error);
    if (parsed.ids.length < 1) {
      return fail(res, 400, 'VALIDATION', 'At least one other member is required');
    }
    if (!(await usersExist(parsed.ids))) {
      return fail(res, 400, 'VALIDATION', 'memberIds contains a user that does not exist');
    }
    const { rows } = await query(
      'INSERT INTO groups (name, created_by) VALUES ($1, $2) RETURNING *',
      [name, req.userId]
    );
    const group = rows[0];
    await addGroupMembers(group.id, [req.userId, ...parsed.ids]);
    const members = await getGroupMembers(group.id);
    return res.status(201).json({ group: publicGroup(group, members) });
  }));

  app.get('/api/groups', auth, wrap(async (req, res) => {
    const { rows } = await query(
      `SELECT g.* FROM groups g
       JOIN group_members gm ON gm.group_id = g.id AND gm.user_id = $1`,
      [req.userId]
    );
    const groups = [];
    for (const group of rows) {
      const members = await getGroupMembers(group.id);
      const last = await query(
        `SELECT * FROM group_messages WHERE group_id = $1
         ORDER BY created_at DESC, id DESC LIMIT 1`,
        [group.id]
      );
      let lastMessage = null;
      if (last.rows[0]) {
        const sender = await getUserById(last.rows[0].sender_id);
        lastMessage = publicGroupMessage(last.rows[0], sender);
      }
      const unreadCount = await groupUnreadCount(req.userId, group.id);
      groups.push(publicGroup(group, members, { lastMessage, unreadCount }));
    }
    // Most recent activity first (last message, else group creation).
    groups.sort((a, b) => {
      const aTime = new Date(a.lastMessage ? a.lastMessage.createdAt : a.createdAt).getTime();
      const bTime = new Date(b.lastMessage ? b.lastMessage.createdAt : b.createdAt).getTime();
      return bTime - aTime || b.id - a.id;
    });
    return res.json({ groups });
  }));

  app.get('/api/groups/:id', auth, wrap(async (req, res) => {
    const found = await requireGroupMember(req, res);
    if (!found) return undefined;
    const members = await getGroupMembers(found.group.id);
    return res.json({ group: publicGroup(found.group, members) });
  }));

  app.get('/api/groups/:id/messages', auth, wrap(async (req, res) => {
    const found = await requireGroupMember(req, res);
    if (!found) return undefined;
    const group = found.group;
    const members = await getGroupMembers(group.id);
    const { rows } = await query(
      `SELECT * FROM group_messages WHERE group_id = $1
       ORDER BY created_at DESC, id DESC LIMIT 100`,
      [group.id]
    );
    // Sender may have left the group, so resolve senders beyond the
    // current member list too.
    const senderCache = new Map(members.map((m) => [Number(m.id), m]));
    const messages = [];
    for (const row of rows.reverse()) {
      if (!senderCache.has(Number(row.sender_id))) {
        senderCache.set(Number(row.sender_id), await getUserById(row.sender_id));
      }
      messages.push(publicGroupMessage(row, senderCache.get(Number(row.sender_id))));
    }
    await markGroupRead(group.id, req.userId);
    return res.json({
      group: {
        id: Number(group.id),
        name: group.name,
        memberCount: members.length,
        members: members.map((m) => publicUser(m)),
      },
      messages,
    });
  }));

  app.post('/api/groups/:id/messages', auth, wrap(async (req, res) => {
    const found = await requireGroupMember(req, res);
    if (!found) return undefined;
    const text = typeof req.body.text === 'string' ? req.body.text.trim() : '';
    if (text.length < 1 || text.length > 2000) {
      return fail(res, 400, 'VALIDATION', 'text must be 1-2000 characters');
    }
    const message = await sendGroupMessage(req.userId, found.group, text);
    return res.status(201).json({ message });
  }));

  app.post('/api/groups/:id/members', auth, wrap(async (req, res) => {
    const found = await requireGroupMember(req, res);
    if (!found) return undefined;
    const parsed = parseMemberIds(req.body.memberIds, req.userId);
    if (parsed.error) return fail(res, 400, 'VALIDATION', parsed.error);
    if (!Array.isArray(req.body.memberIds) || req.body.memberIds.length === 0) {
      return fail(res, 400, 'VALIDATION', 'memberIds must be a non-empty array of user ids');
    }
    if (!(await usersExist(parsed.ids))) {
      return fail(res, 400, 'VALIDATION', 'memberIds contains a user that does not exist');
    }
    await addGroupMembers(found.group.id, parsed.ids);
    const members = await getGroupMembers(found.group.id);
    return res.json({ group: publicGroup(found.group, members) });
  }));

  app.delete('/api/groups/:id/members/me', auth, wrap(async (req, res) => {
    const found = await requireGroupMember(req, res);
    if (!found) return undefined;
    await query(
      'DELETE FROM group_members WHERE group_id = $1 AND user_id = $2',
      [found.group.id, req.userId]
    );
    const { rows } = await query(
      'SELECT COUNT(*) AS c FROM group_members WHERE group_id = $1',
      [found.group.id]
    );
    if (Number(rows[0].c) === 0) {
      // Last member left: delete the group (messages/members/
      // notifications cascade).
      await query('DELETE FROM groups WHERE id = $1', [found.group.id]);
    }
    return res.json({ ok: true, left: true });
  }));

  app.post('/api/groups/:id/read', auth, wrap(async (req, res) => {
    const found = await requireGroupMember(req, res);
    if (!found) return undefined;
    await markGroupRead(found.group.id, req.userId);
    return res.json({ ok: true });
  }));

  // ---------- Notifications ----------
  app.get('/api/notifications', auth, wrap(async (req, res) => {
    const { rows } = await query(
      `SELECT n.*, u.name AS actor_name, u.username AS actor_username, u.avatar_url AS actor_avatar_url
       FROM notifications n JOIN users u ON u.id = n.actor_id
       WHERE n.user_id = $1 ORDER BY n.created_at DESC, n.id DESC LIMIT 50`,
      [req.userId]
    );
    const unread = await query(
      'SELECT COUNT(*) AS c FROM notifications WHERE user_id = $1 AND is_read = false',
      [req.userId]
    );
    return res.json({
      unreadCount: Number(unread.rows[0].c),
      notifications: rows.map((r) => ({
        id: Number(r.id),
        type: r.type,
        postId: r.post_id ? Number(r.post_id) : null,
        messageId: r.message_id ? Number(r.message_id) : null,
        groupId: r.group_id ? Number(r.group_id) : null,
        isRead: Boolean(r.is_read),
        createdAt: r.created_at,
        actor: { id: Number(r.actor_id), name: r.actor_name, username: r.actor_username, avatarUrl: r.actor_avatar_url || null },
      })),
    });
  }));

  app.post('/api/notifications/read', auth, wrap(async (req, res) => {
    await query('UPDATE notifications SET is_read = true WHERE user_id = $1 AND is_read = false', [req.userId]);
    return res.json({ ok: true });
  }));

  // ---------- Calls: history + ICE servers ----------
  // NOTE: /api/calls/ice-servers must stay above any /api/calls/:id route.
  app.get('/api/calls/ice-servers', auth, wrap(async (req, res) => {
    const stunUrls = (process.env.STUN_URL || 'stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302')
      .split(',').map((s) => s.trim()).filter(Boolean);
    const iceServers = [];
    if (stunUrls.length > 0) iceServers.push({ urls: stunUrls });
    const turnUrls = (process.env.TURN_URL || '')
      .split(',').map((s) => s.trim()).filter(Boolean);
    if (turnUrls.length > 0) {
      const turn = { urls: turnUrls };
      if (process.env.TURN_USERNAME) turn.username = process.env.TURN_USERNAME;
      if (process.env.TURN_CREDENTIAL) turn.credential = process.env.TURN_CREDENTIAL;
      iceServers.push(turn);
    }
    return res.json({ iceServers, turnConfigured: turnUrls.length > 0 });
  }));

  app.get('/api/calls', auth, wrap(async (req, res) => {
    const { limit, offset } = pagination(req);
    const { rows } = await query(
      `SELECT c.*,
         caller.name AS caller_name, caller.username AS caller_username,
         caller.avatar_url AS caller_avatar_url,
         callee.name AS callee_name, callee.username AS callee_username,
         callee.avatar_url AS callee_avatar_url
       FROM calls c
       JOIN users caller ON caller.id = c.caller_id
       JOIN users callee ON callee.id = c.callee_id
       WHERE c.caller_id = $1 OR c.callee_id = $1
       ORDER BY c.created_at DESC, c.id DESC LIMIT $2 OFFSET $3`,
      [req.userId, limit, offset]
    );
    const calls = rows.map((r) => {
      const caller = {
        id: Number(r.caller_id), name: r.caller_name,
        username: r.caller_username, avatarUrl: r.caller_avatar_url || null,
      };
      const callee = {
        id: Number(r.callee_id), name: r.callee_name,
        username: r.callee_username, avatarUrl: r.callee_avatar_url || null,
      };
      const outgoing = Number(r.caller_id) === req.userId;
      return {
        id: Number(r.id),
        callerId: Number(r.caller_id),
        calleeId: Number(r.callee_id),
        kind: r.kind,
        status: r.status,
        direction: outgoing ? 'outgoing' : 'incoming',
        peer: outgoing ? callee : caller,
        caller,
        callee,
        createdAt: r.created_at,
        endedAt: r.ended_at || null,
      };
    });
    return res.json({ calls, limit, offset });
  }));

  app.use('/api', (req, res) => fail(res, 404, 'NOT_FOUND', 'Endpoint not found'));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err && err.type === 'entity.too.large') {
      return fail(res, 413, 'TOO_LARGE', 'Request body too large (videos are capped at 12 MB; use a smaller file)');
    }
    if (err && err.type === 'entity.parse.failed') {
      return fail(res, 400, 'BAD_JSON', 'Request body is not valid JSON');
    }
    console.error('[rivo] error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Something went wrong on the server');
  });

  // ---------- Socket.io realtime ----------
  io.use((socket, next) => {
    const token =
      (socket.handshake.auth && socket.handshake.auth.token) ||
      ((socket.handshake.headers.authorization || '').startsWith('Bearer ')
        ? socket.handshake.headers.authorization.slice(7)
        : null);
    if (!token) return next(new Error('Missing auth token'));
    try {
      const payload = verifyToken(token);
      socket.data.userId = Number(payload.id);
      return next();
    } catch {
      return next(new Error('Invalid or expired token'));
    }
  });

  io.on('connection', (socket) => {
    const userId = socket.data.userId;
    socket.join(`user:${userId}`);
    if (!onlineSockets.has(userId)) onlineSockets.set(userId, new Set());
    onlineSockets.get(userId).add(socket.id);

    socket.on('message:send', async (payload, ack) => {
      try {
        const recipientId = parseId(payload && payload.recipientId);
        const text = payload && typeof payload.text === 'string' ? payload.text.trim() : '';
        if (!recipientId || recipientId === userId) throw new Error('Invalid recipientId');
        if (text.length < 1 || text.length > 2000) throw new Error('text must be 1-2000 characters');
        const recipient = await getUserById(recipientId);
        if (!recipient) throw new Error('Recipient not found');
        const message = await sendMessage(userId, recipientId, text);
        if (typeof ack === 'function') ack({ ok: true, message });
      } catch (err) {
        if (typeof ack === 'function') ack({ ok: false, error: err.message });
      }
    });

    socket.on('typing:start', (payload) => {
      const recipientId = parseId(payload && payload.recipientId);
      if (recipientId) io.to(`user:${recipientId}`).emit('typing:start', { fromUserId: userId });
    });
    socket.on('typing:stop', (payload) => {
      const recipientId = parseId(payload && payload.recipientId);
      if (recipientId) io.to(`user:${recipientId}`).emit('typing:stop', { fromUserId: userId });
    });

    // ---------- Group chat realtime ----------
    socket.on('group:message:send', async (payload, ack) => {
      try {
        const groupId = parseId(payload && payload.groupId);
        const text = payload && typeof payload.text === 'string' ? payload.text.trim() : '';
        if (!groupId) throw new Error('Invalid groupId');
        if (text.length < 1 || text.length > 2000) throw new Error('text must be 1-2000 characters');
        const group = await getGroupById(groupId);
        if (!group) throw new Error('Group not found');
        if (!(await isGroupMember(groupId, userId))) {
          throw new Error('You are not a member of this group');
        }
        const message = await sendGroupMessage(userId, group, text);
        if (typeof ack === 'function') ack({ ok: true, message });
      } catch (err) {
        if (typeof ack === 'function') ack({ ok: false, error: err.message });
      }
    });

    async function relayGroupTyping(event, payload) {
      try {
        const groupId = parseId(payload && payload.groupId);
        if (!groupId) return;
        if (!(await isGroupMember(groupId, userId))) return; // silent drop
        const members = await getGroupMembers(groupId);
        for (const member of members) {
          if (Number(member.id) !== userId) {
            io.to(`user:${member.id}`).emit(event, { groupId, fromUserId: userId });
          }
        }
      } catch (err) {
        console.error('[rivo] group typing relay failed:', err.message);
      }
    }
    socket.on('group:typing:start', (payload) => relayGroupTyping('group:typing:start', payload));
    socket.on('group:typing:stop', (payload) => relayGroupTyping('group:typing:stop', payload));

    // ---------- Voice/video call signaling (WebRTC) ----------
    // Client emits call:invite/accept/reject/end/signal; see API.md.
    // Every handler also answers an ack callback when the client passes
    // one, and validation failures emit call:error to the sender only.
    function callError(ack, code, message, callId) {
      socket.emit('call:error', { code, error: message, ...(callId ? { callId } : {}) });
      if (typeof ack === 'function') ack({ ok: false, code, error: message, ...(callId ? { callId } : {}) });
    }

    function getParticipantCall(payload, ack) {
      const callId = payload && typeof payload.callId === 'string' ? payload.callId : null;
      const call = callId ? activeCalls.get(callId) : null;
      if (!call) {
        callError(ack, 'CALL_NOT_FOUND', 'Call not found or already ended', callId || undefined);
        return null;
      }
      if (userId !== call.callerId && userId !== call.calleeId) {
        callError(ack, 'FORBIDDEN', 'You are not a participant in this call', callId);
        return null;
      }
      return call;
    }

    socket.on('call:invite', async (payload, ack) => {
      try {
        const toUserId = parseId(payload && (payload.toUserId ?? payload.recipientId ?? payload.calleeId));
        const kind = payload && payload.kind === undefined ? 'voice' : payload && payload.kind;
        if (!toUserId) return callError(ack, 'VALIDATION', 'toUserId is required');
        if (toUserId === userId) return callError(ack, 'SELF_CALL', 'You cannot call yourself');
        if (kind !== 'voice' && kind !== 'video') {
          return callError(ack, 'VALIDATION', "kind must be 'voice' or 'video'");
        }
        const [caller, callee] = await Promise.all([getUserById(userId), getUserById(toUserId)]);
        if (!callee) return callError(ack, 'NOT_FOUND', 'User not found');

        const callId = crypto.randomUUID();

        // Busy: recipient (or the caller) is already in a ringing/active call.
        if (activeCallByUser.has(toUserId) || activeCallByUser.has(userId)) {
          await insertCallRow(userId, toUserId, kind, 'busy', true);
          socket.emit('call:busy', { callId, toUserId, kind });
          if (typeof ack === 'function') ack({ ok: false, code: 'BUSY', callId, toUserId, kind });
          return undefined;
        }

        // Offline: no live socket for the recipient; record as missed.
        if (!isUserOnline(toUserId)) {
          await insertCallRow(userId, toUserId, kind, 'missed', true);
          socket.emit('call:offline', { callId, toUserId, kind });
          if (typeof ack === 'function') ack({ ok: false, code: 'OFFLINE', callId, toUserId, kind });
          return undefined;
        }

        // Reserve both users synchronously (no await above this point in
        // the check-and-reserve) so simultaneous invites see each other.
        const call = {
          callId,
          callerId: userId,
          calleeId: toUserId,
          kind,
          state: 'ringing',
          startedAt: new Date().toISOString(),
          callerInfo: briefUser(caller),
          calleeInfo: briefUser(callee),
          dbId: null,
          dbPromise: null,
        };
        activeCalls.set(callId, call);
        activeCallByUser.set(userId, callId);
        activeCallByUser.set(toUserId, callId);
        call.dbPromise = insertCallRow(userId, toUserId, kind, 'ringing')
          .then((id) => { call.dbId = id; return id; });
        await call.dbPromise;

        // The callee may have disconnected (ending the call) meanwhile.
        if (!activeCalls.has(callId)) {
          if (typeof ack === 'function') ack({ ok: false, code: 'ENDED', callId, toUserId, kind });
          return undefined;
        }

        io.to(`user:${toUserId}`).emit('call:incoming', {
          callId,
          from: call.callerInfo,
          fromUserId: userId,
          kind,
        });
        // Tell the caller the server-generated callId (also in the ack),
        // which it needs for call:signal / call:end.
        socket.emit('call:ringing', { callId, toUserId, kind, state: 'ringing' });
        if (typeof ack === 'function') ack({ ok: true, callId, toUserId, kind, state: 'ringing' });
        return undefined;
      } catch (err) {
        console.error('[rivo] call:invite failed:', err);
        return callError(ack, 'SERVER_ERROR', 'Could not start the call');
      }
    });

    socket.on('call:accept', async (payload, ack) => {
      const call = getParticipantCall(payload, ack);
      if (!call) return;
      if (userId !== call.calleeId) {
        callError(ack, 'FORBIDDEN', 'Only the person being called can accept', call.callId);
        return;
      }
      if (call.state !== 'ringing') {
        callError(ack, 'VALIDATION', 'Call is not ringing', call.callId);
        return;
      }
      call.state = 'accepted';
      call.acceptedAt = new Date().toISOString();
      await updateCallRow(call, 'accepted');
      io.to(`user:${call.callerId}`).emit('call:accepted', callPayload(call, userId));
      if (typeof ack === 'function') ack({ ok: true, callId: call.callId, state: 'accepted' });
    });

    socket.on('call:reject', async (payload, ack) => {
      const call = getParticipantCall(payload, ack);
      if (!call) return;
      if (userId !== call.calleeId) {
        callError(ack, 'FORBIDDEN', 'Only the person being called can reject; use call:end to cancel', call.callId);
        return;
      }
      if (call.state !== 'ringing') {
        callError(ack, 'VALIDATION', 'Call is not ringing; use call:end to hang up', call.callId);
        return;
      }
      cleanupCall(call);
      await updateCallRow(call, 'rejected', true);
      io.to(`user:${call.callerId}`).emit('call:rejected', callPayload(call, userId));
      if (typeof ack === 'function') ack({ ok: true, callId: call.callId, state: 'rejected' });
    });

    socket.on('call:end', async (payload, ack) => {
      const call = getParticipantCall(payload, ack);
      if (!call) return;
      const otherId = userId === call.callerId ? call.calleeId : call.callerId;
      const wasRinging = call.state === 'ringing';
      cleanupCall(call);
      await updateCallRow(call, wasRinging ? 'missed' : 'ended', true);
      io.to(`user:${otherId}`).emit(
        'call:ended',
        callPayload(call, userId, { reason: wasRinging ? 'cancelled' : 'ended' })
      );
      if (typeof ack === 'function') ack({ ok: true, callId: call.callId, state: 'ended' });
    });

    socket.on('call:signal', (payload, ack) => {
      const call = getParticipantCall(payload, ack);
      if (!call) return;
      if (!payload || payload.data === undefined) {
        callError(ack, 'VALIDATION', 'data is required', call.callId);
        return;
      }
      // Relay SDP offer/answer and ICE candidates verbatim, only to the
      // other participant. Allowed while ringing or accepted so either
      // offer-first or accept-first app flow works.
      const otherId = userId === call.callerId ? call.calleeId : call.callerId;
      const from = userId === call.callerId ? call.callerInfo : call.calleeInfo;
      io.to(`user:${otherId}`).emit('call:signal', {
        callId: call.callId,
        from,
        fromUserId: userId,
        data: payload.data,
      });
      if (typeof ack === 'function') ack({ ok: true, callId: call.callId });
    });

    socket.on('disconnect', async () => {
      const sockets = onlineSockets.get(userId);
      if (sockets) {
        sockets.delete(socket.id);
        if (sockets.size > 0) return; // still online on another device
        onlineSockets.delete(userId);
      }
      const callId = activeCallByUser.get(userId);
      const call = callId ? activeCalls.get(callId) : null;
      if (!call) return;
      const otherId = userId === call.callerId ? call.calleeId : call.callerId;
      const wasRinging = call.state === 'ringing';
      cleanupCall(call);
      await updateCallRow(call, wasRinging ? 'missed' : 'ended', true);
      io.to(`user:${otherId}`).emit(
        'call:ended',
        callPayload(call, userId, { reason: 'disconnect' })
      );
    });
  });

  return {
    app,
    server,
    io,
    db,
    async close() {
      io.close();
      await new Promise((resolve) => server.close(resolve));
      await db.close();
    },
  };
}

module.exports = { createApp };
