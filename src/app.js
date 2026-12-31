'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { Server } = require('socket.io');
const { createDb } = require('./db');
const { createS3Client } = require('./s3');
const aiWork = require('./ai-work');
const aiSticker = require('./ai-sticker');
const { normalizeProfileLinks } = require('./social-links');
const { BADGES, BADGE_BY_ID, badgeIconUrl, publicBadge, badgeSvg,
  PREMIUM_STICKERS, PREMIUM_STICKER_BY_EMOJI, nameStickerShape,
  groupLevel, groupLevelSvg, AVATAR_DECORATIONS,
  AVATAR_DECORATION_BY_ID } = require('./badges');
const { Readable } = require('stream');

const USERNAME_RE = /^[a-z0-9_.]{3,30}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_IMAGE_CHARS = 2800000; // ~2.1 MB decoded base64 image
const MAX_VIDEO_BYTES = 12 * 1024 * 1024; // 12 MB decoded reel video cap
const MAX_VIDEO_BYTES_VERIFIED = 25 * 1024 * 1024; // blue-tick subscribers
const MAX_MUSIC_BYTES = 8 * 1024 * 1024; // 8 MB decoded audio cap
const VIDEO_MIME_TYPES = ['video/mp4', 'video/webm', 'video/quicktime'];
const IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const MAX_AD_IMAGE_BYTES = 2 * 1024 * 1024; // 2 MB decoded ad image cap
// Accepted music uploads. Both full MIME types and bare extensions
// ('mp3', 'm4a', ...) are accepted and normalized to the MIME type.
const MUSIC_MIME_TYPES = {
  'audio/mpeg': 'audio/mpeg',
  'audio/mp3': 'audio/mpeg',
  mp3: 'audio/mpeg',
  'audio/mp4': 'audio/mp4',
  'audio/x-m4a': 'audio/mp4',
  'audio/m4a': 'audio/mp4',
  m4a: 'audio/mp4',
  'audio/aac': 'audio/aac',
  aac: 'audio/aac',
  'audio/ogg': 'audio/ogg',
  ogg: 'audio/ogg',
  'audio/wav': 'audio/wav',
  'audio/x-wav': 'audio/wav',
  wav: 'audio/wav',
};
const PRIVACY_VALUES = ['public', 'followers', 'private', 'close'];
const REACTION_VALUES = ['like', 'love', 'haha', 'wow', 'sad', 'angry'];
const REPORT_REASONS = [
  'spam', 'harassment', 'hate_speech', 'violence', 'nudity_sexual',
  'scam_fraud', 'impersonation', 'copyright', 'self_harm', 'other',
];
const MAX_GROUP_MEMBERS_PER_REQUEST = 100;
const SITE_URL = 'https://rivo-server-r5sl.onrender.com';
// AI members: clearly labelled AI profiles (never fake humans). Seeded
// on boot; chat/comment replies run on Gemini via GEMINI_API_KEY env.
const AI_MEMBERS = [
  { key: 'oxy', name: 'Oxy', username: 'oxy.ai', role: 'Leader · Helper', persona: 'warm leader and helper, plans work and keeps everyone together' },
  { key: 'alex', name: 'Alex', username: 'alex.ai', role: 'Leader', persona: 'calm team leader who breaks big work into small steps' },
  { key: 'mia', name: 'Mia', username: 'mia.ai', role: 'Designer', persona: 'creative designer who loves colour, layout and pretty UI' },
  { key: 'ryan', name: 'Ryan', username: 'ryan.ai', role: 'Developer', persona: 'practical developer who explains code simply' },
  { key: 'sofia', name: 'Sofia', username: 'sofia.ai', role: 'Writer', persona: 'gentle writer for captions, stories and scripts' },
  { key: 'leo', name: 'Leo', username: 'leo.ai', role: 'Video', persona: 'video editor who thinks in hooks, cuts and thumbnails' },
  { key: 'nina', name: 'Nina', username: 'nina.ai', role: 'Uploader', persona: 'organised uploader who loves schedules and checklists' },
  { key: 'kevin', name: 'Kevin', username: 'kevin.ai', role: 'Researcher', persona: 'curious researcher who checks facts before answering' },
  { key: 'ruby', name: 'Ruby', username: 'ruby.ai', role: 'Checker', persona: 'careful checker who spots mistakes and risks' },
  { key: 'joy', name: 'Joy', username: 'joy.ai', role: 'Voice', persona: 'cheerful voice artist who keeps the mood light' },
  { key: 'fiona', name: 'Fiona', username: 'fiona.ai', role: 'Manager', persona: 'tidy manager who tracks tasks, time and follow-ups' },
];
const AI_BY_KEY = Object.fromEntries(AI_MEMBERS.map((m) => [m.key, m]));

// Gemini key copied through dashboards sometimes arrives quoted or with
// stray whitespace. Clean it without ever logging the value.
function cleanGeminiKey(value) {
  let key = String(value || '').trim();
  if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
    key = key.slice(1, -1).trim();
  }
  return key.replace(/^Bearer\s+/i, '').replace(/\s+/g, '');
}
function geminiApiKey() {
  return cleanGeminiKey(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.GEMINI_KEY || '');
}
function normalizeAiContents(history, latest) {
  const turns = [];
  for (const h of [...(history || []), { fromAi: false, text: latest }]) {
    const text = String((h && h.text) || '').trim().slice(0, 2000);
    if (!text) continue;
    const role = h.fromAi ? 'model' : 'user';
    if (!turns.length && role === 'model') continue; // Gemini history must start with user
    const last = turns[turns.length - 1];
    if (last && last.role === role) last.parts[0].text += `\n${text}`;
    else turns.push({ role, parts: [{ text }] });
  }
  return turns.length ? turns : [{ role: 'user', parts: [{ text: 'হ্যালো' }] }];
}
function safeGeminiError(data, status, key) {
  const e = (data && data.error) || {};
  let detail = [e.status, e.code, e.message].filter(Boolean).join(' ');
  if (key) detail = detail.split(key).join('[redacted]');
  detail = detail.replace(/AIza[0-9A-Za-z_-]+/g, '[redacted]').slice(0, 240);
  return `HTTP ${status}${detail ? ` ${detail}` : ''}`;
}
// Robust Gemini text call for AI members. The old call used only
// gemini-2.5-flash-lite/flash with maxOutputTokens=500 and no
// thinkingBudget: on 2.5 models thinking can consume the whole budget
// and return 200 with no text (MAX_TOKENS), which users saw as the
// generic Bengali "sorry" every time. Now: thinking off, larger budget,
// more fallback models, retry transient errors, and if a model rejects
// the structured payload (400) or returns empty, retry once with a
// simple single-turn prompt. Errors are logged with model/status only.
async function geminiAiReply({ key, modelEnv, system, history, latest, fetchImpl, sleep, logger, maxOutputTokens = 900, maxChars = 1900 } = {}) {
  const apiKey = cleanGeminiKey(key);
  if (!apiKey) return '';
  const doFetch = fetchImpl || fetch;
  const wait = sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const log = logger || console;
  const models = [...new Set([
    String(modelEnv || '').trim(),
    'gemini-2.5-flash-lite', 'gemini-flash-lite-latest',
    'gemini-2.5-flash', 'gemini-flash-latest',
    'gemini-2.0-flash-lite', 'gemini-2.0-flash',
  ].filter(Boolean))];
  const structured = {
    systemInstruction: { parts: [{ text: system }] },
    contents: normalizeAiContents(history, latest),
    generationConfig: { maxOutputTokens, temperature: 0.8, thinkingConfig: { thinkingBudget: 0 } },
  };
  const simple = {
    contents: [{ role: 'user', parts: [{ text: `${system}\n\nUser: ${String(latest || '').slice(0, 2000)}` }] }],
    generationConfig: { maxOutputTokens, temperature: 0.8 },
  };
  const deadline = Date.now() + 40000;
  let lastErr = null;
  for (const model of models) {
    let payload = structured;
    let simplified = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (Date.now() > deadline) break;
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 12000);
        const r = await doFetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
          {
            method: 'POST', signal: ctrl.signal,
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
            body: JSON.stringify(payload),
          }
        ).finally(() => clearTimeout(timer));
        const data = await r.json().catch(() => null);
        if (r.ok) {
          const cand = ((data && data.candidates) || [])[0] || {};
          const text = ((cand.content || {}).parts || []).map((part) => part.text || '').join('').trim();
          if (text) return text.slice(0, maxChars);
          lastErr = new Error(`${model} empty reply${cand.finishReason ? ` (${cand.finishReason})` : ''}`);
          if (!simplified) { payload = simple; simplified = true; continue; }
          break;
        }
        lastErr = new Error(`${model} ${safeGeminiError(data, r.status, apiKey)}`);
        if (r.status === 400 && !simplified) { payload = simple; simplified = true; continue; }
        if ([429, 500, 502, 503, 504].includes(r.status) && attempt === 0) { await wait(700); continue; }
        break; // 401/403/404 etc: next model / final log
      } catch (err) {
        lastErr = new Error(`${model} ${err && err.name === 'AbortError' ? 'timeout' : 'network error'}`);
        if (attempt === 0) { await wait(500); continue; }
        break;
      }
    }
  }
  if (lastErr) log.warn('[rivo] AI reply failed:', lastErr.message);
  return '';
}

// Admin-editable settings (settings table) and their defaults, used
// until an admin saves a value from the panel.
const SETTINGS_DEFAULTS = {
  subscriptionPrice: 0.99, // USD, 1-month blue-tick plan
  subscriptionPrice2Months: 1.79, // USD, 2-month plan
  subscriptionPrice12Months: 7.99, // USD, 12-month plan
  binancePayId: '',
  usdtAddress: '',
  usdtNetwork: 'TRC20',
  latestVersionCode: 172,
  latestVersionName: '0.01.171',
  // Own redirect endpoint: resolves whichever release asset name was
  // actually uploaded (rivo.apk or rivo-<version>.apk), so an asset
  // naming mismatch can never break in-app update downloads again.
  apkUrl: 'https://rivo-server-r5sl.onrender.com/api/update.apk',
  releaseNotes: '',
  forceUpdate: false,
  maintenanceMode: false,
  maintenanceMessage: 'Rivo is under maintenance. Please try again soon.',
};

function fail(res, status, code, message) {
  return res.status(status).json({ error: message, code });
}

function wrap(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

/**
 * Admin check: a user is an admin when users.is_admin is true OR their
 * username matches the ADMIN_USERNAME environment variable
 * (case-insensitive). The env admin is the bootstrap/recovery path —
 * it cannot be removed through the API, only by changing the env var.
 */
function envAdminUsername() {
  return (process.env.ADMIN_USERNAME || '').trim().toLowerCase();
}

function isEnvAdmin(row) {
  const envName = envAdminUsername();
  return Boolean(row && envName && String(row.username || '').toLowerCase() === envName);
}

function isAdminUser(row) {
  return Boolean(row && (row.is_admin || isEnvAdmin(row)));
}

/** Usernames nobody may claim by registering / Google signup. */
const RESERVED_USERNAMES = new Set(['admin', 'support', 'rivo', ...AI_MEMBERS.map((m) => m.username)]);
function isReservedUsername(username) {
  const name = String(username || '').trim().toLowerCase();
  return RESERVED_USERNAMES.has(name) || (name !== '' && name === envAdminUsername());
}

/** True for a unique-violation from PostgreSQL (or pg-mem). */
function isUniqueViolation(err) {
  return Boolean(err && (err.code === '23505'
    || /duplicate key|unique constraint/i.test(String(err.message || ''))));
}

/**
 * Blue tick: verified while a paid subscription is active
 * (verified_until in the future), or permanently for admins and the
 * ADMIN_USERNAME owner account.
 */
function isVerifiedUser(row) {
  if (!row) return false;
  if (isAdminUser(row)) return true;
  if (!row.verified_until) return false;
  return new Date(row.verified_until).getTime() > Date.now();
}

// Premium = active blue-tick plan (verified_until) or admin/owner.
function isPremiumUser(row) { return isVerifiedUser(row); }

// Telegram-style animated sticker beside the name: premium only.
// When premium expires the sticker hides everywhere automatically.
function nameStickerFor(row) {
  if (!row || !isPremiumUser(row)) return null;
  return nameStickerShape(row.name_sticker);
}

// Admin-made profile stickers (0.0.146). The catalog is cached in
// memory so publicUser() stays synchronous; it is loaded on boot and
// refreshed after every admin create/edit/delete.
let customProfileStickers = [];
const ownedDecoSet = new Set(); // userId:decoId unexpired grants (display gate)
let customProfileStickerById = {};
function profileStickerShape(row) {
  if (!row) return null;
  let colors = ['#22d3ee', '#a855f7', '#ec4899'];
  try {
    const parsed = typeof row.colors === 'string' ? JSON.parse(row.colors) : row.colors;
    if (Array.isArray(parsed) && parsed.length === 3
      && parsed.every((c) => /^#[0-9a-fA-F]{6}$/.test(String(c)))) colors = parsed;
  } catch { /* keep defaults */ }
  return {
    id: String(row.id), name: row.name, kind: row.kind || 'sparkle',
    colors, imageUrl: row.image_url || null,
    position: row.position || 'top',
    size: Math.min(160, Math.max(35, Number(row.size) || 100)),
    animation: row.animation || 'bob',
    premiumOnly: row.premium_only !== false,
    active: row.active !== false,
    sortOrder: Number(row.sort_order || 0),
    custom: true,
    createdAt: row.created_at || null, updatedAt: row.updated_at || null,
  };
}
function builtinProfileStickers() {
  return AVATAR_DECORATIONS.map((d) => ({
    ...d, imageUrl: null, position: d.kind === 'frame' ? 'frame' : 'top',
    size: 100, animation: d.animated ? 'spin' : (d.kind === 'frame' ? 'spin' : 'bob'),
    category: d.category || 'classic', effect: d.effect || d.kind,
    premiumOnly: d.premiumOnly !== undefined ? d.premiumOnly : true,
    active: true, sortOrder: 0, custom: false,
  }));
}
function allProfileStickers({ activeOnly = true } = {}) {
  const custom = customProfileStickers
    .filter((d) => !activeOnly || d.active)
    .sort((a, b) => a.sortOrder - b.sortOrder || String(a.name).localeCompare(String(b.name)));
  return [...builtinProfileStickers(), ...custom];
}
function profileStickerById(id) {
  return builtinProfileStickers().find((d) => d.id === id)
    || customProfileStickerById[id] || null;
}
function avatarDecorationFor(row) {
  if (!row || !row.avatar_decoration) return null;
  const deco = profileStickerById(row.avatar_decoration);
  if (!deco || deco.active === false) return null;
  if (deco.premiumOnly !== false && !isPremiumUser(row)
      && !row._decoOwned && !ownedDecoSet.has(row.id + ':' + deco.id)) return null;
  return deco;
}
const PROFILE_STICKER_KINDS = ['frame', 'hanging', 'top', 'sides', 'sparkle', 'image'];
const PROFILE_STICKER_POSITIONS = ['frame', 'top', 'top-left', 'top-right',
  'bottom-left', 'bottom-right', 'center'];
const PROFILE_STICKER_ANIMATIONS = ['none', 'bob', 'swing', 'twinkle', 'spin', 'pulse', 'blink'];
function parseProfileStickerInput(body, existing = null) {
  const input = body && typeof body === 'object' ? body : {};
  const pick = (key, fallback) => (input[key] === undefined ? fallback : input[key]);
  const nameRaw = pick('name', existing ? existing.name : '');
  const name = typeof nameRaw === 'string' ? nameRaw.trim() : '';
  if (name.length < 1 || name.length > 60) return { error: 'name must be 1-60 characters' };
  const kind = String(pick('kind', existing ? existing.kind : 'image') || '');
  if (!PROFILE_STICKER_KINDS.includes(kind)) return { error: 'kind is not valid' };
  const position = String(pick('position', existing ? existing.position : 'top') || '');
  if (!PROFILE_STICKER_POSITIONS.includes(position)) return { error: 'position is not valid' };
  const animation = String(pick('animation', existing ? existing.animation : 'bob') || '');
  if (!PROFILE_STICKER_ANIMATIONS.includes(animation)) return { error: 'animation is not valid' };
  const size = Number(pick('size', existing ? existing.size : 100));
  if (!Number.isInteger(size) || size < 35 || size > 160) {
    return { error: 'size must be a whole number from 35 to 160' };
  }
  let colors = pick('colors', existing ? existing.colors : ['#22d3ee', '#a855f7', '#ec4899']);
  if (typeof colors === 'string') {
    try { colors = JSON.parse(colors); } catch { colors = null; }
  }
  if (!Array.isArray(colors) || colors.length !== 3
    || !colors.every((c) => /^#[0-9a-fA-F]{6}$/.test(String(c)))) {
    return { error: 'colors must be three hex colors' };
  }
  const imageRaw = pick('imageUrl', existing ? existing.image_url : null);
  let imageUrl = null;
  if (imageRaw !== null && imageRaw !== undefined && imageRaw !== '') {
    imageUrl = typeof imageRaw === 'string' ? imageRaw.trim() : null;
    if (!imageUrl || !isValidAdImageValue(imageUrl)) {
      return { error: 'imageUrl must be an https URL, an uploaded /api/media/... path, or a small base64 data image' };
    }
  }
  if (kind === 'image' && !imageUrl) return { error: 'Upload a sticker image, or choose a drawn style' };
  const premiumOnly = pick('premiumOnly', existing ? existing.premium_only !== false : true);
  const active = pick('active', existing ? existing.active !== false : true);
  if (typeof premiumOnly !== 'boolean' || typeof active !== 'boolean') {
    return { error: 'premiumOnly and active must be true or false' };
  }
  const sortOrder = Number(pick('sortOrder', existing ? existing.sort_order : 0));
  if (!Number.isInteger(sortOrder) || sortOrder < -1000 || sortOrder > 1000) {
    return { error: 'sortOrder must be a whole number from -1000 to 1000' };
  }
  return { values: { name, kind, colors, imageUrl, position, size,
    animation, premiumOnly, active, sortOrder } };
}

function selectedBadgeShape(badgeId) {
  const badge = badgeId && BADGE_BY_ID[badgeId];
  return badge ? { id: badge.id, name: badge.name, iconUrl: badgeIconUrl(badge) } : null;
}

function badgeVisibilityOf(row) {
  let hidden = [];
  try {
    const parsed = typeof row.hidden_badges === 'string'
      ? JSON.parse(row.hidden_badges || '[]') : row.hidden_badges;
    if (Array.isArray(parsed)) hidden = parsed.filter((id) => typeof id === 'string' && /^[a-z0-9-]{1,60}$/.test(id));
  } catch { hidden = []; }
  return { showBadges: row.show_badges !== false, hiddenBadges: hidden };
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
    profileEffect: row.profile_effect || null,
    nameColor: row.name_color || null,
    profileBg: row.profile_bg || null,
    profileBgVideo: row.profile_bg_video || null,
    verified: isVerifiedUser(row),
    premium: isPremiumUser(row),
    nameSticker: nameStickerFor(row),
    avatarDecoration: avatarDecorationFor(row),
    isAi: Boolean(row.is_ai),
    aiRole: row.is_ai && row.ai_key && AI_BY_KEY[row.ai_key] ? AI_BY_KEY[row.ai_key].role : null,
    isPrivate: Boolean(row.is_private),
    selectedBadge: (row.show_badges === false || badgeVisibilityOf(row).hiddenBadges.includes(row.selected_badge)) ? null : selectedBadgeShape(row.selected_badge),
    createdAt: row.created_at,
  };
  if (includeEmail) {
    user.email = row.email;
    // Only on the user's own object (register/login/me), never on
    // other people's profiles.
    user.isAdmin = isAdminUser(row);
    // Own object only: lets the admin panel tell the owner account
    // (who may demote/ban other admins) from a flag admin.
    user.isEnvAdmin = isEnvAdmin(row);
    // Email ownership (signup code / Google / password reset), not
    // the blue-tick `verified` flag above. Own object only.
    user.emailVerified = Boolean(row.email_verified);
    user.hideLikeCounts = Boolean(row.hide_like_counts);
    user.profileDetails = parseProfileDetails(row);
    user.badgeVisibility = badgeVisibilityOf(row);
    user.verifiedUntil = row.verified_until
      ? new Date(row.verified_until).toISOString()
      : null;
  }
  if (row.posts_count !== undefined) user.postsCount = Number(row.posts_count);
  if (row.followers_count !== undefined) user.followersCount = Number(row.followers_count);
  if (row.following_count !== undefined) user.followingCount = Number(row.following_count);
  if (row.is_following !== undefined) user.isFollowing = Boolean(row.is_following);
  if (row.follows_me !== undefined) {
    user.followsMe = Boolean(row.follows_me);
    user.isFriend = Boolean(user.isFollowing && user.followsMe);
  }
  if (row.is_muted !== undefined) user.isMuted = Boolean(row.is_muted);
  return user;
}

// Editable profile sections. One sanitized JSON document on the user
// row; every section has its own privacy: public, friends (mutual
// follow) or only_me. Unknown keys are dropped on save.
const PROFILE_PRIVACY_VALUES = ['public', 'friends', 'only_me'];
const PROFILE_DETAIL_FIELDS = {
  intro: { pinnedDetails: 500 },
  personal: {
    location: 120, hometown: 120, birthday: 10, relationship: 60,
    family: 240, gender: 60, languages: 240,
  },
  highlights: { title: 80, description: 240 },
  work: { jobTitle: 120, company: 160, description: 360 },
  education: { school: 180, degree: 180, description: 360 },
  hobbies: { items: 420 },
  interests: { music: 320, tv: 320, movies: 320, games: 320, sports: 320 },
  travel: { places: 520 },
  links: {
    website: 320, facebook: 320, instagram: 320, youtube: 320,
    tiktok: 320, x: 320, telegram: 320, other: 520,
  },
  contact: { email: 254, phone: 40, whatsapp: 40, telegram: 120 },
};
const PROFILE_DETAIL_DEFAULT_PRIVACY = {
  intro: 'public', personal: 'friends', highlights: 'public',
  work: 'public', education: 'public', hobbies: 'public',
  interests: 'public', travel: 'public', links: 'public',
  contact: 'only_me',
};

function emptyProfileDetails() {
  const out = {};
  for (const [section, fields] of Object.entries(PROFILE_DETAIL_FIELDS)) {
    out[section] = { privacy: PROFILE_DETAIL_DEFAULT_PRIVACY[section] };
    for (const field of Object.keys(fields)) out[section][field] = '';
  }
  return out;
}

function sanitizeProfileDetails(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const out = emptyProfileDetails();
  for (const [section, fields] of Object.entries(PROFILE_DETAIL_FIELDS)) {
    const raw = input[section];
    if (raw === undefined) continue;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (raw.privacy !== undefined) {
      if (!PROFILE_PRIVACY_VALUES.includes(raw.privacy)) return null;
      out[section].privacy = raw.privacy;
    }
    for (const [field, max] of Object.entries(fields)) {
      if (raw[field] === undefined) continue;
      if (typeof raw[field] !== 'string') return null;
      out[section][field] = raw[field].trim().slice(0, max);
    }
  }
  const birthday = out.personal.birthday;
  if (birthday) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(birthday);
    const date = match ? new Date(`${birthday}T00:00:00Z`) : null;
    if (!match || Number.isNaN(date.getTime())
      || date.toISOString().slice(0, 10) !== birthday
      || date.getUTCFullYear() < 1900 || date.getTime() > Date.now()) {
      return null;
    }
  }
  if (out.contact.email && !EMAIL_RE.test(out.contact.email)) return null;
  // Social links: usernames become canonical profile URLs; URLs must
  // be on the platform's own domain (no look-alike links).
  if (!normalizeProfileLinks(out)) return null;
  return out;
}

function parseProfileDetails(row) {
  let parsed = null;
  try {
    parsed = typeof row.profile_details === 'string'
      ? JSON.parse(row.profile_details || '{}')
      : row.profile_details;
  } catch {
    parsed = null;
  }
  const clean = sanitizeProfileDetails(parsed || {});
  if (clean) return clean;
  // Legacy row with a now-invalid link: keep other sections, clear
  // only the bad link fields instead of dropping everything.
  const fallback = sanitizeProfileDetails({ ...(parsed || {}), links: {} })
    || emptyProfileDetails();
  const rawLinks = (parsed && parsed.links) || {};
  for (const field of Object.keys(fallback.links)) {
    if (field !== 'privacy' && typeof rawLinks[field] === 'string') {
      fallback.links[field] = rawLinks[field].trim().slice(0, 520);
    }
  }
  if (['public', 'friends', 'only_me'].includes(rawLinks.privacy)) {
    fallback.links.privacy = rawLinks.privacy;
  }
  normalizeProfileLinks(fallback, { lenient: true });
  return fallback;
}

function filterProfileDetails(details, { isOwner = false, isFriend = false } = {}) {
  if (isOwner) return details;
  const out = {};
  for (const [section, value] of Object.entries(details)) {
    if (value.privacy === 'only_me') continue;
    if (value.privacy === 'friends' && !isFriend) continue;
    const { privacy, ...fields } = value;
    if (Object.values(fields).some((field) => field)) out[section] = fields;
  }
  return out;
}


function extractHashtags(caption){
  const out=[];const seen=new Set();
  for(const m of String(caption||'').matchAll(/#([\p{L}\p{M}\p{N}_]{1,40})/gu)){
    const tag=m[1].toLowerCase();
    if(!seen.has(tag)){seen.add(tag);out.push(tag);}
  }
  return out;
}
function parseVideoEdit(raw){
  if(raw===undefined||raw===null)return {value:null};
  if(typeof raw!=='object'||Array.isArray(raw))return {error:'videoEdit is not valid'};
  const num=(v,min,max)=>{const n=Number(v);return Number.isFinite(n)?Math.min(max,Math.max(min,Math.round(n*10)/10)):null;};
  const trimStart=num(raw.trimStart,0,3600)??0;
  let trimEnd=raw.trimEnd===null||raw.trimEnd===undefined?null:num(raw.trimEnd,0,3600);
  if(trimEnd!==null&&trimEnd<=trimStart)return {error:'Trim end must be after trim start'};
  if(trimEnd!==null&&trimEnd-trimStart<0.5)return {error:'Trimmed video must be at least 0.5 seconds'};
  const speed=[0.5,0.75,1,1.25,1.5,2].includes(Number(raw.speed))?Number(raw.speed):1;
  const filter=['none','vivid','warm','cool','mono'].includes(raw.filter)?raw.filter:'none';
  const text=typeof raw.text==='string'?raw.text.trim().slice(0,80):'';
  const textColor=/^#[0-9a-fA-F]{6}$/.test(raw.textColor||'')?raw.textColor:'#ffffff';
  let sticker=null;
  if(raw.sticker&&['heart','star','bolt','flame','sparkle','check'].includes(raw.sticker.icon)){
    sticker={icon:raw.sticker.icon,color:/^#[0-9a-fA-F]{6}$/.test(raw.sticker.color||'')?raw.sticker.color:'#f43f5e'};
  }
  const value={trimStart,trimEnd,speed,filter,text,textColor,sticker,
    muted:raw.muted===true,volume:num(raw.volume,0,1)??1,
    coverTime:raw.coverTime===null||raw.coverTime===undefined?null:num(raw.coverTime,0,3600),
    ratio:['original','9:16','1:1','4:5','16:9'].includes(raw.ratio)?raw.ratio:'original'};
  const isDefault=!trimStart&&trimEnd===null&&speed===1&&filter==='none'&&!text&&!sticker&&!value.muted&&value.volume===1&&value.coverTime===null&&value.ratio==='original';
  return {value:isDefault?null:value};
}

function publicPost(row) {
  return {
    id: Number(row.id),
    caption: row.caption || '',
    imageUrl: row.image_url || null,
    mediaType: row.media_type,
    videoUrl: row.video_url || null,
    mediaId: row.media_id ? Number(row.media_id) : null,
    videoEdit: row.video_edit || null,
    hashtags: extractHashtags(row.caption || '').slice(0,30),
    privacy: PRIVACY_VALUES.includes(row.privacy) ? row.privacy : 'public',
    music: row.music_id && row.music_title !== undefined && row.music_title !== null
      ? {
        id: Number(row.music_id),
        title: row.music_title,
        artist: row.music_artist || '',
        streamUrl: `/api/music/${Number(row.music_id)}/stream?t=${row.music_access_token}`,
      }
      : null,
    viewsCount: Number(row.views_count || 0),
    featured: Boolean(row.featured),
    createdAt: row.created_at,
    likesCount: (row.author_hide_like_counts && row.viewer_id !== undefined
      && Number(row.viewer_id) !== Number(row.author_id)) ? null : Number(row.likes_count || 0),
    hideLikeCounts: Boolean(row.author_hide_like_counts),
    myReaction: row.my_reaction || null,
    publishAt: row.publish_at || null,
    repostOf: row.repost_of_id ? {
      id: Number(row.repost_of_id),
      caption: row.repost_caption || '',
      authorUsername: row.repost_author_username || null,
    } : null,
    poll: row.poll && Array.isArray(row.poll.options) ? row.poll : null,
    commentsCount: Number(row.comments_count || 0),
    likedByMe: Boolean(row.liked_by_me),
    savedByMe: Boolean(row.saved_by_me),
    favouritedByMe: Boolean(row.favourited_by_me),
    author: {
      id: Number(row.author_id),
      name: row.author_name,
      username: row.author_username,
      avatarUrl: row.author_avatar_url || null,
      verified: isVerifiedUser({
        username: row.author_username,
        is_admin: row.author_is_admin,
        verified_until: row.author_verified_until,
      }),
      isAi: Boolean(row.author_is_ai),
      premium: isPremiumUser({
        username: row.author_username,
        is_admin: row.author_is_admin,
        verified_until: row.author_verified_until,
      }),
      nameSticker: nameStickerFor({
        username: row.author_username,
        is_admin: row.author_is_admin,
        verified_until: row.author_verified_until,
        name_sticker: row.author_name_sticker,
      }),
      selectedBadge: selectedBadgeShape(row.author_selected_badge),
      followersCount: Number(row.author_followers_count || 0),
    },
  };
}

/** Music track shape for the app. own = uploaded by the requester. */
function publicTrack(row, requesterId) {
  return {
    id: Number(row.id),
    title: row.title,
    artist: row.artist || '',
    streamUrl: `/api/music/${Number(row.id)}/stream?t=${row.access_token}`,
    own: row.owner_id !== null && row.owner_id !== undefined
      && Number(row.owner_id) === Number(requesterId),
  };
}

/** Validate a privacy value; undefined means the 'public' default. */
function parsePrivacy(value) {
  if (value === undefined || value === null) return { privacy: 'public' };
  if (typeof value === 'string' && PRIVACY_VALUES.includes(value)) return { privacy: value };
  return { error: `privacy must be one of: ${PRIVACY_VALUES.join(', ')}` };
}

/**
 * Extract @username mentions from text: unique, lowercased, in order.
 * A trailing dot is sentence punctuation, not part of the username.
 */
function parseMentions(text) {
  if (typeof text !== 'string') return [];
  const found = [];
  const re = /(?:^|[^a-z0-9_.])@([a-z0-9_.]{3,30})/gi;
  let match;
  while ((match = re.exec(text)) !== null) {
    const username = match[1].toLowerCase().replace(/\.+$/, '');
    if (username.length >= 3 && !found.includes(username)) found.push(username);
  }
  return found;
}

function parseCallEvent(raw) {
  if (!raw) return null;
  try {
    const e = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!e || typeof e !== 'object') return null;
    return {
      kind: e.kind === 'video' ? 'video' : 'voice',
      status: String(e.status || 'ended'),
      durationSec: Math.max(0, parseInt(e.durationSec, 10) || 0),
      startedAt: e.startedAt || null,
      endedAt: e.endedAt || null,
      callerId: e.callerId ? Number(e.callerId) : null,
    };
  } catch (err) { return null; }
}

function publicMessage(row) {
  const deleted = Boolean(row.deleted_at);
  return {
    id: Number(row.id),
    senderId: Number(row.sender_id),
    recipientId: Number(row.recipient_id),
    text: deleted ? '' : row.text,
    audioUrl: deleted ? null : (row.audio_url || null),
    audioDuration: row.audio_duration ? Number(row.audio_duration) : null,
    attachmentUrl: deleted ? null : (row.attachment_url || null),
    attachmentName: deleted ? null : (row.attachment_name || null),
    attachmentType: deleted ? null : (row.attachment_type || null),
    callEvent: deleted ? null : parseCallEvent(row.call_event),
    replyToId: row.reply_to_id ? Number(row.reply_to_id) : null,
    replyToText: row.reply_to_text ? String(row.reply_to_text).slice(0, 200) : null,
    reactions: Array.isArray(row.reactions) ? row.reactions : [],
    editedAt: row.edited_at || null,
    deleted,
    isRead: Boolean(row.is_read),
    deliveredAt: row.delivered_at || null,
    expiresAt: row.expires_at || null,
    createdAt: row.created_at,
  };
}

function isValidImageValue(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_IMAGE_CHARS) return false;
  // External images must be https (no cleartext / mixed content).
  if (/^https:\/\/\S+$/.test(value)) return value.length <= 2048;
  return /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(value);
}

function isValidHttpUrl(value) {
  // Name kept for compatibility; external URLs must be https now.
  return typeof value === 'string' && value.length <= 2048 && /^https:\/\/\S+$/.test(value);
}
const isValidHttpsUrl = isValidHttpUrl;

/**
 * Ad image: an http(s) URL, an uploaded media path returned by
 * POST /api/media (kind 'image', admin-only), or a small base64 data
 * image (same cap as avatars). Anything else (javascript:, relative
 * paths other than the media path, ...) is rejected.
 */
function isValidAdImageValue(value) {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (/^\/api\/media\/\d+\?t=[A-Za-z0-9_-]+$/.test(value)) return true;
  return isValidImageValue(value);
}

function adDateValue(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Ad shape for the app; admin=true adds counters/window/audit fields. */
function publicAd(row, { admin = false } = {}) {
  const ad = {
    id: Number(row.id),
    title: row.title,
    body: row.body || '',
    imageUrl: row.image_url || null,
    linkUrl: row.link_url,
    ctaText: row.cta_text || 'Learn more',
  };
  if (admin) {
    ad.active = Boolean(row.active);
    ad.startsAt = adDateValue(row.starts_at);
    ad.endsAt = adDateValue(row.ends_at);
    ad.impressions = Number(row.impressions || 0);
    ad.clicks = Number(row.clicks || 0);
    ad.createdBy = row.created_by ? Number(row.created_by) : null;
    ad.createdAt = adDateValue(row.created_at);
    ad.updatedAt = adDateValue(row.updated_at);
  }
  return ad;
}

/**
 * Validate ad create/patch input. With `existing` (a DB row) the
 * input is a partial patch merged over the current values, then the
 * merged ad is validated as a whole. Returns { values } with DB-ready
 * fields or { error }.
 */
function parseAdInput(body, existing = null) {
  const input = body && typeof body === 'object' ? body : {};
  const pick = (key, fallback) => (input[key] === undefined ? fallback : input[key]);

  const titleRaw = pick('title', existing ? existing.title : '');
  const title = typeof titleRaw === 'string' ? titleRaw.trim() : null;
  if (title === null || title.length < 1 || title.length > 120) {
    return { error: 'title must be 1-120 characters' };
  }

  const bodyRaw = pick('body', existing ? existing.body : '');
  const adBody = bodyRaw === null ? '' : (typeof bodyRaw === 'string' ? bodyRaw.trim() : null);
  if (adBody === null || adBody.length > 500) {
    return { error: 'body must be at most 500 characters' };
  }

  const ctaRaw = pick('ctaText', existing ? existing.cta_text : 'Learn more');
  let ctaText = typeof ctaRaw === 'string' ? ctaRaw.trim() : null;
  if (ctaText === null || ctaText.length > 40) {
    return { error: 'ctaText must be at most 40 characters' };
  }
  if (!ctaText) ctaText = 'Learn more';

  const linkRaw = pick('linkUrl', existing ? existing.link_url : '');
  const linkUrl = typeof linkRaw === 'string' ? linkRaw.trim() : '';
  if (!isValidHttpUrl(linkUrl)) {
    return { error: 'linkUrl is required and must be an https URL' };
  }

  const imageRaw = pick('imageUrl', existing ? existing.image_url : null);
  let imageUrl = null;
  if (imageRaw !== null && imageRaw !== undefined && imageRaw !== '') {
    imageUrl = typeof imageRaw === 'string' ? imageRaw.trim() : null;
    if (!imageUrl || !isValidAdImageValue(imageUrl)) {
      return { error: 'imageUrl must be an https URL, an uploaded /api/media/... path, or a small base64 data image' };
    }
  }

  const activeRaw = pick('active', existing ? Boolean(existing.active) : true);
  if (typeof activeRaw !== 'boolean') {
    return { error: 'active must be true or false' };
  }

  const parseWindowDate = (key, fallback) => {
    const raw = pick(key, fallback);
    if (raw === null || raw === undefined || raw === '') return { value: null };
    if (typeof raw !== 'string' && !(raw instanceof Date)) return { error: true };
    const date = raw instanceof Date ? raw : new Date(raw);
    if (Number.isNaN(date.getTime())) return { error: true };
    return { value: date.toISOString() };
  };
  const starts = parseWindowDate('startsAt', existing ? existing.starts_at : null);
  if (starts.error) return { error: 'startsAt must be a valid date/time' };
  const ends = parseWindowDate('endsAt', existing ? existing.ends_at : null);
  if (ends.error) return { error: 'endsAt must be a valid date/time' };
  if (starts.value && ends.value && new Date(ends.value) <= new Date(starts.value)) {
    return { error: 'endsAt must be after startsAt' };
  }

  return {
    values: {
      title,
      body: adBody,
      imageUrl,
      linkUrl,
      ctaText,
      active: activeRaw,
      startsAt: starts.value,
      endsAt: ends.value,
    },
  };
}

/**
 * Decode a base64 upload (raw or data URI) with a decoded-size cap.
 * Returns { buffer, mimeType } or { error, status, code }. When
 * expectedMime is given, a data-URI type must match it; the returned
 * mimeType is the data-URI type when present, else expectedMime.
 */
function decodeBase64Upload(value, maxBytes, tooLargeMessage, expectedMime) {
  let dataBase64 = typeof value === 'string' ? value.trim() : '';
  let mimeType = expectedMime || '';
  const dataUri = /^data:([^;,]+);base64,(.*)$/s.exec(dataBase64);
  if (dataUri) {
    const uriMime = dataUri[1].trim().toLowerCase();
    if (expectedMime && uriMime !== expectedMime) {
      return { error: 'mimeType does not match the data URI type', status: 400, code: 'VALIDATION' };
    }
    mimeType = uriMime;
    dataBase64 = dataUri[2];
  }
  // Tolerate whitespace/newlines (some encoders insert them), then
  // require a strict base64 charset.
  const compact = dataBase64.replace(/\s+/g, '');
  if (!compact || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    return { error: 'dataBase64 must be valid base64', status: 400, code: 'VALIDATION' };
  }
  const padding = compact.endsWith('==') ? 2 : compact.endsWith('=') ? 1 : 0;
  const approxBytes = Math.floor((compact.length * 3) / 4) - padding;
  if (approxBytes > maxBytes) {
    return { error: tooLargeMessage, status: 413, code: 'TOO_LARGE' };
  }
  const buffer = Buffer.from(compact, 'base64');
  if (buffer.length === 0) {
    return { error: 'dataBase64 must not be empty', status: 400, code: 'VALIDATION' };
  }
  if (buffer.length > maxBytes) {
    return { error: tooLargeMessage, status: 413, code: 'TOO_LARGE' };
  }
  // Reject non-canonical base64 that Buffer.from silently tolerated.
  if (buffer.toString('base64').replace(/=+$/, '') !== compact.replace(/=+$/, '')) {
    return { error: 'dataBase64 must be valid base64', status: 400, code: 'VALIDATION' };
  }
  return { buffer, mimeType };
}

/** Magic-byte sniff: does the buffer really look like the declared type? */
function sniffMatchesMime(buffer, mimeType) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false;
  const starts = (...bytes) => bytes.every((b, i) => buffer[i] === b);
  const ascii = (start, text) => buffer.toString('latin1', start, start + text.length) === text;
  switch (mimeType) {
    case 'image/png': return starts(0x89, 0x50, 0x4e, 0x47);
    case 'image/jpeg': return starts(0xff, 0xd8, 0xff);
    case 'image/gif': return ascii(0, 'GIF8');
    case 'image/webp': return ascii(0, 'RIFF') && ascii(8, 'WEBP');
    case 'video/mp4':
    case 'video/quicktime': return ascii(4, 'ftyp');
    case 'video/webm': return starts(0x1a, 0x45, 0xdf, 0xa3);
    case 'audio/mpeg': return ascii(0, 'ID3') || (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0);
    case 'audio/mp4': return ascii(4, 'ftyp');
    case 'audio/aac': return ascii(0, 'ID3') || (buffer[0] === 0xff && (buffer[1] & 0xf6) === 0xf0);
    case 'audio/ogg': return ascii(0, 'OggS');
    case 'audio/wav': return ascii(0, 'RIFF') && ascii(8, 'WAVE');
    default: return false;
  }
}

/**
 * Serve a BYTEA row ({ mime_type, access_token, data }) to a request
 * carrying ?t=<access_token>, with HTTP Range support. Shared by reel
 * video playback and music streaming: a media element cannot send an
 * Authorization header, so the unguessable token is the credential.
 */
function serveTokenBytes(req, res, row, notFoundMessage) {
  if (!row) return fail(res, 404, 'NOT_FOUND', notFoundMessage);
  const token = typeof req.query.t === 'string' ? req.query.t : '';
  const expected = Buffer.from(String(row.access_token));
  const given = Buffer.from(token);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    return fail(res, 403, 'FORBIDDEN', 'Invalid access token');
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
}

const MAX_OFFSET = 100000;
function pagination(req, defaultLimit = 20, maxLimit = 50) {
  const limit = Math.min(maxLimit, Math.max(1, parseInt(req.query.limit, 10) || defaultLimit));
  const offset = Math.min(MAX_OFFSET, Math.max(0, parseInt(req.query.offset, 10) || 0));
  // Cursor alternative: ?cursor=<last id seen> is translated by the
  // endpoints that support it; offset remains the compatible default.
  const cursor = parseId(req.query.cursor);
  return { limit, offset, cursor };
}

function parseId(value) {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 && id <= 2147483647 ? id : null;
}

function publicGroupMessage(row, senderRow) {
  return {
    id: Number(row.id),
    groupId: Number(row.group_id),
    senderId: Number(row.sender_id),
    text: row.text,
    attachmentUrl: row.attachment_url || null,
    attachmentName: row.attachment_name || null,
    attachmentType: row.attachment_type || null,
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

/**
 * Human device label for a login session: the app's X-Device-Name
 * header when present, else a coarse parse of the User-Agent.
 */
function parseDeviceLabel(req) {
  const header = req && req.headers ? req.headers['x-device-name'] : '';
  if (typeof header === 'string' && header.trim()) {
    return header.trim().slice(0, 80);
  }
  const ua = (req && req.headers && req.headers['user-agent']) || '';
  let os = 'Unknown device';
  if (/Android/i.test(ua)) os = 'Android';
  else if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
  else if (/Windows/i.test(ua)) os = 'Windows';
  else if (/Macintosh|Mac OS/i.test(ua)) os = 'Mac';
  else if (/Linux/i.test(ua)) os = 'Linux';
  let browser = '';
  if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/Chrome\//i.test(ua)) browser = 'Chrome';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Safari\//i.test(ua)) browser = 'Safari';
  if (browser && os !== 'Unknown device') return `${browser} on ${os}`;
  if (os !== 'Unknown device') return `${os} device`;
  return browser ? `${browser} browser` : 'Unknown device';
}

/**
 * Accepted Google ID-token audiences. The Android app runs the
 * authorization-code + PKCE flow with the installed-app client
 * (GOOGLE_OAUTH_CLIENT_ID), so its ID tokens carry THAT client id as
 * `aud` — not the web client (GOOGLE_CLIENT_ID). Accept both (each
 * may be a comma-separated list), deduped.
 */
function googleTokenAudiences(env = process.env) {
  const ids = [env.GOOGLE_CLIENT_ID, env.GOOGLE_OAUTH_CLIENT_ID]
    .flatMap((v) => String(v || '').split(','))
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set(ids)];
}

/** Default Google ID-token verifier (real Google library). Tests may inject a fake. */
async function defaultVerifyGoogleToken(idToken) {
  const clientIds = googleTokenAudiences();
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

const RESET_CODE_TTL_MS = 10 * 60 * 1000; // emailed code validity (signup/reset/login)
const RESET_CODE_COOLDOWN_MS = 60 * 1000; // min gap between codes per account
const RESET_CODE_MAX_ATTEMPTS = 5;
const PENDING_REGISTRATION_TTL_MS = 24 * 60 * 60 * 1000; // unverified signup lifetime
const SIGNUP_CODE_MAX_SENDS_PER_HOUR = 5;

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Default mailer: Brevo transactional email API. Needs BREVO_API_KEY
 * and EMAIL_FROM (a sender address verified in Brevo) in the
 * environment. Optional: EMAIL_FROM_NAME (default "Rivo") and
 * EMAIL_REPLY_TO (defaults to the sender address, so replies reach a
 * real mailbox even when Brevo rewrites a freemail From address).
 * When they are missing it warns and reports { sent: false } instead
 * of crashing — forgot-password still answers its generic response
 * either way. Tests inject options.mailer to capture mail instead of
 * sending it. The mailer receives { to, toName, subject, text, html,
 * tag, code }.
 *
 * Deliverability notes: every message carries matching plain-text and
 * HTML parts, a named recipient, a real Reply-To, a Brevo tag per
 * message type, and a unique X-Entity-Ref-Id so Gmail does not thread
 * separate codes together. No List-Unsubscribe header: these are
 * transactional account emails (codes/alerts the user asked for), and
 * an unsubscribe header would make them look like bulk mail. The real
 * fix for Spam placement is an authenticated custom sending domain
 * (SPF/DKIM/DMARC in Brevo) — code alone cannot provide that while
 * the sender is a freemail address Brevo rewrites to brevosend.com.
 */
function cleanEnvValue(value) {
  // Render env values are sometimes pasted with surrounding quotes.
  return String(value || '').trim().replace(/^(['"])(.*)\1$/, '$2').trim();
}

function parseEmailAddress(value) {
  const raw = cleanEnvValue(value);
  const angled = raw.match(/<([^<>]+)>/);
  const email = cleanEnvValue(angled ? angled[1] : raw).toLowerCase();
  return EMAIL_RE.test(email) ? email : null;
}

function emailConfig(env = process.env) {
  const apiKey = cleanEnvValue(env.BREVO_API_KEY);
  const from = [
    env.EMAIL_FROM,
    env.BREVO_SENDER_EMAIL,
    env.BREVO_FROM_EMAIL,
    env.EMAIL_FROM_ADDRESS,
    env.BREVO_SENDER,
    env.SENDER_EMAIL,
  ].map(parseEmailAddress).find(Boolean) || null;
  return { apiKey, from, configured: Boolean(apiKey && from) };
}

async function defaultMailer({ to, toName, subject, text, html, tag }) {
  const { apiKey, from } = emailConfig();
  if (!apiKey || !from) {
    console.warn(
      '[rivo] BREVO_API_KEY / EMAIL_FROM not set: account email NOT sent. '
      + 'Set both env vars (Brevo API key + verified sender) to enable signup, '
      + 'forgot-password and sign-in code email.'
    );
    return { sent: false, reason: 'not_configured' };
  }
  const senderName = cleanEnvValue(process.env.EMAIL_FROM_NAME || 'Rivo').slice(0, 70) || 'Rivo';
  const replyTo = parseEmailAddress(process.env.EMAIL_REPLY_TO) || from;
  const recipient = { email: to };
  if (toName) recipient.name = String(toName).slice(0, 70);
  const safeTag = /^[a-z0-9-]{1,40}$/.test(String(tag || '')) ? String(tag) : 'account';
  const payload = JSON.stringify({
      sender: { name: senderName, email: from },
      replyTo: { name: senderName, email: replyTo },
      to: [recipient],
      subject,
      textContent: text,
      htmlContent: html,
      tags: ['rivo', safeTag],
      headers: { 'X-Entity-Ref-Id': crypto.randomUUID() },
    });
  // One retry on transient Brevo/network failure (5xx, timeout) so a
  // single blip does not silently eat a password-reset code. A 4xx
  // (bad key, unverified sender) will not fix itself — fail fast and
  // log Brevo's own error code/message (never the API key or code).
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        signal: AbortSignal.timeout(8000),
        headers: {
          'api-key': apiKey,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: payload,
      });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        return { sent: true, messageId: data && data.messageId ? data.messageId : null };
      }
      const detail = await res.json().catch(() => null);
      const code = detail && detail.code ? String(detail.code).slice(0, 60) : '';
      const message = detail && detail.message ? String(detail.message).slice(0, 200) : '';
      lastError = new Error(
        `Brevo email send failed (HTTP ${res.status}${code ? ` ${code}` : ''}${message ? `: ${message}` : ''})`
      );
      if (res.status < 500) throw lastError;
    } catch (err) {
      if (err === lastError && !/HTTP 5/.test(err.message)) throw err;
      lastError = err;
    }
    if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 700));
  }
  throw lastError || new Error('Brevo email send failed');
}

// ---------- Public website (landing / download / privacy / profiles) ----------
// Self-contained server-rendered HTML: inline CSS, inline SVG icons,
// no CDN, no tracking; one same-origin /site.js for theme + reveal. Two colours only (reference:
// white/pale glass + green, black/dark glass + green), bold type.
// The one exception is the blue-tick badge itself, which stays blue.
// The ghost logo is served from src/logo.png at /logo.png (another
// builder owns that file; pages reference it and degrade gracefully
// with alt text if it is missing).

const WEB_CSS = `
  @font-face { font-family:'Inter'; src:url('/fonts/Inter-Bold.woff2') format('woff2');
    font-weight:700; font-style:normal; font-display:swap; }
  @font-face { font-family:'Inter'; src:url('/fonts/Inter-ExtraBold.woff2') format('woff2');
    font-weight:800; font-style:normal; font-display:swap; }
  @font-face { font-family:'Noto Sans Bengali'; src:url('/fonts/NotoSansBengali-Bold.woff2') format('woff2');
    font-weight:700 800; font-style:normal; font-display:swap; }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  /* Two colours, two modes (reference): dark = black glass + green
     (default), light = white/pale glass + green. /site.js sets
     data-theme on <html> pre-paint from localStorage. */
  :root, :root[data-theme="dark"] { color-scheme:dark;
    --bg:#04120a; --panel:rgba(255,255,255,.07); --panel2:rgba(255,255,255,.10);
    --line:rgba(255,255,255,.15); --text:#f2fff6; --muted:#b7d6c2;
    --accent:#22c55e; --accent2:#4ade80; --accent-ink:#04120a; --btn-hover:#4ade80;
    --nav-bg:rgba(4,18,10,.62); --glass:rgba(255,255,255,.08);
    --glass-line:rgba(255,255,255,.18); --dot:rgba(255,255,255,.13);
    --fan-bg:linear-gradient(160deg, rgba(255,255,255,.10), rgba(34,197,94,.10) 60%, rgba(0,0,0,.35));
    --fan3-bg:linear-gradient(160deg, rgba(74,222,128,.22), rgba(34,197,94,.12) 55%, rgba(0,0,0,.4));
    --band-dark-bg:linear-gradient(150deg, rgba(255,255,255,.07), rgba(34,197,94,.10) 55%, rgba(0,0,0,.3)), #070a08;
    --band-green-bg:linear-gradient(150deg, rgba(34,197,94,.38), rgba(21,128,61,.28) 55%, rgba(0,0,0,.25)), #04140a;
    --shot-bg:linear-gradient(145deg, rgba(255,255,255,.09), rgba(34,197,94,.12) 60%, rgba(0,0,0,.4));
    --shot-a-bg:linear-gradient(145deg, rgba(74,222,128,.26), rgba(20,83,45,.35) 60%, rgba(0,0,0,.45));
    --landing-bg:#050807; --profile-bg:#03240f; }
  :root[data-theme="light"] { color-scheme:light;
    --bg:#eef6f0; --panel:rgba(255,255,255,.72); --panel2:rgba(255,255,255,.88);
    --line:rgba(20,83,45,.16); --text:#0b2e16; --muted:#476354;
    --accent:#16a34a; --accent2:#15803d; --accent-ink:#fff; --btn-hover:#15803d;
    --nav-bg:rgba(255,255,255,.74); --glass:rgba(255,255,255,.78);
    --glass-line:rgba(20,83,45,.18); --dot:rgba(20,83,45,.12);
    --fan-bg:linear-gradient(160deg, rgba(255,255,255,.92), rgba(34,197,94,.14) 60%, rgba(220,242,200,.55));
    --fan3-bg:linear-gradient(160deg, rgba(220,242,200,.95), rgba(74,222,128,.35) 55%, rgba(255,255,255,.9));
    --band-dark-bg:linear-gradient(150deg, rgba(255,255,255,.92), rgba(34,197,94,.12) 55%, rgba(238,246,240,.8)), #f4fbef;
    --band-green-bg:linear-gradient(150deg, rgba(74,222,128,.38), rgba(34,197,94,.22) 55%, rgba(255,255,255,.65)), #e7f6da;
    --shot-bg:linear-gradient(145deg, rgba(255,255,255,.94), rgba(34,197,94,.14) 60%, rgba(220,242,200,.6));
    --shot-a-bg:linear-gradient(145deg, rgba(74,222,128,.42), rgba(220,242,200,.75) 60%, rgba(255,255,255,.92));
    --landing-bg:#eef6f0; --profile-bg:#e7f6da; }
  html { max-width:100%; overflow-x:hidden; scroll-padding-top:110px; }
  section[id], [id] { scroll-margin-top:110px; }
  body { font-family:'Inter','Noto Sans Bengali',system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;
    background: radial-gradient(1100px 650px at 80% -10%, rgba(34,197,94,.30), transparent 60%),
      radial-gradient(900px 550px at -10% 30%, rgba(34,197,94,.18), transparent 55%), var(--bg);
    color:var(--text); font-size:18px; font-weight:700; line-height:1.6; min-height:100vh;
    max-width:100%; overflow-x:hidden; overflow-wrap:break-word; }
  img { max-width:100%; }
  a { color:var(--accent2); }
  h1,h2,h3,.pname,nav .brand,.price { font-weight:800; }
  .wrap { width:100%; max-width:1180px; margin:0 auto; padding:0 22px; }
  nav { display:flex; align-items:center; gap:14px; padding:13px 20px; position:sticky; top:12px; z-index:50;
    margin-top:14px; max-width:100%; background:var(--nav-bg); border:1px solid var(--line);
    border-radius:999px; backdrop-filter:blur(14px); box-shadow:0 14px 38px rgba(0,0,0,.38); }
  nav .brand { display:flex; align-items:center; gap:12px; color:var(--text); text-decoration:none;
    font-size:29px; letter-spacing:-.5px; min-width:0; flex:none; }
  nav .brand img { width:48px; height:48px; border-radius:13px; object-fit:cover; flex:none; }
  nav .links { margin-left:auto; display:flex; gap:24px; flex-wrap:wrap; justify-content:flex-end; }
  nav .links a { color:var(--muted); text-decoration:none; font-weight:800; font-size:17px; white-space:nowrap; }
  nav .links a:hover { color:var(--text); }
  .theme-toggle { flex:none; display:inline-flex; align-items:center; gap:8px; cursor:pointer;
    font:inherit; font-weight:800; font-size:15px; color:var(--text);
    background:var(--glass); border:1px solid var(--glass-line); border-radius:999px;
    padding:10px 17px; backdrop-filter:blur(8px);
    transition:border-color .18s ease, box-shadow .18s ease, transform .18s ease; }
  .theme-toggle:hover { border-color:rgba(74,222,128,.65);
    box-shadow:0 8px 24px rgba(34,197,94,.28); transform:translateY(-1px); }
  .theme-toggle svg { width:18px; height:18px; flex:none; color:var(--accent2); }
  :root[data-theme="dark"] .theme-toggle .icon-moon { display:none; }
  :root[data-theme="light"] .theme-toggle .icon-sun { display:none; }
  @media (prefers-reduced-motion: reduce) { .theme-toggle { transition:none; }
    .theme-toggle:hover { transform:none; } }
  .btn { display:inline-block; max-width:100%; background:var(--accent); color:var(--accent-ink); text-decoration:none;
    font-weight:800; font-size:18px; line-height:1.35; text-align:center; overflow-wrap:break-word;
    padding:16px 32px; border-radius:999px; border:0; cursor:pointer;
    box-shadow:0 8px 26px rgba(34,197,94,.38);
    transition:background .18s ease, box-shadow .18s ease, transform .18s ease; }
  .btn:hover { background:var(--btn-hover); transform:translateY(-1px);
    box-shadow:0 12px 34px rgba(34,197,94,.5); }
  .btn.ghost { background:var(--panel); color:var(--text); border:1px solid var(--line); box-shadow:none; }
  .btn.ghost:hover { border-color:rgba(74,222,128,.55); box-shadow:0 10px 28px rgba(34,197,94,.22); }
  @media (prefers-reduced-motion: reduce) { .btn, .card { transition:none; } .btn:hover, .card:hover { transform:none; } }
  .btn[disabled] { background:var(--panel2); color:var(--muted); cursor:not-allowed; }
  .btn[disabled]:hover { transform:none; box-shadow:none; }
  .hero { display:grid; grid-template-columns:minmax(0,1.05fr) minmax(0,.95fr); gap:44px;
    align-items:center; padding:68px 0 52px; max-width:100%; }
  .hero > * { min-width:0; }
  .hero .logo { width:132px; height:132px; border-radius:30px; object-fit:cover; margin-bottom:26px;
    box-shadow:0 18px 50px rgba(34,197,94,.35); }
  h1 { font-size:64px; line-height:1.04; letter-spacing:-1.5px; overflow-wrap:break-word; }
  h1 .green { color:var(--accent2); }
  .lead { color:var(--muted); font-size:21px; font-weight:700; margin:22px 0 32px; max-width:560px; }
  .cta-row { display:flex; gap:14px; flex-wrap:wrap; align-items:center; max-width:100%; }
  .note { color:var(--muted); font-size:15px; margin-top:16px; }
  .chips { display:flex; flex-wrap:wrap; gap:10px; margin-top:28px; max-width:100%; }
  .chip { background:var(--panel); border:1px solid var(--line); border-radius:999px;
    padding:9px 17px; font-size:15px; font-weight:800; color:var(--text); backdrop-filter:blur(8px); }
  .phones { display:flex; gap:18px; justify-content:center; max-width:100%; min-width:0; }
  .phone { width:198px; max-width:31%; height:410px; border-radius:36px; border:1px solid var(--line);
    background:linear-gradient(170deg, rgba(255,255,255,.11), rgba(255,255,255,.03));
    backdrop-filter:blur(8px); padding:17px 14px; box-shadow:0 24px 60px rgba(0,0,0,.45); min-width:0; }
  .phone.mid { transform:translateY(-24px); }
  .phone .notch { width:64px; max-width:70%; height:6px; border-radius:99px; background:rgba(255,255,255,.25); margin:0 auto 16px; }
  .phone .ptitle { font-weight:800; font-size:17px; margin-bottom:12px; display:flex; align-items:center; gap:8px; }
  .phone .ptitle img { width:25px; height:25px; border-radius:7px; flex:none; }
  .bar { height:12px; border-radius:99px; background:rgba(255,255,255,.16); margin-bottom:10px; }
  .bar.short { width:55%; } .bar.green { background:rgba(74,222,128,.55); }
  .tile { height:126px; border-radius:18px; margin-bottom:12px;
    background:linear-gradient(140deg, rgba(34,197,94,.55), rgba(20,83,45,.45)); }
  .tile.alt { background:linear-gradient(140deg, rgba(74,222,128,.4), rgba(34,197,94,.15)); }
  .bubble { border-radius:16px; padding:10px 12px; margin-bottom:10px; font-size:14px; font-weight:800;
    background:rgba(255,255,255,.10); max-width:88%; overflow-wrap:break-word; }
  .bubble.me { background:var(--accent); color:var(--accent-ink); margin-left:auto; }
  .play { width:56px; height:56px; border-radius:50%; background:rgba(4,18,10,.55);
    display:flex; align-items:center; justify-content:center; margin:36px auto 0; }
  section.block { padding:56px 0; max-width:100%; }
  h2 { font-size:40px; letter-spacing:-.8px; margin-bottom:12px; overflow-wrap:break-word; }
  .sub { color:var(--muted); font-size:18px; margin-bottom:32px; max-width:680px; }
  .grid { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:18px; max-width:100%; }
  .card { background:var(--panel); border:1px solid var(--line); border-radius:24px; padding:30px;
    backdrop-filter:blur(8px); min-width:0;
    transition:transform .2s ease, border-color .2s ease, box-shadow .2s ease; }
  .card:hover { transform:translateY(-4px); border-color:rgba(74,222,128,.5);
    box-shadow:0 18px 42px rgba(0,0,0,.4), 0 10px 30px rgba(34,197,94,.2); }
  .card .icon { width:54px; height:54px; border-radius:15px; background:rgba(34,197,94,.18);
    color:var(--accent2); display:flex; align-items:center; justify-content:center; margin-bottom:16px; }
  .card h3 { font-size:22px; margin-bottom:8px; }
  .card p { color:var(--muted); font-size:16.5px; }
  .tick-card { display:grid; grid-template-columns:minmax(0,1.1fr) minmax(0,.9fr); gap:36px; align-items:center;
    background:linear-gradient(150deg, rgba(34,197,94,.20), rgba(255,255,255,.04));
    border:1px solid var(--line); border-radius:30px; padding:44px; max-width:100%; }
  .tick-card > * { min-width:0; }
  .price { font-size:62px; letter-spacing:-1.5px; overflow-wrap:break-word; }
  .price small { font-size:19px; color:var(--muted); font-weight:800; }
  ul.ticks { list-style:none; margin-top:18px; }
  ul.ticks li { padding:8px 0 8px 34px; position:relative; color:var(--muted); font-size:17px; }
  ul.ticks li strong { color:var(--text); }
  ul.ticks li::before { content:""; position:absolute; left:0; top:12px; width:21px; height:21px;
    border-radius:50%; background:var(--accent);
    background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='white' stroke-width='3.4' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M5 13l4 4L19 7'/%3E%3C/svg%3E");
    background-size:12px; background-position:center; background-repeat:no-repeat; }
  details { background:var(--panel); border:1px solid var(--line); border-radius:20px;
    padding:21px 25px; margin-bottom:13px; max-width:100%; }
  summary { font-weight:800; font-size:18.5px; cursor:pointer; overflow-wrap:break-word; }
  details p { color:var(--muted); margin-top:11px; font-size:16.5px; }
  footer { border-top:1px solid var(--line); padding:32px 0 44px; margin-top:36px;
    display:flex; gap:20px; flex-wrap:wrap; align-items:center; color:var(--muted); font-size:15px; max-width:100%; }
  footer a { color:var(--muted); text-decoration:none; font-weight:800; }
  footer .spacer { flex:1; }
  .prose { max-width:860px; width:100%; padding:40px 0 16px; min-width:0; }
  .prose-card { background:var(--panel); border:1px solid var(--line); border-radius:30px;
    padding:44px; backdrop-filter:blur(8px); box-shadow:0 24px 60px rgba(0,0,0,.35); max-width:100%; }
  .prose h1 { font-size:46px; margin-bottom:10px; }
  .prose h2 { font-size:27px; margin:34px 0 9px; }
  .prose p, .prose li { color:var(--muted); font-size:17px; }
  .prose ul { margin:9px 0 9px 24px; }
  .prose .updated { color:var(--muted); margin-bottom:12px; font-size:17px; }
  .download-card { text-align:center; }
  .download-card .dl-logo { width:128px; height:128px; border-radius:30px; object-fit:cover;
    margin:6px auto 22px; display:block; box-shadow:0 18px 50px rgba(34,197,94,.35); }
  .download-card .cta-row { justify-content:center; margin-top:28px; }
  .profile { max-width:720px; width:100%; margin:40px auto; background:var(--panel);
    border:1px solid var(--line); border-radius:32px; padding:0; text-align:center;
    backdrop-filter:blur(8px); overflow:hidden; box-shadow:0 28px 70px rgba(0,0,0,.42); }
  .cover { height:205px; width:100%; position:relative; overflow:hidden;
    background:linear-gradient(135deg, rgba(34,197,94,.75), rgba(21,128,61,.55) 55%, rgba(4,18,10,.65)); }
  .cover img.cover-img { width:100%; height:100%; object-fit:cover; display:block; }
  .cover-ghost::before { content:""; position:absolute; inset:0;
    background-image:radial-gradient(rgba(255,255,255,.20) 2.2px, transparent 2.3px);
    background-size:26px 26px; }
  .cover-ghost img { position:absolute; right:22px; bottom:-26px; width:150px; height:150px;
    object-fit:cover; border-radius:34px; opacity:.32; transform:rotate(-8deg); }
  .cover::after { content:""; position:absolute; inset:auto 0 0 0; height:74px;
    background:linear-gradient(transparent, rgba(4,18,10,.45)); }
  .profile-body { padding:0 34px 38px; max-width:100%; }
  .avatar { width:128px; height:128px; border-radius:50%; object-fit:cover; margin:-64px auto 18px;
    display:block; border:5px solid var(--bg); outline:2px solid rgba(74,222,128,.55);
    position:relative; z-index:2; background:#0a2415; }
  .avatar-fallback { width:128px; height:128px; border-radius:50%; margin:-64px auto 18px;
    background:linear-gradient(140deg, var(--accent), #15803d); color:#04120a;
    display:flex; align-items:center; justify-content:center; font-size:54px; font-weight:800;
    border:5px solid var(--bg); outline:2px solid rgba(74,222,128,.55); position:relative; z-index:2; }
  .pname { font-size:36px; line-height:1.15; display:flex; align-items:center; justify-content:center;
    gap:8px; flex-wrap:wrap; overflow-wrap:anywhere; }
  .pname svg { flex:none; width:29px; height:29px; }
  .puser { color:var(--muted); font-weight:800; font-size:18px; margin:5px 0 14px; overflow-wrap:anywhere; }
  .pbio { color:var(--muted); font-size:17.5px; white-space:pre-wrap; overflow-wrap:anywhere; max-width:560px; margin:0 auto; }
  .counts { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:12px; margin:28px 0; }
  .counts .stat-cell { background:var(--panel2); border:1px solid var(--line); border-radius:20px;
    padding:18px 8px; backdrop-filter:blur(8px); min-width:0; }
  .counts div b { display:block; font-size:27px; font-weight:800; line-height:1.15; overflow-wrap:anywhere; }
  .counts div span { color:var(--muted); font-size:14px; font-weight:800; }
  .thumbs { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:9px; margin:10px 0 30px; width:100%; }
  .thumbs img, .thumbs .nothumb { width:100%; max-width:100%; aspect-ratio:1; object-fit:cover;
    border-radius:16px; display:block; }
  .thumbs .nothumb { background:linear-gradient(140deg, rgba(34,197,94,.5), rgba(20,83,45,.4));
    display:flex; align-items:center; justify-content:center; color:#fff; }
  .profile .cta-row { justify-content:center; }
  .profile-plain { padding:44px 34px 40px; }
  @media (max-width: 900px) {
    .hero, .tick-card { grid-template-columns:minmax(0,1fr); }
    .grid { grid-template-columns:minmax(0,1fr); }
    .hero { padding:46px 0 36px; gap:34px; }
    h1 { font-size:46px; }
    h2 { font-size:33px; }
    .phones { margin-top:6px; }
    .phone { width:172px; height:352px; }
    nav .links a:not(:last-child) { display:none; }
    .tick-card, .prose-card { padding:32px 26px; }
  }
  @media (max-width: 560px) {
    body { font-size:17px; }
    .wrap { padding:0 14px; }
    nav { padding:10px 14px; top:8px; margin-top:10px; gap:10px; }
    nav .brand { font-size:24px; gap:9px; }
    .theme-toggle { padding:9px 12px; }
    .theme-toggle .theme-label { display:none; }
    nav .brand img { width:40px; height:40px; border-radius:11px; }
    nav .links { gap:0; }
    nav .links a { font-size:16px; }
    .hero { padding:36px 0 28px; gap:28px; }
    .hero .logo { width:104px; height:104px; border-radius:25px; margin-bottom:20px; }
    h1 { font-size:39px; letter-spacing:-.8px; }
    .lead { font-size:18.5px; margin:17px 0 24px; }
    .cta-row { flex-direction:column; align-items:stretch; width:100%; }
    .cta-row .btn { width:100%; text-align:center; }
    .chips { margin-top:22px; }
    .phones { gap:10px; }
    .phone { flex:1 1 0; width:auto; max-width:none; height:300px; padding:13px 10px; border-radius:27px; }
    .phone.side { display:none; }
    .phone.mid { transform:none; max-width:230px; }
    section.block { padding:40px 0; }
    h2 { font-size:30px; }
    .sub { font-size:17px; margin-bottom:24px; }
    .card { padding:24px 20px; }
    .card h3 { font-size:20px; }
    .tick-card, .prose-card { padding:27px 20px; border-radius:24px; }
    .price { font-size:46px; }
    details { padding:18px 19px; }
    .prose { padding:28px 0 8px; }
    .prose h1 { font-size:34px; }
    .prose h2 { font-size:23px; }
    .profile { margin:24px auto; border-radius:26px; }
    .cover { height:158px; }
    .cover-ghost img { width:112px; height:112px; right:12px; }
    .profile-body { padding:0 18px 28px; }
    .avatar, .avatar-fallback { width:108px; height:108px; margin-top:-54px; font-size:46px; }
    .pname { font-size:30px; }
    .counts { gap:8px; margin:22px 0; }
    .counts .stat-cell { padding:14px 4px; border-radius:16px; }
    .counts div b { font-size:22px; }
    .counts div span { font-size:12.5px; }
    .thumbs { gap:6px; }
    .thumbs img, .thumbs .nothumb { border-radius:12px; }
    .profile-plain { padding:34px 20px 30px; }
    footer { gap:14px; }
  }

  /* ---- Landing page (reference style: dotted dark hero, floating
     cards, tilted card fan, immersive gradient sections) ---- */
  body.landing { background:
      radial-gradient(1000px 620px at 85% -5%, rgba(34,197,94,.24), transparent 60%),
      radial-gradient(1100px 700px at 8% 12%, rgba(34,197,94,.20), transparent 60%),
      radial-gradient(900px 600px at 50% 55%, rgba(74,222,128,.10), transparent 62%),
      var(--landing-bg); }
  body.landing::before { content:""; position:fixed; inset:0; pointer-events:none; z-index:0;
    background-image:radial-gradient(var(--dot) 1.4px, transparent 1.5px);
    background-size:26px 26px;
    -webkit-mask-image:linear-gradient(180deg,#000 0,#000 55%,transparent 92%);
    mask-image:linear-gradient(180deg,#000 0,#000 55%,transparent 92%); }
  body.landing .wrap, body.landing nav { position:relative; z-index:1; }
  nav .nav-dl { background:#fff; color:#050807 !important; padding:11px 24px; border-radius:999px;
    box-shadow:0 8px 26px rgba(255,255,255,.18); transition:transform .18s ease, box-shadow .18s ease; }
  nav .nav-dl:hover { transform:translateY(-1px); box-shadow:0 12px 32px rgba(74,222,128,.4); }
  .lp-hero { position:relative; text-align:center; padding:84px 0 30px; max-width:100%; }
  .lp-badge { display:inline-flex; align-items:center; gap:9px; background:var(--glass);
    border:1px solid var(--line); border-radius:999px; padding:9px 19px; font-size:15px; font-weight:800;
    color:var(--muted); backdrop-filter:blur(8px); margin-bottom:30px; }
  .lp-badge .dot { width:9px; height:9px; border-radius:50%; background:var(--accent2);
    box-shadow:0 0 12px var(--accent2); flex:none; }
  .lp-hero .logo { width:118px; height:118px; border-radius:29px; object-fit:cover; display:block;
    margin:0 auto 30px; box-shadow:0 22px 60px rgba(34,197,94,.4), 0 0 0 1px rgba(255,255,255,.14); }
  .lp-hero h1 { font-size:82px; line-height:1.02; letter-spacing:-2.4px; max-width:920px; margin:0 auto; }
  .lp-hero h1 { color:var(--text); }
  .lp-hero h1 .green-word { color:var(--accent2); }
  .lp-hero .lead { margin:26px auto 36px; max-width:640px; font-size:21px; }
  .lp-hero .cta-row { justify-content:center; }
  .lp-hero .note { text-align:center; }
  .lp-hero .chips { justify-content:center; }
  .float-card { position:absolute; z-index:2; display:flex; align-items:center; gap:11px;
    background:var(--glass); border:1px solid var(--glass-line); border-radius:20px;
    padding:15px 19px; font-weight:800; font-size:16px; color:var(--text); backdrop-filter:blur(12px);
    box-shadow:0 22px 50px rgba(0,0,0,.45); animation:lp-float 6s ease-in-out infinite; white-space:nowrap; }
  .float-card .fc-icon { width:42px; height:42px; border-radius:13px; flex:none; color:var(--accent2);
    background:rgba(34,197,94,.18); border:1px solid rgba(74,222,128,.4);
    display:flex; align-items:center; justify-content:center; }
  .float-card small { display:block; color:var(--muted); font-size:13px; font-weight:800; text-align:left; }
  .fc-feed { left:-8px; top:150px; transform:rotate(-7deg); }
  .fc-reels { right:-8px; top:120px; transform:rotate(6deg); animation-delay:-1.6s; }
  .fc-chat { left:6px; bottom:120px; transform:rotate(5deg); animation-delay:-3s; }
  .fc-call { right:6px; bottom:150px; transform:rotate(-6deg); animation-delay:-4.4s; }
  @keyframes lp-float { 0%,100% { margin-top:0; } 50% { margin-top:-13px; } }
  .fan { display:flex; justify-content:center; align-items:flex-end; padding:64px 0 8px;
    max-width:100%; overflow:visible; }
  .fan-card { width:212px; flex:0 1 212px; min-width:0; height:300px; border-radius:28px;
    padding:24px 21px; color:var(--text); position:relative; margin:0 -14px;
    background:var(--fan-bg);
    backdrop-filter:blur(10px);
    border:1px solid rgba(74,222,128,.35);
    box-shadow:0 30px 64px rgba(0,0,0,.5), 0 12px 34px rgba(34,197,94,.16);
    transition:transform .28s ease, box-shadow .28s ease; }
  .fan-card:hover { transform:translateY(-16px) rotate(0deg) scale(1.04) !important; z-index:6;
    box-shadow:0 40px 80px rgba(0,0,0,.55), 0 18px 44px rgba(34,197,94,.32); }
  .fan-card .fc-icon { width:52px; height:52px; border-radius:16px; background:rgba(34,197,94,.20);
    border:1px solid rgba(74,222,128,.45);
    display:flex; align-items:center; justify-content:center; margin-bottom:16px; color:var(--accent2); }
  .fan-card h3 { font-size:25px; letter-spacing:-.4px; margin-bottom:7px; }
  .fan-card p { font-size:15px; font-weight:700; color:var(--muted); line-height:1.5; }
  .fan-card .ghost-mark { position:absolute; right:14px; bottom:12px; width:54px; height:54px;
    border-radius:15px; object-fit:cover; opacity:.9; }
  .fan-1 { transform:rotate(-11deg) translateY(26px); z-index:1; }
  .fan-2 { transform:rotate(-5.5deg) translateY(8px); z-index:2; }
  .fan-3 { transform:rotate(0deg) translateY(-8px); z-index:3; height:326px;
    border-color:rgba(74,222,128,.65);
    background:var(--fan3-bg);
    box-shadow:0 34px 72px rgba(0,0,0,.55), 0 16px 44px rgba(34,197,94,.38); }
  .fan-4 { transform:rotate(5.5deg) translateY(8px); z-index:2; }
  .fan-5 { transform:rotate(11deg) translateY(26px); z-index:1; }
  .lp-section { position:relative; padding:78px 0; max-width:100%; }
  .lp-kicker { display:inline-block; font-size:14px; font-weight:800; letter-spacing:2.6px;
    text-transform:uppercase; color:var(--accent2); margin-bottom:15px; }
  .lp-section h2 { font-size:48px; letter-spacing:-1.4px; line-height:1.1; }
  .lp-centre { text-align:center; }
  .lp-centre .sub { margin-left:auto; margin-right:auto; }
  .band { border-radius:38px; padding:58px 48px; position:relative; overflow:hidden; max-width:100%;
    border:1px solid rgba(255,255,255,.16); }
  .band::before { content:""; position:absolute; inset:0; pointer-events:none;
    background-image:radial-gradient(var(--dot) 1.4px, transparent 1.5px);
    background-size:26px 26px; opacity:.5; }
  .band > * { position:relative; z-index:1; }
  .band-dark { background:var(--band-dark-bg); }
  .band-green { background:var(--band-green-bg); }
  .gallery { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:16px; max-width:100%; }
  .gallery .shot { border-radius:24px; min-height:190px; padding:22px; color:var(--text); position:relative;
    overflow:hidden; border:1px solid rgba(74,222,128,.32); min-width:0;
    background:var(--shot-bg);
    backdrop-filter:blur(8px);
    display:flex; flex-direction:column; justify-content:flex-end; gap:4px;
    transition:transform .24s ease, box-shadow .24s ease; }
  .gallery .shot:hover { transform:translateY(-5px); border-color:rgba(74,222,128,.6);
    box-shadow:0 24px 50px rgba(0,0,0,.5), 0 14px 36px rgba(34,197,94,.28); }
  .gallery .shot h3 { font-size:22px; }
  .gallery .shot p { font-size:14.5px; color:var(--muted); font-weight:700; }
  .gallery .shot .fc-icon { position:absolute; top:18px; left:18px; width:46px; height:46px;
    border-radius:14px; background:rgba(34,197,94,.20); border:1px solid rgba(74,222,128,.45);
    display:flex; align-items:center; justify-content:center; color:var(--accent2); }
  .gallery .shot.wide { grid-column:span 2; }
  .shot-a { background:var(--shot-a-bg); }
  .steps { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:18px; max-width:100%; }
  .step { background:var(--panel); border:1px solid var(--line); border-radius:26px;
    padding:30px; backdrop-filter:blur(8px); min-width:0;
    transition:transform .22s ease, border-color .22s ease; }
  .step:hover { transform:translateY(-4px); border-color:rgba(74,222,128,.5); }
  .step .num { width:48px; height:48px; border-radius:50%; display:flex; align-items:center;
    justify-content:center; font-size:21px; font-weight:800; color:#04120a; margin-bottom:17px;
    background:linear-gradient(140deg,#4ade80,#22c55e); box-shadow:0 10px 26px rgba(34,197,94,.4); }
  .step h3 { font-size:21px; margin-bottom:8px; }
  .step p { color:var(--muted); font-size:16px; }
  .cta-band { text-align:center; }
  .cta-band .logo { width:104px; height:104px; border-radius:26px; object-fit:cover;
    margin:0 auto 24px; display:block; box-shadow:0 20px 54px rgba(0,0,0,.5); }
  .cta-band h2 { font-size:54px; }
  .cta-band .cta-row { justify-content:center; margin-top:30px; }
  [data-reveal].rv { opacity:0; transform:translateY(30px); }
  [data-reveal].rv.in { opacity:1; transform:none;
    transition:opacity .7s ease, transform .7s cubic-bezier(.2,.7,.2,1); }
  .foot-grid { display:grid; grid-template-columns:minmax(0,1.5fr) repeat(3,minmax(0,1fr));
    gap:34px; width:100%; max-width:100%; }
  .foot-brand img { width:52px; height:52px; border-radius:14px; object-fit:cover; display:block; margin-bottom:14px; }
  .foot-brand .fname { font-size:27px; font-weight:800; color:var(--text); }
  .foot-brand p { color:var(--muted); font-size:15px; margin-top:8px; max-width:300px; }
  .foot-col h4 { font-size:16px; font-weight:800; color:var(--text); margin-bottom:15px; }
  .foot-col a { display:block; padding:6px 0; }
  .foot-col a:hover { color:var(--text); }
  .foot-base { width:100%; border-top:1px solid var(--line); padding-top:22px; margin-top:8px;
    display:flex; gap:16px; flex-wrap:wrap; }
  @media (max-width: 1080px) { .float-card { display:none; } }
  @media (max-width: 900px) {
    .lp-hero { padding:56px 0 16px; }
    .lp-hero h1 { font-size:56px; letter-spacing:-1.6px; }
    .lp-section { padding:56px 0; }
    .lp-section h2 { font-size:38px; }
    .cta-band h2 { font-size:40px; }
    .band { padding:42px 28px; border-radius:30px; }
    .steps { grid-template-columns:minmax(0,1fr); }
    .gallery { grid-template-columns:repeat(2,minmax(0,1fr)); }
    .foot-grid { grid-template-columns:repeat(2,minmax(0,1fr)); }
    .fan { padding-top:48px; }
    .fan-card { height:272px; padding:20px 17px; margin:0 -18px; }
    .fan-3 { height:296px; }
    .fan-card h3 { font-size:21px; }
    .fan-card p { font-size:13.5px; }
    .fan-card .ghost-mark { width:42px; height:42px; right:12px; bottom:12px; border-radius:12px; }
  }
  @media (max-width: 560px) {
    .lp-hero { padding:40px 0 8px; }
    .lp-hero .logo { width:96px; height:96px; border-radius:24px; margin-bottom:24px; }
    .lp-hero h1 { font-size:43px; letter-spacing:-1.1px; }
    .lp-hero .lead { font-size:18.5px; }
    .lp-badge { font-size:13.5px; padding:8px 15px; }
    .fan { flex-wrap:wrap; gap:14px; padding:40px 0 0; }
    .fan-card { flex:1 1 42%; height:auto; min-height:196px; margin:0; padding-bottom:66px; transform:none !important; }
    .fan-3 { flex-basis:100%; min-height:180px; }
    .fan-card:hover { transform:translateY(-5px) !important; }
    .lp-section { padding:44px 0; }
    .lp-section h2 { font-size:32px; }
    .cta-band h2 { font-size:34px; }
    .band { padding:34px 20px; border-radius:26px; }
    .gallery { grid-template-columns:minmax(0,1fr); }
    .gallery .shot.wide { grid-column:span 1; }
    .gallery .shot { min-height:158px; }
    .foot-grid { grid-template-columns:minmax(0,1fr); gap:26px; }
    nav .links a.nav-dl { padding:9px 18px; }
  }
  @media (prefers-reduced-motion: reduce) {
    .float-card { animation:none; }
    .fan-card, .gallery .shot, .step, nav .nav-dl { transition:none; }
    .fan-card:hover, .gallery .shot:hover, .step:hover { transform:none !important; }
    [data-reveal].rv { opacity:1; transform:none; }
    [data-reveal].rv.in { transition:none; }
  }

  /* ---- Public profile card (reference style: rounded pale card on
     dark green, bright green checker cover, overlapping avatar) ---- */
  body.profile-page { background:
      radial-gradient(900px 560px at 85% -5%, rgba(74,222,128,.20), transparent 60%),
      radial-gradient(1000px 640px at 5% 30%, rgba(34,197,94,.22), transparent 60%),
      var(--profile-bg); }
  body.profile-page::before { content:""; position:fixed; inset:0; pointer-events:none; z-index:0;
    background-image:radial-gradient(var(--dot) 1.4px, transparent 1.5px);
    background-size:26px 26px;
    -webkit-mask-image:linear-gradient(180deg,#000 0,#000 60%,transparent 95%);
    mask-image:linear-gradient(180deg,#000 0,#000 60%,transparent 95%); }
  body.profile-page .wrap { position:relative; z-index:1; }
  .pwrap { width:100%; max-width:640px; margin:44px auto 8px; padding:0 4px; }
  .pcard { background:#f4fbef; color:#0b2e16; border-radius:38px; overflow:hidden;
    box-shadow:0 34px 84px rgba(0,0,0,.52), 0 0 0 1px rgba(255,255,255,.14); max-width:100%; }
  .pcover { height:232px; width:100%; position:relative; overflow:hidden;
    background:
      linear-gradient(45deg, rgba(255,255,255,.20) 25%, transparent 25%, transparent 75%, rgba(255,255,255,.20) 75%),
      linear-gradient(45deg, rgba(255,255,255,.20) 25%, transparent 25%, transparent 75%, rgba(255,255,255,.20) 75%),
      linear-gradient(140deg, #86efac 0%, #4ade80 55%, #22c55e 100%);
    background-size:92px 92px, 92px 92px, 100% 100%;
    background-position:0 0, 46px 46px, 0 0; }
  .pcover img.cover-img { width:100%; height:100%; object-fit:cover; display:block; }
  .pcover .cover-ghost-mark { position:absolute; right:34px; bottom:-18px; width:168px; height:168px;
    object-fit:cover; border-radius:40px; opacity:.30; transform:rotate(-6deg);
    box-shadow:0 18px 44px rgba(20,83,45,.35); }
  .pbody { padding:0 36px 36px; max-width:100%; text-align:left; }
  .pavatar { width:120px; height:120px; border-radius:50%; object-fit:cover; display:block;
    margin:-60px 0 18px; border:6px solid #fff; background:#22c55e; position:relative; z-index:2;
    box-shadow:0 14px 34px rgba(20,83,45,.30); }
  .pavatar-fallback { width:120px; height:120px; border-radius:50%; margin:-60px 0 18px;
    background:linear-gradient(140deg,#4ade80,#15803d); color:#fff; position:relative; z-index:2;
    display:flex; align-items:center; justify-content:center; font-size:54px; font-weight:800;
    border:6px solid #fff; box-shadow:0 14px 34px rgba(20,83,45,.30); }
  .phead { display:flex; align-items:flex-start; gap:18px; max-width:100%; }
  .phead .pid { flex:1 1 auto; min-width:0; }
  .pname2 { font-size:32px; font-weight:800; line-height:1.15; letter-spacing:-.4px; color:#0b2e16;
    display:flex; align-items:center; gap:8px; flex-wrap:wrap; overflow-wrap:anywhere; }
  .pname2 svg { flex:none; width:27px; height:27px; }
  .puser2 { color:#5b7263; font-weight:800; font-size:17.5px; margin-top:4px; overflow-wrap:anywhere; }
  .follow-btn { flex:none; background:#14532d; color:#fff; text-decoration:none; font-weight:800;
    font-size:17.5px; line-height:1.3; text-align:center; padding:15px 30px; border-radius:999px;
    box-shadow:0 10px 26px rgba(20,83,45,.34); max-width:100%; overflow-wrap:break-word;
    transition:background .18s ease, transform .18s ease, box-shadow .18s ease; }
  .follow-btn:hover { background:#166534; transform:translateY(-1px);
    box-shadow:0 14px 32px rgba(20,83,45,.42); }
  .pbio2 { color:#33473a; font-size:17.5px; font-weight:700; line-height:1.62; margin-top:20px;
    white-space:pre-wrap; overflow-wrap:anywhere; max-width:100%; }
  .pbio2 a { color:#15803d; font-weight:800; text-decoration:none; }
  .pbio2 a:hover { text-decoration:underline; }
  .pstats { display:flex; flex-wrap:wrap; gap:14px 38px; margin-top:26px; max-width:100%; }
  .pstats .pstat { font-size:17px; color:#5b7263; font-weight:700; white-space:nowrap; }
  .pstats .pstat b { color:#14532d; font-size:20px; font-weight:800; margin-right:6px; }
  .pnote { color:#5b7263; font-size:14.5px; font-weight:700; margin-top:18px; }
  .pcard .cta-row { margin-top:16px; }
  .pcard .btn { background:#14532d; color:#fff; box-shadow:0 10px 26px rgba(20,83,45,.32); }
  .pcard .btn:hover { background:#166534; box-shadow:0 14px 32px rgba(20,83,45,.4); }
  .pcard .btn.ghost { background:#e7f6da; color:#14532d; border:1px solid #c4e7ab; box-shadow:none; }
  .pcard .btn.ghost:hover { background:#dcf2c8; }
  .pposts { margin-top:32px; border-top:1px solid #dceccf; padding-top:26px; }
  .pposts h2 { font-size:23px; letter-spacing:-.3px; color:#0b2e16; margin-bottom:16px; }
  .pcard .thumbs { margin:0; }
  .pcard .thumbs img, .pcard .thumbs .nothumb { border-radius:18px; }
  .pempty { color:#5b7263; font-size:16px; font-weight:700; }
  .pcard-plain { text-align:center; padding:46px 34px 40px; }
  .pcard-plain .plogo { width:104px; height:104px; border-radius:25px; object-fit:cover;
    margin:0 auto 20px; display:block; box-shadow:0 16px 40px rgba(20,83,45,.3); }
  .pcard-plain .pname2 { justify-content:center; }
  .pcard-plain .pbio2 { max-width:440px; margin-left:auto; margin-right:auto; }
  .pcard-plain .cta-row { justify-content:center; }
  @media (max-width: 560px) {
    .pwrap { margin:26px auto 4px; padding:0; }
    .pcard { border-radius:30px; }
    .pcover { height:178px; }
    .pcover .cover-ghost-mark { width:124px; height:124px; right:16px; bottom:-14px; border-radius:30px; }
    .pbody { padding:0 22px 28px; }
    .pavatar, .pavatar-fallback { width:102px; height:102px; margin-top:-51px; font-size:46px; border-width:5px; }
    .phead { flex-direction:column; gap:16px; }
    .follow-btn { width:100%; }
    .pname2 { font-size:28px; }
    .pbio2 { font-size:16.5px; }
    .pstats { gap:10px 26px; margin-top:22px; }
    .pstats .pstat { font-size:15.5px; }
    .pstats .pstat b { font-size:18px; }
    .pcard-plain { padding:36px 22px 32px; }
  }

  /* Light mode: white/pale glass + green (reference). Components that
     hard-code dark glass above get pale equivalents here. */
  :root[data-theme="light"] body { background:
      radial-gradient(1100px 650px at 80% -10%, rgba(74,222,128,.30), transparent 60%),
      radial-gradient(900px 550px at -10% 30%, rgba(34,197,94,.16), transparent 55%), var(--bg); }
  :root[data-theme="light"] nav { box-shadow:0 14px 38px rgba(20,83,45,.16); }
  :root[data-theme="light"] nav .nav-dl { background:var(--accent); color:#fff !important;
    box-shadow:0 8px 26px rgba(34,197,94,.38); }
  :root[data-theme="light"] .phone { background:linear-gradient(170deg, rgba(255,255,255,.92), rgba(255,255,255,.55));
    box-shadow:0 24px 60px rgba(20,83,45,.18); }
  :root[data-theme="light"] .phone .notch { background:rgba(20,83,45,.22); }
  :root[data-theme="light"] .bar { background:rgba(20,83,45,.14); }
  :root[data-theme="light"] .bar.green { background:rgba(34,197,94,.55); }
  :root[data-theme="light"] .bubble { background:rgba(34,197,94,.12); }
  :root[data-theme="light"] .card, :root[data-theme="light"] .prose-card,
  :root[data-theme="light"] .profile { box-shadow:0 24px 60px rgba(20,83,45,.14); }
  :root[data-theme="light"] .card:hover { box-shadow:0 18px 42px rgba(20,83,45,.18), 0 10px 30px rgba(34,197,94,.22); }
  :root[data-theme="light"] .float-card { box-shadow:0 22px 50px rgba(20,83,45,.18); }
  :root[data-theme="light"] .fan-card { box-shadow:0 30px 64px rgba(20,83,45,.20), 0 12px 34px rgba(34,197,94,.20); }
  :root[data-theme="light"] .fan-3 { box-shadow:0 34px 72px rgba(20,83,45,.24), 0 16px 44px rgba(34,197,94,.34); }
  :root[data-theme="light"] .gallery .shot:hover { box-shadow:0 24px 50px rgba(20,83,45,.20), 0 14px 36px rgba(34,197,94,.28); }
  :root[data-theme="light"] .pcard { background:#fff; box-shadow:0 34px 84px rgba(20,83,45,.22), 0 0 0 1px rgba(20,83,45,.10); }
  :root[data-theme="light"] .lp-hero .logo, :root[data-theme="light"] .hero .logo,
  :root[data-theme="light"] .download-card .dl-logo { box-shadow:0 18px 50px rgba(34,197,94,.32); }
  @media (prefers-reduced-motion: reduce) {
    .follow-btn { transition:none; }
    .follow-btn:hover { transform:none; }
  }
  /* 320px phones: shrink the nav so brand + Download + toggle fit
     without horizontal overflow. */
  @media (max-width: 400px) {
    .wrap { padding:0 10px; }
    nav { padding:8px 10px; gap:8px; }
    nav .brand { font-size:20px; gap:7px; }
    nav .brand img { width:34px; height:34px; border-radius:10px; }
    nav .links { gap:0; min-width:0; }
    nav .links a { font-size:14px; }
    nav .nav-dl { padding:8px 12px !important; }
    .theme-toggle { padding:8px 10px; }
  }
  /* ---- Landing drone-style redesign: green/black gradient page,
     floating dark panel, giant outlined RIVO, floating ghost,
     glowing orb, side dots, phone mockup with pill nav ---- */
  body.landing { padding:26px clamp(10px,3.5vw,44px);
    background:
      radial-gradient(900px 600px at 88% -5%, rgba(74,222,128,.55), transparent 58%),
      radial-gradient(900px 700px at 2% 108%, rgba(22,163,74,.5), transparent 58%),
      linear-gradient(160deg,#14532d 0%,#052e16 42%,#020a05 78%,#03170b 100%); }
  :root[data-theme="light"] body.landing { background:
      radial-gradient(900px 600px at 88% -5%, rgba(74,222,128,.65), transparent 58%),
      radial-gradient(900px 700px at 2% 108%, rgba(34,197,94,.45), transparent 58%),
      linear-gradient(160deg,#bbf7d0 0%,#dcfce7 45%,#f0fdf4 100%); }
  body.landing::before { display:none; }
  .lp-panel { max-width:1240px; margin:0 auto; position:relative;
    background:linear-gradient(180deg,#10150f,#050807 34%);
    border:1px solid rgba(255,255,255,.16); border-radius:18px;
    box-shadow:0 44px 96px rgba(0,0,0,.6); padding-bottom:8px; }
  :root[data-theme="light"] .lp-panel { background:linear-gradient(180deg,#ffffff,#eef6f0 40%);
    border-color:rgba(20,83,45,.2); box-shadow:0 44px 96px rgba(20,83,45,.35); }
  body.landing nav .nav-dl { background:var(--accent); color:var(--accent-ink) !important;
    box-shadow:0 10px 28px rgba(34,197,94,.45); }
  .lp-hero { overflow:hidden; }
  .giant-wrap { position:relative; text-align:center; margin-top:6px; }
  .giant-rivo { position:relative; display:inline-block; font-size:clamp(96px,19vw,238px);
    font-weight:800; letter-spacing:.03em; line-height:.95; color:transparent;
    -webkit-text-stroke:2px rgba(255,255,255,.36); user-select:none; }
  :root[data-theme="light"] .giant-rivo { -webkit-text-stroke:2px rgba(20,83,45,.42); }
  .giant-rivo .giant-fill { position:absolute; inset:0; color:var(--accent2);
    -webkit-text-stroke:0; clip-path:inset(0 100% 0 0);
    animation:lp-fill linear both; animation-timeline:scroll(root);
    animation-range:0 540px; }
  @keyframes lp-fill { to { clip-path:inset(0 0 0 0); } }
  .ghost-scroll { position:relative; z-index:2; width:fit-content; margin:clamp(-88px,-6vw,-42px) auto 0;
    animation:lp-drift linear both; animation-timeline:scroll(root);
    animation-range:0 540px; will-change:transform; }
  @keyframes lp-drift { to { transform:translateY(-40px) rotate(-7deg) scale(.88); } }
  .lp-hero img.ghost-float { width:clamp(148px,23vw,226px); height:clamp(148px,23vw,226px);
    border-radius:23%; object-fit:cover; display:block; margin:0;
    box-shadow:0 34px 70px rgba(0,0,0,.6), 0 0 64px rgba(34,197,94,.5),
      0 0 0 1px rgba(255,255,255,.16);
    animation:lp-hover 4.6s ease-in-out infinite; }
  @keyframes lp-hover { 0%,100% { transform:translateY(0) rotate(-1.2deg); }
    50% { transform:translateY(-15px) rotate(1.4deg); } }
  .lp-hero h1 { margin-top:34px; }
  .lp-orb { display:block; width:27px; height:27px; border-radius:50%; margin:36px auto 0;
    background:radial-gradient(circle at 35% 32%,#dcfce7,#4ade80 45%,#15803d 92%);
    box-shadow:0 0 28px 7px rgba(74,222,128,.65);
    animation:lp-pulse 2.2s ease-in-out infinite; }
  @keyframes lp-pulse { 0%,100% { transform:scale(1); } 50% { transform:scale(1.18); } }
  .lp-scroll-hint { margin-top:12px; font-size:11px; font-weight:800; letter-spacing:.42em;
    text-indent:.42em; text-transform:uppercase; color:var(--muted); text-align:center; }
  .lp-side-dots { position:absolute; right:18px; top:44%; z-index:4;
    display:flex; flex-direction:column; gap:14px; }
  .lp-side-dots span { width:6px; height:6px; border-radius:50%;
    background:rgba(255,255,255,.3); }
  :root[data-theme="light"] .lp-side-dots span { background:rgba(20,83,45,.3); }
  .lp-side-dots span.on { background:var(--accent2); box-shadow:0 0 11px var(--accent2); }
  .lp-split { display:grid; grid-template-columns:minmax(0,1.05fr) minmax(0,.95fr);
    gap:clamp(28px,5vw,64px); align-items:center; }
  .lp-split > * { min-width:0; }
  .phone-mock { width:min(322px,88vw); margin:0 auto; border-radius:46px; padding:13px;
    background:linear-gradient(170deg, rgba(255,255,255,.14), rgba(255,255,255,.03));
    border:1px solid var(--line); box-shadow:0 36px 80px rgba(0,0,0,.55),
      0 18px 44px rgba(34,197,94,.22); }
  .pm-screen { position:relative; border-radius:36px; overflow:hidden; min-height:568px;
    padding:20px 16px 104px;
    background:linear-gradient(180deg, rgba(34,197,94,.14), transparent 42%), var(--landing-bg); }
  .pm-head { display:flex; align-items:center; gap:9px; }
  .pm-head img { width:34px; height:34px; border-radius:10px; object-fit:cover; }
  .pm-head .pm-name { font-size:22px; font-weight:800; letter-spacing:-.4px; }
  .pm-head .pm-name em { font-style:normal; color:var(--accent2); }
  .pm-icons { margin-left:auto; display:flex; gap:8px; }
  .pm-ic { width:38px; height:38px; border-radius:50%; display:flex; align-items:center;
    justify-content:center; background:var(--glass); border:1px solid var(--glass-line);
    color:var(--text); }
  .pm-ic svg { width:19px; height:19px; }
  .pm-stories { display:flex; gap:13px; margin:22px 2px 18px; }
  .pm-story { width:56px; height:56px; border-radius:50%; flex:none; padding:3px;
    background:conic-gradient(from 210deg,#4ade80,#15803d,#bbf7d0,#4ade80); }
  .pm-story i { display:block; width:100%; height:100%; border-radius:50%;
    background:linear-gradient(140deg, rgba(74,222,128,.75), rgba(20,83,45,.8));
    border:3px solid var(--landing-bg); }
  .pm-story img { width:100%; height:100%; border-radius:50%; object-fit:cover;
    border:3px solid var(--landing-bg); display:block; }
  .pm-post { border:1px solid var(--line); border-radius:22px; padding:14px;
    background:var(--panel); }
  .pm-post .pm-user { display:flex; align-items:center; gap:10px; margin-bottom:12px; }
  .pm-post .pm-user img { width:36px; height:36px; border-radius:50%; object-fit:cover; }
  .pm-post .pm-user b { font-size:15.5px; display:block; line-height:1.25; }
  .pm-post .pm-user small { color:var(--muted); font-size:12.5px; font-weight:800; }
  .pm-tile { height:196px; border-radius:16px; position:relative; overflow:hidden;
    background:linear-gradient(145deg, rgba(74,222,128,.65), rgba(20,83,45,.75) 62%, rgba(2,10,5,.9)); }
  .pm-tile img { position:absolute; right:12px; bottom:-16px; width:104px; height:104px;
    border-radius:26px; object-fit:cover; opacity:.92; transform:rotate(-7deg);
    box-shadow:0 16px 36px rgba(0,0,0,.45); }
  .pm-actions { display:flex; gap:16px; margin-top:13px; color:var(--muted);
    font-size:13.5px; font-weight:800; }
  .pm-pill { position:absolute; left:14px; right:14px; bottom:16px; z-index:3;
    display:flex; align-items:center; justify-content:space-between;
    padding:9px 17px; border-radius:999px;
    background:rgba(16,24,18,.78); border:1px solid rgba(255,255,255,.2);
    backdrop-filter:blur(14px); box-shadow:0 20px 44px rgba(0,0,0,.5); color:#dcefe2; }
  :root[data-theme="light"] .pm-pill { background:rgba(255,255,255,.85);
    border-color:rgba(20,83,45,.22); color:#14532d;
    box-shadow:0 20px 44px rgba(20,83,45,.28); }
  .pm-pill svg { width:24px; height:24px; display:block; }
  .pm-pill .pm-active { width:44px; height:44px; border-radius:50%; flex:none;
    display:flex; align-items:center; justify-content:center;
    background:linear-gradient(140deg,#4ade80,#16a34a); color:#04120a;
    box-shadow:0 10px 26px rgba(34,197,94,.55); }
  .pm-pill .pm-plus { width:42px; height:42px; border-radius:50%; flex:none;
    display:flex; align-items:center; justify-content:center;
    border:2.5px solid var(--accent2); color:var(--accent2);
    font-size:26px; font-weight:800; line-height:1; }
  .pm-pill .pm-me { width:32px; height:32px; border-radius:50%; object-fit:cover;
    border:2px solid rgba(255,255,255,.55); display:block; }
  @media (max-width: 900px) { .lp-split { grid-template-columns:minmax(0,1fr); } }
  @media (max-width: 640px) {
    body.landing { padding:14px 8px; }
    .lp-panel { border-radius:14px; }
    .giant-rivo { font-size:27vw; }
    .lp-side-dots { display:none; }
    .pm-screen { min-height:528px; }
  }
  @media (prefers-reduced-motion: reduce) {
    .lp-hero img.ghost-float, .lp-orb { animation:none; }
    .ghost-scroll, .giant-rivo .giant-fill { animation:none; }
    .giant-rivo .giant-fill { clip-path:inset(0 0 0 0); }
  }

`;

function webPage({ title, description, canonicalPath, ogImage, body, bodyClass, keywords, jsonLd, ogType }) {
  const canonical = `${SITE_URL}${canonicalPath || '/'}`;
  // data-theme="dark" is the default; /site.js (same-origin, so the
  // web CSP scriptSrc 'self' allows it with no inline script) loads
  // in <head> WITHOUT defer and applies a saved light choice from
  // localStorage before first paint, so there is no theme flash.
  return '<!DOCTYPE html>\n<html lang="en" data-theme="dark">\n<head>\n'
    + '<meta charset="utf-8">\n'
    + '<meta name="viewport" content="width=device-width, initial-scale=1">\n'
    + `<title>${escapeHtml(title)}</title>\n`
    + `<meta name="description" content="${escapeHtml(description)}">\n`
    + `<meta name="keywords" content="${escapeHtml(keywords || 'Rivo, Rivo app, social app, reels, stories, chat, video call')}">\n`
    + '<meta name="author" content="Rivo">\n'
    + '<meta name="robots" content="index, follow, max-image-preview:large">\n'
    + `<link rel="canonical" href="${escapeHtml(canonical)}">\n`
    + '<link rel="icon" type="image/png" href="/favicon.png?v=4">\n'
    + '<link rel="apple-touch-icon" href="/logo.png?v=4">\n'
    + '<link rel="manifest" href="/manifest.webmanifest">\n'
    + '<link rel="preload" href="/fonts/Inter-ExtraBold.woff2" as="font" type="font/woff2" crossorigin>\n'
    + '<link rel="preload" href="/fonts/Inter-Bold.woff2" as="font" type="font/woff2" crossorigin>\n'
    + '<meta name="theme-color" content="#04120a">\n'
    + `<meta property="og:title" content="${escapeHtml(title)}">\n`
    + `<meta property="og:description" content="${escapeHtml(description)}">\n`
    + `<meta property="og:type" content="${escapeHtml(ogType || 'website')}">\n`
    + '<meta property="og:site_name" content="Rivo">\n'
    + '<meta property="og:locale" content="en_US">\n'
    + `<meta property="og:url" content="${escapeHtml(canonical)}">\n`
    + `<meta property="og:image" content="${escapeHtml(ogImage || `${SITE_URL}/logo.png?v=4`)}">\n`
    + '<meta property="og:image:alt" content="Rivo ghost logo">\n'
    + '<meta name="twitter:card" content="summary_large_image">\n'
    + `<meta name="twitter:title" content="${escapeHtml(title)}">\n`
    + `<meta name="twitter:description" content="${escapeHtml(description)}">\n`
    + `<meta name="twitter:image" content="${escapeHtml(ogImage || `${SITE_URL}/logo.png?v=4`)}">\n`
    + (jsonLd ? `<script type="application/ld+json">${JSON.stringify(jsonLd).replace(/</g, '\\u003c')}</script>\n` : '')
    + '<script src="/site.js?v=2"></script>\n'
    + `<style>${WEB_CSS}</style>\n</head>\n<body${bodyClass ? ` class="${escapeHtml(bodyClass)}"` : ''}>\n${body}\n`
    + '</body>\n</html>';
}

function webNav() {
  return '<div class="wrap"><nav>'
    + '<a class="brand" href="/"><img src="/logo.png?v=4" alt="Rivo ghost logo">Rivo</a>'
    + '<div class="links"><a href="/#features">Features</a>'
    + '<a href="/#verified">Blue tick</a><a href="/#faq">FAQ</a>'
    + '<a href="/privacy">Privacy</a>'
    + '<a class="nav-dl" href="/download">Download</a></div>'
    + '<button type="button" class="theme-toggle" data-theme-toggle aria-pressed="false"'
    + ' aria-label="Switch to light mode">'
    + '<svg class="icon-sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2.8v2.6M12 18.6v2.6M2.8 12h2.6M18.6 12h2.6M5.5 5.5l1.8 1.8M16.7 16.7l1.8 1.8M18.5 5.5l-1.8 1.8M7.3 16.7l-1.8 1.8"/></svg>'
    + '<svg class="icon-moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.5 14.5A8.5 8.5 0 1 1 9.5 3.5a7 7 0 0 0 11 11z"/></svg>'
    + '<span class="theme-label">Light</span></button>'
    + '</nav></div>';
}

function webFooter() {
  const year = new Date().getFullYear();
  return '<div class="wrap"><footer><div class="foot-grid">'
    + '<div class="foot-brand"><img src="/logo.png?v=4" alt="Rivo ghost logo">'
    + '<div class="fname">Rivo</div>'
    + '<p>Posts, reels, stories, chat and calls with your people — all in one app.</p></div>'
    + '<div class="foot-col"><h4>About</h4>'
    + '<a href="/#features">Features</a><a href="/#verified">Blue tick</a>'
    + '<a href="/#faq">FAQ</a></div>'
    + '<div class="foot-col"><h4>Support</h4>'
    + '<a href="/privacy">Privacy policy</a><a href="/download">Download</a>'
    + '<a href="/admin">Admin login</a></div>'
    + '<div class="foot-col"><h4>App</h4>'
    + '<a href="/download">Get Rivo for Android</a><a href="/">Home</a></div>'
    + '</div>'
    + `<div class="foot-base"><span>Rivo &copy; ${year}. All rights reserved.</span>`
    + '<div class="spacer"></div><a href="/privacy">Privacy</a>'
    + '<a href="/download">Download</a></div>'
    + '</footer></div>';
}

function downloadButton(settings, label) {
  if (settings.apkUrl) {
    return `<a class="btn" href="${escapeHtml(settings.apkUrl)}">${escapeHtml(label || 'Download Rivo for Android')}</a>`;
  }
  return '<button class="btn" type="button" disabled>Download coming soon</button>';
}

const WEB_ICONS = {
  feed: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><rect x="3" y="3" width="18" height="18" rx="4"/><circle cx="8.5" cy="8.5" r="1.6"/><path d="M21 15l-5-5L5 21"/></svg>',
  reels: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="5"/><path d="M10 8.5l6 3.5-6 3.5z" fill="currentColor" stroke="none"/></svg>',
  chat: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.5 8.5 0 0 1-12.4 7.5L3 21l2-5.6A8.5 8.5 0 1 1 21 11.5z"/></svg>',
  call: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.13.96.36 1.9.7 2.8a2 2 0 0 1-.45 2.1L8.1 9.9a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.45c.9.34 1.84.57 2.8.7A2 2 0 0 1 22 16.9z"/></svg>',
  music: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>',
  shield: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 3v5c0 4.6-3 8.4-7 10-4-1.6-7-5.4-7-10V6l7-3z"/><path d="M9 12l2 2 4-4"/></svg>',
  tick: '<svg width="24" height="24" viewBox="0 0 24 24" aria-label="Verified" role="img"><path fill="#079df5" d="M12.0 0.8C12.4 0.8 12.9 1.5 13.3 1.8C13.7 2.2 14.0 2.9 14.4 3.0C14.8 3.1 15.4 2.6 15.9 2.5C16.5 2.4 17.2 2.1 17.6 2.3C18.0 2.5 18.1 3.3 18.2 3.9C18.4 4.4 18.3 5.1 18.6 5.4C18.9 5.7 19.6 5.6 20.1 5.8C20.7 5.9 21.5 6.0 21.7 6.4C21.9 6.8 21.6 7.5 21.5 8.1C21.4 8.6 20.9 9.2 21.0 9.6C21.1 10.0 21.8 10.3 22.2 10.7C22.5 11.1 23.2 11.6 23.2 12.0C23.2 12.4 22.5 12.9 22.2 13.3C21.8 13.7 21.1 14.0 21.0 14.4C20.9 14.8 21.4 15.4 21.5 15.9C21.6 16.5 21.9 17.2 21.7 17.6C21.5 18.0 20.7 18.1 20.1 18.2C19.6 18.4 18.9 18.3 18.6 18.6C18.3 18.9 18.4 19.6 18.2 20.1C18.1 20.7 18.0 21.5 17.6 21.7C17.2 21.9 16.5 21.6 15.9 21.5C15.4 21.4 14.8 20.9 14.4 21.0C14.0 21.1 13.7 21.8 13.3 22.2C12.9 22.5 12.4 23.2 12.0 23.2C11.6 23.2 11.1 22.5 10.7 22.2C10.3 21.8 10.0 21.1 9.6 21.0C9.2 20.9 8.6 21.4 8.1 21.5C7.5 21.6 6.8 21.9 6.4 21.7C6.0 21.5 5.9 20.7 5.8 20.1C5.6 19.6 5.7 18.9 5.4 18.6C5.1 18.3 4.4 18.4 3.9 18.2C3.3 18.1 2.5 18.0 2.3 17.6C2.1 17.2 2.4 16.5 2.5 15.9C2.6 15.4 3.1 14.8 3.0 14.4C2.9 14.0 2.2 13.7 1.8 13.3C1.5 12.9 0.8 12.4 0.8 12.0C0.8 11.6 1.5 11.1 1.8 10.7C2.2 10.3 2.9 10.0 3.0 9.6C3.1 9.2 2.6 8.6 2.5 8.1C2.4 7.5 2.1 6.8 2.3 6.4C2.5 6.0 3.3 5.9 3.9 5.8C4.4 5.6 5.1 5.7 5.4 5.4C5.7 5.1 5.6 4.4 5.8 3.9C5.9 3.3 6.0 2.5 6.4 2.3C6.8 2.1 7.5 2.4 8.1 2.5C8.6 2.6 9.2 3.1 9.6 3.0C10.0 2.9 10.3 2.2 10.7 1.8C11.1 1.5 11.6 0.8 12.0 0.8Z"/><path d="m8.1 12.5 2.7 2.7 5.1-5.5" fill="none" stroke="#fff" stroke-width="2.7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};

function landingPage(settings) {
  const price = '$' + Number(settings.subscriptionPrice).toFixed(2);
  const features = [
    ['feed', 'Posts and stories', 'Share photos with captions, follow people, like and comment. Stories disappear after 24 hours. Choose who sees each post: everyone, your followers, or only you.'],
    ['reels', 'Reels', 'Upload short vertical videos and watch reels from the community, with view counts on every reel.'],
    ['chat', 'Chat and groups', 'Message friends one-to-one or start a group chat with everyone in it. Messages arrive in real time.'],
    ['call', 'Voice and video calls', 'Call friends directly from the app. Calls connect phone-to-phone with WebRTC.'],
    ['music', 'Music on posts', 'Attach a track from the Rivo music library to your posts and stories, or upload your own audio.'],
    ['shield', 'Private by choice', 'Block and report tools, per-post privacy, and a blue tick so people know the real you.'],
  ];
  const fan = [
    ['fan-1', 'chat', 'Chat', 'One-to-one and group messages, in real time.'],
    ['fan-2', 'reels', 'Reels', 'Short vertical videos with view counts.'],
    ['fan-3', 'feed', 'Feed', 'Photos, stories and posts from your people.'],
    ['fan-4', 'call', 'Calls', 'Voice and video, phone to phone.'],
    ['fan-5', 'music', 'Music', 'Songs on posts, reels and stories.'],
  ];
  const floatCard = (cls, icon, title, sub) => `<div class="float-card ${cls}" aria-hidden="true">`
    + `<span class="fc-icon">${WEB_ICONS[icon]}</span><span>${escapeHtml(title)}`
    + `<small>${escapeHtml(sub)}</small></span></div>`;
  const landingNav = '<div class="wrap"><nav>'
    + '<a class="brand" href="/"><img src="/logo.png?v=4" alt="Rivo ghost logo">Rivo</a>'
    + '<div class="links"><a href="/#features">Features</a>'
    + '<a class="nav-dl" href="/download">Download</a></div>'
    + '<button type="button" class="theme-toggle" data-theme-toggle aria-pressed="false"'
    + ' aria-label="Switch to light mode">'
    + '<svg class="icon-sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2.8v2.6M12 18.6v2.6M2.8 12h2.6M18.6 12h2.6M5.5 5.5l1.8 1.8M16.7 16.7l1.8 1.8M18.5 5.5l-1.8 1.8M7.3 16.7l-1.8 1.8"/></svg>'
    + '<svg class="icon-moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.5 14.5A8.5 8.5 0 1 1 9.5 3.5a7 7 0 0 0 11 11z"/></svg>'
    + '<span class="theme-label">Light</span></button>'
    + '</nav></div>';
  const pmIcon = {
    bell: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 8a6 6 0 1 0-12 0c0 7-3 8-3 8h18s-3-1-3-8"/><path d="M10.3 21a2 2 0 0 0 3.4 0"/></svg>',
    search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/></svg>',
    home: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 10.5L12 3l9 7.5"/><path d="M5.5 9.5V21h13V9.5"/></svg>',
    people: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="8" r="3.6"/><path d="M2.8 20c.8-3.4 3.2-5 6.2-5s5.4 1.6 6.2 5"/><circle cx="17.2" cy="9" r="2.8"/><path d="M16.4 15.2c2.4.3 4.1 1.8 4.8 4.8"/></svg>',
  };
  const body = '<div class="lp-panel">' + landingNav
    + '<div class="wrap"><div class="lp-hero">'
    + floatCard('fc-feed', 'feed', 'Feed', 'Posts and stories')
    + floatCard('fc-reels', 'reels', 'Reels', 'Watch and upload')
    + floatCard('fc-chat', 'chat', 'Group chat', 'Everyone together')
    + floatCard('fc-call', 'call', 'Video calls', 'Face to face')
    + '<div class="lp-badge"><span class="dot"></span>Free for Android</div>'
    + '<div class="giant-wrap" aria-hidden="true"><span class="giant-rivo">RIVO'
    + '<span class="giant-fill">RIVO</span></span></div>'
    + '<div class="ghost-scroll"><img class="logo ghost-float" src="/logo.png?v=4" alt="Rivo ghost logo"></div>'
    + '<h1>Rivo — Your people. Your posts.<br><span class="green-word">Your Rivo.</span></h1>'
    + '<p class="lead">Rivo is a social app for sharing photos, reels and stories, '
    + 'chatting with friends, and calling them by voice or video — all in one place.</p>'
    + `<div class="cta-row">${downloadButton(settings)}`
    + '<a class="btn ghost" href="#features">See features</a></div>'
    + (settings.apkUrl
      ? `<p class="note">Android APK, version ${escapeHtml(settings.latestVersionName)}. Free to use.</p>`
      : '<p class="note">The Android download is being prepared and will appear here. Free to use.</p>')
    + '<div class="chips"><span class="chip">Posts</span><span class="chip">Reels</span>'
    + '<span class="chip">Stories</span><span class="chip">Group chat</span>'
    + '<span class="chip">Voice and video calls</span></div>'
    + '<a class="lp-orb" href="#features" aria-label="Scroll to features"></a>'
    + '<div class="lp-scroll-hint">Scroll</div>'
    + '<div class="lp-side-dots" aria-hidden="true"><span class="on"></span><span></span>'
    + '<span></span><span></span></div>'
    + '<div class="fan" data-reveal>'
    + fan.map(([cls, icon, title, text]) => `<div class="fan-card ${cls}">`
      + `<div class="fc-icon">${WEB_ICONS[icon]}</div><h3>${escapeHtml(title)}</h3>`
      + `<p>${escapeHtml(text)}</p>`
      + '<img class="ghost-mark" src="/logo.png?v=4" alt="" aria-hidden="true"></div>').join('')
    + '</div></div>'
    + '<section class="lp-section" id="features" data-reveal>'
    + '<span class="lp-kicker">Features</span><h2>Everything in one app</h2>'
    + '<p class="sub">Real accounts, real posts, real chat. No demo content — what you see is what people share.</p>'
    + '<div class="grid">'
    + features.map(([icon, title, text]) => `<div class="card"><div class="icon">${WEB_ICONS[icon]}</div>`
      + `<h3>${escapeHtml(title)}</h3><p>${escapeHtml(text)}</p></div>`).join('')
    + '</div></section>'
    + '<section class="lp-section" id="app" data-reveal><div class="lp-split">'
    + '<div><span class="lp-kicker">New look</span>'
    + '<h2>One bar.<br>Everything in reach.</h2>'
    + '<p class="sub">Notifications, search and chat sit at the top. '
    + 'Home, reels, create, people and your profile float in one pill bar at the bottom — '
    + 'the page you are on glows green.</p>'
    + '<ul class="ticks">'
    + '<li><strong>Cache-first home</strong> — your feed shows straight away while fresh posts load behind it</li>'
    + '<li><strong>Floating pill bar</strong> — Home, Reels, +, People and Profile, always one tap away</li>'
    + '<li><strong>Bell, search, chat</strong> — up top, with badges when something new arrives</li>'
    + '</ul>'
    + `<div class="cta-row" style="margin-top:26px">${downloadButton(settings)}</div>`
    + (settings.apkUrl
      ? `<p class="note">Android APK, version ${escapeHtml(settings.latestVersionName)}. Free to use.</p>`
      : '<p class="note">The Android download is being prepared and will appear here. Free to use.</p>')
    + '</div>'
    + '<div class="phone-mock" aria-hidden="true"><div class="pm-screen">'
    + '<div class="pm-head"><img src="/logo.png?v=4" alt="">'
    + '<span class="pm-name">Ri<em>vo</em></span>'
    + `<span class="pm-icons"><span class="pm-ic">${pmIcon.bell}</span>`
    + `<span class="pm-ic">${pmIcon.search}</span>`
    + `<span class="pm-ic">${WEB_ICONS.chat}</span></span></div>`
    + '<div class="pm-stories">'
    + '<span class="pm-story"><img src="/logo.png?v=4" alt=""></span>'
    + '<span class="pm-story"><i></i></span><span class="pm-story"><i></i></span>'
    + '<span class="pm-story"><i></i></span><span class="pm-story"><i></i></span></div>'
    + '<div class="pm-post"><div class="pm-user"><img src="/logo.png?v=4" alt="">'
    + '<span><b>Rivo</b><small>Your feed, cache-first</small></span></div>'
    + '<div class="pm-tile"><img src="/logo.png?v=4" alt=""></div>'
    + '<div class="pm-actions"><span>Like</span><span>Comment</span><span>Share</span></div></div>'
    + `<div class="pm-pill"><span class="pm-active">${pmIcon.home}</span>`
    + `<span>${WEB_ICONS.reels}</span><span class="pm-plus">+</span>`
    + `<span>${pmIcon.people}</span>`
    + '<img class="pm-me" src="/logo.png?v=4" alt=""></div>'
    + '</div></div>'
    + '</div></section>'
    + '<section class="lp-section" data-reveal><div class="band band-dark">'
    + '<span class="lp-kicker">Inside Rivo</span><h2>Made to be looked at</h2>'
    + '<p class="sub">A dark glass design, bold type and green on black everywhere — '
    + 'your feed, your reels and your profile all feel like one place.</p>'
    + '<div class="gallery">'
    + `<div class="shot shot-a wide"><span class="fc-icon">${WEB_ICONS.feed}</span>`
    + '<h3>Feed</h3><p>Photos and stories from the people you follow.</p></div>'
    + `<div class="shot shot-b"><span class="fc-icon">${WEB_ICONS.reels}</span>`
    + '<h3>Reels</h3><p>Full-screen short videos.</p></div>'
    + `<div class="shot shot-c"><span class="fc-icon">${WEB_ICONS.chat}</span>`
    + '<h3>Chat</h3><p>Groups for everyone.</p></div>'
    + `<div class="shot shot-d"><span class="fc-icon">${WEB_ICONS.call}</span>`
    + '<h3>Calls</h3><p>Voice and video.</p></div>'
    + `<div class="shot shot-e"><span class="fc-icon">${WEB_ICONS.music}</span>`
    + '<h3>Music</h3><p>Songs on your posts.</p></div>'
    + '</div></div></section>'
    + '<section class="lp-section" id="verified" data-reveal><div class="band band-green">'
    + '<div class="tick-card" style="background:none;border:0;padding:0">'
    + '<div><span class="lp-kicker">Blue tick</span>'
    + `<h2>Get the blue tick ${WEB_ICONS.tick}</h2>`
    + '<p class="sub">Show everyone your account is really you. Pay in USD with Binance Pay or USDT '
    + 'inside the app, send your transaction ID, and the tick is added after a quick manual check.</p>'
    + '<ul class="ticks">'
    + '<li><strong>Blue tick</strong> next to your name everywhere in Rivo</li>'
    + '<li><strong>Bigger uploads</strong> — reels up to 25 MB instead of 12 MB</li>'
    + '<li><strong>Feed boost</strong> — your posts are shown first to your followers</li>'
    + '<li><strong>Special frame and name colour</strong> on your profile</li>'
    + '</ul></div><div>'
    + `<div class="price">${escapeHtml(price)} USD <small>/ 1 month</small></div>`
    + '<ul class="ticks">'
    + `<li><strong>1 month</strong> — ${escapeHtml(price)} USD</li>`
    + `<li><strong>2 months</strong> — $${Number(settings.subscriptionPrice2Months).toFixed(2)} USD</li>`
    + `<li><strong>12 months</strong> — $${Number(settings.subscriptionPrice12Months).toFixed(2)} USD (best value)</li>`
    + '</ul>'
    + '<p class="note">Pay with Binance Pay or USDT. Renew any time; '
    + 'renewing early adds the plan days on top of your current expiry.</p>'
    + `<div class="cta-row" style="margin-top:20px">${downloadButton(settings, 'Get Rivo and subscribe')}</div>`
    + '</div></div></div></section>'
    + '<section class="lp-section" data-reveal>'
    + '<span class="lp-kicker">How it works</span><h2>Start in a minute</h2>'
    + '<p class="sub">No demo accounts and no fake content — your Rivo is only your people.</p>'
    + '<div class="steps">'
    + '<div class="step"><div class="num">1</div><h3>Download Rivo</h3>'
    + '<p>Get the free Android app from this page and install it.</p></div>'
    + '<div class="step"><div class="num">2</div><h3>Create your account</h3>'
    + '<p>Sign up with your email, pick a username and set your profile photo.</p></div>'
    + '<div class="step"><div class="num">3</div><h3>Post, chat, call</h3>'
    + '<p>Follow your friends, share reels and stories, and call them any time.</p></div>'
    + '</div></section>'
    + '<section class="lp-section" data-reveal><div class="band band-dark">'
    + '<span class="lp-kicker">Safety</span><h2>Your account, your control</h2>'
    + '<p class="sub">Security and privacy are built in, not bolted on.</p>'
    + '<div class="grid">'
    + `<div class="card"><div class="icon">${WEB_ICONS.shield}</div><h3>Account security</h3>`
    + '<p>Login alerts by email, a list of your signed-in devices, log out other sessions, '
    + 'and optional two-step verification with an email code.</p></div>'
    + `<div class="card"><div class="icon">${WEB_ICONS.feed}</div><h3>Post privacy</h3>`
    + '<p>Every post can be public, followers-only or private — and you can change it later. '
    + 'Delete your own posts any time.</p></div>'
    + `<div class="card"><div class="icon">${WEB_ICONS.chat}</div><h3>Report and block</h3>`
    + '<p>Report posts and accounts, block people you do not want to hear from, '
    + 'and an admin reviews every report.</p></div>'
    + '</div></div></section>'
    + '<section class="lp-section" id="faq" data-reveal>'
    + '<span class="lp-kicker">FAQ</span><h2>Questions</h2><p class="sub">The short answers.</p>'
    + '<details><summary>Is Rivo free?</summary><p>Yes. Accounts, posts, reels, stories, chat and calls are free. '
    + `The optional blue tick starts at ${escapeHtml(price)} USD for 1 month, with 2-month and 12-month plans in the app.</p></details>`
    + '<details><summary>How do I pay for the blue tick?</summary><p>In the app, open Settings, choose the blue tick, '
    + 'pay the exact USD amount to the shown Binance Pay ID or USDT address, then submit your transaction ID and your Binance ID or wallet address. '
    + 'An admin checks the payment and approves it; you get a notification in the app.</p></details>'
    + '<details><summary>Who can see my posts?</summary><p>You choose per post: everyone, only your followers, '
    + 'or only you. Private posts are visible to nobody else.</p></details>'
    + '<details><summary>How do calls work?</summary><p>Voice and video calls connect directly between phones '
    + 'using WebRTC. Both people need the app open and an internet connection.</p></details>'
    + '<details><summary>How do I delete my account?</summary><p>Ask the Rivo admin from inside the app and your '
    + 'account and content will be deleted. See the <a href="/privacy">privacy policy</a> for what data Rivo stores.</p></details>'
    + '</section>'
    + '<section class="lp-section" data-reveal><div class="band band-green cta-band">'
    + '<img class="logo" src="/logo.png?v=4" alt="Rivo ghost logo">'
    + '<h2>Your people are waiting.</h2>'
    + '<p class="sub" style="margin-left:auto;margin-right:auto">Download Rivo for Android '
    + 'and make the feed yours.</p>'
    + `<div class="cta-row">${downloadButton(settings)}`
    + '<a class="btn ghost" href="#features">See features</a></div>'
    + (settings.apkUrl
      ? `<p class="note">Android APK, version ${escapeHtml(settings.latestVersionName)}. Free to use.</p>`
      : '<p class="note">The Android download is being prepared and will appear here.</p>')
    + '</div></section></div>'
    + webFooter() + '</div>';
  return webPage({
    title: 'Rivo App — Posts, Reels, Chat & Video Calls | Download Rivo',
    description: 'Rivo is a free social app for Android: share posts, reels and stories, chat with friends in groups, and make voice and video calls. Download Rivo today.',
    keywords: 'Rivo, Rivo app, download Rivo, Rivo social app, reels app, chat app, video call app, Android social app',
    canonicalPath: '/',
    jsonLd: [
      { '@context': 'https://schema.org', '@type': 'WebSite', name: 'Rivo', alternateName: 'Rivo App', url: `${SITE_URL}/` },
      { '@context': 'https://schema.org', '@type': 'SoftwareApplication', name: 'Rivo', operatingSystem: 'Android',
        applicationCategory: 'SocialNetworkingApplication', url: `${SITE_URL}/download`,
        downloadUrl: settings.apkUrl || `${SITE_URL}/download`, image: `${SITE_URL}/logo.png`,
        description: 'Rivo is a free social app for posts, reels, stories, group chat and voice/video calls.',
        offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' } },
      { '@context': 'https://schema.org', '@type': 'Organization', name: 'Rivo', url: `${SITE_URL}/`, logo: `${SITE_URL}/logo.png` },
    ],
    body,
    bodyClass: 'landing',
  });
}

function downloadPage(settings) {
  const ready = Boolean(settings.apkUrl);
  const body = webNav()
    + '<div class="wrap"><div class="prose" style="margin:0 auto"><div class="prose-card download-card">'
    + '<img class="dl-logo" src="/logo.png?v=4" alt="Rivo ghost logo">'
    + '<h1>Download Rivo</h1>'
    + (ready
      ? `<p class="updated">Latest Android version: ${escapeHtml(settings.latestVersionName)} (build ${escapeHtml(String(settings.latestVersionCode))})</p>`
        + (settings.releaseNotes ? `<p>${escapeHtml(settings.releaseNotes)}</p>` : '')
        + `<div class="cta-row">${downloadButton(settings)}</div>`
        + '<p class="note">After downloading, open the APK file and allow installing from your browser if Android asks.</p>'
      : '<p class="updated">The Android download is not published yet.</p>'
        + '<p>We are preparing the first public APK. This page will carry the download button as soon as it is ready — check back soon.</p>'
        + `<div class="cta-row">${downloadButton(settings)}</div>`)
    + '</div></div></div>'
    + webFooter();
  return webPage({
    title: 'Download Rivo App for Android — Free APK',
    description: 'Download the free Rivo Android app: posts, reels, stories, group chat and voice/video calls. Get the latest Rivo APK here.',
    keywords: 'download Rivo, Rivo APK, Rivo app download, Rivo Android',
    canonicalPath: '/download',
    jsonLd: { '@context': 'https://schema.org', '@type': 'SoftwareApplication', name: 'Rivo',
      operatingSystem: 'Android', applicationCategory: 'SocialNetworkingApplication',
      url: `${SITE_URL}/download`, downloadUrl: settings.apkUrl || `${SITE_URL}/download`,
      softwareVersion: settings.latestVersionName,
      offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' } },
    body,
  });
}


const BIMI_LOGO_SVG = '<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" width="512" height="512" viewBox="0 0 512 512">'
  + '<title>Rivo</title>'
  + '<rect width="512" height="512" fill="#111114"/>'
  + '<path fill="#ffffff" d="M256 108c-74 0-118 58-118 148 0 34 4 78 10 104 3 14 20 18 30 8 8-8 18-8 26 0 10 10 24 14 36 8 10-5 22-5 32 0 12 6 26 2 36-8 8-8 18-8 26 0 10 10 27 6 30-8 6-26 10-70 10-104 0-90-44-148-118-148z"/>'
  + '<ellipse cx="216" cy="238" rx="17" ry="26" fill="#111114"/>'
  + '<ellipse cx="296" cy="238" rx="17" ry="26" fill="#111114"/>'
  + '</svg>';

const COPY_CODE_JS = "(function(){var code=(location.hash||'').replace(/^#/,'');var el=document.getElementById('code'),msg=document.getElementById('msg'),btn=document.getElementById('copy');if(!/^\\d{6}$/.test(code)){el.textContent='------';msg.textContent='Open the Copy code button from your Rivo email.';btn.disabled=true;return;}el.textContent=code;function done(){msg.textContent='Copied. Now paste it in the Rivo app.';btn.textContent='Copied';}function fallback(){var r=document.createRange();r.selectNodeContents(el);var sel=getSelection();sel.removeAllRanges();sel.addRange(r);try{document.execCommand('copy');done();}catch(e){msg.textContent='Long-press the code to copy it.';}}function copy(){if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(code).then(done).catch(fallback);}else{fallback();}}btn.addEventListener('click',copy);copy();})();";

function copyCodePage() {
  return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<meta name="referrer" content="no-referrer"><meta name="robots" content="noindex,nofollow">'
    + '<title>Copy your Rivo code</title>'
    + '<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;'
    + 'background:#04120a;color:#f2fff6;font-family:system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;padding:20px;box-sizing:border-box}'
    + '.card{max-width:420px;width:100%;background:#0a2415;border:1px solid rgba(255,255,255,.14);border-radius:24px;padding:34px 26px;text-align:center}'
    + 'img{width:84px;height:84px;border-radius:22px}h1{font-size:24px;margin:16px 0 6px}'
    + 'p{color:#a9c8b4;font-size:16px;line-height:1.5;margin:0 0 20px}'
    + '#code{font-size:44px;font-weight:900;letter-spacing:10px;color:#4ade80;background:#04120a;'
    + 'border:1px solid rgba(74,222,128,.45);border-radius:18px;padding:20px 8px;user-select:all;-webkit-user-select:all}'
    + 'button{margin-top:18px;width:100%;border:0;border-radius:999px;padding:16px;font-size:18px;font-weight:900;'
    + 'background:#22c55e;color:#04120a;cursor:pointer}#msg{min-height:24px;margin-top:14px;color:#4ade80;font-weight:700}</style></head>'
    + '<body><main class="card"><img src="/logo.png?v=4" alt="Rivo ghost logo">'
    + '<h1>Your Rivo code</h1><p>Tap Copy, then paste it in the Rivo app. Never share this code.</p>'
    + '<div id="code">------</div><button id="copy" type="button">Copy code</button><div id="msg"></div></main>'
    + '<script src="/copy-code.js"></script></body></html>';
}

function privacyPage() {
  const body = webNav()
    + '<div class="wrap"><div class="prose"><div class="prose-card">'
    + '<h1>Rivo privacy policy</h1>'
    + '<p class="updated">This page explains what data the Rivo app and this server store, why, and how to get it deleted.</p>'
    + '<h2>Data we collect</h2><ul>'
    + '<li><strong>Account:</strong> your name, username, email address, and a hashed password (never the plain password). '
    + 'If you sign in with Google, we store your Google account ID and the email and profile picture Google provides.</li>'
    + '<li><strong>Profile:</strong> bio, avatar and cover image you choose to add.</li>'
    + '<li><strong>Content:</strong> posts, reels, stories, captions, comments, likes, saves, follows, '
    + 'and music tracks you upload. Uploaded videos and audio are stored on our server so they can be played back.</li>'
    + '<li><strong>Messages:</strong> one-to-one and group chat messages, so conversations can be shown to their participants.</li>'
    + '<li><strong>Calls:</strong> call history metadata (who called whom, voice or video, time, and outcome). '
    + 'Call audio and video travel directly between phones (WebRTC) and are not recorded or stored by Rivo.</li>'
    + '<li><strong>Blue-tick payments:</strong> if you request verification, the payment method (Binance Pay or USDT), '
    + 'transaction ID, and your Binance ID or wallet address, so an admin can check the payment.</li>'
    + '<li><strong>Safety:</strong> reports you send, accounts you block, and notifications.</li>'
    + '<li><strong>Technical:</strong> basic server logs and IP addresses used for security and rate limiting. '
    + 'This website sets no tracking cookies and runs no analytics.</li>'
    + '</ul>'
    + '<h2>How we use it</h2>'
    + '<p>Your data is used only to run Rivo: showing your posts to the audience you choose '
    + '(everyone, your followers, or only you), delivering messages and notifications, connecting calls, '
    + 'verifying blue-tick payments, and keeping the service safe from abuse. We do not sell personal data.</p>'
    + '<h2>Ads</h2>'
    + '<p>Rivo shows ads created by Rivo admins, labelled "Ad" in the app. When an ad is shown to you we count '
    + 'an impression, and when you tap it we count a click, so admins can see how many times each ad was viewed '
    + 'and tapped. These counts are totals per ad (at most one impression and one click per person per day); '
    + 'they are not sold and are not used to build an advertising profile of you.</p>'
    + '<h2>Who processes it</h2>'
    + '<p>Rivo runs on third-party infrastructure: the server and database are hosted by our cloud providers, '
    + 'password-reset email is sent through our email provider, Google processes sign-in if you choose it, '
    + 'and public STUN/TURN servers help phones find each other for calls (they see IP addresses during call setup). '
    + 'These providers process data only to provide those services.</p>'
    + '<h2>Visibility</h2>'
    + '<p>Public posts and your public profile (name, username, bio, counts, public post thumbnails) can be seen '
    + 'by anyone, including on this website. Followers-only posts are shown to your followers, private posts only to you. '
    + 'Messages are visible only to the conversation participants. Your email address is never shown to other users.</p>'
    + '<h2>Retention and deletion</h2>'
    + '<p>Stories stop being shown after 24 hours. Other content stays until you delete it or your account is deleted. '
    + 'To delete your account and its content, contact the Rivo admin from inside the app; deletion removes your account, '
    + 'posts, stories, messages, uploads and payment requests. Admins may also remove content or ban accounts that break the rules.</p>'
    + '<h2>Security</h2>'
    + '<p>Passwords are stored hashed, password-reset codes are hashed and expire quickly, and uploaded media is '
    + 'served through unguessable links. No system is perfectly secure, so use a strong, unique password.</p>'
    + '<h2>Children</h2>'
    + '<p>Rivo is not directed at children under 13, and accounts for children under 13 should not be created.</p>'
    + '<h2>Changes and contact</h2>'
    + '<p>If this policy changes, the updated version will be posted on this page. '
    + 'For privacy questions or deletion requests, contact the Rivo admin from inside the app.</p>'
    + '</div></div></div>'
    + webFooter();
  return webPage({
    title: 'Rivo privacy policy',
    description: 'What data Rivo collects, how it is used, and how to delete your account.',
    canonicalPath: '/privacy',
    body,
  });
}

/** Escape bio text, then link @mentions to public profiles. */
function linkifyBio(bio) {
  return escapeHtml(bio || '').replace(
    /(^|[^a-z0-9_.])@([a-z0-9_.]{3,30})/gi,
    (whole, prefix, name) => {
      const clean = name.replace(/\.+$/, '');
      const trailing = name.slice(clean.length);
      if (clean.length < 3) return whole;
      return `${prefix}<a href="/u/${escapeHtml(clean.toLowerCase())}">@${escapeHtml(clean)}</a>${escapeHtml(trailing)}`;
    }
  );
}

/** Compact count like the reference card: 999, 1.2k, 50.2k, 3.4M. */
function formatCount(n) {
  const num = Number(n) || 0;
  if (num < 1000) return String(num);
  const trim = (v) => (v >= 100 ? String(Math.round(v)) : String(Math.round(v * 10) / 10).replace(/\.0$/, ''));
  if (num < 1000000) return `${trim(num / 1000)}k`;
  return `${trim(num / 1000000)}M`;
}

function profilePage(user, counts, posts) {
  const verified = isVerifiedUser(user);
  const avatar = user.avatar_url && (isValidHttpUrl(user.avatar_url)
    || (/^data:image\/(png|jpeg|jpg|webp|gif);base64,/.test(user.avatar_url)
      && user.avatar_url.length <= 400000))
    ? `<img class="pavatar" src="${escapeHtml(user.avatar_url)}" alt="${escapeHtml(user.name)}">`
    : `<div class="pavatar-fallback" aria-hidden="true">${escapeHtml((user.name || '?').trim().charAt(0).toUpperCase() || '?')}</div>`;
  const thumbs = posts.length
    ? '<div class="thumbs">' + posts.map((post) => {
      const img = post.image_url && (isValidHttpUrl(post.image_url)
        || (/^data:image\/(png|jpeg|jpg|webp|gif);base64,/.test(post.image_url)
          && post.image_url.length <= 400000))
        ? `<img src="${escapeHtml(post.image_url)}" alt="${escapeHtml(post.caption || 'Rivo post')}" loading="lazy">`
        : `<div class="nothumb" aria-label="Reel"><svg width="30" height="30" viewBox="0 0 24 24"><path d="M8 5l11 7-11 7z" fill="#fff"/></svg></div>`;
      return img;
    }).join('') + '</div>'
    : '<p class="pempty">No public posts yet.</p>';
  const cover = user.cover_url && (isValidHttpUrl(user.cover_url)
    || (/^data:image\/(png|jpeg|jpg|webp|gif);base64,/.test(user.cover_url)
      && user.cover_url.length <= 400000))
    ? `<div class="pcover"><img class="cover-img" src="${escapeHtml(user.cover_url)}" alt=""></div>`
    : '<div class="pcover pcover-checker" aria-hidden="true">'
      + '<img class="cover-ghost-mark" src="/logo.png?v=4" alt=""></div>';
  const appProfileLink = 'intent://rivo-server-r5sl.onrender.com/u/'
    + encodeURIComponent(user.username)
    + '#Intent;scheme=https;package=com.rivo.app;'
    + 'S.browser_fallback_url=https%3A%2F%2Frivo-server-r5sl.onrender.com%2Fdownload;end';
  const stat = (value, label) => `<span class="pstat" title="${value} ${label}">`
    + `<b>${formatCount(value)}</b>${label}</span>`;
  const body = webNav()
    + '<div class="wrap"><div class="pwrap"><div class="pcard">'
    + cover
    + '<div class="pbody">'
    + avatar
    + '<div class="phead"><div class="pid">'
    + `<div class="pname2">${escapeHtml(user.name)}${verified ? WEB_ICONS.tick : ''}</div>`
    + `<div class="puser2">@${escapeHtml(user.username)}</div>`
    + '</div>'
    + `<a class="follow-btn" href="${appProfileLink}">Follow in Rivo app</a>`
    + '</div>'
    + (user.bio ? `<p class="pbio2">${linkifyBio(user.bio)}</p>` : '')
    + '<div class="pstats">'
    + stat(counts.posts, 'Posts')
    + stat(counts.following, 'Following')
    + stat(counts.followers, 'Followers')
    + '</div>'
    + '<div class="pposts"><h2>Posts</h2>'
    + thumbs
    + '</div>'
    + '<p class="pnote">Following happens inside the Rivo app — open this profile there to follow, '
    + 'message and see more.</p>'
    + '<div class="cta-row">'
    + `<a class="btn" href="${appProfileLink}">Open in Rivo app</a>`
    + '<a class="btn ghost" href="/download">Download Rivo</a>'
    + '</div></div></div></div></div>'
    + webFooter();
  const description = user.bio
    ? `${user.name} (@${user.username}) on Rivo: ${user.bio}`.slice(0, 200)
    : `${user.name} (@${user.username}) on Rivo.`;
  return webPage({
    title: `${user.name} (@${user.username}) on Rivo`,
    description,
    canonicalPath: `/u/${user.username}`,
    ogImage: user.avatar_url && isValidHttpUrl(user.avatar_url) ? user.avatar_url : undefined,
    body,
    bodyClass: 'profile-page',
  });
}

function profileNotFoundPage() {
  const body = webNav()
    + '<div class="wrap"><div class="pwrap"><div class="pcard pcard-plain">'
    + '<img class="plogo" src="/logo.png?v=4" alt="Rivo ghost logo">'
    + '<div class="pname2">Profile not available</div>'
    + '<p class="pbio2">This profile does not exist, is private, or is no longer available.</p>'
    + '<div class="cta-row"><a class="btn" href="/">Go to Rivo</a>'
    + '<a class="btn ghost" href="/download">Download Rivo</a></div>'
    + '</div></div></div>'
    + webFooter();
  return webPage({
    title: 'Profile not available — Rivo',
    description: 'This Rivo profile does not exist, is private, or is no longer available.',
    canonicalPath: '/',
    body,
    bodyClass: 'profile-page',
  });
}

async function createApp(options = {}) {
  // Fail fast on a missing/short JWT secret (a guessable secret lets
  // anyone forge admin tokens). Only an explicit ALLOW_DEV_SECRET=1
  // opts into the dev fallback.
  const jwtSecret = process.env.JWT_SECRET || '';
  if ((!jwtSecret || jwtSecret.length < 32) && process.env.ALLOW_DEV_SECRET !== '1') {
    throw new Error(
      'JWT_SECRET environment variable must be set to at least 32 characters '
      + '(or set ALLOW_DEV_SECRET=1 for local development only)'
    );
  }
  if (!jwtSecret) {
    process.env.JWT_SECRET = 'dev-only-secret-change-me-please-32ch';
    console.warn('[rivo] WARNING: JWT_SECRET not set, using a dev-only secret (ALLOW_DEV_SECRET=1).');
  } else if (jwtSecret.length < 32) {
    console.warn('[rivo] WARNING: JWT_SECRET is short (<32 chars); allowed only by ALLOW_DEV_SECRET=1.');
  }
  if (!process.env.DATABASE_URL && process.env.NODE_ENV === 'production') {
    throw new Error('DATABASE_URL environment variable is required in production');
  }
  const verifyGoogleToken = options.verifyGoogleToken || defaultVerifyGoogleToken;
  // Real Google sign-in: GOOGLE_OAUTH_CLIENT_ID is the installed-app
  // client id the Android app uses for the browser authorization-code
  // + PKCE flow, and its ID tokens carry that id as audience.
  // GOOGLE_CLIENT_ID (web client) is also accepted as an audience.
  // Tests may inject verifyGoogleToken + googleOAuthClientId.
  const googleOAuthClientId = options.googleOAuthClientId
    || process.env.GOOGLE_OAUTH_CLIENT_ID || '';
  const googleConfigured = Boolean(
    googleOAuthClientId
    && (options.verifyGoogleToken || googleTokenAudiences().length > 0));
  const mailer = options.mailer || defaultMailer;
  // Signup verification must not create a pending account that can
  // never receive its code because Brevo env vars are missing. An
  // injected mailer (tests) counts as configured.
  const emailServiceConfigured = () => Boolean(options.mailer || emailConfig().configured);
  // S3 object storage for new media/music uploads (env-configured,
  // see src/s3.js). Null when unset: uploads then stay in Postgres
  // BYTEA exactly as before. Tests may inject a mock client.
  const s3 = options.s3Client !== undefined ? options.s3Client : createS3Client();

  // Admin panel: one self-contained HTML file (no external assets),
  // read once at startup. If it is missing the panel route reports
  // that instead of crashing the API.
  let adminHtml = null;
  try {
    adminHtml = fs.readFileSync(path.join(__dirname, 'admin.html'), 'utf8');
  } catch {
    console.warn('[rivo] src/admin.html not found: GET /admin will return 500 until it is deployed.');
  }

  const db = await createDb();
  const { query } = db;
  async function refreshProfileStickers() {
    const { rows } = await query(
      'SELECT * FROM profile_stickers ORDER BY sort_order ASC, created_at ASC, id ASC');
    customProfileStickers = rows.map(profileStickerShape).filter(Boolean);
    customProfileStickerById = Object.fromEntries(
      customProfileStickers.map((d) => [d.id, d]));
    return customProfileStickers;
  }
  await refreshProfileStickers();
  await query(`SELECT user_id, deco_id FROM user_decorations
      WHERE expires_at IS NULL OR expires_at > now()`)
    .then(({ rows }) => rows.forEach((r) => ownedDecoSet.add(r.user_id + ':' + r.deco_id)))
    .catch(() => {});

  /**
   * Try to store upload bytes in S3. Returns the object key, or null
   * when S3 is unset or the PUT fails — callers then fall back to
   * the Postgres BYTEA column, so an S3 outage never loses an
   * upload. Never logs keys/secrets, only the failure message.
   */
  async function tryPutS3(prefix, buffer, mimeType) {
    if (!s3) return null;
    const ext = {
      'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
      'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp',
      'image/gif': 'gif', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a',
      'audio/aac': 'aac', 'audio/ogg': 'ogg', 'audio/wav': 'wav',
    }[mimeType] || 'bin';
    const key = `${prefix}/${new Date().toISOString().slice(0, 10)}/`
      + `${crypto.randomBytes(16).toString('hex')}.${ext}`;
    try {
      await s3.putObject(key, buffer, mimeType);
      return key;
    } catch (err) {
      console.warn('[rivo] S3 upload failed, storing in database instead:', err.message);
      return null;
    }
  }

  /** Best-effort S3 cleanup; a leftover object never blocks a delete. */
  async function deleteS3Keys(keys) {
    if (!s3) return;
    for (const key of keys || []) {
      if (!key) continue;
      try {
        await s3.deleteObject(key);
      } catch (err) {
        console.warn('[rivo] S3 delete failed (object left behind):', err.message);
      }
    }
  }

  /**
   * Delete media/music rows matching an internal-only WHERE clause
   * and clean up their S3 objects (rows without storage_key are old
   * BYTEA rows; nothing to clean). Returns rows deleted.
   * Table/whereSql are internal constants, never user input.
   */
  async function deleteStoredRows(table, whereSql, params) {
    const { rows } = await query(
      `SELECT id, storage_key FROM ${table} WHERE ${whereSql}`, params
    );
    if (rows.length === 0) return 0;
    await query(`DELETE FROM ${table} WHERE ${whereSql}`, params);
    await deleteS3Keys(rows.map((r) => r.storage_key));
    return rows.length;
  }

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  // Default helmet CSP everywhere; ONLY the /admin page gets inline
  // script/style allowance (it is a single self-contained file) plus
  // https:/data: images for avatars and post thumbnails. The API CSP
  // is not weakened.
  const apiHelmet = helmet({ crossOriginResourcePolicy: false });
  const adminHelmet = helmet({
    crossOriginResourcePolicy: false,
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'https:'],
        fontSrc: ["'self'"],
        mediaSrc: ["'self'", 'https:'],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        frameAncestors: ["'none'"],
        formAction: ["'self'"],
      },
    },
  });
  // Public website pages (landing, download, privacy, public profile):
  // inline styles, one same-origin script (/site.js in <head> for
  // pre-paint theme + toggle + scroll reveal; scriptSrc stays
  // 'self' only, no inline script), images from self/data:/https:
  // (avatars and post thumbnails can be https or data URIs).
  const webHelmet = helmet({
    crossOriginResourcePolicy: false,
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'https:'],
        fontSrc: ["'self'"],
        mediaSrc: ["'self'", 'https:'],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        frameAncestors: ["'none'"],
        formAction: ["'self'"],
      },
    },
  });
  app.use((req, res, next) => {
    if (req.path === '/admin' || req.path === '/admin/') return adminHelmet(req, res, next);
    if (req.path === '/' || req.path === '/download' || req.path === '/privacy'
      || req.path.startsWith('/u/') || req.path.startsWith('/fonts/')
      || req.path === '/site.js' || req.path === '/copy-code'
      || req.path === '/copy-code.js') return webHelmet(req, res, next);
    return apiHelmet(req, res, next);
  });
  const corsOrigins = (process.env.CORS_ORIGIN || '*').split(',').map((s) => s.trim()).filter(Boolean);
  app.use(cors({ origin: corsOrigins.includes('*') ? '*' : corsOrigins }));
  // 36 MB so a 25 MB subscriber video sent as base64 (~33.4 MB of
  // JSON) fits. Image values keep their own much smaller validation
  // cap (MAX_IMAGE_CHARS); decoded caps are enforced per endpoint
  // (video 12/25 MB, music 8 MB).
  app.use(express.json({ limit: '36mb' }));

  const server = http.createServer(app);
  const io = new Server(server, {
    cors: { origin: corsOrigins.includes('*') ? '*' : corsOrigins },
    maxHttpBufferSize: 1e6,
  });

  // Compared against when the login email does not exist (or has no
  // password) so response timing does not reveal account existence.
  const DUMMY_PASSWORD_HASH = bcrypt.hashSync('rivo-dummy-password-for-timing', 12);
  // sessionId -> Set of socket ids, so revoking a session also drops
  // its live sockets (not just future REST calls).
  const socketsBySession = new Map();
  function disconnectSession(sessionId) {
    if (!sessionId) return;
    const ids = socketsBySession.get(sessionId);
    if (!ids) return;
    for (const socketId of [...ids]) {
      const sock = io.sockets.sockets.get(socketId);
      if (sock) sock.disconnect(true);
    }
  }
  function disconnectSessions(sessionIds) {
    for (const id of sessionIds || []) disconnectSession(id);
  }

  function signToken(user, sessionId = null) {
    return jwt.sign(
      // tv = token_version at issue time. Bumping token_version (ban,
      // password reset/change, logout-all) revokes every previously
      // issued token. jti = login session id (sessions table), so a
      // single device can be revoked without touching the others.
      {
        id: Number(user.id),
        username: user.username,
        tv: Number(user.token_version || 0),
        ...(sessionId ? { jti: sessionId } : {}),
      },
      process.env.JWT_SECRET,
      { expiresIn: process.env.JWT_EXPIRES_IN || '3650d' }
    );
  }

  function verifyToken(token) {
    return jwt.verify(token, process.env.JWT_SECRET);
  }

  /**
   * Resolve a JWT to a live user row, enforcing ban + token_version +
   * session revocation. Legacy tokens (no tv and/or no jti) keep
   * working: missing tv counts as 0, missing jti is a legacy session
   * with no row to check. Returns { user, sessionId } or an error.
   */
  async function authenticateToken(token) {
    let payload;
    try {
      payload = verifyToken(token);
    } catch {
      return { status: 401, code: 'BAD_TOKEN', message: 'Invalid or expired token' };
    }
    const user = await getUserById(Number(payload.id));
    if (!user) return { status: 401, code: 'BAD_TOKEN', message: 'Invalid or expired token' };
    if (user.banned) {
      return { status: 401, code: 'ACCOUNT_BANNED', message: 'This account has been banned' };
    }
    if (user.deactivated) {
      return { status: 401, code: 'ACCOUNT_DEACTIVATED', message: 'This account is deactivated. Sign in again to reactivate.' };
    }
    const tokenVersion = payload.tv === undefined ? 0 : Number(payload.tv);
    if (tokenVersion !== Number(user.token_version || 0)) {
      return { status: 401, code: 'TOKEN_REVOKED', message: 'Session expired, please log in again' };
    }
    const sessionId = typeof payload.jti === 'string' && payload.jti ? payload.jti : null;
    if (sessionId) {
      const { rows } = await query(
        'SELECT id, user_id, revoked_at, last_active_at FROM sessions WHERE id = $1',
        [sessionId]
      );
      const session = rows[0];
      if (!session || Number(session.user_id) !== Number(user.id) || session.revoked_at) {
        return { status: 401, code: 'SESSION_REVOKED', message: 'Session expired, please log in again' };
      }
      // last_active_at is informational: refresh at most every
      // 5 minutes, fire-and-forget so auth never waits on it.
      if (Date.now() - new Date(session.last_active_at).getTime() > 5 * 60 * 1000) {
        query('UPDATE sessions SET last_active_at = now() WHERE id = $1', [sessionId])
          .catch(() => {});
      }
    }
    return { user, sessionId };
  }

  // Maintenance mode (admin toggle): non-admin API use gets 503.
  // Login + app-version + admin stay reachable so the owner can
  // always sign in and turn it back off. Settings are cached 5s.
  let maintenanceCache = { at: 0, on: false, message: '' };
  async function maintenanceState() {
    if (Date.now() - maintenanceCache.at < 5000) return maintenanceCache;
    try {
      const st = await getSettings();
      maintenanceCache = {
        at: Date.now(), on: Boolean(st.maintenanceMode),
        message: st.maintenanceMessage || 'Rivo is under maintenance. Please try again soon.',
      };
    } catch { maintenanceCache = { at: Date.now(), on: false, message: '' }; }
    return maintenanceCache;
  }
  function maintenanceExempt(reqOrPath) {
    // req.path is mount-stripped inside app.use('/api', ...), so
    // always derive the full pathname from originalUrl.
    const pathname = typeof reqOrPath === 'string'
      ? reqOrPath
      : String(reqOrPath.originalUrl || reqOrPath.path || '').split('?')[0];
    return pathname.startsWith('/api/admin')
      || pathname === '/api/auth/login'
      || pathname === '/api/app-version'
      || pathname === '/api/update.apk'
      || pathname === '/api/health';
  }

  // ---- Device block (0.0.152) ----
  function deviceHashOf(req) {
    const h = String((req.headers && req.headers['x-device-id']) || '').trim().toLowerCase();
    return /^[a-f0-9]{64}$/.test(h) ? h : null;
  }
  const blockedDeviceCache = new Map(); // hash -> {blocked, at}
  async function isDeviceBlocked(hash) {
    if (!hash) return false;
    const c = blockedDeviceCache.get(hash);
    if (c && Date.now() - c.at < 10000) return c.blocked;
    const { rows } = await query('SELECT device_hash FROM blocked_devices WHERE device_hash = $1', [hash]);
    const blocked = rows.length > 0;
    blockedDeviceCache.set(hash, { blocked, at: Date.now() });
    return blocked;
  }
  const deviceSeenAt = new Map(); // userId:hash -> ts (throttle upserts)
  function recordDevice(req, userId) {
    const hash = deviceHashOf(req);
    if (!hash || !userId) return;
    const key = userId + ':' + hash;
    if (Date.now() - (deviceSeenAt.get(key) || 0) < 5 * 60 * 1000) return;
    deviceSeenAt.set(key, Date.now());
    const model = parseDeviceLabel(req).slice(0, 120);
    const platform = String(req.headers['x-device-platform'] || 'android').slice(0, 20);
    query(
      `INSERT INTO user_devices (user_id, device_hash, model, platform, last_ip)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id, device_hash) DO UPDATE
         SET model = EXCLUDED.model, platform = EXCLUDED.platform,
             last_ip = EXCLUDED.last_ip, last_seen_at = now()`,
      [userId, hash, model, platform, req.ip || null]
    ).catch(() => {});
  }

  async function auth(req, res, next) {
    // (deactivated check happens after the user row is loaded below)
    try {
      const header = req.headers.authorization || '';
      const token = header.startsWith('Bearer ') ? header.slice(7) : null;
      if (!token) return fail(res, 401, 'NO_TOKEN', 'Missing Authorization: Bearer <token>');
      const result = await authenticateToken(token);
      if (!result.user) return fail(res, result.status, result.code, result.message);
      req.userId = Number(result.user.id);
      req.user = result.user;
      req.isAdmin = isAdminUser(result.user);
      req.sessionId = result.sessionId || null;
      recordDevice(req, req.userId);
      if (!req.isAdmin && !maintenanceExempt(req)) {
        const maint = await maintenanceState();
        if (maint.on) return fail(res, 503, 'MAINTENANCE', maint.message);
      }
      return next();
    } catch (err) {
      return next(err);
    }
  }

  /** Revoke sessions: all of a user's, or all except keepSessionId. */
  async function revokeSessions(userId, keepSessionId = null) {
    let rows;
    if (keepSessionId) {
      ({ rows } = await query(
        `UPDATE sessions SET revoked_at = now()
         WHERE user_id = $1 AND revoked_at IS NULL AND id <> $2 RETURNING id`,
        [userId, keepSessionId]
      ));
    } else {
      ({ rows } = await query(
        `UPDATE sessions SET revoked_at = now()
         WHERE user_id = $1 AND revoked_at IS NULL RETURNING id`,
        [userId]
      ));
    }
    disconnectSessions(rows.map((r) => r.id));
    return rows.length;
  }

  /** Delete any live login + password-reset codes for a user. */
  async function deleteCodes(userId) {
    await query('DELETE FROM login_codes WHERE user_id = $1', [userId]);
    await query('DELETE FROM password_resets WHERE user_id = $1', [userId]);
  }

  const CODE_FAILURE_LIMIT_PER_HOUR = 15;
  async function recentCodeFailures(userId, kind) {
    const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const { rows } = await query(
      'SELECT COUNT(*) AS c FROM code_attempt_events WHERE user_id = $1 AND kind = $2 AND failed_at > $3',
      [userId, kind, since]
    );
    return Number(rows[0].c || 0);
  }
  async function recordCodeFailure(userId, kind) {
    await query(
      'INSERT INTO code_attempt_events (user_id, kind) VALUES ($1, $2)',
      [userId, kind]
    ).catch(() => {});
  }
  /** Longer resend cooldown as failures pile up (60s -> up to 15m). */
  async function codeCooldownMs(userId, kind) {
    const failures = await recentCodeFailures(userId, kind);
    if (failures >= 10) return 15 * 60 * 1000;
    if (failures >= 5) return 5 * 60 * 1000;
    return RESET_CODE_COOLDOWN_MS;
  }
  /**
   * Atomically claim one guess against a code: a single UPDATE that
   * only succeeds while attempts < 5 and the code is unexpired, so
   * parallel guesses cannot exceed the cap. Returns the claimed row
   * or null. Table is internal-only ('login_codes'|'password_resets').
   */
  async function claimCodeAttempt(table, userId) {
    const { rows } = await query(
      `UPDATE ${table} SET attempts = attempts + 1
       WHERE user_id = $1 AND attempts < $2 AND expires_at > now()
       RETURNING *`,
      [userId, RESET_CODE_MAX_ATTEMPTS]
    );
    return rows[0] || null;
  }

  /** Run fn(clientQuery) in a transaction when the pool supports it. */
  async function withTransaction(fn) {
    if (db.pool && typeof db.pool.connect === 'function') {
      const client = await db.pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn((text, params) => client.query(text, params));
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        if (typeof client.release === 'function') client.release();
      }
    }
    return fn(query);
  }

  const MEDIA_QUOTA_BYTES = Number(process.env.MEDIA_QUOTA_BYTES || 200 * 1024 * 1024);
  /** Per-user uploaded-bytes quota across media + own music. */
  async function checkMediaQuota(userId, addBytes) {
    const media = await query(
      'SELECT COALESCE(SUM(size_bytes), 0) AS c FROM media WHERE owner_id = $1', [userId]
    );
    const music = await query(
      'SELECT COALESCE(SUM(size_bytes), 0) AS c FROM music_tracks WHERE owner_id = $1', [userId]
    );
    const used = Number(media.rows[0].c || 0) + Number(music.rows[0].c || 0);
    return used + addBytes <= MEDIA_QUOTA_BYTES;
  }

  /** Asia/Dhaka calendar day (UTC+6, no DST) as YYYY-MM-DD. */
  function dhakaDay(date = new Date()) {
    return new Date(date.getTime() + 6 * 60 * 60 * 1000).toISOString().slice(0, 10);
  }
  /** Claim today's counter slot; true only for the first claim. */
  async function claimCounter(userId, kind, targetId) {
    const { rows } = await query(
      `INSERT INTO counter_events (user_id, kind, target_id, day)
       VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING user_id`,
      [userId, kind, targetId, dhakaDay()]
    );
    return rows.length > 0;
  }

  /**
   * Housekeeping: expired stories, orphan media older than 7 days
   * (not attached to a post and not referenced by an ad image), and
   * stale ringing/accepted call rows left by a previous process.
   */
  async function runMaintenance({ staleCalls = false } = {}) {
    await query('DELETE FROM stories WHERE expires_at <= now()');
    // Abandoned unverified signups free their email/username again.
    await query('DELETE FROM pending_registrations WHERE expires_at <= now()');
    const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    // Candidate orphans filtered in JS (portable across PostgreSQL
    // and the pg-mem fallback, whose correlated-subquery support is
    // limited): old, unattached to any post, unreferenced by ads.
    const oldMedia = await query(
      'SELECT id FROM media WHERE created_at < $1', [cutoff]
    );
    if (oldMedia.rows.length > 0) {
      const attached = await query(
        'SELECT media_id FROM posts WHERE media_id IS NOT NULL'
      );
      const attachedIds = new Set(attached.rows.map((r) => Number(r.media_id)));
      const adImages = await query(
        'SELECT image_url FROM ads WHERE image_url IS NOT NULL'
      );
      const adMediaIds = new Set();
      for (const row of adImages.rows) {
        const match = /^\/api\/media\/(\d+)\?/.exec(row.image_url || '');
        if (match) adMediaIds.add(Number(match[1]));
      }
      for (const row of oldMedia.rows) {
        const id = Number(row.id);
        if (!attachedIds.has(id) && !adMediaIds.has(id)) {
          await deleteStoredRows('media', 'id = $1', [id]);
        }
      }
    }
    if (staleCalls) {
      // Only at startup: ringing/accepted rows from a dead process.
      await query(
        `UPDATE calls
         SET status = CASE WHEN status = 'ringing' THEN 'missed' ELSE 'ended' END,
             ended_at = now()
         WHERE status IN ('ringing', 'accepted') AND ended_at IS NULL`
      );
    }
  }
  // Startup housekeeping + periodic cleanup (unref'd so tests and
  // short-lived processes are never kept alive by it).
  runMaintenance({ staleCalls: true }).catch((err) => {
    console.error('[rivo] startup maintenance failed:', err.message);
  });
  const maintenanceTimer = setInterval(() => {
    runMaintenance().catch((err) => {
      console.error('[rivo] maintenance failed:', err.message);
    });
  }, 6 * 60 * 60 * 1000);
  if (typeof maintenanceTimer.unref === 'function') maintenanceTimer.unref();

  /** Login-alert email (English, same visual style as the reset email). */
  async function sendLoginAlertEmail(user, deviceLabel, ip) {
    const time = new Date().toUTCString();
    const subject = 'New sign-in to your Rivo account';
    const text = [
      'New sign-in to your Rivo account',
      '',
      `Hi ${user.name},`,
      'Your Rivo account was just signed in to from a device we have not seen before.',
      '',
      `Device: ${deviceLabel}`,
      `Time: ${time}`,
      `IP address: ${ip || 'unknown'}`,
      '',
      'If this was you, no action is needed.',
      'If this was not you, change your password in the Rivo app right away '
        + 'and review your active sessions in Settings.',
      '',
      'You received this email because login alerts are on for your Rivo account.',
      '',
      '--',
      'Rivo',
      SITE_URL,
      `Privacy: ${SITE_URL}/privacy`,
    ].join('\n');
    const row = (label, value) => '<tr>'
      + `<td style="padding:8px 0;color:#a9c8b4;font-size:15px;">${escapeHtml(label)}</td>`
      + `<td style="padding:8px 0;color:#f2fff6;font-size:15px;font-weight:800;text-align:right;">${escapeHtml(value)}</td></tr>`;
    const html = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">'
      + '<meta name="viewport" content="width=device-width,initial-scale=1">'
      + `<title>${escapeHtml(subject)}</title></head>`
      + '<body style="margin:0;padding:0;background:#04120a;">'
      + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#04120a;padding:32px 16px;">'
      + '<tr><td align="center">'
      + '<table role="presentation" width="560" cellpadding="0" cellspacing="0" '
      + 'style="max-width:560px;width:100%;background:#0a2415;border:1px solid rgba(255,255,255,0.14);border-radius:24px;'
      + 'font-family:system-ui,-apple-system,\'Segoe UI\',Roboto,Arial,sans-serif;color:#f2fff6;">'
      + '<tr><td align="center" style="padding:36px 36px 0;">'
      + `<img src="${SITE_URL}/logo.png?v=4" alt="Rivo ghost logo" width="96" height="96" `
      + 'style="width:96px;height:96px;border-radius:24px;display:block;">'
      + '<div style="font-size:30px;font-weight:900;letter-spacing:-0.5px;margin-top:14px;">Rivo</div>'
      + '</td></tr>'
      + '<tr><td style="padding:22px 36px 0;text-align:center;">'
      + '<h1 style="font-size:26px;font-weight:900;margin:0 0 10px;">New sign-in to your account</h1>'
      + `<p style="font-size:17px;line-height:1.55;color:#a9c8b4;margin:0;">Hi ${escapeHtml(user.name)}, `
      + 'your Rivo account was just signed in to from a device we have not seen before.</p>'
      + '</td></tr>'
      + '<tr><td style="padding:24px 36px 0;">'
      + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" '
      + 'style="background:#04120a;border:1px solid rgba(74,222,128,0.35);border-radius:18px;padding:10px 20px;">'
      + row('Device', deviceLabel)
      + row('Time', time)
      + row('IP address', ip || 'unknown')
      + '</table></td></tr>'
      + '<tr><td style="padding:24px 36px 0;">'
      + '<div style="background:rgba(255,255,255,0.06);border-radius:14px;padding:16px 18px;">'
      + '<p style="font-size:15px;line-height:1.55;color:#a9c8b4;margin:0;">'
      + 'If this was you, no action is needed. <strong style="color:#f2fff6;">If this was not you,</strong> '
      + 'change your password in the Rivo app right away and review your active sessions in Settings.</p></div>'
      + '</td></tr>'
      + '<tr><td align="center" style="padding:28px 36px 34px;">'
      + `<a href="${SITE_URL}" style="color:#4ade80;font-size:15px;font-weight:800;text-decoration:none;">${SITE_URL}</a>`
      + `<div style="font-size:13px;margin-top:8px;"><a href="${SITE_URL}/privacy" style="color:#7fa38d;">Privacy</a></div>`
      + '<div style="font-size:13px;color:#7fa38d;margin-top:10px;">'
      + 'You can turn off login alerts in Rivo Settings.</div>'
      + '</td></tr>'
      + '</table></td></tr></table></body></html>';
    await mailer({ to: user.email, subject, text, html, toName: user.name, tag: 'login-alert' });
  }

  /**
   * Create a login session for a successful register/login and return
   * a JWT bound to it. With alertEligible, a device+IP combo never
   * seen for this user (and not their very first session) triggers a
   * login-alert email when the user has alerts on.
   */
  async function issueSession(req, user, { alertEligible = false } = {}) {
    const deviceLabel = parseDeviceLabel(req);
    const ip = req.ip || null;
    let shouldAlert = false;
    if (alertEligible && user.login_alerts !== false) {
      const prior = await query(
        'SELECT COUNT(*) AS c FROM sessions WHERE user_id = $1',
        [user.id]
      );
      if (Number(prior.rows[0].c) > 0) {
        const seen = await query(
          `SELECT id FROM sessions
           WHERE user_id = $1 AND device_label = $2
             AND COALESCE(ip, '') = COALESCE($3, '')`,
          [user.id, deviceLabel, ip]
        );
        shouldAlert = seen.rows.length === 0;
      }
    }
    recordDevice(req, user.id);
    const sessionId = crypto.randomUUID();
    await query(
      'INSERT INTO sessions (id, user_id, device_label, ip) VALUES ($1, $2, $3, $4)',
      [sessionId, user.id, deviceLabel, ip]
    );
    if (shouldAlert) {
      // Fire-and-forget: a slow mail provider must not delay login.
      sendLoginAlertEmail(user, deviceLabel, ip).catch((err) => {
        console.error('[rivo] login alert email failed:', err.message);
      });
    }
    return { token: signToken(user, sessionId), sessionId };
  }

  /**
   * One Brevo code-email builder for signup verification, password
   * reset and two-step sign-in, so all three share the same sender,
   * deliverability headers and failure handling. English only, same
   * branded style as the login-alert email.
   */
  async function sendAccountCodeEmail(user, code, kind) {
    const copy = {
      signup: {
        subject: 'Your Rivo verification code',
        heading: 'Confirm your email',
        codeLabel: 'verification code',
        action: 'confirm your email and finish creating your account',
        security: 'If you did not create a Rivo account, ignore this email — '
          + 'the account will not be activated without this code.',
        reason: 'an account was created with this email address',
        tag: 'signup-verification',
      },
      reset: {
        subject: 'Your Rivo password reset code',
        heading: 'Reset your password',
        codeLabel: 'password reset code',
        action: 'set a new password',
        security: 'Rivo will never ask for it. If you did not request a password reset, '
          + 'ignore this email — your password stays unchanged.',
        reason: 'a password reset was requested for your Rivo account',
        tag: 'password-reset',
      },
      login: {
        subject: 'Your Rivo sign-in code',
        heading: 'Confirm it is you',
        codeLabel: 'sign-in code',
        action: 'finish signing in',
        security: 'If you did not try to sign in, change your password in the Rivo app right away.',
        reason: 'a sign-in code was requested for your Rivo account',
        tag: 'sign-in-code',
      },
    }[kind] || {};
    const subject = copy.subject;
    const text = [
      copy.heading,
      '',
      `Hi ${user.name},`,
      `Your Rivo ${copy.codeLabel} is: ${code}`,
      '',
      `Enter this code in the Rivo app to ${copy.action}.`,
      `Copy the code: ${SITE_URL}/copy-code#${code}`,
      'It is valid for 10 minutes and can be used only once.',
      '',
      'Security note: never share this code with anyone. Rivo will never ask for it.',
      copy.security,
      '',
      `You received this email because ${copy.reason}.`,
      '',
      '--',
      'Rivo',
      SITE_URL,
      `Privacy: ${SITE_URL}/privacy`,
    ].join('\n');
    const html = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">'
      + '<meta name="viewport" content="width=device-width,initial-scale=1">'
      + `<title>${escapeHtml(subject)}</title></head>`
      + '<body style="margin:0;padding:0;background:#04120a;">'
      + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#04120a;padding:32px 16px;">'
      + '<tr><td align="center">'
      + '<table role="presentation" width="560" cellpadding="0" cellspacing="0" '
      + 'style="max-width:560px;width:100%;background:#0a2415;border:1px solid rgba(255,255,255,0.14);border-radius:24px;'
      + 'font-family:system-ui,-apple-system,\'Segoe UI\',Roboto,Arial,sans-serif;color:#f2fff6;">'
      + '<tr><td align="center" style="padding:36px 36px 0;">'
      + `<img src="${SITE_URL}/logo.png?v=4" alt="Rivo ghost logo" width="96" height="96" `
      + 'style="width:96px;height:96px;border-radius:24px;display:block;">'
      + '<div style="font-size:30px;font-weight:900;letter-spacing:-0.5px;margin-top:14px;">Rivo</div>'
      + '</td></tr>'
      + '<tr><td style="padding:22px 36px 0;text-align:center;">'
      + `<h1 style="font-size:26px;font-weight:900;margin:0 0 10px;">${escapeHtml(copy.heading)}</h1>`
      + '<p style="font-size:17px;line-height:1.55;color:#a9c8b4;margin:0;">'
      + `Hi ${escapeHtml(user.name)}, enter this code in the Rivo app to ${escapeHtml(copy.action)}.</p>`
      + '</td></tr>'
      + '<tr><td align="center" style="padding:26px 36px 0;">'
      + '<div style="background:#04120a;border:1px solid rgba(74,222,128,0.45);border-radius:18px;padding:22px 12px;">'
      + `<span style="font-size:42px;font-weight:900;letter-spacing:10px;color:#4ade80;-webkit-user-select:all;user-select:all;">${escapeHtml(code)}</span>`
      + '</div>'
      // Email clients strip JavaScript, so a real clipboard copy inside
      // Gmail is impossible. The button opens our copy page with the
      // code in the URL fragment (#...), which is never sent to the
      // server; that page copies it with one tap.
      + '<div style="margin-top:16px;">'
      + `<a href="${SITE_URL}/copy-code#${escapeHtml(code)}" `
      + 'style="display:inline-block;background:#22c55e;color:#04120a;font-size:17px;font-weight:900;'
      + 'text-decoration:none;padding:14px 34px;border-radius:999px;">Copy code</a>'
      + '</div>'
      + '<p style="font-size:16px;color:#a9c8b4;margin:16px 0 0;">'
      + 'This code is valid for <strong style="color:#f2fff6;">10 minutes</strong> and can be used only once.</p>'
      + '</td></tr>'
      + '<tr><td style="padding:24px 36px 0;">'
      + '<div style="background:rgba(255,255,255,0.06);border-radius:14px;padding:16px 18px;">'
      + '<p style="font-size:15px;line-height:1.55;color:#a9c8b4;margin:0;">'
      + '<strong style="color:#f2fff6;">Security note:</strong> never share this code with anyone. '
      + `${escapeHtml(copy.security)}</p></div>`
      + '</td></tr>'
      + '<tr><td align="center" style="padding:28px 36px 34px;">'
      + `<a href="${SITE_URL}" style="color:#4ade80;font-size:15px;font-weight:800;text-decoration:none;">${SITE_URL}</a>`
      + `<div style="font-size:13px;margin-top:8px;"><a href="${SITE_URL}/privacy" style="color:#7fa38d;">Privacy</a></div>`
      + '<div style="font-size:13px;color:#7fa38d;margin-top:10px;">'
      + `You received this email because ${escapeHtml(copy.reason)}.</div>`
      + '</td></tr>'
      + '</table></td></tr></table></body></html>';
    return mailer({
      to: user.email, subject, text, html, code, toName: user.name, tag: copy.tag,
    });
  }

  async function sendLoginCodeEmail(user, code) {
    return sendAccountCodeEmail(user, code, 'login');
  }

  // Runs after auth on every /api/admin/* endpoint.
  function requireAdmin(req, res, next) {
    if (!req.user || !isAdminUser(req.user)) {
      return fail(res, 403, 'NOT_ADMIN', 'Admin access required');
    }
    return next();
  }

  /** Revoke all of a user's tokens; returns the updated row. */
  async function bumpTokenVersion(userId) {
    const { rows } = await query(
      `UPDATE users SET token_version = COALESCE(token_version, 0) + 1
       WHERE id = $1 RETURNING *`,
      [userId]
    );
    return rows[0] || null;
  }

  /** Drop a user's live sockets (ban / delete / password reset). */
  function disconnectUser(userId) {
    try {
      io.in(`user:${userId}`).disconnectSockets(true);
    } catch {
      // Best effort only; token checks still block reconnects.
    }
  }

  async function getUserById(id) {
    const { rows } = await query('SELECT * FROM users WHERE id = $1', [id]);
    return rows[0] || null;
  }


  // ---------- 0.01.161 FCM push (data messages, high priority) ----------
  // Configured only when FIREBASE_SERVICE_ACCOUNT_JSON is set in the
  // server environment. Without it every send is a no-op and the
  // long-poll fallback keeps working; status endpoints say so honestly.
  let fcmAccessToken = null; let fcmAccessTokenExp = 0;
  function fcmServiceAccount() {
    try {
      const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && parsed.client_email && parsed.private_key && parsed.project_id
        ? parsed : null;
    } catch { return null; }
  }
  function fcmConfigured() { return Boolean(fcmServiceAccount()); }
  function fcmPayload(token, data, collapseKey) {
    return { message: { token, data,
      android: { priority: 'HIGH', collapse_key: collapseKey || undefined,
        ttl: '45s' } } };
  }
  async function fcmOAuthToken(sa) {
    if (fcmAccessToken && Date.now() < fcmAccessTokenExp - 60000) return fcmAccessToken;
    const now = Math.floor(Date.now() / 1000);
    const enc = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
    const unsigned = enc({ alg: 'RS256', typ: 'JWT' }) + '.' + enc({
      iss: sa.client_email, sub: sa.client_email,
      aud: 'https://oauth2.googleapis.com/token',
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      iat: now, exp: now + 3600 });
    const signature = crypto.createSign('RSA-SHA256').update(unsigned)
      .sign(sa.private_key).toString('base64url');
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: unsigned + '.' + signature }) });
    if (!res.ok) throw new Error('FCM OAuth failed ' + res.status);
    const body = await res.json();
    fcmAccessToken = body.access_token;
    fcmAccessTokenExp = Date.now() + (body.expires_in || 3600) * 1000;
    return fcmAccessToken;
  }
  async function sendFcmToUser(userId, data, dedupeKey) {
    const sa = fcmServiceAccount();
    if (!sa) return { sent: 0, configured: false };
    try {
      if (dedupeKey) {
        const claim = await query(
          'INSERT INTO fcm_sent (dedupe_key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING dedupe_key',
          [dedupeKey]);
        if (!claim.rows[0]) return { sent: 0, deduped: true, configured: true };
      }
      const { rows } = await query(
        'SELECT token FROM fcm_tokens WHERE user_id = $1', [userId]);
      if (!rows.length) return { sent: 0, configured: true };
      const access = await fcmOAuthToken(sa);
      let sent = 0;
      for (const row of rows) {
        const res = await fetch(
          `https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + access,
              'Content-Type': 'application/json' },
            body: JSON.stringify(fcmPayload(row.token, data, dedupeKey)) });
        if (res.ok) sent += 1;
        else if (res.status === 404 || res.status === 400) {
          await query('DELETE FROM fcm_tokens WHERE token = $1', [row.token]).catch(() => {});
        }
      }
      return { sent, configured: true };
    } catch { return { sent: 0, configured: true, error: true }; }
  }

  async function notify(userId, actorId, type, postId = null, messageId = null, groupId = null, extra = {}) {
    // Self-notifications are suppressed, except when explicitly allowed
    // (an admin approving their own subscription still gets told).
    if (Number(userId) === Number(actorId) && !extra.allowSelf) return null;
    const recipientRow = await getUserById(userId);
    if (recipientRow && recipientRow.is_ai) return null; // AI members need no notifications
    // 0.01.156: recipient notification settings are enforced here so
    // every notification type obeys them, whoever created it.
    let notifSettings = null;
    try { notifSettings = await getUserSettings(userId); } catch { notifSettings = null; }
    if (notifSettings) {
      const cat = { like: 'notifLikes', reaction: 'notifLikes', comment: 'notifComments',
        comment_like: 'notifComments', follow: 'notifFollows', follow_request: 'notifFollows',
        follow_accepted: 'notifFollows', message: 'notifMessages', group_message: 'notifGroups',
        group_mention: 'notifGroups', mention: 'notifTags', tag_review: 'notifTags',
        story_like: 'notifStories', story_reply: 'notifStories', live: 'notifLive',
        repost: 'notifLikes' }[type];
      if (notifSettings.notifAll === false) return null;
      if (cat && notifSettings[cat] === false) return null;
      if (notifSettings.quietMode) return null;
    }
    const { rows } = await query(
      `INSERT INTO notifications (user_id, actor_id, type, post_id, message_id, group_id, title, body, text, badge_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
      [userId, actorId, type, postId, messageId, groupId,
        extra.title || null, extra.body || null, extra.text || null, extra.badgeId || null]
    );
    const row = rows[0];
    const actor = await getUserById(actorId);
    const payload = {
      id: Number(row.id),
      type: row.type,
      title: row.title || null,
      body: row.body || null,
      text: row.text || null,
      postId: row.post_id ? Number(row.post_id) : null,
      messageId: row.message_id ? Number(row.message_id) : null,
      groupId: row.group_id ? Number(row.group_id) : null,
      badgeId: row.badge_id || null,
      isRead: Boolean(row.is_read),
    deliveredAt: row.delivered_at || null,
    expiresAt: row.expires_at || null,
      createdAt: row.created_at,
      actor: publicUser(actor),
    };
    // Quiet hours: the notification is saved for later, but no live
    // ping (and therefore no sound/vibration) is sent right now.
    let quiet = false;
    if (notifSettings && notifSettings.quietHoursOn) {
      const now = new Date(); const cur = now.getHours() * 60 + now.getMinutes();
      const toMin = (t) => { const [h, m] = String(t).split(':').map(Number); return h * 60 + m; };
      const a = toMin(notifSettings.quietStart); const b = toMin(notifSettings.quietEnd);
      quiet = a <= b ? (cur >= a && cur < b) : (cur >= a || cur < b);
    }
    if (notifSettings && notifSettings.notifPreview === false) { payload.body = null; payload.text = null; }
    if (!quiet) io.to(`user:${userId}`).emit('notification:new', payload);
    if (!quiet && ['message', 'group_message', 'group_mention', 'message_request'].includes(type)) {
      const preview = notifSettings && notifSettings.notifPreview === false
        ? 'New message' : (extra.text || extra.body || 'New message');
      sendFcmToUser(userId, { rivoType: 'message', event: JSON.stringify({
        type, messageId: messageId ? Number(messageId) : Number(row.id),
        notificationId: Number(row.id), groupId: groupId ? Number(groupId) : 0,
        groupName: extra.groupName || '', preview: String(preview).slice(0, 300),
        mentionEveryone: Boolean(extra.mentionEveryone),
        sender: actor ? { id: Number(actor.id), name: actor.name,
          username: actor.username, avatarUrl: actor.avatar_url || null } : null }) },
        'msg:' + row.id).catch(() => {});
    }
    return payload;
  }

  /**
   * Notify every existing user @mentioned in text (type 'mention',
   * postId when the mention is on a post/comment). One notification
   * per user per call, never to the author. With dedupePost, a user
   * already mention-notified for this post by this actor is skipped
   * (caption edits do not re-notify).
   */
  async function notifyMentions(text, actorId, postId = null, {
    dedupePost = false, privacy = 'public', ownerId = null,
  } = {}) {
    const usernames = parseMentions(text);
    if (usernames.length === 0) return;
    const owner = ownerId === null ? actorId : ownerId;
    const placeholders = usernames.map((_, i) => `$${i + 1}`).join(', ');
    const { rows } = await query(
      `SELECT id FROM users WHERE username IN (${placeholders}) AND banned = false`,
      usernames
    );
    for (const row of rows) {
      const targetId = Number(row.id);
      if (targetId === Number(actorId)) continue;
      // 0.01.156: mention/tag permission + tag review of the target.
      const targetSettings = await getUserSettings(targetId).catch(() => null);
      if (targetSettings) {
        if (!(await audienceAllows(targetId, actorId, targetSettings.whoCanMention))) continue;
        if (!(await audienceAllows(targetId, actorId, targetSettings.whoCanTag))) continue;
        if (targetSettings.tagReview && postId) {
          await query(
            `INSERT INTO tag_reviews (post_id, tagged_user_id, tagger_id, status)
             VALUES ($1, $2, $3, 'pending')
             ON CONFLICT (post_id, tagged_user_id) DO NOTHING`,
            [postId, targetId, actorId]).catch(() => {});
          await notify(targetId, actorId, 'tag_review', postId);
          continue;
        }
      }
      // Never notify across a block in either direction.
      if (await isBlockedEither(actorId, targetId)) continue;
      // Only notify people who may actually view the content.
      if (privacy === 'private' && targetId !== Number(owner)) continue;
      if (privacy === 'close' && targetId !== Number(owner)) {
        const cf = await query('SELECT friend_id FROM close_friends WHERE user_id = $1 AND friend_id = $2', [owner, targetId]);
        if (cf.rows.length === 0) continue;
      }
      if (privacy === 'followers' && targetId !== Number(owner)) {
        const follows = await query(
          'SELECT follower_id FROM follows WHERE follower_id = $1 AND following_id = $2',
          [targetId, owner]
        );
        if (follows.rows.length === 0) continue;
      }
      if (dedupePost && postId) {
        const existing = await query(
          `SELECT id FROM notifications
           WHERE user_id = $1 AND actor_id = $2 AND type = 'mention' AND post_id = $3`,
          [row.id, actorId, postId]
        );
        if (existing.rows.length > 0) continue;
      }
      await notify(row.id, actorId, 'mention', postId);
    }
  }

  /** True when either user has blocked the other. */
  async function isBlockedEither(aId, bId) {
    const { rows } = await query(
      `SELECT blocker_id FROM blocks
       WHERE (blocker_id = $1 AND blocked_id = $2)
          OR (blocker_id = $2 AND blocked_id = $1)`,
      [aId, bId]
    );
    return rows.length > 0;
  }

  // ---------- Settings (admin-editable key/value) ----------
  async function getSettings() {
    const { rows } = await query('SELECT key, value FROM settings');
    const stored = {};
    for (const row of rows) stored[row.key] = row.value;
    const settings = { ...SETTINGS_DEFAULTS };
    if (stored.subscriptionPrice !== undefined) {
      const n = Number(stored.subscriptionPrice);
      if (Number.isFinite(n) && n > 0) settings.subscriptionPrice = n;
      // One-time BDT -> USD migration: the old default was 99 BDT.
      // Until an admin saves a USD price (which writes the marker),
      // a stored 99 means the old BDT price, so show $0.99 instead.
      if (n === 99 && stored.subscriptionPriceCurrency !== 'USD') {
        settings.subscriptionPrice = 0.99;
      }
    }
    for (const key of ['subscriptionPrice2Months', 'subscriptionPrice12Months']) {
      if (stored[key] !== undefined) {
        const n = Number(stored[key]);
        if (Number.isFinite(n) && n > 0) settings[key] = n;
      }
    }
    if (stored.latestVersionCode !== undefined) {
      const n = parseInt(stored.latestVersionCode, 10);
      if (Number.isInteger(n) && n >= 1) settings.latestVersionCode = n;
    }
    for (const key of ['binancePayId', 'usdtAddress', 'usdtNetwork', 'latestVersionName', 'apkUrl', 'releaseNotes']) {
      if (typeof stored[key] === 'string') settings[key] = stored[key];
    }
    if (stored.forceUpdate !== undefined) settings.forceUpdate = stored.forceUpdate === 'true';
    // Heal a stored direct GitHub-release apkUrl (asset name may not
    // match, e.g. rivo.apk vs rivo-0.0.143.apk -> 404 in the app):
    // route it through /api/update.apk, which resolves the real asset.
    if (/^https:\/\/github\.com\/oxybbz\/rivo-server\/releases\/download\//.test(settings.apkUrl || '')) {
      settings.apkUrl = SETTINGS_DEFAULTS.apkUrl;
    }
    if (stored.maintenanceMode !== undefined) settings.maintenanceMode = stored.maintenanceMode === 'true';
    if (typeof stored.maintenanceMessage === 'string' && stored.maintenanceMessage) {
      settings.maintenanceMessage = stored.maintenanceMessage;
    }
    return settings;
  }

  async function saveSettings(values) {
    for (const [key, value] of Object.entries(values)) {
      await query(
        `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2, now())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
        [key, String(value)]
      );
    }
    return getSettings();
  }


  // ---------- 0.01.156: complete per-user settings ----------
  // Allowlist schema: every key the app may store, with type/values/
  // default. Unknown keys or invalid values are rejected, never saved.
  const AUD = ['everyone', 'followers', 'friends', 'nobody'];
  const POST_AUD = ['public', 'followers', 'close', 'private'];
  const USER_SETTINGS_SCHEMA = {
    // account / profile
    country: { t: 'str', d: '', max: 60 }, language: { t: 'enum', v: ['en', 'bn'], d: 'en' },
    memorialContact: { t: 'str', d: '', max: 60 }, memorialAction: { t: 'enum', v: ['none', 'memorialize', 'delete'], d: 'none' },
    profileMusic: { t: 'bool', d: true }, featuredPhotos: { t: 'bool', d: true },
    searchEngineVisible: { t: 'bool', d: true }, profilePreview: { t: 'bool', d: true },
    // privacy audiences (enforced server-side)
    whoCanSeePosts: { t: 'enum', v: POST_AUD, d: 'public' },
    defaultPostAudience: { t: 'enum', v: POST_AUD, d: 'public' },
    storyAudience: { t: 'enum', v: POST_AUD, d: 'public' },
    reelAudience: { t: 'enum', v: POST_AUD, d: 'public' },
    friendsListVisibility: { t: 'enum', v: AUD, d: 'everyone' },
    followersVisibility: { t: 'enum', v: AUD, d: 'everyone' },
    followingVisibility: { t: 'enum', v: AUD, d: 'everyone' },
    whoCanSeePhone: { t: 'enum', v: AUD, d: 'nobody' },
    whoCanSeeEmail: { t: 'enum', v: AUD, d: 'nobody' },
    whoCanLookUp: { t: 'enum', v: AUD, d: 'everyone' },
    whoCanSendFriendRequests: { t: 'enum', v: AUD, d: 'everyone' },
    whoCanFollow: { t: 'enum', v: AUD, d: 'everyone' },
    whoCanTag: { t: 'enum', v: AUD, d: 'everyone' },
    whoCanMention: { t: 'enum', v: AUD, d: 'everyone' },
    whoCanComment: { t: 'enum', v: AUD, d: 'everyone' },
    whoCanShare: { t: 'enum', v: AUD, d: 'everyone' },
    whoCanMessage: { t: 'enum', v: AUD, d: 'everyone' },
    profileLock: { t: 'bool', d: false }, hideLastSeen: { t: 'bool', d: false },
    hideOnline: { t: 'bool', d: false }, readReceipts: { t: 'bool', d: true },
    typingIndicator: { t: 'bool', d: true }, tagReview: { t: 'bool', d: false },
    tagSuggestions: { t: 'bool', d: true }, taggedPostsVisibility: { t: 'enum', v: AUD, d: 'everyone' },
    likeVisibility: { t: 'bool', d: true }, hideLikeCounts: { t: 'bool', d: false },
    // posts / story / reels / video
    postScheduling: { t: 'bool', d: true }, commentControl: { t: 'bool', d: true },
    shareControl: { t: 'bool', d: true }, storyReplies: { t: 'bool', d: true },
    storyReactions: { t: 'bool', d: true }, storyArchive: { t: 'bool', d: true },
    hideStoryFrom: { t: 'ids', d: [] }, reelsAutoplay: { t: 'bool', d: true },
    reelsQuality: { t: 'enum', v: ['auto', 'hd', 'data'], d: 'auto' },
    reelsDownload: { t: 'bool', d: false }, reelsRemix: { t: 'bool', d: true },
    reelsCaptions: { t: 'bool', d: false }, reelsSpeed: { t: 'enum', v: ['0.5', '1', '1.5', '2'], d: '1' },
    videoAutoplay: { t: 'enum', v: ['always', 'wifi', 'data', 'never'], d: 'wifi' },
    videoQuality: { t: 'enum', v: ['auto', 'hd', 'data'], d: 'auto' },
    videoMuteDefault: { t: 'bool', d: true }, videoCaptions: { t: 'bool', d: false },
    subtitleLanguage: { t: 'enum', v: ['en', 'bn'], d: 'en' },
    videoSpeed: { t: 'enum', v: ['0.5', '1', '1.5', '2'], d: '1' },
    pictureInPicture: { t: 'bool', d: true }, uploadQuality: { t: 'enum', v: ['auto', 'hd', 'data'], d: 'auto' },
    // feed preferences
    feedOrder: { t: 'enum', v: ['recent', 'favorites'], d: 'recent' },
    suggestedPosts: { t: 'bool', d: true }, feedFavorites: { t: 'ids', d: [] },
    feedHiddenUsers: { t: 'ids', d: [] }, feedSnoozed: { t: 'snooze', d: {} },
    notInterestedPosts: { t: 'ids', d: [] }, showMoreUsers: { t: 'ids', d: [] },
    showLessUsers: { t: 'ids', d: [] },
    // notifications
    notifAll: { t: 'bool', d: true }, notifLikes: { t: 'bool', d: true },
    notifComments: { t: 'bool', d: true }, notifFollows: { t: 'bool', d: true },
    notifMessages: { t: 'bool', d: true }, notifGroups: { t: 'bool', d: true },
    notifTags: { t: 'bool', d: true }, notifStories: { t: 'bool', d: true },
    notifReels: { t: 'bool', d: true }, notifLive: { t: 'bool', d: true },
    notifEmail: { t: 'bool', d: true }, notifSound: { t: 'bool', d: true },
    notifVibration: { t: 'bool', d: true }, notifPreview: { t: 'bool', d: true },
    notifSoundName: { t: 'enum', v: ['default', 'pop', 'chime', 'silent'], d: 'default' },
    quietHoursOn: { t: 'bool', d: false }, quietStart: { t: 'time', d: '23:00' },
    quietEnd: { t: 'time', d: '07:00' },
    // messaging / chat customization
    messageRequests: { t: 'bool', d: true }, disappearingDefault: { t: 'enum', v: ['0', '1', '24', '168'], d: '0' },
    chatTheme: { t: 'str', d: '', max: 40 }, chatWallpaper: { t: 'str', d: '', max: 300 },
    messageBoxStyle: { t: 'str', d: '', max: 40 }, chatBgVideo: { t: 'str', d: '', max: 500 },
    stickerPack: { t: 'str', d: '', max: 40 }, emojiPack: { t: 'str', d: '', max: 40 },
    bubbleStyle: { t: 'enum', v: ['round', 'square', 'pill'], d: 'round' },
    messageColor: { t: 'str', d: '', max: 20 }, chatTextSize: { t: 'enum', v: ['small', 'normal', 'large'], d: 'normal' },
    screenshotProtection: { t: 'bool', d: false },
    // location / language / accessibility
    locationServices: { t: 'bool', d: false }, locationHistory: { t: 'bool', d: false },
    locationSharing: { t: 'bool', d: false }, preciseLocation: { t: 'bool', d: false },
    locationRecommendations: { t: 'bool', d: false },
    translationLanguage: { t: 'enum', v: ['en', 'bn'], d: 'bn' },
    autoTranslation: { t: 'bool', d: false }, fontSize: { t: 'enum', v: ['small', 'normal', 'large', 'xl'], d: 'normal' },
    highContrast: { t: 'bool', d: false }, reduceAnimations: { t: 'bool', d: false },
    animations: { t: 'bool', d: true }, altText: { t: 'bool', d: true },
    // media & storage / app
    photoUploadQuality: { t: 'enum', v: ['auto', 'hd', 'data'], d: 'auto' },
    dataSaver: { t: 'bool', d: false }, mediaAutoDownload: { t: 'enum', v: ['always', 'wifi', 'never'], d: 'wifi' },
    savePhotosToDevice: { t: 'bool', d: false }, saveVideosToDevice: { t: 'bool', d: false },
    themeMode: { t: 'enum', v: ['dark', 'light', 'system', 'custom'], d: 'dark' },
    themeName: { t: 'str', d: 'dark', max: 40 }, customTheme: { t: 'obj', d: null },
    autoUpdate: { t: 'bool', d: true }, backgroundActivity: { t: 'bool', d: true },
    // wellbeing
    dailyLimitMinutes: { t: 'num', d: 0, min: 0, max: 1440 },
    timeReminder: { t: 'bool', d: false }, quietMode: { t: 'bool', d: false },
    sleepMode: { t: 'bool', d: false },
    // ads / professional
    adPersonalization: { t: 'bool', d: true }, hideAdvertisers: { t: 'ids', d: [] },
    professionalMode: { t: 'bool', d: false }, brandedContent: { t: 'bool', d: false },
    // groups / pages (Rivo groups; no separate Pages)
    groupNotifications: { t: 'bool', d: true }, groupInvitations: { t: 'bool', d: true },
    badgeShow: { t: 'bool', d: true }, badgeShowInChat: { t: 'bool', d: true },
    badgeVisibility: { t: 'enum', v: AUD, d: 'everyone' },
    badgeOrder: { t: 'str', d: 'rarity', max: 20 },
    badgeNotifications: { t: 'bool', d: true },
    badgeHouse: { t: 'str', d: '', max: 30 },
    decoAnim: { t: 'bool', d: true }, decoSpeed: { t: 'enum', v: ['slow','normal','fast'], d: 'normal' },
    decoSize: { t: 'enum', v: ['small','normal','large'], d: 'normal' },
    decoPosition: { t: 'enum', v: ['around','top','bottom'], d: 'around' },
    decoVisibility: { t: 'bool', d: true }, decoRecent: { t: 'str', d: '[]', max: 500 },
  };
  function defaultUserSettings() {
    const out = {};
    for (const [k, spec] of Object.entries(USER_SETTINGS_SCHEMA)) {
      out[k] = Array.isArray(spec.d) ? [] : (spec.d && typeof spec.d === 'object' ? {} : spec.d);
    }
    return out;
  }
  function validateUserSettings(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'settings must be an object' };
    const out = {};
    for (const [k, v] of Object.entries(input)) {
      const spec = USER_SETTINGS_SCHEMA[k];
      if (!spec) return { error: `unknown setting: ${k}` };
      if (spec.t === 'bool') { if (typeof v !== 'boolean') return { error: `${k} must be true or false` }; out[k] = v; }
      else if (spec.t === 'enum') { if (!spec.v.includes(v)) return { error: `${k} must be one of: ${spec.v.join(', ')}` }; out[k] = v; }
      else if (spec.t === 'str') { if (typeof v !== 'string' || v.length > (spec.max || 100)) return { error: `${k} is not valid` }; out[k] = v; }
      else if (spec.t === 'num') { const n = Number(v); if (!Number.isFinite(n) || n < spec.min || n > spec.max) return { error: `${k} is out of range` }; out[k] = n; }
      else if (spec.t === 'time') { if (!/^\d{2}:\d{2}$/.test(String(v))) return { error: `${k} must be HH:MM` }; out[k] = v; }
      else if (spec.t === 'ids') {
        if (!Array.isArray(v) || v.length > 300 || v.some((x) => !Number.isInteger(Number(x)) || Number(x) <= 0)) return { error: `${k} must be a list of ids` };
        out[k] = [...new Set(v.map(Number))];
      } else if (spec.t === 'snooze') {
        if (!v || typeof v !== 'object' || Array.isArray(v)) return { error: `${k} is not valid` };
        const clean = {};
        for (const [uid, until] of Object.entries(v).slice(0, 300)) {
          if (/^\d+$/.test(uid) && Number.isFinite(Number(until))) clean[uid] = Number(until);
        }
        out[k] = clean;
      } else if (spec.t === 'obj') {
        if (v !== null && (typeof v !== 'object' || Array.isArray(v) || JSON.stringify(v).length > 400000)) return { error: `${k} is not valid` };
        out[k] = v;
      }
    }
    return { value: out };
  }
  async function getUserSettings(userId) {
    const { rows } = await query('SELECT settings FROM user_settings WHERE user_id = $1', [userId]);
    let stored = rows[0] ? rows[0].settings : {};
    if (typeof stored === 'string') { try { stored = JSON.parse(stored); } catch { stored = {}; } }
    const checked = validateUserSettings(stored || {});
    return { ...defaultUserSettings(), ...(checked.value || {}) };
  }
  async function saveUserSettings(userId, patch) {
    const current = await getUserSettings(userId);
    const next = { ...current, ...patch };
    await query(
      `INSERT INTO user_settings (user_id, settings, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (user_id) DO UPDATE SET settings = EXCLUDED.settings, updated_at = now()`,
      [userId, JSON.stringify(next)]
    );
    // Mirror the switches that already have user columns so every
    // existing screen keeps agreeing with the new settings hub.
    await query(
      `UPDATE users SET hide_last_seen = $1, read_receipts = $2,
         is_private = CASE WHEN $3 THEN true ELSE is_private END,
         hide_like_counts = $4 WHERE id = $5`,
      [Boolean(next.hideLastSeen), next.readReceipts !== false,
       Boolean(next.profileLock), Boolean(next.hideLikeCounts), userId]
    ).catch(() => {});
    return next;
  }
  /** Audience check: may actorId do the thing owner's setting controls? */
  async function audienceAllows(ownerId, actorId, audience) {
    if (Number(ownerId) === Number(actorId)) return true;
    if (!audience || audience === 'everyone' || audience === 'public') return true;
    if (audience === 'nobody' || audience === 'private') return false;
    if (audience === 'followers') {
      const { rows } = await query(
        'SELECT follower_id FROM follows WHERE follower_id = $1 AND following_id = $2',
        [actorId, ownerId]);
      return rows.length > 0;
    }
    if (audience === 'friends' || audience === 'close') {
      const a = await query('SELECT follower_id FROM follows WHERE follower_id = $1 AND following_id = $2', [actorId, ownerId]);
      const b = await query('SELECT follower_id FROM follows WHERE follower_id = $1 AND following_id = $2', [ownerId, actorId]);
      if (a.rows.length > 0 && b.rows.length > 0) return true;
      if (audience === 'close') {
        const cf = await query('SELECT friend_id FROM close_friends WHERE user_id = $1 AND friend_id = $2', [ownerId, actorId]);
        return cf.rows.length > 0;
      }
      return false;
    }
    return true;
  }
  async function settingAllows(ownerId, actorId, key) {
    const s = await getUserSettings(ownerId);
    return audienceAllows(ownerId, actorId, s[key]);
  }

  /**
   * Resolve an optional musicId for post/story creation. A track may
   * be attached when it is a library track (owner_id NULL) or the
   * requester's own upload. Returns { musicId } or { status, code, message }.
   */
  async function resolveMusicId(value, requesterId) {
    if (value === undefined || value === null) return { musicId: null };
    const musicId = parseId(value);
    if (!musicId) return { status: 400, code: 'VALIDATION', message: 'musicId is not valid' };
    const { rows } = await query('SELECT id, owner_id FROM music_tracks WHERE id = $1', [musicId]);
    if (!rows[0]) return { status: 400, code: 'VALIDATION', message: 'musicId does not exist' };
    if (rows[0].owner_id !== null && Number(rows[0].owner_id) !== Number(requesterId)) {
      return { status: 403, code: 'FORBIDDEN', message: 'That music track belongs to another user' };
    }
    return { musicId };
  }

  /**
   * Delete a post row and its uploaded video when no other post uses
   * it. Likes/comments/notifications/saves cascade with the post.
   * Returns false when the post does not exist.
   */
  async function deletePostAndMedia(postId) {
    const { rows } = await query('SELECT id, media_id FROM posts WHERE id = $1', [postId]);
    if (!rows[0]) return false;
    const mediaId = rows[0].media_id ? Number(rows[0].media_id) : null;
    await query('DELETE FROM posts WHERE id = $1', [postId]);
    if (mediaId) {
      const refs = await query('SELECT COUNT(*) AS c FROM posts WHERE media_id = $1', [mediaId]);
      if (Number(refs.rows[0].c) === 0) await deleteStoredRows('media', 'id = $1', [mediaId]);
    }
    return true;
  }

  
  // 0.01.167: chat attachment may be a small base64 data URL or an
  // uploaded /api/media/<id>?t=<token> path (gallery videos).
  function validateAttachment(body) {
    const attachmentUrl = typeof body.attachmentUrl === 'string' ? body.attachmentUrl : null;
    if (!attachmentUrl) return { attachmentUrl: null, attachmentName: null, attachmentType: null };
    const isData = /^data:[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/.test(attachmentUrl);
    const isMedia = /^\/api\/media\/\d+\?t=[A-Za-z0-9]+$/.test(attachmentUrl);
    if (!isData && !isMedia) return { error: 'attachmentUrl is not valid', status: 400, code: 'VALIDATION' };
    if (isData && attachmentUrl.length > 900000) {
      return { error: 'File is too large (max about 650 KB)', status: 413, code: 'TOO_LARGE' };
    }
    return {
      attachmentUrl,
      attachmentName: String(body.attachmentName || 'file').slice(0, 120),
      attachmentType: String(body.attachmentType || '').slice(0, 80),
    };
  }

function messagePreview(text, extra = {}) {
    const clean = typeof text === 'string' ? text.trim().replace(/\s+/g, ' ') : '';
    if (clean) return clean.slice(0, 240);
    if (extra.audioUrl) return 'Voice message';
    if (extra.attachmentUrl) {
      return extra.attachmentType && String(extra.attachmentType).startsWith('image/')
        ? 'Photo' : (extra.attachmentName ? `File: ${extra.attachmentName}` : 'File');
    }
    return 'New message';
  }

  async function sendMessage(senderId, recipientId, text, extra = {}) {
    const { rows } = await query(
      `INSERT INTO messages (sender_id, recipient_id, text, reply_to_id, audio_url, audio_duration, attachment_url, attachment_name, attachment_type)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
      [senderId, recipientId, text, extra.replyToId || null, extra.audioUrl || null, extra.audioDuration || null, extra.attachmentUrl || null, extra.attachmentName || null, extra.attachmentType || null]
    );
    const message = publicMessage(rows[0]);
    message.isRequest = Boolean(extra.isRequest);
    const sender = await getUserById(senderId);
    message.sender = publicUser(sender);
    io.to(`user:${recipientId}`).emit('message:new', message);
    io.to(`user:${senderId}`).emit('message:new', message);
    const preview = messagePreview(text, extra);
    const note = await notify(recipientId, senderId,
      extra.isRequest ? 'message_request' : 'message', null, message.id, null,
      { text: preview });
    // Wake the recipient's native background poll so Android can post
    // a notification-bar message even when the app UI is closed.
    wakeMessageWaiters(recipientId);
    return message;
  }


  // ---------- AI members ----------
  function aiConfigured() {
    return Boolean(options.aiResponder || geminiApiKey());
  }
  async function isMutedBy(userId, targetId) {
    const { rows } = await query(
      'SELECT user_id FROM mutes WHERE user_id = $1 AND muted_id = $2', [userId, targetId]);
    return rows.length > 0;
  }
  async function seedAiMembers() {
    for (const m of AI_MEMBERS) {
      try {
        const bio = `AI member · ${m.role}. আমি মানুষ না, Rivo-র AI member। বাংলায় কথা বলি, message করলেই উত্তর দেব।`;
        let { rows } = await query('SELECT * FROM users WHERE ai_key = $1', [m.key]);
        if (rows[0]) {
          ({ rows } = await query(
            `UPDATE users SET name = $1, bio = $2, avatar_url = $3,
               is_ai = true, is_private = false, banned = false
             WHERE ai_key = $4 RETURNING *`,
            [m.name, bio, `/ai-avatars/${m.key}.jpg`, m.key]
          ));
        } else {
          ({ rows } = await query(
            `INSERT INTO users (name, username, email, password_hash, bio, avatar_url, email_verified, is_ai, ai_key, is_private)
             VALUES ($1, $2, $3, NULL, $4, $5, true, true, $6, false) RETURNING *`,
            [m.name, m.username, `ai+${m.key}@rivo.invalid`, bio, `/ai-avatars/${m.key}.jpg`, m.key]
          ));
        }
        const ai = rows[0];
        if (!ai) continue;
        const existing = await query('SELECT id FROM posts WHERE user_id = $1 LIMIT 1', [ai.id]);
        if (!existing.rows[0]) {
          await query(
            `INSERT INTO posts (user_id, caption, media_type, privacy)
             VALUES ($1, $2, 'image', 'public')`,
            [ai.id, `হ্যালো! আমি ${m.name} — Rivo-র AI member (${m.role})। আমি মানুষ না। আমাকে follow করে message করো, বাংলাতেই উত্তর দেব।`]
          );
        }
      } catch (err) {
        console.warn(`[rivo] AI member seed skipped (${m.key}):`, err.message);
      }
    }
  }
  const aiCooldown = new Map();
  function aiRateOk(userId, aiId, kind = 'dm') {
    const key = `${kind}:${userId}:${aiId}`;
    const now = Date.now();
    if (now - (aiCooldown.get(key) || 0) < 1500) return false;
    aiCooldown.set(key, now);
    return true;
  }
  async function aiGenerate(member, history, latest, opts = {}) {
    if (options.aiResponder) {
      const out = await options.aiResponder({ member, history, latest });
      return String(out || '').trim().slice(0, opts.maxChars || 1900);
    }
    const key = geminiApiKey();
    if (!key) {
      return `আমি ${member.name}, Rivo-র AI member। এখন আমার Gemini brain server-এ বসানো নেই, তাই ঠিকমতো উত্তর দিতে পারছি না। বসানো হলেই বাংলায় কথা বলব।`;
    }
    const system = [
      `You are ${member.name}, a clearly-labelled AI member of the Rivo social app. Role: ${member.role}. Personality: ${member.persona}.`,
      'You are NOT a human. Never claim to be human, never claim real feelings or a real life.',
      'DEFAULT LANGUAGE IS BANGLA: reply in Bengali script. Roman Bengali or short/unclear messages also get Bengali script replies. Reply in English only when the user clearly writes full English sentences or asks for English.',
      'Use neutral greetings only (hello / হ্যালো). NEVER use any religious greeting, even if the user greets you that way — reply with a neutral greeting instead. Keep replies short and helpful (1-4 sentences unless asked for more).',
      'Inside Rivo DM you CAN do work: generate images, files, website HTML/ZIP, plans, web research with sources, translate, summarize, YouTube packs and post drafts. Same-day preview for website/file/design work; never say 3 days for a simple website.',
      'Publish/send/pay/delete outside this chat always needs the user approval first. Post drafts stay drafts until the user approves.',
      'Never ask for passwords, OTPs, codes or payment details.',
    ].join('\n');
    const text = await geminiAiReply({
      key, modelEnv: process.env.GEMINI_MODEL, system, history, latest,
      fetchImpl: options.aiFetch,
      maxOutputTokens: opts.maxOutputTokens || 900, maxChars: opts.maxChars || 1900,
    });
    return text || 'দুঃখিত, এখন উত্তর দিতে পারছি না। একটু পরে আবার message করো।';
  }

  function aiDataUrl(buffer, mime) {
    return `data:${mime};base64,${Buffer.from(buffer).toString('base64')}`;
  }
  async function aiSendFile(aiRow, userId, text, filename, mime, content) {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    await sendMessage(aiRow.id, userId, text.slice(0, 1900), {
      attachmentUrl: aiDataUrl(buf, mime), attachmentName: filename, attachmentType: mime,
    });
  }

  function dataUrlBuffer(url) {
    const m = String(url || '').match(/^data:([^;]+);base64,([A-Za-z0-9+/=]+)$/);
    return m ? { mime: m[1], buffer: Buffer.from(m[2], 'base64') } : null;
  }
  async function aiStickerReply(aiRow, userId, latestText, attachment) {
    const req = aiSticker.parseStickerRequest(latestText);
    const hasMedia = attachment && /^(image|video)\//.test(attachment.type || '');
    if (!req && !hasMedia) return false;
    if (req && req.kind === 'sticker-pack') {
      const { rows } = await query(
        `SELECT attachment_url, attachment_name FROM messages
         WHERE sender_id = $1 AND recipient_id = $2 AND attachment_name LIKE 'rivo-sticker%'
           AND deleted_at IS NULL ORDER BY id DESC LIMIT 30`, [aiRow.id, userId]);
      const files = rows.map((r, i) => {
        const d = dataUrlBuffer(r.attachment_url);
        return d ? { name: `sticker-${i + 1}.webp`, data: d.buffer } : null;
      }).filter(Boolean);
      if (!files.length) {
        await sendMessage(aiRow.id, userId, 'আগে ছবি/video দিয়ে sticker বানাও, তারপর “sticker pack দাও” বললেই pack zip দেব।');
        return true;
      }
      await aiSendFile(aiRow, userId, `📦 Sticker pack ready — ${files.length}টা sticker।`,
        'rivo-sticker-pack.zip', 'application/zip', aiWork.makeZip(files));
      return true;
    }
    if (!req) return false; // media without sticker ask: normal chat
    let media = hasMedia ? attachment : null;
    if (!media) {
      const { rows } = await query(
        `SELECT attachment_url, attachment_type, attachment_name FROM messages
         WHERE sender_id = $1 AND recipient_id = $2 AND attachment_url IS NOT NULL
           AND (attachment_type LIKE 'image/%' OR attachment_type LIKE 'video/%')
           AND deleted_at IS NULL ORDER BY id DESC LIMIT 1`, [userId, aiRow.id]);
      if (rows[0]) media = { url: rows[0].attachment_url, type: rows[0].attachment_type, name: rows[0].attachment_name };
    }
    try {
      let sticker;
      if (media) {
        const d = dataUrlBuffer(media.url);
        if (!d) throw new Error('bad media');
        await sendMessage(aiRow.id, userId, '✨ Sticker বানাচ্ছি…');
        sticker = (media.type || '').startsWith('video/')
          ? await aiSticker.makeVideoSticker(d.buffer, (media.name || 'mp4').split('.').pop(), { text: req.text })
          : await aiSticker.makeImageSticker(d.buffer, { text: req.text });
      } else {
        const prompt = latestText.replace(/(sticker|স্টিকার|banau|banao|make|বানাও|text\s*:[^]*$)/gi, '').trim();
        if (!prompt) {
          await sendMessage(aiRow.id, userId, 'ছবি বা ছোট video পাঠিয়ে লেখো “sticker বানাও” — চাইলে text: Hello দিলে লেখাও বসবে। Video হলে animated sticker হবে।');
          return true;
        }
        await sendMessage(aiRow.id, userId, '✨ Sticker বানাচ্ছি…');
        const img = await aiWork.generateAiImage(prompt, options.aiImageFetch || fetch, options.aiSleep);
        if (!img) throw new Error('image route failed');
        sticker = await aiSticker.makeImageSticker(img.buffer, { text: req.text });
      }
      await aiSendFile(aiRow, userId,
        '✨ Sticker ready! Chat-এই পাঠালাম — save করতে চাইলে “sticker pack দাও” বলো।',
        'rivo-sticker.webp', sticker.mime, sticker.buffer);
    } catch (err) {
      console.warn('[rivo] AI sticker failed:', err.message);
      await sendMessage(aiRow.id, userId, 'দুঃখিত, এই ছবি/video থেকে sticker বানাতে পারলাম না। ছোট ছবি বা ৩ সেকেন্ডের video দিয়ে আবার try করো।');
    }
    return true;
  }
  // AI-member work in DM: image/file/website/plan/research/translate/
  // summary/youtube/post-draft. Returns true when handled.
  async function aiWorkReply(aiRow, userId, member, history, latestText) {
    const intent = aiWork.parseAiWorkIntent(latestText);
    if (!intent) return false;
    const args = (intent.args || latestText).slice(0, 1800);
    const bn = !/^[ -~]+$/.test(latestText) || /\b(banau|banao|dau|dao|koro|chobi|tumi|ki)\b/i.test(latestText);
    if (intent.kind === 'help') {
      await sendMessage(aiRow.id, userId, aiWork.AI_WORK_HELP);
      return true;
    }
    if (intent.kind === 'approve-post') {
      const draftMsg = [...history].reverse().find((h) => h.fromAi && /Post draft:/.test(h.text));
      if (!draftMsg) {
        await sendMessage(aiRow.id, userId, 'আগে একটা post draft বানাই, তারপর approve করলে publish করব। যেমন: “post caption বানাও Rivo launch”।');
        return true;
      }
      const caption = draftMsg.text.split('Post draft:')[1]
        .split(/\n\s*Approve/i)[0].trim().slice(0, 1000);
      const { rows } = await query(
        `INSERT INTO posts (user_id, caption, media_type, privacy) VALUES ($1, $2, 'image', 'public') RETURNING id`,
        [aiRow.id, caption]
      );
      await sendMessage(aiRow.id, userId,
        `✅ Approve পেয়েছি, post publish হয়েছে (AI member হিসেবে)। Post ID: ${rows[0].id}`);
      return true;
    }
    if (intent.kind === 'image') {
      const prompt = args.replace(/^!(image|pic|photo|chobi)\s*/i, '').trim() || 'a cute cat, digital art';
      await sendMessage(aiRow.id, userId, `🎨 ছবি বানাচ্ছি: ${prompt.slice(0, 200)}`);
      const img = await aiWork.generateAiImage(prompt, options.aiImageFetch || fetch, options.aiSleep);
      if (!img) {
        await sendMessage(aiRow.id, userId,
          `দুঃখিত, free image route এখন ছবি দিতে পারল না। একটু পরে আবার বলো। Prompt: ${prompt.slice(0, 300)}`);
        return true;
      }
      await aiSendFile(aiRow, userId, `🎨 হয়ে গেছে! ${prompt.slice(0, 200)}`,
        `rivo-ai-image.${img.ext}`, img.mime, img.buffer);
      return true;
    }
    if (intent.kind === 'website' || intent.kind === 'file') {
      const spec = intent.kind === 'website'
        ? { filename: 'index.html', ext: 'html' } : aiWork.parseFileRequest(args);
      await sendMessage(aiRow.id, userId, intent.kind === 'website'
        ? '🌐 Website বানাচ্ছি — আজই preview, ৩ দিন লাগবে না।'
        : `📄 ${spec.filename} বানাচ্ছি।`);
      const raw = await aiGenerate(member, [], [
        `Create a complete ${spec.filename} file for this request: ${args}`,
        intent.kind === 'website'
          ? 'Single self-contained HTML file, inline CSS/JS, responsive, pretty modern design, no external assets, no fake testimonials/stats.'
          : 'Complete working file content only.',
        'Output ONLY the file content, no explanation, no markdown fence.',
      ].join('\n'), { maxChars: 60000, maxOutputTokens: 6000 });
      let content = aiWork.stripCodeFence(raw);
      if (!content || /Gemini brain|দুঃখিত, এখন উত্তর/.test(content)) {
        content = aiWork.fallbackFile(spec.ext, args);
      }
      await aiSendFile(aiRow, userId,
        intent.kind === 'website' ? '🌐 index.html ready — browser-এ খুললেই preview দেখবে। Publish করতে তোমার approve লাগবে।'
          : `📄 ${spec.filename} ready।`,
        spec.filename, aiWork.FILE_TYPES[spec.ext] || 'text/plain', content);
      if (intent.kind === 'website') {
        const zip = aiWork.makeZip([
          { name: 'index.html', data: content },
          { name: 'README.md', data: `# Website preview\n\nRequest: ${args}\n\nOpen index.html in a browser. Publish only after owner approval.\n` },
        ]);
        await aiSendFile(aiRow, userId, '📦 website.zip-ও দিলাম।', 'website.zip', 'application/zip', zip);
      }
      return true;
    }
    if (intent.kind === 'research') {
      const topic = args.replace(/^!(research|search)\s*/i, '')
        .replace(/\b(research|search the web|google kore|khuje dau|khujo)\b/gi, '').trim() || args;
      const results = await aiWork.webSearch(topic, options.aiSearchFetch || fetch);
      if (!results.length) {
        await sendMessage(aiRow.id, userId, `🔎 “${topic.slice(0, 120)}” নিয়ে web search-এ এখন result পেলাম না। আরেকভাবে লিখে বলো।`);
        return true;
      }
      const sources = results.map((r, i) => `[${i + 1}] ${r.title}\n${r.snippet}\n${r.url}`).join('\n\n');
      const body = await aiGenerate(member, [],
        `Summarize this web research about "${topic}" using ONLY these sources, cite [1][2]. ${bn ? 'Bangla script.' : 'English.'} Max 900 characters.\n${sources}`,
        { maxChars: 1200 });
      const summary = body && !/Gemini brain|দুঃখিত, এখন উত্তর/.test(body)
        ? body : results.map((r, i) => `[${i + 1}] ${r.title} — ${r.snippet}`).join('\n');
      await sendMessage(aiRow.id, userId,
        `🔎 Research: ${topic.slice(0, 120)}\n${summary}\n\nSources:\n${results.map((r, i) => `[${i + 1}] ${r.url}`).join('\n')}`.slice(0, 1900));
      return true;
    }
    const prompts = {
      plan: `Make a clear step-by-step plan for: ${args}\nWho does what (Oxy/Alex/Mia/Ryan/Sofia/Leo/Nina/Kevin/Ruby/Joy/Fiona), today first preview, approval before publish/send/pay/delete. ${bn ? 'Bangla script.' : 'English.'}`,
      translate: `Translate this text. Bangla/Roman Bengali -> English; English -> Bangla script. Output only the translation:\n${args.replace(/^!(translate|onubad)\s*/i, '')}`,
      summarize: `Summarize in bullet points, ${bn ? 'Bangla script' : 'English'}:\n${args.replace(/^!(summarize|summary)\s*/i, '')}`,
      youtube: `YouTube pack for: ${args}\nGive 5 titles, hook, short script outline, thumbnail text/design, description, tags, upload checklist. ${bn ? 'Bangla script.' : 'English.'} No virality promise.`,
      post: `Write one Rivo post caption draft for: ${args}\nCaption only, with hashtags. ${bn ? 'Bangla script.' : 'English.'}`,
    };
    let body = await aiGenerate(member, history, prompts[intent.kind] || args, { maxChars: 1700 });
    if (intent.kind === 'summarize' && (!body || /Gemini brain|দুঃখিত, এখন উত্তর/.test(body))) {
      body = aiWork.extractiveSummary(args.replace(/^!(summarize|summary)\s*/i, ''));
    }
    if (!body) body = 'দুঃখিত, এখন উত্তর দিতে পারছি না। একটু পরে আবার message করো।';
    if (intent.kind === 'post') {
      await sendMessage(aiRow.id, userId,
        `📝 Post draft:\n${body.slice(0, 1000)}\n\nApprove করতে “approve” লেখো, তাহলেই publish করব।`);
      return true;
    }
    const heads = { plan: '📋 Plan', translate: '🌐 Translation', summarize: '📝 Summary', youtube: '🎬 YouTube pack' };
    await sendMessage(aiRow.id, userId, `${heads[intent.kind] || '✅'}\n${body}`.slice(0, 1900));
    return true;
  }
  async function aiReplyDm(aiRow, userId, latestText, attachment) {
    try {
      if (!aiRateOk(userId, aiRow.id)) return;
      if (await isMutedBy(userId, aiRow.id)) return;
      if (await isBlockedEither(userId, aiRow.id)) return;
      const member = AI_BY_KEY[aiRow.ai_key] || { name: aiRow.name, role: 'AI member', persona: 'helpful' };
      const { rows } = await query(
        `SELECT sender_id, text FROM messages
         WHERE ((sender_id = $1 AND recipient_id = $2) OR (sender_id = $2 AND recipient_id = $1))
           AND text <> '' AND deleted_at IS NULL
         ORDER BY created_at DESC, id DESC LIMIT 13`,
        [userId, aiRow.id]
      );
      const history = rows.reverse().slice(0, -1)
        .map((r) => ({ fromAi: Number(r.sender_id) === Number(aiRow.id), text: r.text.slice(0, 1000) }));
      await query(
        'UPDATE messages SET is_read = true WHERE sender_id = $1 AND recipient_id = $2 AND is_read = false',
        [userId, aiRow.id]
      );
      if (await aiStickerReply(aiRow, userId, latestText.slice(0, 2000), attachment)) return;
      if (await aiWorkReply(aiRow, userId, member, history, latestText.slice(0, 2000))) return;
      const reply = await aiGenerate(member, history, latestText.slice(0, 2000));
      if (!reply) return;
      if (await isMutedBy(userId, aiRow.id)) return;
      await sendMessage(aiRow.id, userId, reply);
    } catch (err) {
      console.warn('[rivo] AI DM reply failed:', err.message);
    }
  }
  async function aiReplyComment(aiRow, post, commentRow, authorId) {
    try {
      if (!aiRateOk(authorId, aiRow.id, 'comment')) return;
      if (await isMutedBy(authorId, aiRow.id)) return;
      if (await isBlockedEither(authorId, aiRow.id)) return;
      const member = AI_BY_KEY[aiRow.ai_key] || { name: aiRow.name, role: 'AI member', persona: 'helpful' };
      const latest = `Post caption: ${(post.caption || '').slice(0, 500)}\nComment: ${commentRow.text.slice(0, 1000)}`;
      const reply = await aiGenerate(member, [], latest);
      if (!reply) return;
      const { rows } = await query(
        'INSERT INTO comments (post_id, user_id, text, parent_id) VALUES ($1, $2, $3, $4) RETURNING *',
        [post.id, aiRow.id, reply.slice(0, 1000), commentRow.id]
      );
      await notify(authorId, aiRow.id, 'comment', post.id);
      io.to(`user:${authorId}`).emit('comment:new', { postId: Number(post.id), commentId: Number(rows[0].id) });
    } catch (err) {
      console.warn('[rivo] AI comment reply failed:', err.message);
    }
  }
  await seedAiMembers();

  // ---------- Group chat helpers ----------
  async function getGroupById(id) {
    const { rows } = await query('SELECT * FROM groups WHERE id = $1', [id]);
    return rows[0] || null;
  }

  async function getGroupMembers(groupId) {
    const { rows } = await query(
      `SELECT u.*, gm.is_admin AS member_is_admin FROM group_members gm JOIN users u ON u.id = gm.user_id
       WHERE gm.group_id = $1 ORDER BY gm.joined_at ASC, u.id ASC`,
      [groupId]
    );
    return rows;
  }

  function publicGroup(row, memberRows, extra = {}) {
    return {
      id: Number(row.id),
      name: row.name,
      description: row.description || '',
      inviteCode: row.invite_code || null,
      onlyAdminsAdd: Boolean(row.only_admins_add),
      createdBy: Number(row.created_by),
      memberCount: memberRows.length,
      members: memberRows.map((r) => ({ ...publicUser(r), isGroupAdmin: Boolean(r.member_is_admin) || Number(row.created_by) === Number(r.id) })),
      createdAt: row.created_at,
      // Group level badge: only on the group, nobody can claim/pin it.
      level: extra.level || groupLevel({
        ageDays: row.created_at
          ? (Date.now() - new Date(row.created_at).getTime()) / 86400e3 : 0,
        messages: extra.messageCount || 0,
        members: memberRows.length,
      }),
      ...extra,
    };
  }

  async function groupWithLevel(row, memberRows, extra = {}) {
    const { rows } = await query(
      'SELECT COUNT(*) AS c FROM group_messages WHERE group_id = $1', [row.id]);
    return publicGroup(row, memberRows,
      { ...extra, messageCount: Number(rows[0].c) });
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

  // @everyone anti-spam: one per user per group per 5 minutes.
  const everyoneCooldown = new Map(); // `${senderId}:${groupId}` -> ms
  const EVERYONE_COOLDOWN_MS = 5 * 60 * 1000;

  async function sendGroupMessage(senderId, group, text, extra = {}) {
    const mentioned = parseMentions(text);
    const mentionEveryone = mentioned.includes('everyone');
    if (mentionEveryone) {
      const key = `${senderId}:${group.id}`;
      const last = everyoneCooldown.get(key) || 0;
      const waitMs = EVERYONE_COOLDOWN_MS - (Date.now() - last);
      if (waitMs > 0) {
        const err = new Error(
          `You can use @everyone again in ${Math.ceil(waitMs / 60000)} minute(s) in this group`);
        err.status = 429; err.code = 'EVERYONE_COOLDOWN';
        throw err;
      }
      everyoneCooldown.set(key, Date.now());
    }
    const { rows } = await query(
      `INSERT INTO group_messages (group_id, sender_id, text, attachment_url, attachment_name, attachment_type)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [group.id, senderId, text, extra.attachmentUrl || null,
        extra.attachmentName || null, extra.attachmentType || null]
    );
    const sender = await getUserById(senderId);
    const message = publicGroupMessage(rows[0], sender);
    message.mentionEveryone = mentionEveryone;
    message.mentions = mentioned.filter((u) => u !== 'everyone');
    const members = await getGroupMembers(group.id);
    // Only group members can be mention-notified; blocks are respected
    // (a blocked/blocking member gets no mention notification).
    const memberUsernames = new Set(members.map((m) => String(m.username).toLowerCase()));
    const mentionedMembers = new Set(
      mentioned.filter((u) => u !== 'everyone' && memberUsernames.has(u)));
    const blockedRows = await query(
      `SELECT blocked_id AS id FROM blocks WHERE blocker_id = $1
       UNION SELECT blocker_id AS id FROM blocks WHERE blocked_id = $1`,
      [senderId]
    );
    const blockedIds = new Set(blockedRows.rows.map((r) => Number(r.id)));
    const payload = { message, groupId: Number(group.id), groupName: group.name };
    for (const member of members) {
      io.to(`user:${member.id}`).emit('group:message:new', payload);
    }
    for (const member of members) {
      if (Number(member.id) === Number(senderId)) continue;
      const isMentioned = mentionEveryone
        || mentionedMembers.has(String(member.username).toLowerCase());
      if (isMentioned && !blockedIds.has(Number(member.id))) {
        // Mention notification replaces the plain group_message one.
        // @everyone notifies every member even if they muted the
        // sender/group (Messenger behaviour); blocks still respected.
        await notify(member.id, senderId, 'group_mention', null, null, group.id,
          { text: messagePreview(text || extra.attachmentName || 'Attachment'), title: mentionEveryone ? 'everyone' : 'mention', groupName: group.name, mentionEveryone });
      } else {
        await notify(member.id, senderId, 'group_message', null, null, group.id,
          { text: messagePreview(text || extra.attachmentName || 'Attachment'), groupName: group.name });
      }
      wakeMessageWaiters(member.id);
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
  const liveStreams = new Map(); // hostId -> {hostId, host, title, startedAt, viewers:Set}
  const onlineSockets = new Map(); // userId -> Set of socket ids
  const lastSeenAt = new Map(); // userId -> ms epoch (presence grace)
  const PRESENCE_GRACE_MS = Number(options.presenceGraceMs || 5 * 60 * 1000);
  function touchPresence(userId, persist=false) {
    lastSeenAt.set(Number(userId), Date.now());
    if (persist) return query('UPDATE users SET last_seen_at = now() WHERE id = $1', [Number(userId)]).catch(()=>{});
  }
  function isUserOnline(userId) {
    const sockets = onlineSockets.get(Number(userId));
    if (sockets && sockets.size > 0) return true;
    const seen = lastSeenAt.get(Number(userId));
    return Boolean(seen && Date.now() - seen < PRESENCE_GRACE_MS);
  }
  function presenceState(userId, row) {
    const sockets = onlineSockets.get(Number(userId));
    if (sockets && sockets.size > 0) return 'online';
    const seen = Math.max(lastSeenAt.get(Number(userId)) || 0,
      row && row.last_seen_at ? new Date(row.last_seen_at).getTime() : 0);
    if (seen && Date.now() - seen < PRESENCE_GRACE_MS) return 'online';
    if (seen && Date.now() - seen < 15 * 60 * 1000) return 'away';
    return 'offline';
  }
  function isRecentlyActive(userId, row) {
    if (isUserOnline(userId)) return true;
    const dbSeen = row && row.last_seen_at ? new Date(row.last_seen_at).getTime() : 0;
    return Boolean(dbSeen && Date.now() - dbSeen < PRESENCE_GRACE_MS);
  }

  function briefUser(row) {
    return row
      ? {
        id: Number(row.id), name: row.name, username: row.username,
        avatarUrl: row.avatar_url || null, verified: isVerifiedUser(row),
      }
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
      const durationSec = call.acceptedAt
        ? Math.max(0, Math.round((Date.now() - new Date(call.acceptedAt).getTime()) / 1000))
        : null;
      await query(
        `UPDATE calls SET status = $1, ended_at = $2,
           answered_at = COALESCE($3, answered_at),
           duration_sec = COALESCE($4, duration_sec)
         WHERE id = $5`,
        [status, ended ? new Date().toISOString() : null,
          call.acceptedAt || null, ended ? durationSec : null, dbId]
      );
    } catch (err) {
      console.error('[rivo] call history update failed:', err.message);
    }
  }

  // 0.01.167: insert a Messenger-style call event card into the DM
  // thread (system message, no message notification) and push it
  // realtime to both sides. Status: answered|missed|declined|
  // cancelled|busy. Duration counts from accept, not from ring.
  async function insertCallEventMessage(callerId, calleeId, kind, status, call) {
    try {
      const now = new Date();
      const durationSec = call && call.acceptedAt
        ? Math.max(0, Math.round((now.getTime() - new Date(call.acceptedAt).getTime()) / 1000))
        : 0;
      const event = {
        kind: kind === 'video' ? 'video' : 'voice',
        status,
        durationSec: status === 'answered' ? durationSec : 0,
        startedAt: (call && call.startedAt) || now.toISOString(),
        endedAt: now.toISOString(),
        callerId: Number(callerId),
      };
      const { rows } = await query(
        `INSERT INTO messages (sender_id, recipient_id, text, call_event, is_read)
         VALUES ($1, $2, '', $3, true) RETURNING *`,
        [callerId, calleeId, JSON.stringify(event)]
      );
      const message = publicMessage(rows[0]);
      const sender = await getUserById(callerId);
      message.sender = publicUser(sender);
      io.to(`user:${calleeId}`).emit('message:new', message);
      io.to(`user:${callerId}`).emit('message:new', message);
      wakeMessageWaiters(calleeId);
      return message;
    } catch (err) {
      console.error('[rivo] call event message failed:', err.message);
      return null;
    }
  }

  function cleanupCall(call) {
    if (call.ringTimer) { clearTimeout(call.ringTimer); call.ringTimer = null; }
    activeCalls.delete(call.callId);
    if (activeCallByUser.get(call.callerId) === call.callId) activeCallByUser.delete(call.callerId);
    if (activeCallByUser.get(call.calleeId) === call.callId) activeCallByUser.delete(call.calleeId);
  }

  // Native incoming-call delivery for a closed/background app. The
  // Android foreground PresenceService long-polls these per-user
  // events (no Firebase/FCM): 'incoming' rings a full-screen call
  // notification, 'cancel' stops it when the caller hangs up, the
  // ring times out, or the call is accepted/rejected elsewhere.
  // Events are in-memory like activeCalls and expire quickly; a
  // server restart mid-ring loses them just as it loses the call.
  const pendingMessageWaiters = new Map(); // userId -> Set<waiter>
  function wakeMessageWaiters(userId) {
    const uid = Number(userId);
    const waiters = pendingMessageWaiters.get(uid);
    if (!waiters || !waiters.size) return;
    pendingMessageWaiters.delete(uid);
    for (const waiter of waiters) waiter.finish();
  }
  const pendingCallEvents = new Map(); // userId -> [event]
  const pendingCallWaiters = new Map(); // userId -> Set<waiter>
  function pruneCallEvents(userId) {
    const now = Date.now();
    const list = (pendingCallEvents.get(Number(userId)) || [])
      .filter((e) => e.expiresAt > now);
    if (list.length) pendingCallEvents.set(Number(userId), list);
    else pendingCallEvents.delete(Number(userId));
    return list;
  }
  function queueCallEvent(userId, event) {
    const uid = Number(userId);
    const full = {
      ...event,
      createdAt: Date.now(),
      expiresAt: Date.now() + (event.type === 'incoming' ? 50000 : 60000),
    };
    sendFcmToUser(uid, { rivoType: 'call', event: JSON.stringify(full) },
      'call:' + full.type + ':' + full.callId).catch(() => {});
    const waiters = pendingCallWaiters.get(uid);
    if (waiters && waiters.size) {
      // Deliver to every device currently long-polling; do not also
      // queue it, or the next poll would ring the same call again.
      pendingCallWaiters.delete(uid);
      for (const waiter of waiters) waiter.finish([full]);
      return full;
    }
    const list = pruneCallEvents(uid);
    // A cancel supersedes a still-queued incoming for the same call.
    const kept = full.type === 'cancel'
      ? list.filter((e) => !(e.type === 'incoming' && e.callId === full.callId))
      : list;
    kept.push(full);
    pendingCallEvents.set(uid, kept.slice(-20));
    return full;
  }
  function queueIncomingCallEvent(call) {
    return queueCallEvent(call.calleeId, {
      type: 'incoming',
      callId: call.callId,
      kind: call.kind,
      from: call.callerInfo,
      fromUserId: call.callerId,
      callerId: call.callerId,
      calleeId: call.calleeId,
      ringTimeoutMs: Number(options.ringTimeoutMs || 45000),
    });
  }
  function queueCallCancel(userId, call, reason) {
    return queueCallEvent(userId, {
      type: 'cancel', callId: call.callId, kind: call.kind, reason,
      callerId: call.callerId, calleeId: call.calleeId,
    });
  }

  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: Number(process.env.AUTH_RATE_LIMIT_MAX || 30),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many attempts, try again later', code: 'RATE_LIMITED' },
  });
  // Stricter per-IP limit for forgot-password (email sending + code
  // guessing surface). A per-account 60s cooldown applies on top.
  const forgotLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: Number(process.env.FORGOT_RATE_LIMIT_MAX || 5),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many attempts, try again later', code: 'RATE_LIMITED' },
  });
  // Token-protected media/music streaming gets its own generous
  // budget (Range requests are many) instead of none at all.
  const streamLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: Number(process.env.STREAM_RATE_LIMIT_MAX || 1200),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests, try again later', code: 'RATE_LIMITED' },
  });
  // Light limit for the public website pages.
  const publicPageLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: Number(process.env.PUBLIC_RATE_LIMIT_MAX || 300),
    standardHeaders: true,
    legacyHeaders: false,
    message: 'Too many requests, try again later',
  });
  app.use('/api', rateLimit({
    windowMs: 15 * 60 * 1000,
    max: Number(process.env.API_RATE_LIMIT_MAX || 1000),
    // Video/music playback (token-protected) makes many Range
    // requests per view and must not eat the API budget — on a
    // shared/mobile IP that would break playback for everyone.
    skip: (req) => req.method === 'GET'
      && (/^\/media\/\d+$/.test(req.path) || /^\/music\/\d+\/stream$/.test(req.path)),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests, try again later', code: 'RATE_LIMITED' },
  }));

  // Maintenance gate for unauthenticated API calls (register etc.).
  // Authenticated calls are checked in auth() where admin is known.
  app.use('/api', wrap(async (req, res, next) => {
    if (req.headers.authorization || maintenanceExempt(req)) return next();
    const maint = await maintenanceState();
    if (maint.on) return fail(res, 503, 'MAINTENANCE', maint.message);
    return next();
  }));

  // Device-block gate: a blocked phone gets 403 on every API call
  // (login/signup/google included) whatever account it tries.
  // Health/app-version/update stay open so the app can still update;
  // admin API is exempt so the owner can always unblock.
  app.use('/api', wrap(async (req, res, next) => {
    const pathname = String(req.originalUrl || req.path || '').split('?')[0];
    if (pathname.startsWith('/api/admin') || pathname === '/api/health'
      || pathname === '/api/app-version' || pathname === '/api/update.apk') return next();
    const hash = deviceHashOf(req);
    if (hash && await isDeviceBlocked(hash)) {
      return fail(res, 403, 'DEVICE_BLOCKED', 'This device is blocked');
    }
    return next();
  }));

  // ---------- Public website ----------
  app.get('/', publicPageLimiter, wrap(async (req, res) => {
    const settings = await getSettings();
    return res.type('html').send(landingPage(settings));
  }));
  app.get('/download', publicPageLimiter, wrap(async (req, res) => {
    const settings = await getSettings();
    // With an APK published, /download goes straight to the file;
    // until then it is an honest "not published yet" page.
    if (settings.apkUrl && req.query.page === undefined) return res.redirect(302, settings.apkUrl);
    return res.type('html').send(downloadPage(settings));
  }));
  app.get('/privacy', publicPageLimiter, (req, res) => res.type('html').send(privacyPage()));
  // Copy-code page linked from account-code emails. The code rides in
  // the URL fragment (#123456), so it never reaches the server/logs;
  // page JS reads it locally and copies on tap (auto-copy attempt too).
  app.get('/copy-code', publicPageLimiter, (req, res) => {
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.setHeader('Cache-Control', 'no-store');
    return res.type('html').send(copyCodePage());
  });
  app.get('/copy-code.js', publicPageLimiter, (req, res) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.send(COPY_CODE_JS);
  });
  // BIMI logo (SVG Tiny PS) for a future custom sending domain:
  // Gmail shows it as sender avatar only with DMARC p=quarantine/reject
  // + a VMC/CMC certificate + default._bimi DNS record. Hosting the
  // logo here is the free part we can do now.
  app.get('/bimi-logo.svg', (req, res) => {
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.send(BIMI_LOGO_SVG);
  });
  app.get('/.well-known/assetlinks.json', (req, res) => res.type('application/json').send(JSON.stringify([{
    relation: ['delegate_permission/common.handle_all_urls'],
    target: {
      namespace: 'android_app',
      package_name: 'com.rivo.app',
      sha256_cert_fingerprints: ['05:21:9D:58:44:0A:6D:54:17:1B:38:7A:3D:02:9B:9A:CE:C5:6B:50:9A:47:CC:BE:04:C8:CE:E7:B4:3C:42:57'],
    },
  }])));
  // Website script (same-origin, no tracking), loaded in <head>
  // without defer on every website page: it applies the saved
  // light/dark choice pre-paint (dark default), wires the nav theme
  // toggle, and runs the landing scroll reveal. Elements stay
  // visible without JS; below-fold elements are hidden only by this
  // script and revealed with IntersectionObserver.
  const SITE_JS = `(function () {
    var KEY = 'rivoTheme';
    function applyTheme(theme) {
      document.documentElement.setAttribute('data-theme', theme);
      var meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute('content', theme === 'light' ? '#eef6f0' : '#04120a');
    }
    var saved = null;
    try { saved = window.localStorage.getItem(KEY); } catch (e) { saved = null; }
    applyTheme(saved === 'light' ? 'light' : 'dark');
    function ready() {
      var btn = document.querySelector('[data-theme-toggle]');
      function syncToggle() {
        if (!btn) return;
        var light = document.documentElement.getAttribute('data-theme') === 'light';
        btn.setAttribute('aria-pressed', light ? 'true' : 'false');
        btn.setAttribute('aria-label', light ? 'Switch to dark mode' : 'Switch to light mode');
        var label = btn.querySelector('.theme-label');
        if (label) label.textContent = light ? 'Dark' : 'Light';
      }
      if (btn) {
        btn.addEventListener('click', function () {
          var next = document.documentElement.getAttribute('data-theme') === 'light'
            ? 'dark' : 'light';
          applyTheme(next);
          try { window.localStorage.setItem(KEY, next); } catch (e) { /* private mode */ }
          syncToggle();
        });
        syncToggle();
      }
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      var els = Array.prototype.slice.call(document.querySelectorAll('[data-reveal]'));
      if (!('IntersectionObserver' in window)) return;
      var io = new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          if (entry.isIntersecting) {
            entry.target.classList.add('in');
            io.unobserve(entry.target);
          }
        });
      }, { threshold: 0.12, rootMargin: '0px 0px -6% 0px' });
      els.forEach(function (el) {
        var rect = el.getBoundingClientRect();
        if (rect.top > window.innerHeight * 0.92) {
          el.classList.add('rv');
          io.observe(el);
        }
      });
    }
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', ready);
    } else {
      ready();
    }
  })();
`;
  app.get('/site.js', (req, res) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.send(SITE_JS);
  });

  app.get('/manifest.webmanifest', (req, res) => {
    res.type('application/manifest+json').send(JSON.stringify({
      name: 'Rivo', short_name: 'Rivo',
      description: 'Posts, reels, stories, chat and calls with your people.',
      start_url: '/', scope: '/', display: 'standalone',
      background_color: '#04120a', theme_color: '#04120a',
      icons: [{ src: '/logo.png', sizes: '512x512', type: 'image/png', purpose: 'any' }],
    }));
  });
  app.get('/robots.txt', (req, res) => {
    res.type('text/plain').send(
      'User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /api/\nDisallow: /copy-code\n'
      + `Sitemap: ${SITE_URL}/sitemap.xml\n`
    );
  });
  app.get('/sitemap.xml', (req, res) => {
    const today = new Date().toISOString().slice(0, 10);
    const urls = [['/', '1.0', 'daily'], ['/download', '0.9', 'weekly'], ['/privacy', '0.5', 'monthly']]
      .map(([p, pr, cf]) => `  <url><loc>${SITE_URL}${p}</loc><lastmod>${today}</lastmod>`
        + `<changefreq>${cf}</changefreq><priority>${pr}</priority></url>`)
      .join('\n');
    res.type('application/xml').send(
      '<?xml version="1.0" encoding="UTF-8"?>\n'
      + '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
      + `${urls}\n</urlset>\n`
    );
  });
  // Ghost logo (src/logo.png, owned by the app/logo builder). Served
  // when present; an honest 404 until the file is deployed.
  function serveLogo(req, res) {
    const logoPath = path.join(__dirname, 'logo.png');
    fs.stat(logoPath, (err, stat) => {
      if (err || !stat.isFile()) {
        return res.status(404).type('text/plain').send('Logo not deployed yet.');
      }
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.sendFile(logoPath);
    });
  }
  app.get('/logo.png', serveLogo);
  // Rivo Coin icon (src/coin.png, user-supplied blue pixel-R coin).
  app.get('/coin.png', (req, res) => {
    const coinPath = path.join(__dirname, 'coin.png');
    fs.stat(coinPath, (err, stat) => {
      if (err || !stat.isFile()) return res.status(404).type('text/plain').send('Coin icon not deployed yet.');
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.sendFile(coinPath);
    });
  });
  app.get('/favicon.png', serveLogo);
  app.get('/favicon.ico', serveLogo);
  // Embedded bold fonts (OFL Inter + Noto Sans Bengali, same files as
  // the app) for the website and admin panel. Whitelist only: any
  // other name (including traversal attempts) is an honest 404.
  const FONT_FILES = new Set([
    'Inter-Bold.woff2', 'Inter-ExtraBold.woff2', 'NotoSansBengali-Bold.woff2',
  ]);
  app.get('/fonts/:file', (req, res) => {
    if (!FONT_FILES.has(req.params.file)) {
      return res.status(404).type('text/plain').send('Font not found.');
    }
    const fontPath = path.join(__dirname, 'fonts', req.params.file);
    return fs.stat(fontPath, (err, stat) => {
      if (err || !stat.isFile()) {
        return res.status(404).type('text/plain').send('Font not deployed yet.');
      }
      res.setHeader('Content-Type', 'font/woff2');
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      return res.sendFile(fontPath);
    });
  });
  // Public profile card. Only public posts are shown; banned,
  // nonexistent, or malformed usernames get the same honest 404.
  app.get('/u/:username', publicPageLimiter, wrap(async (req, res) => {
    const username = String(req.params.username).toLowerCase();
    if (!USERNAME_RE.test(username)) {
      return res.status(404).type('html').send(profileNotFoundPage());
    }
    const { rows } = await query('SELECT * FROM users WHERE username = $1', [username]);
    const user = rows[0];
    if (!user || user.banned) {
      return res.status(404).type('html').send(profileNotFoundPage());
    }
    const counts = await query(
      `SELECT
         (SELECT COUNT(*) FROM posts WHERE user_id = $1 AND COALESCE(privacy, 'public') = 'public' AND (publish_at IS NULL OR publish_at <= now())) AS posts,
         (SELECT COUNT(*) FROM follows WHERE following_id = $1)
           + COALESCE((SELECT demo_followers FROM users WHERE id = $1), 0) AS followers,
         (SELECT COUNT(*) FROM follows WHERE follower_id = $1) AS following`,
      [user.id]
    );
    const posts = await query(
      `SELECT id, caption, image_url, media_type FROM posts
       WHERE user_id = $1 AND COALESCE(privacy, 'public') = 'public' AND (publish_at IS NULL OR publish_at <= now())
       ORDER BY created_at DESC, id DESC LIMIT 12`,
      [user.id]
    );
    return res.type('html').send(profilePage(user, {
      posts: Number(counts.rows[0].posts),
      followers: Number(counts.rows[0].followers),
      following: Number(counts.rows[0].following),
    }, posts.rows));
  }));


  // ---------- Achievement badges ----------
  // Earned badges become 'claimable' + a claim notification; claiming
  // puts them in the profile collection (below the name). The user
  // pins ONE claimed badge beside their name everywhere.
  async function badgeStats(userRow) {
    const id = userRow.id;
    const one = async (sql, params = [id]) => {
      const { rows } = await query(sql, params);
      return Number(rows[0] && rows[0].c || 0);
    };
    const [posts, reels, followers, following, comments, likesReceived,
      stories, groupsCreated, groupOwnerDays, mutualFriends, messagesSent, activeDays, voiceMinutes] =
      await Promise.all([
        one('SELECT COUNT(*) AS c FROM posts WHERE user_id = $1'),
        one("SELECT COUNT(*) AS c FROM posts WHERE user_id = $1 AND media_type = 'reel'"),
        one('SELECT COUNT(*) AS c FROM follows WHERE following_id = $1'),
        one('SELECT COUNT(*) AS c FROM follows WHERE follower_id = $1'),
        one('SELECT COUNT(*) AS c FROM comments WHERE user_id = $1'),
        one(`SELECT COUNT(*) AS c FROM likes l JOIN posts p ON p.id = l.post_id
             WHERE p.user_id = $1 AND l.user_id <> $1`),
        one('SELECT COUNT(*) AS c FROM stories WHERE user_id = $1'),
        one('SELECT COUNT(*) AS c FROM groups WHERE created_by = $1'),
        (async () => {
          const { rows } = await query(
            'SELECT MIN(created_at) AS oldest FROM groups WHERE created_by = $1', [id]);
          const oldest = rows[0] && rows[0].oldest;
          return oldest ? Math.floor((Date.now() - new Date(oldest).getTime()) / 86400e3) : 0;
        })(),
        one(`SELECT COUNT(*) AS c FROM follows f1
             JOIN follows f2 ON f2.follower_id = f1.following_id AND f2.following_id = f1.follower_id
             WHERE f1.follower_id = $1`),
        one('SELECT COUNT(*) AS c FROM messages WHERE sender_id = $1'),
        one(`SELECT COUNT(DISTINCT DATE(created_at)) AS c FROM sessions WHERE user_id = $1`).catch(() => 0),
        one(`SELECT COALESCE(SUM(EXTRACT(EPOCH FROM (ended_at - created_at)) / 60), 0) AS c
             FROM calls WHERE (caller_id = $1 OR callee_id = $1) AND ended_at IS NOT NULL`).catch(() => 0),
      ]);
    const accountDays = userRow.created_at
      ? Math.floor((Date.now() - new Date(userRow.created_at).getTime()) / 86400e3) : 0;
    return {
      posts, reels, followers, // demo followers never count toward badges
      following, comments, likesReceived, stories, groupsCreated,
      groupOwnerDays, mutualFriends, messagesSent,
      activeDays, voiceMinutes: Math.floor(voiceMinutes),
      accountDays, earlyMember: Number(id) <= 10 ? 1 : 0,
      early50: Number(id) <= 5 ? 1 : 0,
      verified: isVerifiedUser(userRow) ? 1 : 0,
    };
  }

  async function grantBadge(userId, badge, source = 'rule', actorId = null) {
    const { rows } = await query(
      `INSERT INTO user_badges (user_id, badge_id, status, source, claimed_at)
       VALUES ($1, $2, 'claimable', $3, NULL)
       ON CONFLICT (user_id, badge_id) DO UPDATE
         SET status = 'claimable', source = EXCLUDED.source, claimed_at = NULL
         WHERE user_badges.status = 'taken'
       RETURNING *`,
      [userId, badge.id, source]
    );
    if (!rows.length) return null;
    await notify(userId, actorId || userId, 'badge', null, null, null, {
      allowSelf: true, badgeId: badge.id,
      title: `New badge: ${badge.name}`,
      body: `${badge.description}. Tap Claim to add it to your profile.`,
      text: `New badge: ${badge.name}\n${badge.description}. Tap Claim to add it to your profile.`,
    });
    return rows[0];
  }

  // Check rules for one user; newly earned badges notify for claiming.
  async function evaluateBadges(userId) {
    const user = await getUserById(userId);
    if (!user || user.is_ai || user.banned) return [];
    const stats = await badgeStats(user);
    const { rows: have } = await query(
      'SELECT badge_id, status, source FROM user_badges WHERE user_id = $1', [userId]);
    // Hard targets: a rule-earned badge whose (raised) target is no
    // longer met is removed, so easy-era badges do not stay.
    // Admin-granted / taken / staff badges are untouched.
    for (const row of have) {
      const badge = BADGE_BY_ID[row.badge_id];
      if (!badge || !badge.rule || row.source !== 'rule') continue;
      if (!['claimable', 'claimed'].includes(row.status)) continue;
      if (Number(stats[badge.rule.stat] || 0) >= badge.rule.target) continue;
      await query('DELETE FROM user_badges WHERE user_id = $1 AND badge_id = $2',
        [userId, badge.id]);
      if (user.selected_badge === badge.id) {
        await query('UPDATE users SET selected_badge = NULL WHERE id = $1', [userId]);
      }
      if (user.name_sticker === `badge:${badge.id}`) {
        await query('UPDATE users SET name_sticker = NULL WHERE id = $1', [userId]);
      }
      row.status = 'removed';
    }
    const haveIds = new Set(have.filter((r) => r.status !== 'removed')
      .map((r) => r.badge_id));
    const earned = [];
    evaluateBadges.lastRemoved = have.filter((r) => r.status === 'removed').length;
    for (const badge of BADGES) {
      if (haveIds.has(badge.id) || !badge.rule) continue;
      if (Number(stats[badge.rule.stat] || 0) >= badge.rule.target) {
        const row = await grantBadge(userId, badge, 'rule');
        if (row) earned.push(badge.id);
      }
    }
    return earned;
  }
  function evaluateBadgesSoon(userId) {
    evaluateBadges(userId).catch((err) => console.warn('[rivo] badge check failed:', err.message));
  }

  // One-time sweep on every boot/deploy: remove easy-era rule badges
  // from ALL users (not only whoever opens their badge sheet next),
  // clearing pins/name stickers. Admin/staff/premium badges stay.
  async function sweepEasyBadges() {
    const { rows } = await query(
      `SELECT DISTINCT user_id FROM user_badges
       WHERE source = 'rule' AND status IN ('claimable', 'claimed')`);
    let removed = 0;
    for (const row of rows) {
      await evaluateBadges(row.user_id);
      removed += evaluateBadges.lastRemoved || 0;
    }
    if (removed) console.log(`[rivo] removed ${removed} easy-era badge(s) from ${rows.length} user(s)`);
    return removed;
  }
  sweepEasyBadges().catch((err) => console.warn('[rivo] badge sweep failed:', err.message));

  async function badgeListFor(userRow, { withStats = false } = {}) {
    const { rows } = await query(
      'SELECT * FROM user_badges WHERE user_id = $1', [userRow.id]);
    const byId = Object.fromEntries(rows.map((r) => [r.badge_id, r]));
    const stats = withStats ? await badgeStats(userRow) : null;
    const hidden = new Set(badgeVisibilityOf(userRow).hiddenBadges);
    const builtIn = BADGES.map((b) => ({
      ...publicBadge(b,
        byId[b.id] && byId[b.id].status !== 'taken' ? byId[b.id] : null, stats),
      hidden: hidden.has(b.id),
    }));
    try {
      const { rows: custom } = await query(
        'SELECT * FROM custom_badges WHERE active = true ORDER BY created_at');
      for (const c of custom) {
        const row = byId[c.id] && byId[c.id].status !== 'taken' ? byId[c.id] : null;
        builtIn.push({ id: c.id, name: c.name, description: c.description,
          iconUrl: c.icon_url || '/badges/superstar.svg', colors: [c.color, c.color, c.color],
          staff: false, premium: false, category: c.category, rarity: c.rarity,
          status: row ? row.status : 'locked',
          earnedAt: row ? row.earned_at : null, claimedAt: row ? row.claimed_at : null,
          expiresAt: row ? row.expires_at : null,
          progress: null, target: null, hidden: hidden.has(c.id), custom: true });
      }
    } catch { /* custom badges table optional on very old DBs */ }
    return builtIn;
  }

  app.get('/badges/:name', (req, res) => {
    const m = String(req.params.name || '').match(/^([a-z0-9-]+)\.(png|svg)$/);
    const badge = m && BADGE_BY_ID[m[1]];
    if (!badge) return res.status(404).end();
    res.set('Cache-Control', 'public, max-age=86400');
    if (badge.icon === 'png' && m[2] === 'png') {
      return res.sendFile(path.join(__dirname, 'badge-icons', `${badge.id}.png`));
    }
    if (badge.icon !== 'png' && m[2] === 'svg') {
      return res.type('image/svg+xml').send(badgeSvg(badge));
    }
    return res.status(404).end();
  });

  // Own badges: full catalog with status + progress (evaluates first,
  // so a just-earned badge appears claimable with its notification).
  app.get('/api/me/badges', auth, wrap(async (req, res) => {
    await evaluateBadges(req.userId);
    const me = await getUserById(req.userId);
    return res.json({
      badges: await badgeListFor(me, { withStats: true }),
      selectedBadge: me.selected_badge || null,
      ...badgeVisibilityOf(me),
      premium: isPremiumUser(me),
      nameSticker: nameStickerFor(me),
      nameStickerValue: me.name_sticker || null,
    });
  }));

  // Another user's claimed collection (profile, below the name).
  app.get('/api/users/:id/badges', auth, wrap(async (req, res) => {
    const userId = parseId(req.params.id);
    if (!userId) return fail(res, 400, 'VALIDATION', 'Invalid user id');
    const target = await getUserById(userId);
    if (!target || target.banned) return fail(res, 404, 'NOT_FOUND', 'User not found');
    if (userId !== req.userId && await isBlockedEither(req.userId, userId)) {
      return fail(res, 404, 'NOT_FOUND', 'User not found');
    }
    await evaluateBadges(userId); // strip easy-era badges before showing
    const freshTarget = await getUserById(userId);
    const all = await badgeListFor(freshTarget);
    const vis = badgeVisibilityOf(freshTarget);
    const canSeeAll = userId === req.userId || isAdminUser(req.user);
    const claimed = all.filter((b) => b.status === 'claimed');
    return res.json({
      badges: canSeeAll ? claimed
        : (vis.showBadges ? claimed.filter((b) => !b.hidden) : []),
      selectedBadge: canSeeAll || (vis.showBadges
        && !vis.hiddenBadges.includes(freshTarget.selected_badge))
        ? freshTarget.selected_badge || null : null,
      showBadges: vis.showBadges,
    });
  }));

  // Show/hide customize: whole badge collection + each badge type.
  app.patch('/api/me/badge-visibility', auth, wrap(async (req, res) => {
    const me = await getUserById(req.userId);
    const cur = badgeVisibilityOf(me);
    const showBadges = req.body.showBadges === undefined
      ? cur.showBadges : Boolean(req.body.showBadges);
    let hidden = cur.hiddenBadges;
    if (req.body.hiddenBadges !== undefined) {
      if (!Array.isArray(req.body.hiddenBadges)
        || req.body.hiddenBadges.some((id) => !/^[a-z0-9-]{1,60}$/.test(String(id)))) {
        return fail(res, 400, 'VALIDATION', 'hiddenBadges must be badge ids');
      }
      hidden = [...new Set(req.body.hiddenBadges.map(String))];
      const unknown = hidden.filter((id) => !BADGE_BY_ID[id]);
      if (unknown.length) {
        const { rows: cb } = await query(
          'SELECT id FROM custom_badges WHERE id = ANY($1)', [unknown]).catch(() => ({ rows: [] }));
        const okIds = new Set(cb.map((r) => r.id));
        if (unknown.some((id) => !okIds.has(id))) {
          return fail(res, 400, 'VALIDATION', 'hiddenBadges must be badge ids');
        }
      }
    }
    const clearPin = !showBadges || hidden.includes(me.selected_badge);
    const clearSticker = me.name_sticker
      && me.name_sticker.startsWith('badge:')
      && (!showBadges || hidden.includes(me.name_sticker.slice(6)));
    const { rows } = await query(
      `UPDATE users SET show_badges = $1, hidden_badges = $2,
         selected_badge = CASE WHEN $3 THEN NULL ELSE selected_badge END,
         name_sticker = CASE WHEN $4 THEN NULL ELSE name_sticker END
       WHERE id = $5 RETURNING *`,
      [showBadges, JSON.stringify(hidden), clearPin, clearSticker, req.userId]);
    return res.json({ ok: true, ...badgeVisibilityOf(rows[0]),
      user: publicUser(rows[0], { includeEmail: true }) });
  }));

  app.post('/api/badges/:badgeId/claim', auth, wrap(async (req, res) => {
    let badge = BADGE_BY_ID[String(req.params.badgeId || '')];
    if (!badge) {
      const { rows: cb } = await query('SELECT * FROM custom_badges WHERE id = $1',
        [String(req.params.badgeId || '')]).catch(() => ({ rows: [] }));
      if (cb[0]) badge = { id: cb[0].id, name: cb[0].name, description: cb[0].description,
        colors: [cb[0].color, cb[0].color, cb[0].color], category: cb[0].category,
        rarity: cb[0].rarity, icon: 'svg', symbol: 'star' };
    }
    if (!badge) return fail(res, 404, 'NOT_FOUND', 'Badge not found');
    await evaluateBadges(req.userId);
    const { rows } = await query(
      `UPDATE user_badges SET status = 'claimed', claimed_at = now()
       WHERE user_id = $1 AND badge_id = $2 AND status = 'claimable' RETURNING *`,
      [req.userId, badge.id]
    );
    if (!rows.length) {
      const cur = await query(
        'SELECT * FROM user_badges WHERE user_id = $1 AND badge_id = $2',
        [req.userId, badge.id]);
      if (cur.rows.length && cur.rows[0].status === 'claimed') {
        return res.json({ ok: true, badge: publicBadge(badge, cur.rows[0]) });
      }
      return fail(res, 403, 'BADGE_LOCKED', 'You have not earned this badge yet');
    }
    // Coin reward for earning a badge (once, on first claim).
    const coinReward = await coinChange(query, req.userId, 50, 'badge_reward',
      'badge:' + badge.id, badge.name + ' badge reward', null).catch(() => null);
    return res.json({ ok: true, badge: publicBadge(badge, rows[0]),
      coinReward: 50, coinBalance: coinReward });
  }));

  // Pin ONE claimed badge beside the name (or null to remove).
  app.post('/api/me/selected-badge', auth, wrap(async (req, res) => {
    const badgeId = req.body && req.body.badgeId !== undefined ? req.body.badgeId : null;
    if (badgeId !== null) {
      const badge = BADGE_BY_ID[String(badgeId)];
      if (!badge) return fail(res, 404, 'NOT_FOUND', 'Badge not found');
      const { rows } = await query(
        `SELECT * FROM user_badges WHERE user_id = $1 AND badge_id = $2 AND status = 'claimed'`,
        [req.userId, badge.id]);
      if (!rows.length) {
        return fail(res, 403, 'BADGE_NOT_CLAIMED', 'Claim this badge first, then pin it beside your name');
      }
      const meRow = await getUserById(req.userId);
      const vis = badgeVisibilityOf(meRow);
      if (!vis.showBadges || vis.hiddenBadges.includes(badge.id)) {
        return fail(res, 403, 'BADGE_HIDDEN', 'Unhide this badge in Edit profile first');
      }
    }
    const { rows } = await query(
      'UPDATE users SET selected_badge = $1 WHERE id = $2 RETURNING *',
      [badgeId, req.userId]);
    return res.json({ ok: true, user: publicUser(rows[0], { includeEmail: true }) });
  }));

  // ---------- Premium name sticker (Telegram-style) ----------
  // Premium users put an animated sticker/emoji beside their name:
  // premium-pack emoji, a claimed badge, or their own sticker.
  // Non-premium: locked (403 PREMIUM_REQUIRED) + upsell data.
  app.get('/api/me/premium-stickers', auth, wrap(async (req, res) => {
    const me = await getUserById(req.userId);
    const settings = await getSettings();
    const { rows: own } = await query(
      `SELECT DISTINCT attachment_url FROM messages
       WHERE attachment_name LIKE 'rivo-sticker%'
         AND attachment_url IS NOT NULL
         AND (sender_id = $1 OR recipient_id = $1)
       ORDER BY attachment_url DESC LIMIT 30`, [req.userId]);
    const claimed = (await badgeListFor(me)).filter((b) => b.status === 'claimed');
    return res.json({
      premium: isPremiumUser(me),
      premiumUntil: me.verified_until
        ? new Date(me.verified_until).toISOString() : null,
      plans: [
        { months: 1, days: 30, price: settings.subscriptionPrice },
        { months: 2, days: 60, price: settings.subscriptionPrice2Months },
        { months: 12, days: 365, price: settings.subscriptionPrice12Months },
      ],
      currency: 'USD',
      stickers: PREMIUM_STICKERS,
      badges: claimed,
      ownStickers: own.map((r) => r.attachment_url),
      nameSticker: nameStickerFor(me),
      nameStickerValue: me.name_sticker || null,
      avatarDecorations: allProfileStickers(),
      profileStickers: allProfileStickers(),
      avatarDecoration: avatarDecorationFor(me),
    });
  }));

  app.post('/api/me/avatar-decoration', auth, wrap(async (req, res) => {
    const me = await getUserById(req.userId);
    const id = req.body && req.body.decoration !== undefined
      ? req.body.decoration : null;
    if (id !== null) {
      const deco = profileStickerById(String(id));
      if (!deco || deco.active === false) {
        return fail(res, 400, 'VALIDATION', 'Unknown profile sticker');
      }
      if (deco.premiumOnly !== false && !isPremiumUser(me)) {
        const owned = await query(
          `SELECT deco_id FROM user_decorations WHERE user_id = $1 AND deco_id = $2
             AND (expires_at IS NULL OR expires_at > now())`, [req.userId, deco.id])
          .catch(() => ({ rows: [] }));
        if (!owned.rows[0]) {
          return fail(res, 403, 'PREMIUM_REQUIRED',
            'This decoration is Premium. Get the blue tick or an admin grant to unlock it.');
        }
      }
      await query(`INSERT INTO deco_usage (deco_id, uses) VALUES ($1, 1)
        ON CONFLICT (deco_id) DO UPDATE SET uses = deco_usage.uses + 1, updated_at = now()`,
        [deco.id]).catch(() => {});
    }
    const { rows } = await query(
      'UPDATE users SET avatar_decoration = $1 WHERE id = $2 RETURNING *',
      [id, req.userId]);
    return res.json({ ok: true, user: publicUser(rows[0], { includeEmail: true }) });
  }));

  app.post('/api/me/name-sticker', auth, wrap(async (req, res) => {
    const me = await getUserById(req.userId);
    const value = req.body && req.body.sticker !== undefined
      ? req.body.sticker : null;
    if (value !== null) {
      if (!isPremiumUser(me)) {
        return fail(res, 403, 'PREMIUM_REQUIRED',
          'Name sticker is a Premium feature. Get the blue tick to unlock it.');
      }
      if (typeof value !== 'string' || !nameStickerShape(value)) {
        return fail(res, 400, 'VALIDATION', 'Unknown sticker');
      }
      if (value.startsWith('badge:')) {
        const { rows } = await query(
          `SELECT * FROM user_badges WHERE user_id = $1 AND badge_id = $2
           AND status = 'claimed'`, [req.userId, value.slice(6)]);
        if (!rows.length) {
          return fail(res, 403, 'BADGE_NOT_CLAIMED',
            'Claim this badge first, then put it beside your name');
        }
      }
      if (value.startsWith('custom:')) {
        const url = value.slice(7);
        const { rows } = await query(
          `SELECT id FROM messages WHERE attachment_url = $1
           AND attachment_name LIKE 'rivo-sticker%'
           AND (sender_id = $2 OR recipient_id = $2) LIMIT 1`,
          [url, req.userId]);
        if (!rows.length) {
          return fail(res, 403, 'NOT_YOUR_STICKER',
            'That sticker is not in your chats');
        }
      }
    }
    const { rows } = await query(
      'UPDATE users SET name_sticker = $1 WHERE id = $2 RETURNING *',
      [value, req.userId]);
    return res.json({ ok: true, user: publicUser(rows[0], { includeEmail: true }) });
  }));


  // 0.01.161 decoration shop / collection / favorites / admin assign.
  app.get('/api/decorations', auth, wrap(async (req, res) => {
    const me = await getUserById(req.userId);
    const owned = await query(
      `SELECT deco_id, source, expires_at FROM user_decorations WHERE user_id = $1
         AND (expires_at IS NULL OR expires_at > now())`, [req.userId]).catch(() => ({ rows: [] }));
    const favs = await query('SELECT deco_id FROM deco_favorites WHERE user_id = $1',
      [req.userId]).catch(() => ({ rows: [] }));
    const usage = await query('SELECT deco_id, uses FROM deco_usage').catch(() => ({ rows: [] }));
    const ownedIds = new Set(owned.rows.map((r) => r.deco_id));
    const favIds = new Set(favs.rows.map((r) => r.deco_id));
    const uses = Object.fromEntries(usage.rows.map((r) => [r.deco_id, Number(r.uses)]));
    const premium = isPremiumUser(me);
    return res.json({ ok: true, premium, current: me.avatar_decoration || null,
      decorations: allProfileStickers().map((d) => ({ ...d,
        owned: ownedIds.has(d.id) || d.premiumOnly === false || premium,
        favorite: favIds.has(d.id), uses: uses[d.id] || 0 })) });
  }));
  app.post('/api/decorations/:id/favorite', auth, wrap(async (req, res) => {
    const deco = profileStickerById(String(req.params.id));
    if (!deco) return fail(res, 404, 'NOT_FOUND', 'Decoration not found');
    const cur = await query('SELECT deco_id FROM deco_favorites WHERE user_id = $1 AND deco_id = $2',
      [req.userId, deco.id]);
    if (cur.rows[0]) {
      await query('DELETE FROM deco_favorites WHERE user_id = $1 AND deco_id = $2', [req.userId, deco.id]);
      return res.json({ ok: true, favorite: false });
    }
    await query('INSERT INTO deco_favorites (user_id, deco_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
      [req.userId, deco.id]);
    return res.json({ ok: true, favorite: true });
  }));
  app.post('/api/admin/decorations/:id/assign', auth, requireAdmin, wrap(async (req, res) => {
    const deco = profileStickerById(String(req.params.id));
    if (!deco) return fail(res, 404, 'NOT_FOUND', 'Decoration not found');
    const targetId = parseId(req.body.userId);
    if (!targetId) return fail(res, 400, 'VALIDATION', 'userId is required');
    const days = Number(req.body.durationDays || 0);
    const expires = days > 0 ? new Date(Date.now() + days * 86400e3).toISOString() : null;
    if (req.body.remove) {
      await query('DELETE FROM user_decorations WHERE user_id = $1 AND deco_id = $2', [targetId, deco.id]);
      ownedDecoSet.delete(targetId + ':' + deco.id);
      return res.json({ ok: true, removed: true });
    }
    await query(`INSERT INTO user_decorations (user_id, deco_id, source, expires_at)
      VALUES ($1,$2,'admin',$3) ON CONFLICT (user_id, deco_id)
      DO UPDATE SET source='admin', expires_at=EXCLUDED.expires_at`, [targetId, deco.id, expires]);
    ownedDecoSet.add(targetId + ':' + deco.id);
    await notify(targetId, req.userId, 'badge', null, null, null,
      { title: `New decoration: ${deco.name}`, body: 'Open Avatar decorations to equip it.' });
    return res.json({ ok: true, expiresAt: expires });
  }));

  // ---------- 0.01.161 AI Animated Avatar Creator (admin) ----------
  const animAvatarShape = (r) => ({
    id: Number(r.id), name: r.name, description: r.description || '',
    category: r.category || 'animated', premiumOnly: Boolean(r.premium_only),
    status: r.status, originalUrl: r.original_url, cutoutUrl: r.cutout_url,
    animatedUrl: r.animated_url, thumbnailUrl: r.thumbnail_url,
    format: r.format, settings: r.settings || {},
    stickerId: r.sticker_id, createdAt: r.created_at, updatedAt: r.updated_at,
  });
  async function syncAnimAvatarSticker(row) {
    const stickerId = 'anim-avatar-' + row.id;
    if (row.status === 'published' && row.animated_url) {
      await query(`INSERT INTO profile_stickers
          (id, name, kind, colors, image_url, position, size, animation, premium_only, active, sort_order, created_by)
        VALUES ($1,$2,'image','["#a855f7","#6366f1","#ec4899"]',$3,'center',135,'none',$4,TRUE,-10,$5)
        ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, image_url=EXCLUDED.image_url,
          premium_only=EXCLUDED.premium_only, active=TRUE, updated_at=now()`,
        [stickerId, row.name, row.animated_url, Boolean(row.premium_only), row.created_by]);
    } else {
      await query('UPDATE profile_stickers SET active=FALSE, updated_at=now() WHERE id=$1',
        [stickerId]).catch(() => {});
    }
    await query('UPDATE animated_avatars SET sticker_id=$1 WHERE id=$2', [stickerId, row.id]);
    await query(`INSERT INTO shop_items
        (slug, name, description, category, price_coins, premium_only, status,
         image_url, effect, equip_type, equip_id)
      VALUES ($1,$2,$3,'avatar',$4,$5,$6,$7,'animated','animated_avatar',$8)
      ON CONFLICT (slug) DO UPDATE SET name=EXCLUDED.name,
        description=EXCLUDED.description, premium_only=EXCLUDED.premium_only,
        status=EXCLUDED.status, image_url=EXCLUDED.image_url, updated_at=now()`,
      ['anim-avatar-' + row.id, row.name, row.description || 'Animated avatar',
       row.premium_only ? 500 : 0, Boolean(row.premium_only),
       row.status === 'published' ? 'published' : 'hidden',
       row.thumbnail_url || row.animated_url, stickerId]).catch(() => {});
    await refreshProfileStickers();
    return stickerId;
  }
  app.get('/api/admin/animated-avatars', auth, requireAdmin, wrap(async (req, res) => {
    const { rows } = await query('SELECT * FROM animated_avatars ORDER BY updated_at DESC, id DESC LIMIT 200');
    return res.json({ ok: true, avatars: rows.map(animAvatarShape) });
  }));
  app.post('/api/admin/animated-avatars', auth, requireAdmin, wrap(async (req, res) => {
    const b = req.body || {};
    const name = String(b.name || '').trim().slice(0, 60);
    if (!name) return fail(res, 400, 'VALIDATION', 'name is required');
    const status = ['draft', 'pending', 'published', 'rejected', 'unpublished'].includes(b.status)
      ? b.status : 'draft';
    const { rows } = await query(`INSERT INTO animated_avatars
        (name, description, category, premium_only, status, original_url, cutout_url,
         animated_url, thumbnail_url, format, settings, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [name, String(b.description || '').slice(0, 300), String(b.category || 'animated').slice(0, 40),
       Boolean(b.premiumOnly), status, b.originalUrl || null, b.cutoutUrl || null,
       b.animatedUrl || null, b.thumbnailUrl || null,
       ['apng', 'gif', 'webp'].includes(b.format) ? b.format : null,
       JSON.stringify(b.settings || {}), req.userId]);
    const stickerId = await syncAnimAvatarSticker(rows[0]);
    return res.status(201).json({ ok: true, avatar: { ...animAvatarShape(rows[0]), stickerId } });
  }));
  app.patch('/api/admin/animated-avatars/:id', auth, requireAdmin, wrap(async (req, res) => {
    const id = parseId(req.params.id);
    const b = req.body || {};
    const cur = await query('SELECT * FROM animated_avatars WHERE id=$1', [id]);
    if (!cur.rows[0]) return fail(res, 404, 'NOT_FOUND', 'Animated avatar not found');
    const r = cur.rows[0];
    const status = ['draft', 'pending', 'published', 'rejected', 'unpublished'].includes(b.status)
      ? b.status : r.status;
    if (status === 'published' && !(b.animatedUrl || r.animated_url)) {
      return fail(res, 400, 'VALIDATION', 'Export the animation before publishing');
    }
    const { rows } = await query(`UPDATE animated_avatars SET
        name=$2, description=$3, category=$4, premium_only=$5, status=$6,
        original_url=$7, cutout_url=$8, animated_url=$9, thumbnail_url=$10,
        format=$11, settings=$12, updated_at=now() WHERE id=$1 RETURNING *`,
      [id, String(b.name || r.name).trim().slice(0, 60),
       String(b.description !== undefined ? b.description : r.description || '').slice(0, 300),
       String(b.category || r.category).slice(0, 40),
       b.premiumOnly !== undefined ? Boolean(b.premiumOnly) : r.premium_only,
       status, b.originalUrl || r.original_url, b.cutoutUrl || r.cutout_url,
       b.animatedUrl || r.animated_url, b.thumbnailUrl || r.thumbnail_url,
       ['apng', 'gif', 'webp'].includes(b.format) ? b.format : r.format,
       JSON.stringify(b.settings || r.settings || {})]);
    const stickerId = await syncAnimAvatarSticker(rows[0]);
    return res.json({ ok: true, avatar: { ...animAvatarShape(rows[0]), stickerId } });
  }));
  app.delete('/api/admin/animated-avatars/:id', auth, requireAdmin, wrap(async (req, res) => {
    const id = parseId(req.params.id);
    await query('DELETE FROM profile_stickers WHERE id=$1', ['anim-avatar-' + id]).catch(() => {});
    const { rows } = await query('DELETE FROM animated_avatars WHERE id=$1 RETURNING id', [id]);
    if (!rows[0]) return fail(res, 404, 'NOT_FOUND', 'Animated avatar not found');
    await refreshProfileStickers();
    return res.json({ ok: true, deleted: true });
  }));


  // ---------- 0.01.161 FCM token registration / status ----------
  app.post('/api/fcm/token', auth, wrap(async (req, res) => {
    const token = String(req.body.token || '').trim();
    if (token.length < 20 || token.length > 4096) {
      return fail(res, 400, 'VALIDATION', 'token is required');
    }
    await query(`INSERT INTO fcm_tokens (token, user_id, platform)
      VALUES ($1,$2,$3) ON CONFLICT (token)
      DO UPDATE SET user_id=EXCLUDED.user_id, platform=EXCLUDED.platform, updated_at=now()`,
      [token, req.userId, String(req.body.platform || 'android').slice(0, 20)]);
    return res.json({ ok: true, configured: fcmConfigured() });
  }));
  app.delete('/api/fcm/token', auth, wrap(async (req, res) => {
    await query('DELETE FROM fcm_tokens WHERE token = $1 AND user_id = $2',
      [String(req.body.token || ''), req.userId]);
    return res.json({ ok: true });
  }));
  app.get('/api/fcm/status', auth, wrap(async (req, res) => {
    const { rows } = await query(
      'SELECT COUNT(*) AS c FROM fcm_tokens WHERE user_id = $1', [req.userId]);
    return res.json({ ok: true, configured: fcmConfigured(),
      tokenRegistered: Number(rows[0].c) > 0, tokens: Number(rows[0].c),
      fallback: 'long-poll' });
  }));


  // ---------- 0.01.161 Rivo Coin Shop ----------
  const SHOP_CATEGORIES = ['featured', 'avatar', 'banner', 'effects', 'decorations',
    'appearance', 'badges', 'chat', 'stickers', 'backgrounds', 'special'];
  async function coinBalance(userId, q = query) {
    const { rows } = await q(
      'SELECT balance FROM coin_balances WHERE user_id = $1', [userId]);
    return rows[0] ? Number(rows[0].balance) : 0;
  }
  async function coinChange(q, userId, delta, type, ref, note, actorId) {
    await q(`INSERT INTO coin_balances (user_id, balance) VALUES ($1, 0)
      ON CONFLICT (user_id) DO NOTHING`, [userId]);
    const { rows } = await q(
      `UPDATE coin_balances SET balance = balance + $2, updated_at = now()
       WHERE user_id = $1 AND balance + $2 >= 0 RETURNING balance`,
      [userId, delta]);
    if (!rows[0]) return null;
    const after = Number(rows[0].balance);
    await q(`INSERT INTO coin_transactions
        (user_id, delta, balance_after, type, ref, note, actor_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [userId, delta, after, type, ref || null, note || null, actorId || null]);
    return after;
  }
  const shopItemShape = (r, inv) => ({
    id: Number(r.id), slug: r.slug, name: r.name, description: r.description,
    category: r.category, priceCoins: Number(r.price_coins),
    premiumOnly: Boolean(r.premium_only), status: r.status,
    featured: Boolean(r.featured), limitedUntil: r.limited_until,
    purchaseLimit: r.purchase_limit, exclusive: Boolean(r.exclusive),
    imageUrl: r.image_url, videoUrl: r.video_url, effect: r.effect,
    colors: r.colors ? JSON.parse(r.colors) : null,
    equipType: r.equip_type, equipId: r.equip_id,
    owned: Boolean(inv), equipped: Boolean(inv && inv.equipped),
    source: inv ? inv.source : null, revoked: Boolean(inv && inv.revoked),
  });
  async function seedShopItems() {
    const items = [];
    const decoPrice = { basic: 0, seasonal: 50, premium: 300, animated: 400,
      gaming: 350, special: 500, classic: 250 };
    for (const d of AVATAR_DECORATIONS) {
      items.push({ slug: 'deco-' + d.id, name: d.name,
        description: (d.category || 'classic') + ' avatar decoration',
        category: d.category === 'animated' ? 'avatar' : 'decorations',
        price: decoPrice[d.category || 'classic'] ?? 250,
        premium: Boolean(d.premiumOnly), featured: Boolean(d.featured),
        effect: d.effect || d.kind, colors: d.colors,
        equipType: 'decoration', equipId: d.id });
    }
    const grad = (a, b, c) => `linear-gradient(135deg,${a},${b},${c})`;
    [['Galaxy Banner', grad('#312e81', '#7c3aed', '#ec4899'), 300, 'banner'],
     ['Sunset Banner', grad('#7c2d12', '#ea580c', '#facc15'), 200, 'banner'],
     ['Ocean Banner', grad('#082f49', '#0284c7', '#22d3ee'), 200, 'banner'],
     ['Forest Banner', grad('#052e16', '#16a34a', '#a3e635'), 150, 'banner'],
     ['Royal Banner', grad('#3b0764', '#a855f7', '#f59e0b'), 500, 'banner'],
     ['Animated Aurora Banner', grad('#0f172a', '#0ea5e9', '#a855f7'), 600, 'banner-animated'],
     ['Animated Fire Banner', grad('#450a0a', '#dc2626', '#f97316'), 600, 'banner-animated'],
     ['Pink Dream Banner', grad('#500724', '#ec4899', '#f9a8d4'), 250, 'banner'],
    ].forEach(([name, g, price, kind], i) => items.push({
      slug: 'banner-' + i, name, description: 'Profile banner',
      category: 'banner', price, premium: price >= 500, featured: i === 0,
      effect: kind, colors: null, equipType: 'banner', equipId: g }));
    [['Neon Effect', 'neon', 400], ['Fire Effect', 'fire', 500],
     ['Lightning Effect', 'lightning', 500], ['Galaxy Effect', 'galaxy', 600],
     ['Rainbow Effect', 'rainbow', 450], ['Golden Effect', 'gold', 700],
     ['Ice Effect', 'ice', 400], ['Pink Glow Effect', 'pink', 350],
    ].forEach(([name, fx, price]) => items.push({
      slug: 'effect-' + fx, name, description: 'Animated profile effect',
      category: 'effects', price, premium: true, featured: fx === 'galaxy',
      effect: fx, colors: null, equipType: 'profile_effect', equipId: fx }));
    [['Gold Name', '#f59e0b', 300], ['Pink Name', '#ec4899', 200],
     ['Cyan Name', '#22d3ee', 200], ['Purple Name', '#a855f7', 250],
     ['Green Name', '#22c55e', 150], ['Red Name', '#ef4444', 200],
     ['Rainbow Name', 'rainbow', 600], ['Diamond Name', '#a5f3fc', 500],
    ].forEach(([name, color, price]) => items.push({
      slug: 'namecolor-' + name.split(' ')[0].toLowerCase(), name,
      description: 'Name colour on your profile', category: 'appearance',
      price, premium: price >= 500, effect: color, colors: null,
      equipType: 'name_color', equipId: color }));
    [['Midnight Profile', grad('#020617', '#1e293b', '#334155'), 250],
     ['Purple Profile', grad('#2e1065', '#6d28d9', '#db2777'), 300],
     ['Ocean Profile', grad('#082f49', '#0369a1', '#2dd4bf'), 250],
    ].forEach(([name, g, price], i) => items.push({
      slug: 'profilebg-' + i, name, description: 'Profile background',
      category: 'appearance', price, effect: g, colors: null,
      equipType: 'profile_bg', equipId: g }));
    [['exclusive', 1000], ['event', 600], ['tournament', 800],
     ['special-contributor', 900], ['partner', 1500], ['supporter', 500],
    ].forEach(([badgeId, price]) => {
      const badge = BADGES.find((b) => b.id === badgeId);
      if (badge) items.push({ slug: 'badge-' + badgeId, name: badge.name + ' Badge',
        description: badge.description, category: 'badges', price,
        premium: true, featured: badgeId === 'exclusive', effect: badge.symbol,
        colors: badge.colors, equipType: 'badge', equipId: badgeId });
    });
    [['Blurple Chat Theme', 'blurple', 250], ['Pink Chat Theme', 'pink', 200],
     ['Galaxy Chat Theme', 'galaxy', 400], ['Forest Chat Theme', 'forest', 200],
     ['Sunset Chat Theme', 'sunset', 250], ['Midnight Chat Theme', 'midnight', 300],
    ].forEach(([name, theme, price]) => items.push({
      slug: 'chattheme-' + theme, name, description: 'Chat theme',
      category: 'chat', price, effect: theme, colors: null,
      equipType: 'chat_theme', equipId: theme }));
    [['Bubble Message Box', 'bubble', 200], ['Glass Message Box', 'glass', 300],
     ['Neon Message Box', 'neon', 350], ['Rounded Message Box', 'rounded', 150],
    ].forEach(([name, style, price]) => items.push({
      slug: 'msgbox-' + style, name, description: 'Message box style',
      category: 'chat', price, effect: style, colors: null,
      equipType: 'message_box', equipId: style }));
    [['Galaxy Chat Background', grad('#0f172a', '#312e81', '#7c3aed'), 300],
     ['Pink Chat Background', grad('#500724', '#9d174d', '#ec4899'), 200],
     ['Ocean Chat Background', grad('#082f49', '#075985', '#22d3ee'), 200],
    ].forEach(([name, g, price], i) => items.push({
      slug: 'chatbg-' + i, name, description: 'Chat background',
      category: 'chat', price, effect: g, colors: null,
      equipType: 'chat_bg', equipId: g }));
    [['Ghost Sticker Pack', 'ghost', 250], ['Cat Sticker Pack', 'cat', 250],
     ['Fire Emoji Pack', 'fire', 200], ['Heart Emoji Pack', 'heart', 200],
     ['Star Emoji Pack', 'star', 150], ['Animated Emoji Pack', 'animated', 400],
    ].forEach(([name, pack, price]) => items.push({
      slug: 'pack-' + pack, name, description: 'Stickers & emojis for chat',
      category: 'stickers', price, effect: pack, colors: null,
      equipType: name.includes('Emoji') ? 'emoji_pack' : 'sticker_pack',
      equipId: pack }));
    for (const it of items) {
      await query(`INSERT INTO shop_items
          (slug, name, description, category, price_coins, premium_only, featured,
           effect, colors, equip_type, equip_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
        ON CONFLICT (slug) DO NOTHING`,
        [it.slug, it.name, it.description, it.category, it.price,
         Boolean(it.premium), Boolean(it.featured), it.effect || null,
         it.colors ? JSON.stringify(it.colors) : null, it.equipType, it.equipId])
        .catch(() => {});
    }
  }
  seedShopItems().catch(() => {});

  app.get('/api/shop', auth, wrap(async (req, res) => {
    const category = String(req.query.category || 'all');
    const { rows } = await query(
      `SELECT i.*, inv.source, inv.equipped, inv.revoked,
              (inv.user_id IS NOT NULL) AS owned_row
       FROM shop_items i
       LEFT JOIN user_inventory inv ON inv.item_id = i.id AND inv.user_id = $1
       WHERE i.status = 'published' AND i.exclusive = false
       ORDER BY i.featured DESC, i.sort_order, i.price_coins, i.id`, [req.userId]);
    let items = rows.map((r) => shopItemShape(r,
      r.owned_row ? { source: r.source, equipped: r.equipped, revoked: r.revoked } : null));
    if (category === 'featured') items = items.filter((i) => i.featured);
    else if (category !== 'all') items = items.filter((i) => i.category === category);
    return res.json({ ok: true, balance: await coinBalance(req.userId),
      categories: SHOP_CATEGORIES, items });
  }));
  app.get('/api/coins', auth, wrap(async (req, res) => {
    const { rows } = await query(
      `SELECT * FROM coin_transactions WHERE user_id = $1 ORDER BY id DESC LIMIT 100`,
      [req.userId]);
    const daily = await query(
      `SELECT id FROM coin_transactions WHERE user_id = $1 AND type = 'daily_login'
         AND created_at >= $2 LIMIT 1`, [req.userId, new Date(new Date().setHours(0,0,0,0)).toISOString()]);
    return res.json({ ok: true, balance: await coinBalance(req.userId),
      dailyClaimed: Boolean(daily.rows[0]),
      transactions: rows.map((r) => ({ id: Number(r.id), delta: Number(r.delta),
        balanceAfter: Number(r.balance_after), type: r.type, ref: r.ref,
        note: r.note, createdAt: r.created_at })) });
  }));
  app.post('/api/coins/daily', auth, wrap(async (req, res) => {
    const daily = await query(
      `SELECT id FROM coin_transactions WHERE user_id = $1 AND type = 'daily_login'
         AND created_at >= $2 LIMIT 1`, [req.userId, new Date(new Date().setHours(0,0,0,0)).toISOString()]);
    if (daily.rows[0]) return fail(res, 409, 'ALREADY_CLAIMED', 'Daily coins already claimed today');
    const after = await coinChange(query, req.userId, 20, 'daily_login', null,
      'Daily login reward', null);
    return res.json({ ok: true, balance: after, earned: 20 });
  }));
  app.post('/api/coins/request', auth, wrap(async (req, res) => {
    const amount = Math.floor(Number(req.body.amount || 0));
    if (amount < 1 || amount > 100000) return fail(res, 400, 'VALIDATION', 'amount is not valid');
    const { rows } = await query(
      `INSERT INTO coin_requests (user_id, amount, note) VALUES ($1,$2,$3) RETURNING id`,
      [req.userId, amount, String(req.body.note || '').slice(0, 200)]);
    return res.status(201).json({ ok: true, requestId: Number(rows[0].id),
      note: 'Admin will review. Coins are not added until approved.' });
  }));
  app.post('/api/coins/gift', auth, wrap(async (req, res) => {
    const amount = Math.floor(Number(req.body.amount || 0));
    if (amount < 1 || amount > 10000) return fail(res, 400, 'VALIDATION', 'amount must be 1-10000');
    let target = null;
    if (req.body.username) {
      const { rows } = await query('SELECT * FROM users WHERE lower(username) = lower($1)',
        [String(req.body.username).replace(/^@/, '')]);
      target = rows[0];
    } else if (req.body.userId) target = await getUserById(parseId(req.body.userId));
    if (!target) return fail(res, 404, 'NOT_FOUND', 'User not found');
    if (Number(target.id) === Number(req.userId)) {
      return fail(res, 400, 'VALIDATION', 'You cannot gift coins to yourself');
    }
    const sentToday = await query(
      `SELECT COALESCE(SUM(-delta),0) AS total FROM coin_transactions
       WHERE user_id = $1 AND type = 'gift_sent' AND created_at >= $2`,
      [req.userId, new Date(new Date().setHours(0,0,0,0)).toISOString()]);
    if (Number(sentToday.rows[0].total) + amount > 1000) {
      return fail(res, 429, 'DAILY_LIMIT', 'Daily coin gift limit is 1000 coins');
    }
    const message = String(req.body.message || '').slice(0, 200);
    const result = await withTransaction(async (q) => {
      const after = await coinChange(q, req.userId, -amount, 'gift_sent',
        'user:' + target.id, message, target.id);
      if (after === null) return null;
      await coinChange(q, target.id, amount, 'gift_received',
        'user:' + req.userId, message, req.userId);
      return after;
    });
    if (result === null) return fail(res, 402, 'INSUFFICIENT_COINS', 'Not enough coins');
    await notify(target.id, req.userId, 'badge', null, null, null,
      { title: `You received ${amount} Rivo coins`,
        body: message || 'Open Coin Shop to see your balance.' }).catch(() => {});
    return res.json({ ok: true, balance: result, gifted: amount,
      to: { id: Number(target.id), username: target.username } });
  }));
  app.post('/api/shop/purchase', auth, wrap(async (req, res) => {
    const itemId = parseId(req.body.itemId);
    const { rows } = await query('SELECT * FROM shop_items WHERE id = $1', [itemId]);
    const item = rows[0];
    if (!item || item.status !== 'published') return fail(res, 404, 'NOT_FOUND', 'Item not available');
    if (item.limited_until && new Date(item.limited_until) < new Date()) {
      return fail(res, 410, 'EXPIRED', 'This limited item is no longer available');
    }
    const ban = await query(
      'SELECT 1 FROM item_bans WHERE user_id = $1 AND item_id = $2 AND active = true',
      [req.userId, itemId]);
    if (ban.rows[0]) return fail(res, 403, 'ITEM_BANNED', 'You cannot buy this item');
    const owned = await query(
      'SELECT * FROM user_inventory WHERE user_id = $1 AND item_id = $2',
      [req.userId, itemId]);
    if (owned.rows[0] && !owned.rows[0].revoked) {
      return fail(res, 409, 'ALREADY_OWNED', 'You already own this item');
    }
    if (item.purchase_limit) {
      const sold = await query(
        'SELECT COUNT(*) AS c FROM user_inventory WHERE item_id = $1', [itemId]);
      if (Number(sold.rows[0].c) >= Number(item.purchase_limit)) {
        return fail(res, 410, 'SOLD_OUT', 'This item is sold out');
      }
    }
    const price = Number(item.price_coins);
    const result = await withTransaction(async (q) => {
      const after = await coinChange(q, req.userId, -price, 'purchase',
        'item:' + item.id, item.name, null);
      if (after === null) return null;
      await q(`INSERT INTO user_inventory (user_id, item_id, source, revoked, revoke_reason)
        VALUES ($1,$2,$3,false,NULL)
        ON CONFLICT (user_id, item_id) DO UPDATE SET source=EXCLUDED.source,
          revoked=false, revoke_reason=NULL`,
        [req.userId, itemId, price === 0 ? 'free' : 'purchase']);
      if (item.equip_type === 'decoration') {
        await q(`INSERT INTO user_decorations (user_id, deco_id, source)
          VALUES ($1,$2,'shop') ON CONFLICT (user_id, deco_id) DO NOTHING`,
          [req.userId, item.equip_id]).catch(() => {});
        ownedDecoSet.add(req.userId + ':' + item.equip_id);
      }
      return after;
    });
    if (result === null) return fail(res, 402, 'INSUFFICIENT_COINS', 'Not enough coins');
    return res.json({ ok: true, balance: result, item: shopItemShape(item,
      { source: price === 0 ? 'free' : 'purchase', equipped: false }) });
  }));
  app.get('/api/inventory', auth, wrap(async (req, res) => {
    const { rows } = await query(
      `SELECT i.*, inv.source, inv.equipped, inv.revoked, inv.created_at AS owned_at
       FROM user_inventory inv JOIN shop_items i ON i.id = inv.item_id
       WHERE inv.user_id = $1 ORDER BY inv.created_at DESC`, [req.userId]);
    return res.json({ ok: true, balance: await coinBalance(req.userId),
      items: rows.map((r) => ({ ...shopItemShape(r,
        { source: r.source, equipped: r.equipped, revoked: r.revoked }),
        ownedAt: r.owned_at })) });
  }));
  app.post('/api/shop/equip', auth, wrap(async (req, res) => {
    const itemId = parseId(req.body.itemId);
    const equip = req.body.equip !== false;
    const { rows } = await query(
      `SELECT i.*, inv.revoked FROM user_inventory inv
       JOIN shop_items i ON i.id = inv.item_id
       WHERE inv.user_id = $1 AND inv.item_id = $2`, [req.userId, itemId]);
    const item = rows[0];
    if (!item) return fail(res, 404, 'NOT_FOUND', 'You do not own this item');
    if (item.revoked) return fail(res, 403, 'REVOKED', 'This item was revoked by admin');
    const meRow = await getUserById(req.userId);
    if (equip) {
      await query(`UPDATE user_inventory SET equipped = false
        WHERE user_id = $1 AND item_id IN
          (SELECT id FROM shop_items WHERE equip_type = $2)`,
        [req.userId, item.equip_type]);
    }
    await query('UPDATE user_inventory SET equipped = $3 WHERE user_id = $1 AND item_id = $2',
      [req.userId, itemId, equip]);
    const v = equip ? item.equip_id : null;
    if (item.equip_type === 'decoration' || item.equip_type === 'animated_avatar') {
      await query('UPDATE users SET avatar_decoration = $1 WHERE id = $2', [v, req.userId]);
    } else if (item.equip_type === 'banner') {
      await query('UPDATE users SET cover_url = $1 WHERE id = $2',
        [equip ? 'gradient:' + item.equip_id : null, req.userId]);
    } else if (item.equip_type === 'banner_video') {
      await query('UPDATE users SET profile_bg_video = $1 WHERE id = $2',
        [equip ? item.video_url : null, req.userId]);
    } else if (item.equip_type === 'profile_effect') {
      await query('UPDATE users SET profile_effect = $1 WHERE id = $2', [v, req.userId]);
    } else if (item.equip_type === 'name_color') {
      await query('UPDATE users SET name_color = $1 WHERE id = $2', [v, req.userId]);
    } else if (item.equip_type === 'profile_bg') {
      await query('UPDATE users SET profile_bg = $1 WHERE id = $2', [v, req.userId]);
    } else if (item.equip_type === 'badge' && equip) {
      await query(`INSERT INTO user_badges (user_id, badge_id, status, claimed_at)
        VALUES ($1,$2,'claimed',now())
        ON CONFLICT (user_id, badge_id) DO UPDATE SET status='claimed', claimed_at=now()`,
        [req.userId, item.equip_id]).catch(() => {});
    } else if (['chat_theme', 'message_box', 'chat_bg', 'chat_bg_video',
        'sticker_pack', 'emoji_pack'].includes(item.equip_type)) {
      const settings = await getUserSettings(req.userId).catch(() => ({}));
      const key = { chat_theme: 'chatTheme', message_box: 'messageBoxStyle',
        chat_bg: 'chatWallpaper', chat_bg_video: 'chatBgVideo',
        sticker_pack: 'stickerPack', emoji_pack: 'emojiPack' }[item.equip_type];
      settings[key] = equip ? (item.equip_type === 'chat_bg_video'
        ? item.video_url : item.equip_id) : '';
      await saveUserSettings(req.userId, settings).catch(() => {});
    }
    const fresh = await getUserById(req.userId);
    return res.json({ ok: true, equipped: equip,
      user: publicUser(fresh, { includeEmail: true }) });
  }));

  // ---------- Shop admin: items, coins, gifts, bans ----------
  function parseShopItemInput(b, existing) {
    const pick = (k, fb) => (b[k] === undefined ? fb : b[k]);
    const name = String(pick('name', existing ? existing.name : '')).trim().slice(0, 80);
    if (!name) return { error: 'name is required' };
    const category = String(pick('category', existing ? existing.category : 'special'));
    if (!SHOP_CATEGORIES.includes(category) || category === 'featured') {
      return { error: 'category is not valid' };
    }
    const price = Math.floor(Number(pick('priceCoins',
      existing ? existing.price_coins : 0)));
    if (!Number.isFinite(price) || price < 0 || price > 1000000) {
      return { error: 'priceCoins is not valid' };
    }
    const status = String(pick('status', existing ? existing.status : 'published'));
    if (!['published', 'hidden', 'archived'].includes(status)) {
      return { error: 'status is not valid' };
    }
    const equipType = String(pick('equipType', existing ? existing.equip_type : 'decoration'));
    if (!['decoration', 'animated_avatar', 'banner', 'banner_video',
        'profile_effect', 'name_color', 'profile_bg', 'badge', 'chat_theme',
        'message_box', 'chat_bg', 'chat_bg_video', 'sticker_pack',
        'emoji_pack'].includes(equipType)) return { error: 'equipType is not valid' };
    return { name, category, price, status, equipType,
      description: String(pick('description', existing ? existing.description : '')).slice(0, 400),
      premiumOnly: Boolean(pick('premiumOnly', existing ? existing.premium_only : false)),
      featured: Boolean(pick('featured', existing ? existing.featured : false)),
      exclusive: Boolean(pick('exclusive', existing ? existing.exclusive : false)),
      limitedUntil: pick('limitedUntil', existing ? existing.limited_until : null) || null,
      purchaseLimit: pick('purchaseLimit', existing ? existing.purchase_limit : null) || null,
      imageUrl: pick('imageUrl', existing ? existing.image_url : null) || null,
      videoUrl: pick('videoUrl', existing ? existing.video_url : null) || null,
      effect: pick('effect', existing ? existing.effect : null) || null,
      equipId: pick('equipId', existing ? existing.equip_id : null) || null };
  }
  app.get('/api/admin/shop/items', auth, requireAdmin, wrap(async (req, res) => {
    const { rows } = await query(
      `SELECT i.*, (SELECT COUNT(*) FROM user_inventory inv WHERE inv.item_id = i.id) AS owners
       FROM shop_items i ORDER BY i.category, i.id`);
    return res.json({ ok: true, items: rows.map((r) => ({
      ...shopItemShape(r, null), owners: Number(r.owners) })) });
  }));
  app.post('/api/admin/shop/items', auth, requireAdmin, wrap(async (req, res) => {
    const input = parseShopItemInput(req.body || {}, null);
    if (input.error) return fail(res, 400, 'VALIDATION', input.error);
    const slug = 'custom-' + Date.now().toString(36) + '-'
      + Math.random().toString(36).slice(2, 7);
    const { rows } = await query(`INSERT INTO shop_items
        (slug, name, description, category, price_coins, premium_only, status,
         featured, exclusive, limited_until, purchase_limit, image_url, video_url,
         effect, equip_type, equip_id, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`,
      [slug, input.name, input.description, input.category, input.price,
       input.premiumOnly, input.status, input.featured, input.exclusive,
       input.limitedUntil, input.purchaseLimit, input.imageUrl, input.videoUrl,
       input.effect, input.equipType, input.equipId, req.userId]);
    return res.status(201).json({ ok: true, item: shopItemShape(rows[0], null) });
  }));
  app.patch('/api/admin/shop/items/:id', auth, requireAdmin, wrap(async (req, res) => {
    const id = parseId(req.params.id);
    const cur = await query('SELECT * FROM shop_items WHERE id = $1', [id]);
    if (!cur.rows[0]) return fail(res, 404, 'NOT_FOUND', 'Item not found');
    const input = parseShopItemInput(req.body || {}, cur.rows[0]);
    if (input.error) return fail(res, 400, 'VALIDATION', input.error);
    const { rows } = await query(`UPDATE shop_items SET name=$2, description=$3,
        category=$4, price_coins=$5, premium_only=$6, status=$7, featured=$8,
        exclusive=$9, limited_until=$10, purchase_limit=$11, image_url=$12,
        video_url=$13, effect=$14, equip_type=$15, equip_id=$16, updated_at=now()
      WHERE id=$1 RETURNING *`,
      [id, input.name, input.description, input.category, input.price,
       input.premiumOnly, input.status, input.featured, input.exclusive,
       input.limitedUntil, input.purchaseLimit, input.imageUrl, input.videoUrl,
       input.effect, input.equipType, input.equipId]);
    return res.json({ ok: true, item: shopItemShape(rows[0], null) });
  }));
  app.delete('/api/admin/shop/items/:id', auth, requireAdmin, wrap(async (req, res) => {
    const id = parseId(req.params.id);
    if (req.query.hard === '1') {
      await query('DELETE FROM shop_items WHERE id = $1', [id]);
      return res.json({ ok: true, deleted: true });
    }
    await query("UPDATE shop_items SET status='archived', updated_at=now() WHERE id=$1", [id]);
    return res.json({ ok: true, archived: true });
  }));
  app.post('/api/admin/coins/grant', auth, requireAdmin, wrap(async (req, res) => {
    const targetId = parseId(req.body.userId);
    const amount = Math.floor(Number(req.body.amount || 0));
    if (!targetId || !amount || Math.abs(amount) > 1000000) {
      return fail(res, 400, 'VALIDATION', 'userId and non-zero amount required');
    }
    const after = await coinChange(query, targetId, amount,
      amount > 0 ? 'admin_grant' : 'admin_deduct', null,
      String(req.body.note || '').slice(0, 200), req.userId);
    if (after === null) return fail(res, 402, 'INSUFFICIENT_COINS', 'Balance too low to deduct');
    if (amount > 0) await notify(targetId, req.userId, 'badge', null, null, null,
      { title: `You received ${amount} Rivo coins`, body: 'From Rivo admin.' }).catch(() => {});
    return res.json({ ok: true, balance: after });
  }));
  app.get('/api/admin/coins/requests', auth, requireAdmin, wrap(async (req, res) => {
    const { rows } = await query(
      `SELECT r.*, u.username, u.name FROM coin_requests r
       JOIN users u ON u.id = r.user_id ORDER BY r.id DESC LIMIT 100`);
    return res.json({ ok: true, requests: rows.map((r) => ({
      id: Number(r.id), userId: Number(r.user_id), username: r.username,
      name: r.name, amount: Number(r.amount), note: r.note, status: r.status,
      createdAt: r.created_at })) });
  }));
  app.post('/api/admin/coins/requests/:id/decide', auth, requireAdmin, wrap(async (req, res) => {
    const id = parseId(req.params.id);
    const approve = Boolean(req.body.approve);
    const { rows } = await query(
      `UPDATE coin_requests SET status=$2, decided_by=$3, decided_at=now()
       WHERE id=$1 AND status='pending' RETURNING *`,
      [id, approve ? 'approved' : 'rejected', req.userId]);
    if (!rows[0]) return fail(res, 404, 'NOT_FOUND', 'Pending request not found');
    if (approve) {
      await coinChange(query, rows[0].user_id, Number(rows[0].amount),
        'admin_grant', 'request:' + id, 'Coin request approved', req.userId);
      await notify(rows[0].user_id, req.userId, 'badge', null, null, null,
        { title: `You received ${rows[0].amount} Rivo coins`,
          body: 'Your coin request was approved.' }).catch(() => {});
    }
    return res.json({ ok: true, status: rows[0].status });
  }));
  async function findGiftTarget(body) {
    if (body.username) {
      const { rows } = await query('SELECT * FROM users WHERE lower(username) = lower($1)',
        [String(body.username).replace(/^@/, '')]);
      return rows[0] || null;
    }
    if (body.email) {
      const { rows } = await query('SELECT * FROM users WHERE lower(email) = lower($1)',
        [String(body.email)]);
      return rows[0] || null;
    }
    if (body.userId) return getUserById(parseId(body.userId));
    return null;
  }
  app.post('/api/admin/shop/gift', auth, requireAdmin, wrap(async (req, res) => {
    const target = await findGiftTarget(req.body || {});
    if (!target) return fail(res, 404, 'NOT_FOUND', 'User not found');
    const itemId = parseId(req.body.itemId);
    const { rows } = await query('SELECT * FROM shop_items WHERE id = $1', [itemId]);
    if (!rows[0]) return fail(res, 404, 'NOT_FOUND', 'Item not found');
    const owned = await query(
      'SELECT * FROM user_inventory WHERE user_id = $1 AND item_id = $2',
      [target.id, itemId]);
    if (owned.rows[0] && !owned.rows[0].revoked) {
      return fail(res, 409, 'ALREADY_OWNED', 'User already owns this item (duplicate gift prevented)');
    }
    await query(`INSERT INTO user_inventory (user_id, item_id, source, revoked, revoke_reason)
      VALUES ($1,$2,'gift',false,NULL)
      ON CONFLICT (user_id, item_id) DO UPDATE SET source='gift', revoked=false, revoke_reason=NULL`,
      [target.id, itemId]);
    if (rows[0].equip_type === 'decoration') {
      await query(`INSERT INTO user_decorations (user_id, deco_id, source)
        VALUES ($1,$2,'gift') ON CONFLICT (user_id, deco_id) DO NOTHING`,
        [target.id, rows[0].equip_id]).catch(() => {});
      ownedDecoSet.add(target.id + ':' + rows[0].equip_id);
    }
    const message = String(req.body.message || '').slice(0, 200);
    await query(`INSERT INTO item_gifts (from_user_id, to_user_id, item_id, message)
      VALUES ($1,$2,$3,$4)`, [req.userId, target.id, itemId, message]);
    await notify(target.id, req.userId, 'badge', null, null, null,
      { title: `Gift: ${rows[0].name}`,
        body: message || 'Open Inventory in Coin Shop to equip it.' }).catch(() => {});
    return res.json({ ok: true, gifted: rows[0].name,
      to: { id: Number(target.id), username: target.username } });
  }));
  app.get('/api/admin/shop/gifts', auth, requireAdmin, wrap(async (req, res) => {
    const { rows } = await query(
      `SELECT g.*, i.name AS item_name, u.username AS to_username
       FROM item_gifts g JOIN shop_items i ON i.id = g.item_id
       JOIN users u ON u.id = g.to_user_id ORDER BY g.id DESC LIMIT 100`);
    return res.json({ ok: true, gifts: rows.map((r) => ({ id: Number(r.id),
      item: r.item_name, to: r.to_username, message: r.message,
      createdAt: r.created_at })) });
  }));
  app.post('/api/admin/shop/ban', auth, requireAdmin, wrap(async (req, res) => {
    const target = await findGiftTarget(req.body || {});
    if (!target) return fail(res, 404, 'NOT_FOUND', 'User not found');
    const itemId = parseId(req.body.itemId);
    const action = String(req.body.action || 'ban');
    const reason = String(req.body.reason || '').slice(0, 200);
    if (action === 'ban' || action === 'revoke') {
      await query(`INSERT INTO item_bans (user_id, item_id, reason, active, created_by)
        VALUES ($1,$2,$3,true,$4)
        ON CONFLICT (user_id, item_id) DO UPDATE SET reason=EXCLUDED.reason, active=true`,
        [target.id, itemId, reason, req.userId]);
      await query(`UPDATE user_inventory SET revoked=true, equipped=false, revoke_reason=$3
        WHERE user_id=$1 AND item_id=$2`, [target.id, itemId, reason]);
    } else if (action === 'restore') {
      await query('UPDATE item_bans SET active=false WHERE user_id=$1 AND item_id=$2',
        [target.id, itemId]);
      await query(`UPDATE user_inventory SET revoked=false, revoke_reason=NULL
        WHERE user_id=$1 AND item_id=$2`, [target.id, itemId]);
    } else return fail(res, 400, 'VALIDATION', 'action must be ban, revoke or restore');
    await query(`INSERT INTO admin_audit_log
        (actor_id, actor_username, action, target_type, detail)
      VALUES ($1,$2,$3,'shop_item',$4)`,
      [req.userId, req.user.username, 'shop_' + action,
       JSON.stringify({ userId: Number(target.id), itemId, reason })]).catch(() => {});
    return res.json({ ok: true, action });
  }));

  app.get('/api/admin/decorations/stats', auth, requireAdmin, wrap(async (req, res) => {
    const usage = await query('SELECT deco_id, uses FROM deco_usage ORDER BY uses DESC LIMIT 100')
      .catch(() => ({ rows: [] }));
    const grants = await query(
      `SELECT deco_id, source, COUNT(*) AS c FROM user_decorations GROUP BY deco_id, source`)
      .catch(() => ({ rows: [] }));
    return res.json({ ok: true,
      usage: usage.rows.map((r) => ({ decoId: r.deco_id, uses: Number(r.uses) })),
      grants: grants.rows.map((r) => ({ decoId: r.deco_id, source: r.source, count: Number(r.c) })) });
  }));

  // Group level icon (original glow shield, tier colours). Display
  // only on groups — not a user badge, cannot be claimed or pinned.
  app.get('/group-level/:name', (req, res) => {
    const m = String(req.params.name || '').match(/^(\d{1,3})\.svg$/);
    if (!m) return res.status(404).end();
    res.set('Cache-Control', 'public, max-age=86400');
    return res.type('image/svg+xml').send(groupLevelSvg(Number(m[1])));
  });


  // 0.01.157: house choice, badge history, admin custom badges.
  app.post('/api/me/badge-house', auth, wrap(async (req, res) => {
    const house = String(req.body.house || '');
    if (!['house-bravery', 'house-brilliance', 'house-balance'].includes(house)) {
      return fail(res, 400, 'VALIDATION', 'Choose a house');
    }
    const badge = BADGE_BY_ID[house];
    for (const other of ['house-bravery', 'house-brilliance', 'house-balance']) {
      if (other !== house) {
        await query(`INSERT INTO user_badges (user_id, badge_id, status, source)
          VALUES ($1, $2, 'taken', 'house') ON CONFLICT (user_id, badge_id)
          DO UPDATE SET status = 'taken', source = 'house'`, [req.userId, other]);
      }
    }
    await grantBadge(req.userId, badge, 'house');
    await saveUserSettings(req.userId, { badgeHouse: house });
    await query('INSERT INTO badge_history (user_id, badge_id, action, actor_id) VALUES ($1,$2,$3,$4)',
      [req.userId, house, 'house', req.userId]).catch(() => {});
    return res.json({ ok: true, house });
  }));
  app.get('/api/me/badge-history', auth, wrap(async (req, res) => {
    const { rows } = await query(
      `SELECT badge_id, action, created_at FROM badge_history
       WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100`, [req.userId]).catch(() => ({ rows: [] }));
    const earned = await query(
      `SELECT badge_id, status, source, earned_at, claimed_at, expires_at
       FROM user_badges WHERE user_id = $1 ORDER BY earned_at DESC NULLS LAST`, [req.userId]);
    return res.json({ ok: true,
      history: rows.map((r) => ({ badgeId: r.badge_id, action: r.action, createdAt: r.created_at })),
      collection: earned.rows.map((r) => ({ badgeId: r.badge_id, status: r.status,
        source: r.source, earnedAt: r.earned_at, claimedAt: r.claimed_at, expiresAt: r.expires_at })) });
  }));
  app.get('/api/admin/custom-badges', auth, requireAdmin, wrap(async (req, res) => {
    const { rows } = await query('SELECT * FROM custom_badges ORDER BY created_at DESC');
    const counts = await query(
      `SELECT badge_id, COUNT(*) AS c FROM user_badges
       WHERE status IN ('claimed','claimable') GROUP BY badge_id`).catch(() => ({ rows: [] }));
    const byId = Object.fromEntries(counts.rows.map((r) => [r.badge_id, Number(r.c)]));
    return res.json({ badges: rows.map((r) => ({ ...r, holders: byId[r.id] || 0 })) });
  }));
  app.post('/api/admin/custom-badges', auth, requireAdmin, wrap(async (req, res) => {
    const name = String(req.body.name || '').trim().slice(0, 60);
    if (!name) return fail(res, 400, 'VALIDATION', 'name is required');
    const id = 'custom-' + name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40)
      + '-' + Date.now().toString(36);
    const iconUrl = typeof req.body.iconUrl === 'string'
      && (req.body.iconUrl.startsWith('https://') || req.body.iconUrl.startsWith('data:image/'))
      ? req.body.iconUrl.slice(0, 900000) : null;
    const { rows } = await query(
      `INSERT INTO custom_badges (id, name, description, icon_url, color, category, rarity, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [id, name, String(req.body.description || '').slice(0, 200), iconUrl,
       String(req.body.color || '#16a34a').slice(0, 20),
       String(req.body.category || 'special').slice(0, 30),
       String(req.body.rarity || 'rare').slice(0, 20), req.userId]);
    return res.status(201).json({ ok: true, badge: rows[0] });
  }));
  app.patch('/api/admin/custom-badges/:id', auth, requireAdmin, wrap(async (req, res) => {
    const { rows } = await query(
      `UPDATE custom_badges SET
         name = COALESCE($1, name), description = COALESCE($2, description),
         color = COALESCE($3, color), category = COALESCE($4, category),
         rarity = COALESCE($5, rarity), active = COALESCE($6, active)
       WHERE id = $7 RETURNING *`,
      [req.body.name ? String(req.body.name).slice(0, 60) : null,
       req.body.description !== undefined ? String(req.body.description).slice(0, 200) : null,
       req.body.color || null, req.body.category || null, req.body.rarity || null,
       typeof req.body.active === 'boolean' ? req.body.active : null, req.params.id]);
    if (!rows[0]) return fail(res, 404, 'NOT_FOUND', 'Badge not found');
    return res.json({ ok: true, badge: rows[0] });
  }));
  app.delete('/api/admin/custom-badges/:id', auth, requireAdmin, wrap(async (req, res) => {
    await query('DELETE FROM custom_badges WHERE id = $1', [req.params.id]);
    await query('DELETE FROM user_badges WHERE badge_id = $1', [req.params.id]);
    return res.json({ ok: true });
  }));
  app.post('/api/admin/custom-badges/:id/assign', auth, requireAdmin, wrap(async (req, res) => {
    const targetId = parseId(req.body.userId);
    if (!targetId) return fail(res, 400, 'VALIDATION', 'userId is required');
    const { rows: cb } = await query('SELECT * FROM custom_badges WHERE id = $1', [req.params.id]);
    if (!cb[0]) return fail(res, 404, 'NOT_FOUND', 'Badge not found');
    const days = Number(req.body.durationDays || 0);
    const expires = days > 0 ? new Date(Date.now() + days * 86400e3).toISOString() : null;
    await query(
      `INSERT INTO user_badges (user_id, badge_id, status, source, expires_at)
       VALUES ($1,$2,'claimable','admin',$3)
       ON CONFLICT (user_id, badge_id) DO UPDATE SET status='claimable', source='admin', expires_at=EXCLUDED.expires_at`,
      [targetId, req.params.id, expires]);
    await notify(targetId, req.userId, 'badge', null, null, null,
      { badgeId: req.params.id, title: `New badge: ${cb[0].name}`,
        body: `${cb[0].description}. Tap Claim to add it to your profile.` });
    await query('INSERT INTO badge_history (user_id, badge_id, action, actor_id) VALUES ($1,$2,$3,$4)',
      [targetId, req.params.id, 'assign', req.userId]).catch(() => {});
    return res.json({ ok: true, expiresAt: expires });
  }));

  // Admin/owner badge control on another user:
  //  grant  = claimable + claim notification
  //  revoke/remove = badge removed from that user (tombstone row so a
  //    rule badge is not auto re-granted on their next badge check)
  //  take   = remove from that user AND add claimed to the admin/owner
  app.post('/api/admin/users/:id/badges', auth, requireAdmin, wrap(async (req, res) => {
    const badge = BADGE_BY_ID[String((req.body || {}).badgeId || '')];
    if (!badge) return fail(res, 404, 'NOT_FOUND', 'Badge not found');
    let action = String((req.body || {}).action || 'grant').toLowerCase();
    if (action === 'remove') action = 'revoke';
    if (action === 'transfer') action = 'take';
    if (!['grant', 'revoke', 'take'].includes(action)) {
      return fail(res, 400, 'VALIDATION', 'action must be grant, revoke, remove or take');
    }
    const target = await adminTargetUser(req, res);
    if (!target) return undefined;
    if (action === 'take' && Number(target.id) === Number(req.userId)) {
      return fail(res, 400, 'VALIDATION', 'You already own your own badges');
    }
    if (action === 'revoke' || action === 'take') {
      const { rows: had } = await query(
        `SELECT * FROM user_badges WHERE user_id = $1 AND badge_id = $2
         AND status IN ('claimed', 'claimable')`, [target.id, badge.id]);
      if (!had.length) {
        return fail(res, 404, 'BADGE_NOT_HELD', 'That user does not have this badge');
      }
      await query(
        `INSERT INTO user_badges (user_id, badge_id, status, source)
         VALUES ($1, $2, 'taken', 'admin')
         ON CONFLICT (user_id, badge_id)
         DO UPDATE SET status = 'taken', source = 'admin', claimed_at = NULL`,
        [target.id, badge.id]);
      if (target.selected_badge === badge.id) {
        await query('UPDATE users SET selected_badge = NULL WHERE id = $1', [target.id]);
      }
      if (target.name_sticker === `badge:${badge.id}`) {
        await query('UPDATE users SET name_sticker = NULL WHERE id = $1', [target.id]);
      }
      await notify(target.id, req.userId, 'badge', null, null, null, {
        badgeId: badge.id,
        title: `Badge removed: ${badge.name}`,
        body: 'The owner removed this badge from your profile.',
        text: `Badge removed: ${badge.name}`,
      });
      if (action === 'revoke') {
        return res.json({ ok: true, action, badgeId: badge.id, removedFrom: Number(target.id) });
      }
      const { rows: mine } = await query(
        `INSERT INTO user_badges (user_id, badge_id, status, source, claimed_at)
         VALUES ($1, $2, 'claimed', 'admin-take', now())
         ON CONFLICT (user_id, badge_id)
         DO UPDATE SET status = 'claimed', source = 'admin-take',
           claimed_at = COALESCE(user_badges.claimed_at, now())
         RETURNING *`, [req.userId, badge.id]);
      return res.json({ ok: true, action, badgeId: badge.id,
        removedFrom: Number(target.id), badge: publicBadge(badge, mine[0]) });
    }
    const row = await grantBadge(target.id, badge, 'admin', req.userId);
    return res.json({ ok: true, action, badgeId: badge.id, alreadyHad: !row });
  }));

  app.get('/ai-avatars/:name', (req, res) => {
    const key = String(req.params.name || '').replace(/\.jpg$/i, '').toLowerCase();
    if (!AI_BY_KEY[key]) return res.status(404).end();
    res.set('Cache-Control', 'public, max-age=86400');
    return res.sendFile(path.join(__dirname, 'ai-avatars', `${key}.jpg`));
  });

  app.get('/api/ai-members', auth, wrap(async (req, res) => {
    const { rows } = await query(
      `SELECT t.*, (mu.user_id IS NOT NULL) AS is_muted FROM (${profileSelect.replaceAll('$ME', '$1')}
        WHERE COALESCE(u.is_ai, false) = true AND COALESCE(u.banned, false) = false) t
       LEFT JOIN mutes mu ON mu.user_id = $1 AND mu.muted_id = t.id
       ORDER BY t.id ASC`,
      [req.userId]
    );
    return res.json({ members: rows.map((r) => publicUser(r)), aiConfigured: aiConfigured() });
  }));

  app.post('/api/users/:id/mute', auth, wrap(async (req, res) => {
    const targetId = parseId(req.params.id);
    if (!targetId) return fail(res, 400, 'VALIDATION', 'Invalid user id');
    if (targetId === req.userId) return fail(res, 400, 'VALIDATION', 'You cannot mute yourself');
    const target = await getUserById(targetId);
    if (!target) return fail(res, 404, 'NOT_FOUND', 'User not found');
    await query(
      'INSERT INTO mutes (user_id, muted_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [req.userId, targetId]
    );
    return res.json({ muted: true });
  }));

  app.delete('/api/users/:id/mute', auth, wrap(async (req, res) => {
    const targetId = parseId(req.params.id);
    if (!targetId) return fail(res, 400, 'VALIDATION', 'Invalid user id');
    await query('DELETE FROM mutes WHERE user_id = $1 AND muted_id = $2', [req.userId, targetId]);
    return res.json({ muted: false });
  }));

  app.get('/api/me/muted', auth, wrap(async (req, res) => {
    const { rows } = await query(
      `SELECT u.* FROM mutes m JOIN users u ON u.id = m.muted_id
       WHERE m.user_id = $1 ORDER BY m.created_at DESC, u.id DESC`,
      [req.userId]
    );
    return res.json({ users: rows.map((r) => ({ ...publicUser(r), isMuted: true })) });
  }));

  app.get('/health', (req, res) => {
    res.json({ ok: true, service: 'rivo-server', db: db.mode, googleLoginConfigured: googleConfigured, emailConfigured: emailServiceConfigured(), aiConfigured: aiConfigured(), aiMembers: AI_MEMBERS.length, time: new Date().toISOString() });
  });

  // Admin panel page (login happens in-page against the API; the page
  // itself contains no data and no secrets).
  app.get(['/admin', '/admin/'], (req, res) => {
    if (!adminHtml) {
      return res.status(500).type('text/plain').send('Admin panel file (src/admin.html) is not deployed on this server.');
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.type('html').send(adminHtml);
  });

  // ---------- Signup email verification ----------
  // Password signups live in pending_registrations until the emailed
  // code is confirmed; only then is a users row (the active account)
  // created. Existing users never pass through here, so they are
  // grandfathered exactly as they are.
  async function getPendingRegistration(email) {
    const { rows } = await query(
      'SELECT * FROM pending_registrations WHERE email = $1', [email]
    );
    const pending = rows[0] || null;
    if (pending && new Date(pending.expires_at).getTime() <= Date.now()) {
      await query('DELETE FROM pending_registrations WHERE email = $1', [email]);
      return null;
    }
    return pending;
  }

  async function getPendingRegistrationByUsername(username) {
    const { rows } = await query(
      'SELECT * FROM pending_registrations WHERE username = $1', [username]
    );
    const pending = rows[0] || null;
    if (pending && new Date(pending.expires_at).getTime() <= Date.now()) {
      await query('DELETE FROM pending_registrations WHERE email = $1', [pending.email]);
      return null;
    }
    return pending;
  }

  function signupResendAfterSeconds(pending, now = Date.now()) {
    if (!pending || !pending.code_sent_at) return 0;
    const elapsed = now - new Date(pending.code_sent_at).getTime();
    return Math.max(0, Math.ceil((RESET_CODE_COOLDOWN_MS - elapsed) / 1000));
  }

  /**
   * Issue + email a fresh signup code. One code per minute and at
   * most SIGNUP_CODE_MAX_SENDS_PER_HOUR sends per pending account.
   * The UPDATE claim is atomic on the cooldown, so parallel resends
   * cannot email two different live codes. A failed send invalidates
   * the unsent code and clears the cooldown for an immediate retry.
   */
  async function sendSignupCode(pending) {
    const now = Date.now();
    const windowStartMs = new Date(pending.send_window_started_at).getTime();
    const windowExpired = !Number.isFinite(windowStartMs)
      || now - windowStartMs >= 60 * 60 * 1000;
    const sendCount = windowExpired ? 0 : Number(pending.send_count || 0);
    const effectiveWindowStart = windowExpired ? now : windowStartMs;
    if (sendCount >= SIGNUP_CODE_MAX_SENDS_PER_HOUR) {
      return {
        sent: false,
        reason: 'rate_limited',
        resendAfterSeconds: Math.max(
          1, Math.ceil((effectiveWindowStart + 60 * 60 * 1000 - now) / 1000)
        ),
      };
    }
    const cooldownSeconds = signupResendAfterSeconds(pending, now);
    if (cooldownSeconds > 0) {
      return { sent: false, reason: 'cooldown', resendAfterSeconds: cooldownSeconds };
    }
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    const codeHash = hashResetCode(code);
    const nowIso = new Date(now).toISOString();
    const cooldownCutoff = new Date(now - RESET_CODE_COOLDOWN_MS).toISOString();
    const { rows } = await query(
      `UPDATE pending_registrations
       SET code_hash = $1,
           code_expires_at = $2,
           code_attempts = 0,
           code_sent_at = $3,
           send_count = $4,
           send_window_started_at = $5,
           updated_at = $3
       WHERE email = $6
         AND expires_at > $3
         AND (code_sent_at IS NULL OR code_sent_at <= $7)
       RETURNING *`,
      [
        codeHash,
        new Date(now + RESET_CODE_TTL_MS).toISOString(),
        nowIso,
        sendCount + 1,
        new Date(effectiveWindowStart).toISOString(),
        pending.email,
        cooldownCutoff,
      ]
    );
    if (!rows[0]) {
      const latest = await getPendingRegistration(pending.email);
      return {
        sent: false,
        reason: 'cooldown',
        resendAfterSeconds: signupResendAfterSeconds(latest),
      };
    }
    try {
      const result = await sendAccountCodeEmail(rows[0], code, 'signup');
      if (result && result.sent === false) throw new Error('email not sent');
    } catch (err) {
      console.error('[rivo] signup verification email failed:', err.message);
      await query(
        `UPDATE pending_registrations
         SET code_expires_at = $1, code_sent_at = NULL, send_count = $2,
             updated_at = $1
         WHERE email = $3 AND code_hash = $4`,
        [new Date().toISOString(), sendCount, pending.email, codeHash]
      ).catch(() => {});
      return { sent: false, reason: 'email_failed', resendAfterSeconds: 0 };
    }
    return {
      sent: true,
      reason: 'sent',
      resendAfterSeconds: Math.ceil(RESET_CODE_COOLDOWN_MS / 1000),
    };
  }

  function emailVerificationPayload(pending, sendResult) {
    return {
      ok: true,
      emailVerificationRequired: true,
      email: pending.email,
      username: pending.username,
      emailSent: Boolean(sendResult && sendResult.sent),
      resendAfterSeconds: Number(
        (sendResult && sendResult.resendAfterSeconds) || 0
      ),
      codeExpiresInSeconds: Math.ceil(RESET_CODE_TTL_MS / 1000),
    };
  }

  /**
   * Issue + email a two-step login code, honouring the per-account
   * cooldown (longer after failures). If sending fails the code is
   * removed again so the cooldown only applies after a successful
   * send and the user can retry immediately.
   */
  async function maybeSendLoginCode(user) {
    const existing = await query(
      'SELECT created_at FROM login_codes WHERE user_id = $1', [user.id]
    );
    const cooldown = await codeCooldownMs(user.id, 'login');
    if (existing.rows[0]
      && Date.now() - new Date(existing.rows[0].created_at).getTime() < cooldown) {
      return;
    }
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    const codeHash = hashResetCode(code);
    const expiresAt = new Date(Date.now() + RESET_CODE_TTL_MS).toISOString();
    await query(
      `INSERT INTO login_codes (user_id, code_hash, expires_at, attempts, created_at)
       VALUES ($1, $2, $3, 0, now())
       ON CONFLICT (user_id) DO UPDATE
         SET code_hash = EXCLUDED.code_hash,
             expires_at = EXCLUDED.expires_at,
             attempts = 0,
             created_at = now()`,
      [user.id, codeHash, expiresAt]
    );
    try {
      const result = await sendLoginCodeEmail(user, code);
      if (result && result.sent === false) throw new Error('email not sent');
    } catch (err) {
      console.error('[rivo] two-step code email failed:', err.message);
      await query(
        'DELETE FROM login_codes WHERE user_id = $1 AND code_hash = $2',
        [user.id, codeHash]
      ).catch(() => {});
    }
  }

  // ---------- Auth: email + password (primary) ----------
  // Register does NOT create the account yet: it stores a pending
  // registration and emails a 6-digit code. The account becomes
  // active (and a token is issued) only at register/verify below.
  app.post('/api/auth/register', authLimiter, wrap(async (req, res) => {
    const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
    const username = typeof req.body.username === 'string' ? req.body.username.trim().toLowerCase() : '';
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    if (name.length < 1 || name.length > 60) return fail(res, 400, 'VALIDATION', 'name must be 1-60 characters');
    if (!USERNAME_RE.test(username)) return fail(res, 400, 'VALIDATION', 'username must be 3-30 chars: a-z 0-9 . _');
    if (isReservedUsername(username)) {
      return fail(res, 409, 'RESERVED_USERNAME', 'This username is reserved');
    }
    if (email.length > 254 || !EMAIL_RE.test(email)) return fail(res, 400, 'VALIDATION', 'email is not valid');
    if (password.length < 8 || password.length > 128) return fail(res, 400, 'VALIDATION', 'password must be 8-128 characters');
    if (!emailServiceConfigured()) {
      return fail(res, 503, 'EMAIL_NOT_CONFIGURED',
        'Email verification is not set up on this server yet');
    }

    const existing = await query('SELECT id, username, email FROM users WHERE username = $1 OR email = $2', [username, email]);
    if (existing.rows.length > 0) {
      const clash = existing.rows.some((row) => row.username === username)
        ? 'username' : 'email';
      return fail(res, 409, 'ALREADY_EXISTS', `${clash} is already taken`);
    }

    const pendingByEmail = await getPendingRegistration(email);
    if (pendingByEmail) {
      // Re-registering the same pending signup with its own password
      // is a resend (the app may have been closed). A different
      // username/password cannot overwrite someone else's pending
      // signup; it expires within 24 hours.
      const passwordOk = pendingByEmail.username === username
        && await bcrypt.compare(password, pendingByEmail.password_hash);
      if (!passwordOk) {
        return fail(res, 409, 'EMAIL_VERIFICATION_PENDING',
          'This email is waiting for verification. Log in to get a new code, or try again later.');
      }
      let pending = pendingByEmail;
      if (pending.name !== name) {
        const updated = await query(
          `UPDATE pending_registrations SET name = $1, updated_at = now()
           WHERE email = $2 RETURNING *`,
          [name, email]
        );
        pending = updated.rows[0] || pending;
      }
      const sendResult = await sendSignupCode(pending);
      return res.status(202).json(emailVerificationPayload(pending, sendResult));
    }
    const pendingByUsername = await getPendingRegistrationByUsername(username);
    if (pendingByUsername) {
      return fail(res, 409, 'ALREADY_EXISTS', 'username is already taken');
    }

    const passwordHash = await bcrypt.hash(password, 12);
    const now = new Date();
    let rows;
    try {
      ({ rows } = await query(
        `INSERT INTO pending_registrations
           (email, name, username, password_hash, code_hash,
            code_expires_at, expires_at)
         VALUES ($1, $2, $3, $4, '', $5, $6) RETURNING *`,
        [
          email, name, username, passwordHash,
          now.toISOString(),
          new Date(now.getTime() + PENDING_REGISTRATION_TTL_MS).toISOString(),
        ]
      ));
    } catch (err) {
      if (isUniqueViolation(err)) {
        return fail(res, 409, 'ALREADY_EXISTS', 'username or email is already taken');
      }
      throw err;
    }
    const pending = rows[0];
    const sendResult = await sendSignupCode(pending);
    return res.status(202).json(emailVerificationPayload(pending, sendResult));
  }));

  // Confirm the signup code: this is the moment the real account is
  // created (email_verified = true) and the first session issued.
  app.post('/api/auth/register/verify', authLimiter, wrap(async (req, res) => {
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const code = typeof req.body.code === 'string' ? req.body.code.trim() : '';
    if (email.length > 254 || !EMAIL_RE.test(email)) return fail(res, 400, 'VALIDATION', 'email is not valid');
    if (!/^\d{6}$/.test(code)) return fail(res, 400, 'INVALID_CODE', 'Invalid or expired code');
    const invalid = () => fail(res, 400, 'INVALID_CODE', 'Invalid or expired code');
    const pending = await getPendingRegistration(email);
    if (!pending) return invalid();
    if (new Date(pending.code_expires_at).getTime() <= Date.now()) {
      return fail(res, 400, 'EXPIRED_CODE', 'This code has expired. Request a new one.');
    }
    // Atomic attempt claim: parallel guesses cannot exceed 5.
    const claimed = await query(
      `UPDATE pending_registrations SET code_attempts = code_attempts + 1
       WHERE email = $1 AND code_attempts < $2 AND code_expires_at > now()
         AND expires_at > now()
       RETURNING *`,
      [email, RESET_CODE_MAX_ATTEMPTS]
    );
    const row = claimed.rows[0];
    if (!row) return invalid();
    const expected = Buffer.from(String(row.code_hash));
    const given = Buffer.from(hashResetCode(code));
    const matches = given.length === expected.length
      && crypto.timingSafeEqual(given, expected);
    if (!matches) return invalid();

    let user;
    try {
      user = await withTransaction(async (txQuery) => {
        const inserted = await txQuery(
          `INSERT INTO users (name, username, email, password_hash, email_verified)
           VALUES ($1, $2, $3, $4, true) RETURNING *`,
          [row.name, row.username, row.email, row.password_hash]
        );
        await txQuery('DELETE FROM pending_registrations WHERE email = $1', [email]);
        return inserted.rows[0];
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        // The email/username was claimed while verification was
        // pending (e.g. Google signup). The pending row is obsolete.
        await query('DELETE FROM pending_registrations WHERE email = $1', [email])
          .catch(() => {});
        return fail(res, 409, 'ALREADY_EXISTS', 'username or email is already taken');
      }
      throw err;
    }
    const { token } = await issueSession(req, user);
    return res.status(201).json({
      token,
      user: publicUser(user, { includeEmail: true }),
      isNewUser: true,
    });
  }));

  // Resend the signup code. The pending password must be supplied so
  // strangers cannot spam codes to an address; the per-account
  // cooldown + hourly cap in sendSignupCode apply on top.
  app.post('/api/auth/register/resend', forgotLimiter, wrap(async (req, res) => {
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    if (email.length > 254 || !EMAIL_RE.test(email) || !password) {
      return fail(res, 400, 'VALIDATION', 'email and password are required');
    }
    if (!emailServiceConfigured()) {
      return fail(res, 503, 'EMAIL_NOT_CONFIGURED',
        'Email verification is not set up on this server yet');
    }
    const pending = await getPendingRegistration(email);
    const passwordOk = await bcrypt.compare(
      password, (pending && pending.password_hash) || DUMMY_PASSWORD_HASH
    );
    if (!pending || !passwordOk) {
      return fail(res, 401, 'BAD_CREDENTIALS', 'Invalid email or password');
    }
    const sendResult = await sendSignupCode(pending);
    return res.json(emailVerificationPayload(pending, sendResult));
  }));

  app.post('/api/auth/login', authLimiter, wrap(async (req, res) => {
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    if (email.length > 254 || !EMAIL_RE.test(email) || !password) return fail(res, 400, 'VALIDATION', 'email and password are required');
    const { rows } = await query('SELECT * FROM users WHERE email = $1', [email]);
    const user = rows[0];
    if (!user) {
      // No active account: this may be an unverified signup. With
      // the correct pending password, send/refresh the code and ask
      // for confirmation instead of issuing a token. Existing
      // accounts are unaffected (they have a users row and log in
      // below whether or not email_verified was ever set).
      const pending = await getPendingRegistration(email);
      const pendingOk = await bcrypt.compare(
        password, (pending && pending.password_hash) || DUMMY_PASSWORD_HASH
      );
      if (!pending || !pendingOk) {
        return fail(res, 401, 'BAD_CREDENTIALS', 'Invalid email or password');
      }
      const sendResult = emailServiceConfigured()
        ? await sendSignupCode(pending)
        : {
          sent: false,
          reason: 'not_configured',
          resendAfterSeconds: signupResendAfterSeconds(pending),
        };
      return res.json(emailVerificationPayload(pending, sendResult));
    }
    // Generic error + dummy compare: do not reveal (by message or
    // timing) whether the email exists or is Google-only.
    const passwordOk = await bcrypt.compare(
      password, user.password_hash || DUMMY_PASSWORD_HASH
    );
    if (!user.password_hash || !passwordOk) {
      return fail(res, 401, 'BAD_CREDENTIALS', 'Invalid email or password');
    }
    if (user.banned) {
      return fail(res, 403, 'ACCOUNT_BANNED', 'This account has been banned');
    }
    if (user.deactivated) {
      // Signing in again reactivates a deactivated account.
      await query('UPDATE users SET deactivated = false WHERE id = $1', [user.id]);
      user.deactivated = false;
    }
    // Email two-step: password was correct, but no session/token yet.
    // A 6-digit code is emailed (hashed at rest, 10 minutes, 5
    // attempts, one code per minute); POST /api/auth/login/verify
    // finishes the sign-in.
    if (user.two_step_email) {
      await maybeSendLoginCode(user);
      return res.json({ twoStepRequired: true, email: user.email });
    }
    const { token } = await issueSession(req, user, { alertEligible: true });
    return res.json({ token, user: publicUser(user, { includeEmail: true }) });
  }));

  // Finish an email two-step sign-in. Wrong/expired/locked codes are
  // honest errors; a correct code is single-use and creates a session.
  app.post('/api/auth/login/verify', authLimiter, wrap(async (req, res) => {
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const code = typeof req.body.code === 'string' ? req.body.code.trim() : '';
    if (email.length > 254 || !EMAIL_RE.test(email)) return fail(res, 400, 'VALIDATION', 'email is not valid');
    const invalid = () => fail(res, 400, 'INVALID_CODE', 'Invalid or expired code');
    const { rows } = await query('SELECT * FROM users WHERE email = $1', [email]);
    const user = rows[0];
    if (!user || user.banned) return invalid();
    const existing = await query('SELECT * FROM login_codes WHERE user_id = $1', [user.id]);
    if (!existing.rows[0]) return invalid();
    if (new Date(existing.rows[0].expires_at).getTime() <= Date.now()) {
      await query('DELETE FROM login_codes WHERE user_id = $1', [user.id]);
      return fail(res, 400, 'EXPIRED_CODE', 'This code has expired. Sign in again to get a new one.');
    }
    // Rolling per-account failure cap across code regenerations.
    if (await recentCodeFailures(user.id, 'login') >= CODE_FAILURE_LIMIT_PER_HOUR) {
      return invalid();
    }
    // Atomic attempt claim: parallel guesses cannot exceed 5.
    const row = await claimCodeAttempt('login_codes', user.id);
    if (!row) return invalid();
    const expected = Buffer.from(String(row.code_hash));
    const given = Buffer.from(hashResetCode(code));
    const matches = given.length === expected.length && crypto.timingSafeEqual(given, expected);
    if (!matches) {
      await recordCodeFailure(user.id, 'login');
      return invalid();
    }
    await query('DELETE FROM login_codes WHERE user_id = $1', [user.id]);
    const { token } = await issueSession(req, user, { alertEligible: true });
    return res.json({ token, user: publicUser(user, { includeEmail: true }) });
  }));

  // Revoke the current session (and drop its sockets). Legacy tokens
  // have no session row, so they are revoked via token_version.
  app.post('/api/auth/logout', auth, wrap(async (req, res) => {
    if (req.sessionId) {
      await query(
        'UPDATE sessions SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL',
        [req.sessionId, req.userId]
      );
      disconnectSession(req.sessionId);
    } else {
      await bumpTokenVersion(req.userId);
      await revokeSessions(req.userId);
      disconnectUser(req.userId);
    }
    return res.json({ ok: true });
  }));

  // ---------- Auth: Google sign-in ----------
  // Public config for the app button: configured only when the
  // installed-app client id is set; otherwise the app shows an honest setup-needed
  // message instead of a fake login. The OAuth client id is public.
  app.get('/api/auth/google/config', (req, res) => res.json({
    configured: googleConfigured,
    clientId: googleConfigured ? googleOAuthClientId : null,
  }));
  app.post('/api/auth/google', authLimiter, wrap(async (req, res) => {
    const idToken = typeof req.body.idToken === 'string' ? req.body.idToken : '';
    if (!idToken) return fail(res, 400, 'VALIDATION', 'idToken is required');
    if (!googleConfigured) {
      return fail(res, 503, 'GOOGLE_NOT_CONFIGURED',
        'Google login is not configured on this server yet');
    }
    let payload;
    try {
      payload = await verifyGoogleToken(idToken);
    } catch (err) {
      if (err && err.code === 'GOOGLE_NOT_CONFIGURED') {
        return fail(res, 503, 'GOOGLE_NOT_CONFIGURED', 'Google login is not configured on this server yet');
      }
      // Log the reason only (e.g. audience mismatch) — never the token.
      console.warn('[rivo] Google ID token verify failed:',
        String((err && err.message) || err || 'unknown').slice(0, 200));
      return fail(res, 401, 'BAD_GOOGLE_TOKEN', 'Google ID token could not be verified');
    }
    const googleSub = payload && payload.sub ? String(payload.sub) : '';
    const email = payload && payload.email ? String(payload.email).trim().toLowerCase() : '';
    const emailVerified = payload && (payload.email_verified === true || payload.email_verified === 'true');
    if (!googleSub || email.length > 254 || !EMAIL_RE.test(email) || !emailVerified) {
      return fail(res, 401, 'BAD_GOOGLE_TOKEN', 'Google account email is missing or not verified');
    }

    let { rows } = await query('SELECT * FROM users WHERE google_sub = $1', [googleSub]);
    let user = rows[0] || null;
    let passwordInvalidated = false;

    if (!user) {
      ({ rows } = await query('SELECT * FROM users WHERE email = $1', [email]));
      user = rows[0] || null;
      if (user) {
        if (user.banned) {
          return fail(res, 403, 'ACCOUNT_BANNED', 'This account has been banned');
        }
        if (user.google_sub && String(user.google_sub) !== googleSub) {
          return fail(res, 409, 'GOOGLE_CONFLICT',
            'This email is already linked to a different Google account');
        }
        // Link Google to the existing account. Google has verified
        // the email; if the account's password was never verified
        // (registered with someone else's email, possibly), the
        // password and all sessions are invalidated — a new password
        // can be set via forgot-password.
        passwordInvalidated = Boolean(user.password_hash && !user.email_verified);
        ({ rows } = await query(
          `UPDATE users SET google_sub = $1,
             email_verified = true,
             avatar_url = COALESCE(avatar_url, $2),
             password_hash = CASE WHEN $3 THEN NULL ELSE password_hash END,
             token_version = CASE WHEN $3
               THEN COALESCE(token_version, 0) + 1 ELSE token_version END
           WHERE id = $4 RETURNING *`,
          [googleSub, payload.picture || null, passwordInvalidated, user.id]
        ));
        user = rows[0];
        if (passwordInvalidated) {
          await deleteCodes(user.id);
          await revokeSessions(user.id);
          disconnectUser(user.id);
        }
      }
    }

    if (!user) {
      // New Google user: auto-generate a unique, non-reserved
      // username from the email.
      let base = email.split('@')[0].toLowerCase().replace(/[^a-z0-9_.]/g, '_').replace(/^[_.]+|[_.]+$/g, '');
      if (base.length < 3) base = `rivo_${base}`.replace(/_+$/, '');
      base = base.slice(0, 24) || 'rivo_user';
      let username = base;
      for (let n = 2; ; n += 1) {
        if (!isReservedUsername(username)) {
          const taken = await query('SELECT id FROM users WHERE username = $1', [username]);
          // A pending signup holds its username too — unless it is
          // this same Google-verified email, which may claim it now.
          const pendingTaken = await getPendingRegistrationByUsername(username);
          if (taken.rows.length === 0
            && (!pendingTaken || pendingTaken.email === email)) break;
        }
        username = `${base}_${n}`.slice(0, 30);
      }
      const name = (payload.name && String(payload.name).trim().slice(0, 60)) || username;
      try {
        ({ rows } = await query(
          `INSERT INTO users (name, username, email, password_hash, google_sub, avatar_url, email_verified)
           VALUES ($1, $2, $3, NULL, $4, $5, true) RETURNING *`,
          [name, username, email, googleSub, payload.picture || null]
        ));
      } catch (err) {
        if (isUniqueViolation(err)) {
          return fail(res, 409, 'ALREADY_EXISTS', 'username or email is already taken');
        }
        throw err;
      }
      user = rows[0];
      // Google verified this email, so any pending password signup
      // for it is superseded by the active Google account.
      await query('DELETE FROM pending_registrations WHERE email = $1', [email])
        .catch(() => {});
      const issued = await issueSession(req, user);
      return res.status(201).json({ token: issued.token, user: publicUser(user, { includeEmail: true }), isNewUser: true });
    }

    if (user.banned) {
      return fail(res, 403, 'ACCOUNT_BANNED', 'This account has been banned');
    }
    await query('DELETE FROM pending_registrations WHERE email = $1', [email])
      .catch(() => {});
    // Same email two-step challenge as password login.
    if (user.two_step_email) {
      await maybeSendLoginCode(user);
      return res.json({
        twoStepRequired: true, email: user.email, isNewUser: false,
        ...(passwordInvalidated ? { passwordInvalidated: true } : {}),
      });
    }
    const issued = await issueSession(req, user, { alertEligible: true });
    return res.json({
      token: issued.token,
      user: publicUser(user, { includeEmail: true }),
      isNewUser: false,
      ...(passwordInvalidated ? { passwordInvalidated: true } : {}),
    });
  }));

  // ---------- Auth: forgot / reset / change password ----------
  function hashResetCode(code) {
    return crypto.createHash('sha256').update(String(code)).digest('hex');
  }

  // Always answers the same generic { ok: true } for any well-formed
  // email — unknown, banned, cooling down, or mail failure — so the
  // endpoint cannot be used to enumerate accounts. Only a malformed
  // email format is a 400.
  app.post('/api/auth/forgot-password', forgotLimiter, wrap(async (req, res) => {
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (email.length > 254 || !EMAIL_RE.test(email)) return fail(res, 400, 'VALIDATION', 'email is not valid');
    const genericOk = () => res.json({ ok: true });

    const { rows } = await query('SELECT * FROM users WHERE email = $1', [email]);
    const user = rows[0];
    if (!user || user.banned) return genericOk();

    // Per-account cooldown (60s, longer after failed guesses),
    // whatever the IP.
    const existing = await query(
      'SELECT created_at FROM password_resets WHERE user_id = $1',
      [user.id]
    );
    const cooldown = await codeCooldownMs(user.id, 'reset');
    if (existing.rows[0]
      && Date.now() - new Date(existing.rows[0].created_at).getTime() < cooldown) {
      return genericOk();
    }

    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    const expiresAt = new Date(Date.now() + RESET_CODE_TTL_MS).toISOString();
    await query(
      `INSERT INTO password_resets (user_id, code_hash, expires_at, attempts, created_at)
       VALUES ($1, $2, $3, 0, now())
       ON CONFLICT (user_id) DO UPDATE
         SET code_hash = EXCLUDED.code_hash,
             expires_at = EXCLUDED.expires_at,
             attempts = 0,
             created_at = now()`,
      [user.id, hashResetCode(code), expiresAt]
    );

    try {
      const result = await sendAccountCodeEmail(user, code, 'reset');
      if (result && result.sent === false) throw new Error('email not sent');
    } catch (err) {
      // Swallowed on purpose: the response stays generic. The code
      // itself is never logged. Remove the unsent code so the
      // cooldown only applies after a successful send.
      console.error('[rivo] password reset email failed:', err.message);
      await query(
        'DELETE FROM password_resets WHERE user_id = $1 AND code_hash = $2',
        [user.id, hashResetCode(code)]
      ).catch(() => {});
    }
    return genericOk();
  }));

  app.post('/api/auth/reset-password', authLimiter, wrap(async (req, res) => {
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const code = typeof req.body.code === 'string' ? req.body.code.trim() : '';
    const newPassword = typeof req.body.newPassword === 'string' ? req.body.newPassword : '';
    if (email.length > 254 || !EMAIL_RE.test(email)) return fail(res, 400, 'VALIDATION', 'email is not valid');
    // Same password rule as register (8-128 characters).
    if (newPassword.length < 8 || newPassword.length > 128) {
      return fail(res, 400, 'VALIDATION', 'password must be 8-128 characters');
    }
    const invalid = () => fail(res, 400, 'INVALID_CODE', 'Invalid or expired code');

    const { rows } = await query('SELECT * FROM users WHERE email = $1', [email]);
    const user = rows[0];
    if (!user || user.banned) return invalid();
    const reset = await query('SELECT * FROM password_resets WHERE user_id = $1', [user.id]);
    const row = reset.rows[0];
    if (!row) return invalid();
    if (new Date(row.expires_at).getTime() <= Date.now()) {
      await query('DELETE FROM password_resets WHERE user_id = $1', [user.id]);
      return fail(res, 400, 'EXPIRED_CODE', 'This code has expired. Request a new one.');
    }
    if (await recentCodeFailures(user.id, 'reset') >= CODE_FAILURE_LIMIT_PER_HOUR) {
      return invalid();
    }
    // Atomic attempt claim: parallel guesses cannot exceed 5.
    const claimed = await claimCodeAttempt('password_resets', user.id);
    if (!claimed) return invalid();
    const expected = Buffer.from(String(claimed.code_hash));
    const given = Buffer.from(hashResetCode(code));
    const matches = given.length === expected.length && crypto.timingSafeEqual(given, expected);
    if (!matches) {
      await recordCodeFailure(user.id, 'reset');
      return invalid();
    }

    const passwordHash = await bcrypt.hash(newPassword, 12);
    await query(
      `UPDATE users SET password_hash = $1,
         email_verified = true,
         token_version = COALESCE(token_version, 0) + 1
       WHERE id = $2`,
      [passwordHash, user.id]
    );
    await deleteCodes(user.id);
    await revokeSessions(user.id);
    disconnectUser(user.id);
    return res.json({ ok: true });
  }));

  app.post('/api/auth/change-password', auth, authLimiter, wrap(async (req, res) => {
    const currentPassword = typeof req.body.currentPassword === 'string' ? req.body.currentPassword : '';
    const newPassword = typeof req.body.newPassword === 'string' ? req.body.newPassword : '';
    if (newPassword.length < 8 || newPassword.length > 128) {
      return fail(res, 400, 'VALIDATION', 'password must be 8-128 characters');
    }
    const me = req.user;
    if (!me.password_hash) {
      return fail(res, 400, 'NO_PASSWORD', 'This account has no password set. Use forgot-password to set one.');
    }
    if (!(await bcrypt.compare(currentPassword, me.password_hash))) {
      return fail(res, 401, 'BAD_CREDENTIALS', 'Current password is incorrect');
    }
    const passwordHash = await bcrypt.hash(newPassword, 12);
    const { rows } = await query(
      `UPDATE users SET password_hash = $1,
         token_version = COALESCE(token_version, 0) + 1
       WHERE id = $2 RETURNING *`,
      [passwordHash, me.id]
    );
    await deleteCodes(me.id);
    // Fresh token so the current session continues; every other
    // session is revoked + its sockets dropped (and its token dies
    // by the token_version bump). Legacy token: mint a session now.
    await revokeSessions(me.id, req.sessionId);
    if (req.sessionId) {
      return res.json({ ok: true, token: signToken(rows[0], req.sessionId) });
    }
    const issued = await issueSession(req, rows[0]);
    return res.json({ ok: true, token: issued.token });
  }));

  // ---------- Profile ----------
  // LEFT JOIN aggregates (not correlated subqueries) so the same SQL runs
  // on real PostgreSQL and on the pg-mem local fallback.
  const profileSelect = `
    SELECT u.*,
      COALESCE(pc.c, 0) AS posts_count,
      (COALESCE(fer.c, 0) + COALESCE(u.demo_followers, 0)) AS followers_count,
      COALESCE(fing.c, 0) AS following_count,
      (mf.follower_id IS NOT NULL) AS is_following,
      (fm.follower_id IS NOT NULL) AS follows_me
    FROM users u
    LEFT JOIN (
      SELECT p2.user_id, COUNT(DISTINCT p2.id) AS c FROM posts p2
      LEFT JOIN close_friends cf ON cf.user_id = p2.user_id AND cf.friend_id = $ME
      WHERE (p2.publish_at IS NULL OR p2.publish_at <= now() OR p2.user_id = $ME)
        AND (COALESCE(p2.privacy, 'public') = 'public'
         OR p2.user_id = $ME
         OR (COALESCE(p2.privacy, 'public') = 'close' AND cf.friend_id IS NOT NULL)
         OR (COALESCE(p2.privacy, 'public') = 'followers'
             AND p2.user_id IN (SELECT following_id FROM follows WHERE follower_id = $ME)))
      GROUP BY p2.user_id
    ) pc ON pc.user_id = u.id
    LEFT JOIN (SELECT following_id, COUNT(*) AS c FROM follows GROUP BY following_id) fer ON fer.following_id = u.id
    LEFT JOIN (SELECT follower_id, COUNT(*) AS c FROM follows GROUP BY follower_id) fing ON fing.follower_id = u.id
    LEFT JOIN follows mf ON mf.follower_id = $ME AND mf.following_id = u.id
    LEFT JOIN follows fm ON fm.follower_id = u.id AND fm.following_id = $ME`;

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
      return fail(res, 400, 'VALIDATION', 'avatarUrl must be an https URL or a small base64 data image');
    }
    if (coverUrl !== null && coverUrl !== '' && !isValidImageValue(coverUrl)) {
      return fail(res, 400, 'VALIDATION', 'coverUrl must be an https URL or a small base64 data image');
    }
    const isPrivate = req.body.isPrivate === undefined ? Boolean(me.is_private) : Boolean(req.body.isPrivate);
    const hideLikeCounts = req.body.hideLikeCounts === undefined
      ? Boolean(me.hide_like_counts) : Boolean(req.body.hideLikeCounts);
    const profileDetails = req.body.profileDetails === undefined
      ? parseProfileDetails(me)
      : sanitizeProfileDetails(req.body.profileDetails);
    if (!profileDetails) {
      return fail(res, 400, 'VALIDATION', 'Profile details are not valid — check social links (username or the platform link) and birthday');
    }
    const { rows } = await query(
      'UPDATE users SET name = $1, bio = $2, avatar_url = $3, cover_url = $4, hide_like_counts = $5, is_private = $6, profile_details = $7 WHERE id = $8 RETURNING *',
      [name, bio, avatarUrl || null, coverUrl || null, hideLikeCounts, isPrivate,
        JSON.stringify(profileDetails), req.userId]
    );
    // @mentions in a bio are stored as-is and linked by clients / the
    // public profile page; they do not send notifications.
    return res.json({ user: publicUser(rows[0], { includeEmail: true }) });
  }));

  // ---------- Account security: sessions + settings ----------
  app.get('/api/me/sessions', auth, wrap(async (req, res) => {
    const { rows } = await query(
      `SELECT id, device_label, ip, created_at, last_active_at FROM sessions
       WHERE user_id = $1 AND revoked_at IS NULL
       ORDER BY created_at DESC, id DESC`,
      [req.userId]
    );
    const sessions = rows.map((r) => ({
      id: r.id,
      device: r.device_label,
      ip: r.ip || null,
      createdAt: r.created_at,
      lastActiveAt: r.last_active_at,
      current: req.sessionId !== null && r.id === req.sessionId,
    }));
    if (!req.sessionId) {
      // Legacy token (issued before sessions existed): it is the
      // current device but has no session row to revoke individually.
      sessions.unshift({
        id: 'legacy',
        device: 'This device (older login)',
        ip: req.ip || null,
        createdAt: null,
        lastActiveAt: null,
        current: true,
      });
    }
    return res.json({ sessions });
  }));

  // NOTE: logout-others / logout-all must stay above /:id.
  app.post('/api/me/sessions/logout-others', auth, wrap(async (req, res) => {
    const revokedCount = await revokeSessions(req.userId, req.sessionId);
    return res.json({ ok: true, revokedCount });
  }));

  app.post('/api/me/sessions/logout-all', auth, wrap(async (req, res) => {
    const revokedCount = await revokeSessions(req.userId);
    // Bump token_version too so legacy tokens (no session row) and
    // the current token all die; the client then logs out locally.
    await bumpTokenVersion(req.userId);
    disconnectUser(req.userId);
    return res.json({ ok: true, revokedCount });
  }));

  app.delete('/api/me/sessions/:id', auth, wrap(async (req, res) => {
    const sessionId = String(req.params.id);
    if (sessionId === 'legacy') {
      return fail(
        res, 400, 'VALIDATION',
        'This older login has no session to revoke individually; use logout-all or sign in again'
      );
    }
    const { rows } = await query(
      `UPDATE sessions SET revoked_at = now()
       WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL RETURNING id`,
      [sessionId, req.userId]
    );
    if (!rows[0]) return fail(res, 404, 'NOT_FOUND', 'Session not found');
    disconnectSession(sessionId);
    return res.json({ ok: true, revokedSessionId: sessionId });
  }));

  app.get('/api/me/security', auth, wrap(async (req, res) => res.json({
    loginAlerts: req.user.login_alerts !== false,
    twoStepEmail: Boolean(req.user.two_step_email),
  })));

  app.patch('/api/me/security', auth, wrap(async (req, res) => {
    const me = req.user;
    let loginAlerts = me.login_alerts !== false;
    let twoStepEmail = Boolean(me.two_step_email);
    if (req.body.loginAlerts !== undefined) {
      if (typeof req.body.loginAlerts !== 'boolean') {
        return fail(res, 400, 'VALIDATION', 'loginAlerts must be true or false');
      }
      loginAlerts = req.body.loginAlerts;
    }
    if (req.body.twoStepEmail !== undefined) {
      if (typeof req.body.twoStepEmail !== 'boolean') {
        return fail(res, 400, 'VALIDATION', 'twoStepEmail must be true or false');
      }
      // Toggling email two-step (either direction) requires the
      // current password, so a borrowed unlocked phone cannot
      // silently weaken or lock the account.
      if (req.body.twoStepEmail !== twoStepEmail) {
        if (!me.password_hash) {
          return fail(res, 400, 'NO_PASSWORD', 'This account has no password set. Use forgot-password to set one first.');
        }
        const password = typeof req.body.password === 'string' ? req.body.password : '';
        if (!password || !(await bcrypt.compare(password, me.password_hash))) {
          return fail(res, 401, 'BAD_CREDENTIALS', 'Current password is required and must be correct to change two-step sign-in');
        }
      }
      twoStepEmail = req.body.twoStepEmail;
    }
    await query(
      'UPDATE users SET login_alerts = $1, two_step_email = $2 WHERE id = $3',
      [loginAlerts, twoStepEmail, req.userId]
    );
    if (twoStepEmail !== Boolean(me.two_step_email)) await deleteCodes(req.userId);
    return res.json({ loginAlerts, twoStepEmail });
  }));

  app.get('/api/users/search', auth, wrap(async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
    if (!q) return res.json({ users: [] });
    const like = `%${q.replace(/[%_\\]/g, '\\$&')}%`;
    const sql = `${profileSelect.replaceAll('$ME', '$3')}
      WHERE u.id <> $3 AND (u.username ILIKE $1 OR u.name ILIKE $2)
        AND COALESCE(u.banned, false) = false
        AND u.id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = $3)
        AND u.id NOT IN (SELECT blocker_id FROM blocks WHERE blocked_id = $3)
      ORDER BY u.username ASC LIMIT 30`;
    const { rows } = await query(sql, [like, like, req.userId]);
    return res.json({ users: rows.map((r) => publicUser(r)) });
  }));

  app.get('/api/users/:username', auth, wrap(async (req, res) => {
    const username = String(req.params.username).toLowerCase();
    const sql = `${profileSelect.replaceAll('$ME', '$2')} WHERE u.username = $1`;
    const { rows } = await query(sql, [username, req.userId]);
    if (!rows[0]) return fail(res, 404, 'NOT_FOUND', 'User not found');
    const isMe = Number(rows[0].id) === req.userId;
    if (!isMe && (rows[0].banned || await isBlockedEither(req.userId, rows[0].id))) {
      return fail(res, 404, 'NOT_FOUND', 'User not found');
    }
    const user = publicUser(rows[0], { includeEmail: isMe });
    user.isMe = isMe;
    user.isBlocked = false;
    user.isMuted = isMe ? false : await isMutedBy(req.userId, rows[0].id);
    if (!isMe) {
      // Friends = mutual follow. Private-account owners who are not
      // followed back only expose their public sections.
      const relation = await query(
        `SELECT
           EXISTS (SELECT 1 FROM follows WHERE follower_id = $1 AND following_id = $2) AS i_follow,
           EXISTS (SELECT 1 FROM follows WHERE follower_id = $2 AND following_id = $1) AS follows_me`,
        [req.userId, rows[0].id]
      );
      const isFriend = Boolean(
        relation.rows[0].i_follow && relation.rows[0].follows_me
      );
      user.profileDetails = filterProfileDetails(
        parseProfileDetails(rows[0]), { isFriend }
      );
    }
    return res.json({ user });
  }));

  async function followFlags(meId, targetId, following, requested) {
    const { rows } = await query(
      'SELECT follower_id FROM follows WHERE follower_id = $1 AND following_id = $2',
      [targetId, meId]
    );
    const followsMe = rows.length > 0;
    return { following, requested, followsMe, isFriend: Boolean(following && followsMe) };
  }

  app.post('/api/users/:id/follow', auth, wrap(async (req, res) => {
    const targetId = parseId(req.params.id);
    if (!targetId) return fail(res, 400, 'VALIDATION', 'Invalid user id');
    if (targetId === req.userId) return fail(res, 400, 'VALIDATION', 'You cannot follow yourself');
    const target = await getUserById(targetId);
    if (!target || target.banned) return fail(res, 404, 'NOT_FOUND', 'User not found');
    if (await isBlockedEither(req.userId, targetId)) {
      return fail(res, 403, 'BLOCKED', 'You cannot follow this user');
    }
    const already = await query('SELECT follower_id FROM follows WHERE follower_id = $1 AND following_id = $2', [req.userId, targetId]);
    if (already.rows[0]) return res.json(await followFlags(req.userId, targetId, true, false));
    if (!(await settingAllows(targetId, req.userId, 'whoCanFollow'))) {
      return fail(res, 403, 'FOLLOW_NOT_ALLOWED', 'This user does not allow new followers');
    }
    if (target.is_private && !(await settingAllows(targetId, req.userId, 'whoCanSendFriendRequests'))) {
      return fail(res, 403, 'REQUEST_NOT_ALLOWED', 'This user does not accept follow requests');
    }
    if (target.is_private) {
      const ins = await query(
        `INSERT INTO follow_requests (requester_id, target_id) VALUES ($1, $2)
         ON CONFLICT DO NOTHING RETURNING requester_id`, [req.userId, targetId]);
      if (ins.rows.length > 0) await notify(targetId, req.userId, 'follow_request');
      return res.json(await followFlags(req.userId, targetId, false, true));
    }
    const { rows } = await query(
      `INSERT INTO follows (follower_id, following_id) VALUES ($1, $2)
       ON CONFLICT DO NOTHING RETURNING follower_id`,
      [req.userId, targetId]
    );
    if (rows.length > 0) await notify(targetId, req.userId, 'follow');
    if (target.is_ai) {
      // AI members follow back so their posts/replies reach followers.
      await query(
        `INSERT INTO follows (follower_id, following_id) VALUES ($1, $2)
         ON CONFLICT DO NOTHING`,
        [targetId, req.userId]
      );
    }
    return res.json(await followFlags(req.userId, targetId, true, false));
  }));

  app.delete('/api/users/:id/follow', auth, wrap(async (req, res) => {
    const targetId = parseId(req.params.id);
    if (!targetId) return fail(res, 400, 'VALIDATION', 'Invalid user id');
    await query('DELETE FROM follows WHERE follower_id = $1 AND following_id = $2', [req.userId, targetId]);
    await query('DELETE FROM follow_requests WHERE requester_id = $1 AND target_id = $2', [req.userId, targetId]);
    return res.json(await followFlags(req.userId, targetId, false, false));
  }));

  // ---------- Blocks ----------
  app.post('/api/users/:id/block', auth, wrap(async (req, res) => {
    const targetId = parseId(req.params.id);
    if (!targetId) return fail(res, 400, 'VALIDATION', 'Invalid user id');
    if (targetId === req.userId) return fail(res, 400, 'VALIDATION', 'You cannot block yourself');
    const target = await getUserById(targetId);
    if (!target) return fail(res, 404, 'NOT_FOUND', 'User not found');
    await query(
      `INSERT INTO blocks (blocker_id, blocked_id) VALUES ($1, $2)
       ON CONFLICT DO NOTHING`,
      [req.userId, targetId]
    );
    // Blocking unfollows in both directions.
    await query(
      `DELETE FROM follows
       WHERE (follower_id = $1 AND following_id = $2)
          OR (follower_id = $2 AND following_id = $1)`,
      [req.userId, targetId]
    );
    return res.json({ blocked: true });
  }));

  app.delete('/api/users/:id/block', auth, wrap(async (req, res) => {
    const targetId = parseId(req.params.id);
    if (!targetId) return fail(res, 400, 'VALIDATION', 'Invalid user id');
    await query(
      'DELETE FROM blocks WHERE blocker_id = $1 AND blocked_id = $2',
      [req.userId, targetId]
    );
    return res.json({ blocked: false });
  }));

  app.get('/api/me/blocked', auth, wrap(async (req, res) => {
    const { rows } = await query(
      `SELECT u.* FROM blocks b JOIN users u ON u.id = b.blocked_id
       WHERE b.blocker_id = $1 ORDER BY b.created_at DESC, u.id DESC`,
      [req.userId]
    );
    return res.json({ users: rows.map((r) => publicUser(r)) });
  }));

  async function followList(req, res, kind) {
    const ownerId = parseId(req.params.id);
    if (ownerId && ownerId !== req.userId) {
      const key = kind === 'followers' ? 'followersVisibility' : 'followingVisibility';
      if (!(await settingAllows(ownerId, req.userId, key))) {
        return fail(res, 403, 'LIST_HIDDEN', 'This list is hidden by its owner');
      }
    }
    const userId = parseId(req.params.id);
    if (!userId) return fail(res, 400, 'VALIDATION', 'Invalid user id');
    if (userId !== req.userId) {
      const target = await getUserById(userId);
      if (!target || target.banned || await isBlockedEither(req.userId, userId)) {
        return fail(res, 404, 'NOT_FOUND', 'User not found');
      }
    }
    const joinOn = kind === 'followers' ? 'f.follower_id = u.id AND f.following_id = $1' : 'f.following_id = u.id AND f.follower_id = $1';
    const sql = `${profileSelect.replaceAll('$ME', '$2')}
      JOIN follows f ON ${joinOn}
      WHERE COALESCE(u.banned, false) = false
        AND u.id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = $2)
        AND u.id NOT IN (SELECT blocker_id FROM blocks WHERE blocked_id = $2)
      ORDER BY f.created_at DESC LIMIT 100`;
    const { rows } = await query(sql, [userId, req.userId]);
    return res.json({ users: rows.map((r) => publicUser(r)) });
  }
  app.get('/api/users/:id/followers', auth, wrap((req, res) => followList(req, res, 'followers')));
  app.get('/api/users/:id/following', auth, wrap((req, res) => followList(req, res, 'following')));

  // ---------- People you may know ----------
  // Real users only, ranked by mutual follows (people I follow who
  // follow them), then follower count (incl. the admin-set demo
  // count, same as profiles show), then newest account. Excludes me,
  // people I already follow, blocked either way, banned, and people
  // I dismissed.
  app.get('/api/suggestions', auth, wrap(async (req, res) => {
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const { rows } = await query(
      `SELECT u.*,
         COALESCE(pc.c, 0) AS posts_count,
         (COALESCE(fer.c, 0) + COALESCE(u.demo_followers, 0)) AS followers_count,
         COALESCE(fing.c, 0) AS following_count,
         false AS is_following,
         (fm.follower_id IS NOT NULL) AS follows_me,
         COALESCE(mut.c, 0) AS mutual_count
       FROM users u
       LEFT JOIN (
         SELECT p2.user_id, COUNT(DISTINCT p2.id) AS c FROM posts p2
         LEFT JOIN close_friends cf ON cf.user_id = p2.user_id AND cf.friend_id = $1
         WHERE (p2.publish_at IS NULL OR p2.publish_at <= now() OR p2.user_id = $1)
           AND (COALESCE(p2.privacy, 'public') = 'public'
            OR p2.user_id = $1
            OR (COALESCE(p2.privacy, 'public') = 'close' AND cf.friend_id IS NOT NULL)
            OR (COALESCE(p2.privacy, 'public') = 'followers'
                AND p2.user_id IN (SELECT following_id FROM follows WHERE follower_id = $1)))
         GROUP BY p2.user_id
       ) pc ON pc.user_id = u.id
       LEFT JOIN (SELECT following_id, COUNT(*) AS c FROM follows GROUP BY following_id) fer ON fer.following_id = u.id
       LEFT JOIN (SELECT follower_id, COUNT(*) AS c FROM follows GROUP BY follower_id) fing ON fing.follower_id = u.id
       LEFT JOIN follows fm ON fm.follower_id = u.id AND fm.following_id = $1
       LEFT JOIN (
         SELECT f2.following_id AS uid, COUNT(*) AS c
         FROM follows f1
         JOIN follows f2 ON f2.follower_id = f1.following_id
         WHERE f1.follower_id = $1
         GROUP BY f2.following_id
       ) mut ON mut.uid = u.id
       WHERE u.id <> $1
         AND COALESCE(u.banned, false) = false
         AND u.id NOT IN (SELECT following_id FROM follows WHERE follower_id = $1)
         AND u.id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = $1)
         AND u.id NOT IN (SELECT blocker_id FROM blocks WHERE blocked_id = $1)
         AND u.id NOT IN (SELECT dismissed_user_id FROM suggestion_dismissals WHERE user_id = $1)
       ORDER BY COALESCE(mut.c, 0) DESC,
         (COALESCE(fer.c, 0) + COALESCE(u.demo_followers, 0)) DESC,
         u.created_at DESC, u.id DESC
       LIMIT $2`,
      [req.userId, limit]
    );
    const suggestions = rows.map((row) => {
      const mutualCount = Number(row.mutual_count || 0);
      const followersCount = Number(row.followers_count || 0);
      const ageMs = Date.now() - new Date(row.created_at).getTime();
      let reason;
      if (row.is_ai) {
        reason = 'AI member';
      } else if (mutualCount > 0) {
        reason = mutualCount === 1 ? '1 mutual follow' : `${mutualCount} mutual follows`;
      } else if (followersCount >= 10) {
        reason = 'Popular on Rivo';
      } else if (ageMs >= 0 && ageMs <= 30 * 24 * 60 * 60 * 1000) {
        reason = 'New on Rivo';
      } else {
        reason = 'Suggested for you';
      }
      return {
        ...publicUser(row),
        displayName: row.name,
        isFollowing: false,
        mutualCount,
        reason,
      };
    });
    return res.json({ ok: true, suggestions });
  }));

  app.post('/api/suggestions/:id/dismiss', auth, wrap(async (req, res) => {
    const targetId = parseId(req.params.id);
    if (!targetId) return fail(res, 400, 'VALIDATION', 'Invalid user id');
    if (targetId === req.userId) {
      return fail(res, 400, 'VALIDATION', 'You cannot dismiss yourself');
    }
    const target = await getUserById(targetId);
    if (!target || target.banned) return fail(res, 404, 'NOT_FOUND', 'User not found');
    await query(
      `INSERT INTO suggestion_dismissals (user_id, dismissed_user_id)
       VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [req.userId, targetId]
    );
    return res.json({ ok: true });
  }));

  // ---------- Posts / feed / reels ----------
  const postSelect = `
    SELECT p.*, u.name AS author_name, u.username AS author_username,
      u.avatar_url AS author_avatar_url, p.user_id AS author_id,
      u.is_admin AS author_is_admin, u.verified_until AS author_verified_until,
      COALESCE(u.is_ai, false) AS author_is_ai, u.selected_badge AS author_selected_badge, u.name_sticker AS author_name_sticker,
      (COALESCE(fer.c, 0) + COALESCE(u.demo_followers, 0)) AS author_followers_count,
      mt.title AS music_title, mt.artist AS music_artist,
      mt.access_token AS music_access_token,
      COALESCE(lc.c, 0) AS likes_count,
      COALESCE(cc.c, 0) AS comments_count,
      (ml.user_id IS NOT NULL) AS liked_by_me,
      (sm.user_id IS NOT NULL) AS saved_by_me,
      (fp.user_id IS NOT NULL) AS favourited_by_me,
      ml.reaction AS my_reaction,
      COALESCE(u.hide_like_counts, false) AS author_hide_like_counts,
      $ME AS viewer_id, rp.caption AS repost_caption, ru.username AS repost_author_username
    FROM posts p
    JOIN users u ON u.id = p.user_id
    LEFT JOIN music_tracks mt ON mt.id = p.music_id
    LEFT JOIN posts rp ON rp.id = p.repost_of_id
    LEFT JOIN users ru ON ru.id = rp.user_id
    LEFT JOIN (SELECT post_id, COUNT(*) AS c FROM likes GROUP BY post_id) lc ON lc.post_id = p.id
    LEFT JOIN (SELECT post_id, COUNT(*) AS c FROM comments GROUP BY post_id) cc ON cc.post_id = p.id
    LEFT JOIN likes ml ON ml.post_id = p.id AND ml.user_id = $ME
    LEFT JOIN saved_posts sm ON sm.post_id = p.id AND sm.user_id = $ME
    LEFT JOIN favourite_posts fp ON fp.post_id = p.id AND fp.user_id = $ME
    LEFT JOIN (SELECT following_id, COUNT(*) AS c FROM follows GROUP BY following_id) fer ON fer.following_id = u.id`;

  // Privacy rule for a viewer placeholder like '$1': public for all,
  // followers for the author + their followers, private for the
  // author only. Admins get no special read access here (moderation
  // goes through /api/admin/*).
  const postVisibleSql = (viewer) => `(
    (p.publish_at IS NULL OR p.publish_at <= now() OR p.user_id = ${viewer})
    AND (p.user_id = ${viewer}
      OR p.user_id NOT IN (SELECT id FROM users WHERE COALESCE(is_private, false) = true)
      OR p.user_id IN (SELECT following_id FROM follows WHERE follower_id = ${viewer}))
    AND (COALESCE(p.privacy, 'public') = 'public'
    OR p.user_id = ${viewer}
    OR (COALESCE(p.privacy, 'public') = 'followers'
        AND p.user_id IN (SELECT following_id FROM follows WHERE follower_id = ${viewer}))
    OR (COALESCE(p.privacy, 'public') = 'close'
        AND p.user_id IN (SELECT user_id FROM close_friends WHERE friend_id = ${viewer})))
  )`;
  // Hide posts across a block in either direction (feed/reels/search).
  const postNotBlockedSql = (viewer) => `(
    p.user_id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = ${viewer})
    AND p.user_id NOT IN (SELECT blocker_id FROM blocks WHERE blocked_id = ${viewer})
    AND (p.user_id = ${viewer}
      OR p.user_id NOT IN (SELECT muted_id FROM mutes WHERE user_id = ${viewer}))
  )`;

  /** Fetch one post the viewer may see, or null (missing or private). */
  async function getVisiblePost(postId, viewerId) {
    const sql = `${postSelect.replaceAll('$ME', '$2')}
      WHERE p.id = $1 AND ${postVisibleSql('$2')}
        AND ${postNotBlockedSql('$2')}
        AND (COALESCE(u.banned, false) = false OR p.user_id = $2)`;
    const { rows } = await query(sql, [postId, viewerId]);
    return rows[0] || null;
  }

  async function withPolls(rows, viewerId) {
    if (!rows.length) return rows;
    const ids = rows.map((r) => Number(r.id));
    const ph = ids.map((_, i) => `$${i + 1}`).join(',');
    const opts = await query(
      `SELECT o.id, o.post_id, o.text, o.position, COUNT(v.user_id) AS votes
       FROM poll_options o LEFT JOIN poll_votes v ON v.option_id = o.id
       WHERE o.post_id IN (${ph}) GROUP BY o.id, o.post_id, o.text, o.position
       ORDER BY o.post_id, o.position`, ids);
    const ph2 = ids.map((_, i) => `$${i + 2}`).join(',');
    const mine = await query(
      `SELECT post_id, option_id FROM poll_votes WHERE user_id = $1 AND post_id IN (${ph2})`,
      [viewerId, ...ids]);
    const myMap = new Map(mine.rows.map((r) => [Number(r.post_id), Number(r.option_id)]));
    const byPost = new Map();
    for (const o of opts.rows) {
      const pid = Number(o.post_id);
      if (!byPost.has(pid)) byPost.set(pid, []);
      byPost.get(pid).push({ id: Number(o.id), text: o.text, votes: Number(o.votes) });
    }
    for (const r of rows) {
      const options = byPost.get(Number(r.id));
      r.poll = options && options.length
        ? { options, totalVotes: options.reduce((a, o) => a + o.votes, 0), myVote: myMap.get(Number(r.id)) || null }
        : null;
    }
    return rows;
  }

  app.post('/api/posts', auth, wrap(async (req, res) => {
    const caption = typeof req.body.caption === 'string' ? req.body.caption.trim() : '';
    const mediaType = req.body.mediaType === 'reel' ? 'reel' : 'image';
    const imageUrl = req.body.imageUrl || null;
    let videoUrl = req.body.videoUrl || null;
    let mediaId = null;
    if (caption.length > 2200) return fail(res, 400, 'VALIDATION', 'caption must be at most 2200 characters');
    if (extractHashtags(caption).length > 30) return fail(res, 400, 'VALIDATION', 'at most 30 hashtags');
    const parsedEdit = parseVideoEdit(req.body.videoEdit);
    if (parsedEdit.error) return fail(res, 400, 'VALIDATION', parsedEdit.error);
    if (mediaType === 'image' && !isValidImageValue(imageUrl)) {
      return fail(res, 400, 'VALIDATION', 'imageUrl is required (https URL or small base64 data image)');
    }
    if (mediaType === 'reel' && req.body.mediaId !== undefined && req.body.mediaId !== null) {
      // Reel from an uploaded video (POST /api/media). Takes precedence
      // over videoUrl when both are sent.
      mediaId = parseId(req.body.mediaId);
      if (!mediaId) return fail(res, 400, 'VALIDATION', 'mediaId is not valid');
      const media = await query(
        'SELECT id, owner_id, kind, access_token FROM media WHERE id = $1',
        [mediaId]
      );
      if (!media.rows[0]) return fail(res, 400, 'VALIDATION', 'mediaId does not exist');
      if (media.rows[0].kind !== 'video') {
        return fail(res, 400, 'VALIDATION', 'mediaId must reference an uploaded video');
      }
      if (Number(media.rows[0].owner_id) !== req.userId) {
        return fail(res, 403, 'FORBIDDEN', 'That media belongs to another user');
      }
      videoUrl = `/api/media/${mediaId}?t=${media.rows[0].access_token}`;
    } else if (mediaType === 'reel' && !isValidHttpUrl(videoUrl)) {
      return fail(res, 400, 'VALIDATION', 'videoUrl (https) or mediaId is required for a reel');
    }
    if (imageUrl && !isValidImageValue(imageUrl)) return fail(res, 400, 'VALIDATION', 'imageUrl is not valid or too large');
    const parsedPrivacy = parsePrivacy(req.body.privacy);
    if (parsedPrivacy.error) return fail(res, 400, 'VALIDATION', parsedPrivacy.error);
    const music = await resolveMusicId(req.body.musicId, req.userId);
    if (music.message) return fail(res, music.status, music.code, music.message);
    let publishAt = null;
    if (req.body.publishAt) {
      const d = new Date(req.body.publishAt);
      if (Number.isNaN(d.getTime()) || d.getTime() < Date.now() - 60000
        || d.getTime() > Date.now() + 30 * 24 * 3600 * 1000) {
        return fail(res, 400, 'VALIDATION', 'publishAt must be within the next 30 days');
      }
      publishAt = d.toISOString();
    }
    const { rows } = await query(
      `INSERT INTO posts (user_id, caption, image_url, media_type, video_url, media_id, privacy, music_id, publish_at, video_edit)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [req.userId, caption, imageUrl, mediaType, videoUrl, mediaId, parsedPrivacy.privacy, music.musicId, publishAt, mediaType==='reel'&&parsedEdit.value?JSON.stringify(parsedEdit.value):null]
    );
    if (!publishAt) await notifyMentions(caption, req.userId, rows[0].id, { privacy: parsedPrivacy.privacy });
    const sql = `${postSelect.replaceAll('$ME', '$2')} WHERE p.id = $1`;
    const pollOptions = Array.isArray(req.body.pollOptions)
      ? req.body.pollOptions.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 4) : [];
    if (pollOptions.length >= 2) {
      for (let i = 0; i < pollOptions.length; i += 1) {
        await query('INSERT INTO poll_options (post_id, text, position) VALUES ($1, $2, $3)',
          [rows[0].id, pollOptions[i].slice(0, 80), i]);
      }
    }
    const found = await query(sql, [rows[0].id, req.userId]);
    await withPolls(found.rows, req.userId);
    evaluateBadgesSoon(req.userId);
    return res.status(201).json({ post: publicPost(found.rows[0]) });
  }));

  app.get('/api/feed', auth, wrap(async (req, res) => {
    const { limit, offset } = pagination(req);
    // Feed boost: verified authors (blue tick / admin / owner) first,
    // then newest first within each group.
    const sql = `${postSelect.replaceAll('$ME', '$1')}
      WHERE (p.user_id = $1 OR p.user_id IN (SELECT following_id FROM follows WHERE follower_id = $1))
        AND ${postVisibleSql('$1')}
        AND ${postNotBlockedSql('$1')}
        AND (COALESCE(u.banned, false) = false OR p.user_id = $1)
      ORDER BY (CASE WHEN COALESCE(p.featured, false) THEN 0 ELSE 1 END),
        (CASE WHEN (u.verified_until > now() OR u.is_admin = true
          OR ($4 <> '' AND lower(u.username) = $4)) THEN 0 ELSE 1 END),
        p.created_at DESC, p.id DESC LIMIT $2 OFFSET $3`;
    const { rows } = await query(sql, [req.userId, limit, offset, envAdminUsername()]);
    const prefs = await getUserSettings(req.userId).catch(() => null);
    let visible = rows;
    if (prefs) {
      const hidden = new Set((prefs.feedHiddenUsers || []).map(Number));
      const notInterested = new Set((prefs.notInterestedPosts || []).map(Number));
      const snoozed = prefs.feedSnoozed || {};
      visible = rows.filter((r) => Number(r.user_id) === req.userId
        || (!hidden.has(Number(r.user_id)) && !notInterested.has(Number(r.id))
            && !(Number(snoozed[String(r.user_id)]) > Date.now())));
      if (prefs.feedOrder === 'favorites') {
        const fav = new Set((prefs.feedFavorites || []).map(Number));
        visible = [...visible].sort((a, b) =>
          (fav.has(Number(b.user_id)) ? 1 : 0) - (fav.has(Number(a.user_id)) ? 1 : 0));
      }
    }
    return res.json({ posts: (await withPolls(visible, req.userId)).map(publicPost), limit, offset });
  }));

  app.get('/api/me/liked-posts', auth, wrap(async (req, res) => {
    const { limit, offset } = pagination(req);
    const sql = `${postSelect.replaceAll('$ME', '$1')}
      JOIN likes lk ON lk.post_id = p.id AND lk.user_id = $1
      WHERE ${postVisibleSql('$1')}
        AND ${postNotBlockedSql('$1')}
        AND (COALESCE(u.banned, false) = false OR p.user_id = $1)
      ORDER BY lk.created_at DESC, p.created_at DESC, p.id DESC LIMIT $2 OFFSET $3`;
    const { rows } = await query(sql, [req.userId, limit, offset]);
    return res.json({ posts: (await withPolls(rows, req.userId)).map(publicPost), limit, offset });
  }));

  async function savedPosts(req, res) {
    const { limit, offset } = pagination(req);
    const sql = `${postSelect.replaceAll('$ME', '$1')}
      JOIN saved_posts sv ON sv.post_id = p.id AND sv.user_id = $1
      WHERE ${postVisibleSql('$1')}
        AND ${postNotBlockedSql('$1')}
        AND (COALESCE(u.banned, false) = false OR p.user_id = $1)
      ORDER BY sv.created_at DESC, p.created_at DESC, p.id DESC LIMIT $2 OFFSET $3`;
    const { rows } = await query(sql, [req.userId, limit, offset]);
    return res.json({ posts: (await withPolls(rows, req.userId)).map(publicPost), limit, offset });
  }
  app.get('/api/me/saved-posts', auth, wrap(savedPosts));
  app.get('/api/me/saved', auth, wrap(savedPosts));

  // Private favourites: only the owner can list them (no public route).
  app.get('/api/me/favourites', auth, wrap(async (req, res) => {
    const { limit, offset } = pagination(req);
    const sql = `${postSelect.replaceAll('$ME', '$1')}
      JOIN favourite_posts fv ON fv.post_id = p.id AND fv.user_id = $1
      WHERE ${postVisibleSql('$1')}
        AND ${postNotBlockedSql('$1')}
        AND (COALESCE(u.banned, false) = false OR p.user_id = $1)
      ORDER BY fv.created_at DESC, p.created_at DESC, p.id DESC LIMIT $2 OFFSET $3`;
    const { rows } = await query(sql, [req.userId, limit, offset]);
    return res.json({ posts: (await withPolls(rows, req.userId)).map(publicPost), limit, offset, private: true });
  }));

  app.get('/api/reels', auth, wrap(async (req, res) => {
    const { limit, offset } = pagination(req);
    const tabSql = req.query.tab === 'following'
      ? 'AND (p.user_id = $1 OR p.user_id IN (SELECT following_id FROM follows WHERE follower_id = $1))' : '';
    const sql = `${postSelect.replaceAll('$ME', '$1')}
      WHERE p.media_type = 'reel' ${tabSql}
        AND ${postVisibleSql('$1')}
        AND ${postNotBlockedSql('$1')}
        AND (COALESCE(u.banned, false) = false OR p.user_id = $1)
      ORDER BY p.created_at DESC, p.id DESC LIMIT $2 OFFSET $3`;
    const { rows } = await query(sql, [req.userId, limit, offset]);
    return res.json({ posts: (await withPolls(rows, req.userId)).map(publicPost), limit, offset });
  }));

  // Search users + posts by caption/hashtag/author (privacy + blocks
  // enforced). type=top|users|videos|photos picks the result tab.
  // NOTE: must stay above /api/posts/:id.
  app.get('/api/search', auth, wrap(async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
    const type = ['users', 'videos', 'photos'].includes(req.query.type) ? req.query.type : 'top';
    if (!q) return res.json({ users: [], posts: [], type });
    const escLike = (v) => `%${v.replace(/[%_\\]/g, '\\$&')}%`;
    const like = escLike(q);
    let users = { rows: [] };
    if (type === 'top' || type === 'users') {
      const userSql = `${profileSelect.replaceAll('$ME', '$3')}
        WHERE u.id <> $3 AND (u.username ILIKE $1 OR u.name ILIKE $2)
          AND COALESCE(u.banned, false) = false
          AND u.id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = $3)
          AND u.id NOT IN (SELECT blocker_id FROM blocks WHERE blocked_id = $3)
        ORDER BY u.username ASC LIMIT ${type === 'users' ? 30 : 10}`;
      users = await query(userSql, [like, like, req.userId]);
    }
    let posts = { rows: [] };
    const { limit, offset } = pagination(req, type === 'top' ? 20 : 30);
    if (type !== 'users') {
      // Every word must match the caption or the author, so
      // "bangla phonk" and "#phonk" both narrow properly.
      const terms = q.split(/\s+/).filter(Boolean).slice(0, 5);
      const params = [req.userId];
      const termSql = terms.map((term) => {
        params.push(escLike(term));
        const ph = `$${params.length}`;
        return `(p.caption ILIKE ${ph} OR u.username ILIKE ${ph} OR u.name ILIKE ${ph})`;
      }).join(' AND ');
      const kindSql = type === 'videos' ? "AND p.media_type = 'reel'"
        : type === 'photos' ? "AND COALESCE(p.media_type, 'image') <> 'reel'" : '';
      params.push(limit, offset);
      const postSql = `${postSelect.replaceAll('$ME', '$1')}
        WHERE ${termSql} ${kindSql}
          AND ${postVisibleSql('$1')}
          AND ${postNotBlockedSql('$1')}
          AND (COALESCE(u.banned, false) = false OR p.user_id = $1)
        ORDER BY p.created_at DESC, p.id DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`;
      posts = await query(postSql, params);
    }
    return res.json({
      users: users.rows.map((r) => publicUser(r)),
      posts: (await withPolls(posts.rows, req.userId)).map(publicPost),
      type,
      limit,
      offset,
    });
  }));

  // "You may like" search suggestions from REAL data only: hashtags and
  // repeated words from public posts (never private/followers-only,
  // banned or blocked authors), plus popular real users. Nothing is
  // invented — with little data the list is simply shorter. ?seed=N
  // rotates the window so Refresh shows the next real items.
  app.get('/api/search/suggestions', auth, wrap(async (req, res) => {
    const seed = Math.abs(parseInt(req.query.seed, 10) || 0) % 1000;
    const { rows } = await query(
      `SELECT p.caption FROM posts p
       JOIN users u ON u.id = p.user_id
       WHERE COALESCE(p.privacy, 'public') = 'public' AND (p.publish_at IS NULL OR p.publish_at <= now())
         AND COALESCE(u.banned, false) = false AND COALESCE(u.is_ai, false) = false
         AND p.caption IS NOT NULL AND p.caption <> ''
         AND p.user_id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = $1)
         AND p.user_id NOT IN (SELECT blocker_id FROM blocks WHERE blocked_id = $1)
       ORDER BY p.created_at DESC, p.id DESC LIMIT 500`,
      [req.userId]
    );
    const STOP = new Set(('the and for you your with this that from have has are was were will would can cant dont ' +
      'ami tumi amar tomar ache hobe kore kori koro na ki ke ka ekta ekhon ajke kalke valo bhalo ' +
      'আমি তুমি আমার তোমার আছে হবে করে করি না কি কে একটা এখন আজকে কালকে ভালো').split(' '));
    const tagCounts = new Map();
    const wordCounts = new Map();
    for (const row of rows) {
      const caption = String(row.caption || '');
      const tags = new Set();
      for (const m of caption.matchAll(/#([\p{L}\p{N}_]{2,40})/gu)) {
        tags.add(`#${m[1].toLowerCase()}`);
      }
      for (const tag of tags) tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
      const words = new Set();
      for (const m of caption.toLowerCase().matchAll(/[\p{L}\p{N}]{3,30}/gu)) {
        const w = m[0];
        if (!STOP.has(w) && !/^\d+$/.test(w)) words.add(w);
      }
      for (const w of words) wordCounts.set(w, (wordCounts.get(w) || 0) + 1);
    }
    const byCount = (a, b) => b.count - a.count || a.text.localeCompare(b.text);
    const pool = [
      ...[...tagCounts].map(([text, count]) => ({ type: 'hashtag', text, count })),
      ...[...wordCounts].filter(([, count]) => count >= 2)
        .map(([text, count]) => ({ type: 'term', text, count })),
    ].sort(byCount);
    const rotateTake = (arr, take, step) => {
      if (!arr.length) return [];
      const start = (seed * step) % arr.length;
      const out = [];
      for (let i = 0; i < Math.min(take, arr.length); i += 1) {
        out.push(arr[(start + i) % arr.length]);
      }
      return out;
    };
    const suggestions = rotateTake(pool, 8, 8);
    const userSql = `${profileSelect.replaceAll('$ME', '$1')}
      WHERE u.id <> $1 AND COALESCE(u.banned, false) = false
        AND u.id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = $1)
        AND u.id NOT IN (SELECT blocker_id FROM blocks WHERE blocked_id = $1)
      ORDER BY followers_count DESC, u.created_at DESC, u.id DESC LIMIT 12`;
    const pop = await query(userSql, [req.userId]);
    const users = rotateTake(pop.rows.map((r) => publicUser(r)), 3, 3);
    return res.json({ ok: true, suggestions, users });
  }));

  app.get('/api/users/:id/posts', auth, wrap(async (req, res) => {
    const userId = parseId(req.params.id);
    if (!userId) return fail(res, 400, 'VALIDATION', 'Invalid user id');
    const { limit, offset } = pagination(req);
    const sql = `${postSelect.replaceAll('$ME', '$2')}
      WHERE p.user_id = $1 AND ${postVisibleSql('$2')}
        AND ${postNotBlockedSql('$2')}
        AND (COALESCE(u.banned, false) = false OR p.user_id = $2)
      ORDER BY p.created_at DESC, p.id DESC LIMIT $3 OFFSET $4`;
    const { rows } = await query(sql, [userId, req.userId, limit, offset]);
    return res.json({ posts: (await withPolls(rows, req.userId)).map(publicPost), limit, offset });
  }));

  app.get('/api/posts/:id', auth, wrap(async (req, res) => {
    const postId = parseId(req.params.id);
    if (!postId) return fail(res, 400, 'VALIDATION', 'Invalid post id');
    const row = await getVisiblePost(postId, req.userId);
    if (!row) return fail(res, 404, 'NOT_FOUND', 'Post not found');
    await withPolls([row], req.userId);
    return res.json({ post: publicPost(row) });
  }));

  // Edit own post: privacy and/or caption. New @mentions in an edited
  // caption notify once (already-notified users are not re-notified).
  app.patch('/api/posts/:id', auth, wrap(async (req, res) => {
    const postId = parseId(req.params.id);
    if (!postId) return fail(res, 400, 'VALIDATION', 'Invalid post id');
    const existing = await query('SELECT id, user_id, caption, privacy FROM posts WHERE id = $1', [postId]);
    if (!existing.rows[0]) return fail(res, 404, 'NOT_FOUND', 'Post not found');
    if (Number(existing.rows[0].user_id) !== req.userId) {
      return fail(res, 403, 'FORBIDDEN', 'You can only edit your own posts');
    }
    let caption = existing.rows[0].caption;
    let privacy = existing.rows[0].privacy || 'public';
    if (req.body.caption !== undefined) {
      caption = typeof req.body.caption === 'string' ? req.body.caption.trim() : null;
      if (caption === null || caption.length > 2200) {
        return fail(res, 400, 'VALIDATION', 'caption must be at most 2200 characters');
      }
    }
    if (req.body.privacy !== undefined) {
      const parsed = parsePrivacy(req.body.privacy);
      if (parsed.error) return fail(res, 400, 'VALIDATION', parsed.error);
      privacy = parsed.privacy;
    }
    await query('UPDATE posts SET caption = $1, privacy = $2 WHERE id = $3', [caption, privacy, postId]);
    if (req.body.caption !== undefined) {
      await notifyMentions(caption, req.userId, postId, { dedupePost: true, privacy });
    }
    const row = await getVisiblePost(postId, req.userId);
    return res.json({ post: publicPost(row) });
  }));

  // Delete own post (admins may delete any post here too; the admin
  // endpoint remains for moderation lists).
  app.delete('/api/posts/:id', auth, wrap(async (req, res) => {
    const postId = parseId(req.params.id);
    if (!postId) return fail(res, 400, 'VALIDATION', 'Invalid post id');
    const existing = await query('SELECT id, user_id FROM posts WHERE id = $1', [postId]);
    if (!existing.rows[0]) return fail(res, 404, 'NOT_FOUND', 'Post not found');
    if (Number(existing.rows[0].user_id) !== req.userId && !req.isAdmin) {
      return fail(res, 403, 'FORBIDDEN', 'You can only delete your own posts');
    }
    await deletePostAndMedia(postId);
    return res.json({ ok: true, deletedPostId: postId });
  }));

  app.post('/api/posts/:id/save', auth, wrap(async (req, res) => {
    const postId = parseId(req.params.id);
    if (!postId) return fail(res, 400, 'VALIDATION', 'Invalid post id');
    const row = await getVisiblePost(postId, req.userId);
    if (!row) return fail(res, 404, 'NOT_FOUND', 'Post not found');
    await query(
      `INSERT INTO saved_posts (user_id, post_id) VALUES ($1, $2)
       ON CONFLICT DO NOTHING`,
      [req.userId, postId]
    );
    return res.json({ saved: true });
  }));

  app.post('/api/posts/:id/favourite', auth, wrap(async (req, res) => {
    const postId = parseId(req.params.id);
    if (!postId) return fail(res, 400, 'VALIDATION', 'Invalid post id');
    const row = await getVisiblePost(postId, req.userId);
    if (!row) return fail(res, 404, 'NOT_FOUND', 'Post not found');
    await query('INSERT INTO favourite_posts (user_id, post_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [req.userId, postId]);
    return res.json({ favourited: true, private: true });
  }));

  app.delete('/api/posts/:id/favourite', auth, wrap(async (req, res) => {
    const postId = parseId(req.params.id);
    if (!postId) return fail(res, 400, 'VALIDATION', 'Invalid post id');
    await query('DELETE FROM favourite_posts WHERE user_id = $1 AND post_id = $2', [req.userId, postId]);
    return res.json({ favourited: false, private: true });
  }));

  app.delete('/api/posts/:id/save', auth, wrap(async (req, res) => {
    const postId = parseId(req.params.id);
    if (!postId) return fail(res, 400, 'VALIDATION', 'Invalid post id');
    await query('DELETE FROM saved_posts WHERE user_id = $1 AND post_id = $2', [req.userId, postId]);
    return res.json({ saved: false });
  }));

  async function getPostOwner(postId) {
    const { rows } = await query(
      `SELECT p.id, p.user_id, p.caption, p.privacy, p.publish_at, u.banned AS author_banned, u.is_private AS author_private
       FROM posts p JOIN users u ON u.id = p.user_id WHERE p.id = $1`,
      [postId]
    );
    return rows[0] || null;
  }

  // Same privacy + block + banned rule as getVisiblePost, for meta.
  async function canViewPostMeta(post, viewerId) {
    if (!post) return false;
    if (Number(post.user_id) === Number(viewerId)) return true;
    if (post.author_banned) return false;
    if (await isBlockedEither(viewerId, post.user_id)) return false;
    if (post.publish_at && new Date(post.publish_at).getTime() > Date.now()) return false;
    if (post.author_private) {
      const f = await query('SELECT follower_id FROM follows WHERE follower_id = $1 AND following_id = $2', [viewerId, post.user_id]);
      if (f.rows.length === 0) return false;
    }
    const privacy = post.privacy || 'public';
    if (privacy === 'public') return true;
    if (privacy === 'close') {
      const cf = await query('SELECT friend_id FROM close_friends WHERE user_id = $1 AND friend_id = $2', [post.user_id, viewerId]);
      return cf.rows.length > 0;
    }
    if (privacy !== 'followers') return false;
    const { rows } = await query(
      'SELECT follower_id FROM follows WHERE follower_id = $1 AND following_id = $2',
      [viewerId, post.user_id]
    );
    return rows.length > 0;
  }

  app.post('/api/posts/:id/like', auth, wrap(async (req, res) => {
    const postId = parseId(req.params.id);
    if (!postId) return fail(res, 400, 'VALIDATION', 'Invalid post id');
    const post = await getPostOwner(postId);
    if (!post || !(await canViewPostMeta(post, req.userId))) {
      return fail(res, 404, 'NOT_FOUND', 'Post not found');
    }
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
    const post = await getPostOwner(postId);
    if (!post || !(await canViewPostMeta(post, req.userId))) {
      return fail(res, 404, 'NOT_FOUND', 'Post not found');
    }
    // One counted view per user per day.
    const counted = await claimCounter(req.userId, 'post_view', postId);
    const { rows } = counted
      ? await query(
        'UPDATE posts SET views_count = COALESCE(views_count, 0) + 1 WHERE id = $1 RETURNING views_count',
        [postId]
      )
      : await query('SELECT views_count FROM posts WHERE id = $1', [postId]);
    if (!rows[0]) return fail(res, 404, 'NOT_FOUND', 'Post not found');
    return res.json({ viewsCount: Number(rows[0].views_count || 0), counted });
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
    const post = await getPostOwner(postId);
    if (!post || !(await canViewPostMeta(post, req.userId))) {
      return fail(res, 404, 'NOT_FOUND', 'Post not found');
    }
    const { limit, offset, cursor } = pagination(req, 200, 200);
    const params = [postId, req.userId];
    let cursorSql = '';
    if (cursor) { params.push(cursor); cursorSql = ' AND c.id > $3'; }
    params.push(limit, offset);
    const { rows } = await query(
      `SELECT c.*, u.name AS author_name, u.username AS author_username, u.avatar_url AS author_avatar_url,
         u.is_admin AS author_is_admin, u.verified_until AS author_verified_until,
         COALESCE(u.is_ai, false) AS author_is_ai, u.selected_badge AS author_selected_badge, u.name_sticker AS author_name_sticker,
         COALESCE(clc.c, 0) AS likes_count,
         (clm.user_id IS NOT NULL) AS liked_by_me
       FROM comments c JOIN users u ON u.id = c.user_id
       LEFT JOIN (SELECT comment_id, COUNT(*) AS c FROM comment_likes GROUP BY comment_id) clc ON clc.comment_id = c.id
       LEFT JOIN comment_likes clm ON clm.comment_id = c.id AND clm.user_id = $2
       WHERE c.post_id = $1${cursorSql}
         AND (COALESCE(u.banned, false) = false OR c.user_id = $2)
         AND c.user_id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = $2)
         AND c.user_id NOT IN (SELECT blocker_id FROM blocks WHERE blocked_id = $2)
         AND (c.user_id = $2 OR c.user_id NOT IN (SELECT muted_id FROM mutes WHERE user_id = $2))
       ORDER BY COALESCE(c.pinned, false) DESC, c.created_at ASC, c.id ASC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    return res.json({
      limit,
      offset,
      comments: rows.map((r) => ({
        id: Number(r.id),
        postId: Number(r.post_id),
        parentId: r.parent_id ? Number(r.parent_id) : null,
        pinned: Boolean(r.pinned),
        likesCount: Number(r.likes_count || 0),
        likedByMe: Boolean(r.liked_by_me),
        text: r.text,
        createdAt: r.created_at,
        author: {
          id: Number(r.user_id), name: r.author_name, username: r.author_username,
          avatarUrl: r.author_avatar_url || null,
          verified: isVerifiedUser({
            username: r.author_username, is_admin: r.author_is_admin,
            verified_until: r.author_verified_until,
          }),
          isAi: Boolean(r.author_is_ai),
          nameSticker: nameStickerFor({
            username: r.author_username,
            is_admin: r.author_is_admin,
            verified_until: r.author_verified_until,
            name_sticker: r.author_name_sticker,
          }),
          selectedBadge: selectedBadgeShape(r.author_selected_badge),
        },
      })),
    });
  }));

  app.post('/api/posts/:id/comments', auth, wrap(async (req, res) => {
    const postId = parseId(req.params.id);
    if (!postId) return fail(res, 400, 'VALIDATION', 'Invalid post id');
    const text = typeof req.body.text === 'string' ? req.body.text.trim() : '';
    if (text.length < 1 || text.length > 1000) return fail(res, 400, 'VALIDATION', 'text must be 1-1000 characters');
    const post = await getPostOwner(postId);
    if (!post || !(await canViewPostMeta(post, req.userId))) {
      return fail(res, 404, 'NOT_FOUND', 'Post not found');
    }
    if (!(await settingAllows(post.user_id, req.userId, 'whoCanComment'))) {
      return fail(res, 403, 'COMMENTS_OFF', 'Comments are turned off for this user');
    }
    let parentId = null;
    if (req.body.parentId) {
      parentId = parseId(req.body.parentId);
      const par = parentId ? await query('SELECT id FROM comments WHERE id = $1 AND post_id = $2', [parentId, postId]) : { rows: [] };
      if (!par.rows[0]) return fail(res, 400, 'VALIDATION', 'parentId is not a comment on this post');
    }
    const { rows } = await query(
      'INSERT INTO comments (post_id, user_id, text, parent_id) VALUES ($1, $2, $3, $4) RETURNING *',
      [postId, req.userId, text, parentId]
    );
    await notify(post.user_id, req.userId, 'comment', postId);
    await notifyMentions(text, req.userId, postId, { privacy: post.privacy || 'public', ownerId: post.user_id });
    {
      const mentioned = parseMentions(text);
      const ph = mentioned.map((_, i) => `$${i + 2}`).join(', ');
      const { rows: targets } = await query(
        `SELECT * FROM users WHERE COALESCE(is_ai, false) = true AND COALESCE(banned, false) = false
           AND (id = $1${mentioned.length ? ` OR username IN (${ph})` : ''})`,
        [post.user_id, ...mentioned]
      );
      for (const aiRow of targets.slice(0, 2)) {
        setImmediate(() => { aiReplyComment(aiRow, post, rows[0], req.userId); });
      }
    }
    const me = await getUserById(req.userId);
    return res.status(201).json({
      comment: {
        id: Number(rows[0].id),
        postId,
        parentId,
        pinned: false,
        likesCount: 0,
        likedByMe: false,
        text: rows[0].text,
        createdAt: rows[0].created_at,
        author: publicUser(me),
      },
    });
  }));


  // ---------- v5.3: reactions, comment actions, collections, drafts, close friends ----------
  app.post('/api/posts/:id/react', auth, wrap(async (req, res) => {
    const postId = parseId(req.params.id);
    const reaction = req.body.reaction;
    if (!postId || !REACTION_VALUES.includes(reaction)) return fail(res, 400, 'VALIDATION', 'reaction is not valid');
    const post = await getPostOwner(postId);
    if (!post || !(await canViewPostMeta(post, req.userId))) return fail(res, 404, 'NOT_FOUND', 'Post not found');
    const existing = await query('SELECT reaction FROM likes WHERE user_id = $1 AND post_id = $2', [req.userId, postId]);
    if (existing.rows[0] && existing.rows[0].reaction === reaction) {
      await query('DELETE FROM likes WHERE user_id = $1 AND post_id = $2', [req.userId, postId]);
      const c = await query('SELECT COUNT(*) AS c FROM likes WHERE post_id = $1', [postId]);
      return res.json({ liked: false, myReaction: null, likesCount: Number(c.rows[0].c) });
    }
    await query(`INSERT INTO likes (user_id, post_id, reaction) VALUES ($1, $2, $3)
      ON CONFLICT (user_id, post_id) DO UPDATE SET reaction = EXCLUDED.reaction`, [req.userId, postId, reaction]);
    if (!existing.rows[0]) await notify(post.user_id, req.userId, 'like', postId);
    const c = await query('SELECT COUNT(*) AS c FROM likes WHERE post_id = $1', [postId]);
    return res.json({ liked: true, myReaction: reaction, likesCount: Number(c.rows[0].c) });
  }));

  async function getCommentMeta(commentId) {
    const { rows } = await query(
      `SELECT c.*, p.user_id AS post_owner_id, p.privacy AS post_privacy, p.publish_at AS post_publish_at
       FROM comments c JOIN posts p ON p.id = c.post_id WHERE c.id = $1`, [commentId]);
    return rows[0] || null;
  }
  app.post('/api/comments/:id/like', auth, wrap(async (req, res) => {
    const id = parseId(req.params.id); if (!id) return fail(res, 400, 'VALIDATION', 'Invalid comment id');
    const cm = await getCommentMeta(id);
    if (!cm || !(await canViewPostMeta({ user_id: cm.post_owner_id, privacy: cm.post_privacy, publish_at: cm.post_publish_at }, req.userId))) {
      return fail(res, 404, 'NOT_FOUND', 'Comment not found');
    }
    const ex = await query('SELECT user_id FROM comment_likes WHERE user_id = $1 AND comment_id = $2', [req.userId, id]);
    if (ex.rows[0]) await query('DELETE FROM comment_likes WHERE user_id = $1 AND comment_id = $2', [req.userId, id]);
    else await query('INSERT INTO comment_likes (user_id, comment_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [req.userId, id]);
    const c = await query('SELECT COUNT(*) AS c FROM comment_likes WHERE comment_id = $1', [id]);
    return res.json({ liked: !ex.rows[0], likesCount: Number(c.rows[0].c) });
  }));
  app.post('/api/comments/:id/pin', auth, wrap(async (req, res) => {
    const id = parseId(req.params.id); if (!id) return fail(res, 400, 'VALIDATION', 'Invalid comment id');
    const cm = await getCommentMeta(id);
    if (!cm) return fail(res, 404, 'NOT_FOUND', 'Comment not found');
    if (Number(cm.post_owner_id) !== req.userId) return fail(res, 403, 'FORBIDDEN', 'Only the post owner can pin comments');
    const pinned = !cm.pinned;
    if (pinned) await query('UPDATE comments SET pinned = false WHERE post_id = $1', [cm.post_id]);
    await query('UPDATE comments SET pinned = $1 WHERE id = $2', [pinned, id]);
    return res.json({ pinned });
  }));
  app.delete('/api/comments/:id', auth, wrap(async (req, res) => {
    const id = parseId(req.params.id); if (!id) return fail(res, 400, 'VALIDATION', 'Invalid comment id');
    const cm = await getCommentMeta(id);
    if (!cm) return fail(res, 404, 'NOT_FOUND', 'Comment not found');
    if (Number(cm.user_id) !== req.userId && Number(cm.post_owner_id) !== req.userId && !req.isAdmin) {
      return fail(res, 403, 'FORBIDDEN', 'You cannot delete this comment');
    }
    await query('DELETE FROM comments WHERE id = $1', [id]);
    return res.json({ ok: true });
  }));

  app.get('/api/me/close-friends', auth, wrap(async (req, res) => {
    const { rows } = await query(
      `SELECT u.* FROM close_friends cf JOIN users u ON u.id = cf.friend_id
       WHERE cf.user_id = $1 ORDER BY u.username ASC`, [req.userId]);
    return res.json({ users: rows.map((r) => publicUser(r)) });
  }));
  app.post('/api/me/close-friends/:id', auth, wrap(async (req, res) => {
    const friendId = parseId(req.params.id);
    if (!friendId || friendId === req.userId) return fail(res, 400, 'VALIDATION', 'Invalid user id');
    const u = await getUserById(friendId);
    if (!u || u.banned) return fail(res, 404, 'NOT_FOUND', 'User not found');
    if (await isBlockedEither(req.userId, friendId)) return fail(res, 403, 'BLOCKED', 'You cannot add this user');
    await query('INSERT INTO close_friends (user_id, friend_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [req.userId, friendId]);
    return res.json({ closeFriend: true });
  }));
  app.delete('/api/me/close-friends/:id', auth, wrap(async (req, res) => {
    const friendId = parseId(req.params.id);
    if (!friendId) return fail(res, 400, 'VALIDATION', 'Invalid user id');
    await query('DELETE FROM close_friends WHERE user_id = $1 AND friend_id = $2', [req.userId, friendId]);
    return res.json({ closeFriend: false });
  }));

  app.get('/api/me/collections', auth, wrap(async (req, res) => {
    const { rows } = await query(
      `SELECT sc.*, (SELECT COUNT(*) FROM collection_posts cp WHERE cp.collection_id = sc.id) AS posts_count
       FROM saved_collections sc WHERE sc.user_id = $1 ORDER BY sc.created_at DESC`, [req.userId]);
    return res.json({ collections: rows.map((r) => ({ id: Number(r.id), name: r.name, postsCount: Number(r.posts_count || 0), createdAt: r.created_at })) });
  }));
  app.post('/api/me/collections', auth, wrap(async (req, res) => {
    const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
    if (name.length < 1 || name.length > 60) return fail(res, 400, 'VALIDATION', 'name must be 1-60 characters');
    const { rows } = await query('INSERT INTO saved_collections (user_id, name) VALUES ($1, $2) RETURNING *', [req.userId, name]);
    return res.status(201).json({ collection: { id: Number(rows[0].id), name: rows[0].name, postsCount: 0 } });
  }));
  app.delete('/api/me/collections/:id', auth, wrap(async (req, res) => {
    const id = parseId(req.params.id); if (!id) return fail(res, 400, 'VALIDATION', 'Invalid collection id');
    await query('DELETE FROM saved_collections WHERE id = $1 AND user_id = $2', [id, req.userId]);
    return res.json({ ok: true });
  }));
  app.post('/api/me/collections/:id/posts/:postId', auth, wrap(async (req, res) => {
    const id = parseId(req.params.id); const postId = parseId(req.params.postId);
    if (!id || !postId) return fail(res, 400, 'VALIDATION', 'Invalid id');
    const col = await query('SELECT id FROM saved_collections WHERE id = $1 AND user_id = $2', [id, req.userId]);
    if (!col.rows[0]) return fail(res, 404, 'NOT_FOUND', 'Collection not found');
    const post = await getVisiblePost(postId, req.userId);
    if (!post) return fail(res, 404, 'NOT_FOUND', 'Post not found');
    await query('INSERT INTO collection_posts (collection_id, post_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, postId]);
    await query('INSERT INTO saved_posts (user_id, post_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [req.userId, postId]);
    return res.json({ ok: true, saved: true });
  }));
  app.delete('/api/me/collections/:id/posts/:postId', auth, wrap(async (req, res) => {
    const id = parseId(req.params.id); const postId = parseId(req.params.postId);
    if (!id || !postId) return fail(res, 400, 'VALIDATION', 'Invalid id');
    await query(`DELETE FROM collection_posts WHERE collection_id = $1 AND post_id = $2
      AND collection_id IN (SELECT id FROM saved_collections WHERE user_id = $3)`, [id, postId, req.userId]);
    return res.json({ ok: true });
  }));
  app.get('/api/me/collections/:id/posts', auth, wrap(async (req, res) => {
    const id = parseId(req.params.id); if (!id) return fail(res, 400, 'VALIDATION', 'Invalid collection id');
    const col = await query('SELECT id FROM saved_collections WHERE id = $1 AND user_id = $2', [id, req.userId]);
    if (!col.rows[0]) return fail(res, 404, 'NOT_FOUND', 'Collection not found');
    const { limit, offset } = pagination(req);
    const sql = `${postSelect.replaceAll('$ME', '$2')}
      JOIN collection_posts cp ON cp.post_id = p.id AND cp.collection_id = $1
      WHERE ${postVisibleSql('$2')} AND ${postNotBlockedSql('$2')}
      ORDER BY cp.created_at DESC LIMIT $3 OFFSET $4`;
    const { rows } = await query(sql, [id, req.userId, limit, offset]);
    return res.json({ posts: (await withPolls(rows, req.userId)).map(publicPost), limit, offset });
  }));

  app.get('/api/me/drafts', auth, wrap(async (req, res) => {
    const { rows } = await query('SELECT * FROM post_drafts WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 50', [req.userId]);
    return res.json({ drafts: rows.map((r) => ({ id: Number(r.id), caption: r.caption, imageUrl: r.image_url || null, privacy: r.privacy, createdAt: r.created_at, updatedAt: r.updated_at })) });
  }));
  app.post('/api/me/drafts', auth, wrap(async (req, res) => {
    const caption = typeof req.body.caption === 'string' ? req.body.caption.trim() : '';
    if (caption.length > 2200) return fail(res, 400, 'VALIDATION', 'caption too long');
    const imageUrl = req.body.imageUrl || null;
    if (imageUrl && !isValidImageValue(imageUrl)) return fail(res, 400, 'VALIDATION', 'imageUrl is not valid');
    if (!caption && !imageUrl) return fail(res, 400, 'VALIDATION', 'Draft is empty');
    const parsed = parsePrivacy(req.body.privacy);
    if (parsed.error) return fail(res, 400, 'VALIDATION', parsed.error);
    const { rows } = await query(
      'INSERT INTO post_drafts (user_id, caption, image_url, privacy) VALUES ($1, $2, $3, $4) RETURNING *',
      [req.userId, caption, imageUrl, parsed.privacy]);
    return res.status(201).json({ draft: { id: Number(rows[0].id), caption: rows[0].caption, imageUrl: rows[0].image_url || null, privacy: rows[0].privacy } });
  }));
  app.delete('/api/me/drafts/:id', auth, wrap(async (req, res) => {
    const id = parseId(req.params.id); if (!id) return fail(res, 400, 'VALIDATION', 'Invalid draft id');
    await query('DELETE FROM post_drafts WHERE id = $1 AND user_id = $2', [id, req.userId]);
    return res.json({ ok: true });
  }));

  /**
   * Append a Buffer to a BYTEA column in chunks. One giant
   * decode($base64) parameter works on real PostgreSQL but blows up
   * the pg-mem local fallback's parser around ~12 MB, so uploads
   * over 4 MB are appended in 768 KB chunks. (pg-mem's bytea ||
   * can mangle non-UTF8 bytes locally; production PostgreSQL is
   * exact either way, and uploads up to 4 MB take the single-decode
   * path that round-trips everywhere.)
   * Table name is internal-only ('media' | 'music_tracks').
   */
  const BYTEA_SINGLE_MAX = 4 * 1024 * 1024;
  async function appendByteaChunks(table, id, buffer) {
    const CHUNK = 786432; // multiple of 3, so each base64 chunk is clean
    for (let offset = 0; offset < buffer.length; offset += CHUNK) {
      const part = buffer.subarray(offset, offset + CHUNK);
      await query(
        `UPDATE ${table} SET data = data || decode($1, 'base64') WHERE id = $2`,
        [part.toString('base64'), id]
      );
    }
  }

  // ---------- Media upload / playback (reel videos, ad images) ----------
  // New uploads go to S3 object storage when configured (storage_key
  // set, data empty); otherwise — and whenever an S3 PUT fails —
  // bytes are stored as BYTEA in Postgres, as all pre-S3 media was.
  // Playback is proxied by this server either way, so the URL shape
  // never changes. Caps: 12 MB decoded video, 25 MB for blue-tick
  // subscribers. The playback URL carries an
  // unguessable access token because a video element cannot send an
  // Authorization header. kind 'image' (2 MB cap) is admin-only and
  // exists for ad images uploaded from the admin panel; the returned
  // /api/media/<id>?t=... path is stored as the ad's imageUrl.
  app.post('/api/media', auth, wrap(async (req, res) => {
    const kind = req.body.kind;
    if (kind !== 'video' && kind !== 'image') {
      return fail(res, 400, 'VALIDATION', "kind must be 'video' or 'image'");
    }
    if (kind === 'image' && !req.isAdmin) {
      return fail(res, 403, 'NOT_ADMIN', 'Image uploads are admin-only');
    }
    const declaredMime = typeof req.body.mimeType === 'string'
      ? req.body.mimeType.trim().toLowerCase() : '';
    const verified = isVerifiedUser(req.user);
    const isImage = kind === 'image';
    const maxBytes = isImage
      ? MAX_AD_IMAGE_BYTES
      : (verified ? MAX_VIDEO_BYTES_VERIFIED : MAX_VIDEO_BYTES);
    const maxLabel = isImage ? '2 MB' : (verified ? '25 MB' : '12 MB');
    const decoded = decodeBase64Upload(
      req.body.dataBase64, maxBytes,
      `${isImage ? 'Image' : 'Video'} is too large (max ${maxLabel})`, declaredMime
    );
    if (decoded.error) return fail(res, decoded.status, decoded.code, decoded.error);
    const mimeType = decoded.mimeType;
    const allowedMimes = isImage ? IMAGE_MIME_TYPES : VIDEO_MIME_TYPES;
    if (!allowedMimes.includes(mimeType)) {
      return fail(res, 400, 'VALIDATION', `mimeType must be one of: ${allowedMimes.join(', ')}`);
    }
    const buffer = decoded.buffer;
    if (!sniffMatchesMime(buffer, mimeType)) {
      return fail(res, 400, 'VALIDATION', 'file content does not match the declared mimeType');
    }
    if (!(await checkMediaQuota(req.userId, buffer.length))) {
      return fail(res, 413, 'QUOTA_EXCEEDED', 'Upload storage quota exceeded (200 MB)');
    }
    const accessToken = crypto.randomBytes(24).toString('hex');
    const storageKey = await tryPutS3(kind === 'image' ? 'images' : 'videos', buffer, mimeType);
    // DB fallback: insert empty, then append the bytes in chunks
    // (see appendByteaChunks). decode(..., 'base64') stores true
    // binary bytes on real PostgreSQL; db.js registers it for
    // pg-mem too. S3 rows keep data empty and carry storage_key.
    const chunked = !storageKey && buffer.length > BYTEA_SINGLE_MAX;
    let row;
    try {
      const { rows } = await query(
        `INSERT INTO media (owner_id, kind, mime_type, size_bytes, access_token, storage_key, data)
         VALUES ($1, $2, $3, $4, $5, $6, decode($7, 'base64'))
         RETURNING id, size_bytes, mime_type, access_token`,
        [req.userId, kind, mimeType, buffer.length, accessToken, storageKey,
          storageKey || chunked ? '' : buffer.toString('base64')]
      );
      row = rows[0];
      if (chunked) await appendByteaChunks('media', row.id, buffer);
    } catch (err) {
      if (row) await deleteStoredRows('media', 'id = $1', [row.id]).catch(() => {});
      else await deleteS3Keys([storageKey]);
      throw err;
    }
    return res.status(201).json({
      mediaId: Number(row.id),
      url: `/api/media/${Number(row.id)}?t=${row.access_token}`,
      sizeBytes: Number(row.size_bytes),
      mimeType: row.mime_type,
    });
  }));

  /**
   * Stream stored bytes: metadata + token are checked BEFORE the
   * (potentially multi-MB) data column is loaded, so bad-token
   * requests never pull file bytes out of the database.
   * Table is internal-only ('media' | 'music_tracks').
   */
  async function serveStoredBytes(req, res, table, id, notFoundMessage) {
    const meta = await query(
      `SELECT id, mime_type, size_bytes, access_token, storage_key FROM ${table} WHERE id = $1`,
      [id]
    );
    const row = meta.rows[0];
    if (!row) return fail(res, 404, 'NOT_FOUND', notFoundMessage);
    const token = typeof req.query.t === 'string' ? req.query.t : '';
    const expected = Buffer.from(String(row.access_token));
    const given = Buffer.from(token);
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
      return fail(res, 403, 'FORBIDDEN', 'Invalid access token');
    }
    if (row.storage_key) return serveS3Bytes(req, res, row, notFoundMessage);
    // Old / fallback rows: bytes in Postgres.
    const data = await query(`SELECT data FROM ${table} WHERE id = $1`, [id]);
    if (!data.rows[0]) return fail(res, 404, 'NOT_FOUND', notFoundMessage);
    return serveTokenBytes(req, res, { ...row, data: data.rows[0].data }, notFoundMessage);
  }

  /**
   * Proxy an S3 object to the client, forwarding a valid Range
   * header so video seeking works exactly like the BYTEA path.
   * The bucket stays private; only this server holds the keys.
   */
  async function serveS3Bytes(req, res, row, notFoundMessage) {
    if (!s3) {
      return fail(res, 502, 'STORAGE_UNAVAILABLE', 'Media storage is not configured');
    }
    const range = typeof req.headers.range === 'string' ? req.headers.range.trim() : '';
    const validRange = /^bytes=\d*-\d*$/.test(range) && range !== 'bytes=-' ? range : '';
    let upstream;
    try {
      upstream = await s3.getObject(row.storage_key, validRange || undefined);
    } catch (err) {
      console.warn('[rivo] S3 GET failed:', err.message);
      return fail(res, 502, 'STORAGE_UNAVAILABLE', 'Media storage is unavailable');
    }
    if (upstream.status === 404) return fail(res, 404, 'NOT_FOUND', notFoundMessage);
    if (upstream.status === 416) {
      const total = Number(row.size_bytes || 0);
      res.setHeader('Content-Range',
        upstream.headers.get('content-range') || `bytes */${total}`);
      return fail(res, 416, 'RANGE_NOT_SATISFIABLE', 'Range not satisfiable');
    }
    if (upstream.status !== 200 && upstream.status !== 206) {
      console.warn('[rivo] S3 GET returned status', upstream.status);
      return fail(res, 502, 'STORAGE_UNAVAILABLE', 'Media storage is unavailable');
    }
    res.setHeader('Content-Type', row.mime_type);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    const contentRange = upstream.headers.get('content-range');
    if (contentRange) res.setHeader('Content-Range', contentRange);
    const contentLength = upstream.headers.get('content-length');
    if (contentLength) res.setHeader('Content-Length', contentLength);
    res.writeHead(upstream.status);
    if (!upstream.body) return res.end();
    if (typeof upstream.body.pipe === 'function') {
      upstream.body.on('error', () => res.destroy());
      return upstream.body.pipe(res);
    }
    const stream = Readable.fromWeb(upstream.body);
    stream.on('error', () => res.destroy());
    return stream.pipe(res);
  }

  app.get('/api/media/:id', streamLimiter, wrap(async (req, res) => {
    const mediaId = parseId(req.params.id);
    if (!mediaId) return fail(res, 404, 'NOT_FOUND', 'Media not found');
    return serveStoredBytes(req, res, 'media', mediaId, 'Media not found');
  }));

  // ---------- Music ----------
  // Library tracks (owner_id NULL, added by admins with a licence
  // note; the library ships empty) plus the requester's own uploads.
  async function insertMusicTrack({ ownerId, title, artist, mimeType, buffer, licence }) {
    const accessToken = crypto.randomBytes(24).toString('hex');
    const storageKey = await tryPutS3('music', buffer, mimeType);
    const chunked = !storageKey && buffer.length > BYTEA_SINGLE_MAX;
    let row;
    try {
      const { rows } = await query(
        `INSERT INTO music_tracks (owner_id, title, artist, mime_type, size_bytes, access_token, licence, storage_key, data)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, decode($9, 'base64'))
         RETURNING *`,
        [ownerId, title, artist, mimeType, buffer.length, accessToken, licence || null,
          storageKey, storageKey || chunked ? '' : buffer.toString('base64')]
      );
      row = rows[0];
      if (chunked) await appendByteaChunks('music_tracks', row.id, buffer);
    } catch (err) {
      if (row) await deleteStoredRows('music_tracks', 'id = $1', [row.id]).catch(() => {});
      else await deleteS3Keys([storageKey]);
      throw err;
    }
    return row;
  }

  function parseMusicUpload(body) {
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    const artist = typeof body.artist === 'string' ? body.artist.trim() : '';
    if (title.length < 1 || title.length > 120) {
      return { error: 'title must be 1-120 characters', status: 400, code: 'VALIDATION' };
    }
    if (artist.length > 120) {
      return { error: 'artist must be at most 120 characters', status: 400, code: 'VALIDATION' };
    }
    const declared = typeof (body.mime || body.mimeType) === 'string'
      ? (body.mime || body.mimeType).trim().toLowerCase() : '';
    const mimeType = MUSIC_MIME_TYPES[declared];
    if (!mimeType) {
      return {
        error: 'mime must be one of: mp3, m4a, aac, ogg, wav (or the matching audio/* type)',
        status: 400, code: 'VALIDATION',
      };
    }
    const decoded = decodeBase64Upload(
      body.dataBase64, MAX_MUSIC_BYTES, 'Audio is too large (max 8 MB)', ''
    );
    if (decoded.error) return decoded;
    // A data URI must agree with the declared audio type family.
    if (decoded.mimeType && MUSIC_MIME_TYPES[decoded.mimeType] !== mimeType) {
      return { error: 'mime does not match the data URI type', status: 400, code: 'VALIDATION' };
    }
    if (!sniffMatchesMime(decoded.buffer, mimeType)) {
      return { error: 'file content does not match the declared mime type', status: 400, code: 'VALIDATION' };
    }
    return { title, artist, mimeType, buffer: decoded.buffer };
  }

  app.get('/api/music', auth, wrap(async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
    const params = [req.userId];
    let searchSql = '';
    if (q) {
      params.push(`%${q.replace(/[%_\\]/g, '\\$&')}%`);
      searchSql = 'AND (title ILIKE $2 OR artist ILIKE $2)';
    }
    const { rows } = await query(
      `SELECT id, owner_id, title, artist, access_token, created_at FROM music_tracks
       WHERE (owner_id IS NULL OR owner_id = $1) ${searchSql}
       ORDER BY (CASE WHEN owner_id IS NULL THEN 0 ELSE 1 END), title ASC, id ASC
       LIMIT 100`,
      params
    );
    return res.json({ tracks: rows.map((r) => publicTrack(r, req.userId)) });
  }));

  app.post('/api/music/upload', auth, wrap(async (req, res) => {
    const parsed = parseMusicUpload(req.body);
    if (parsed.error) return fail(res, parsed.status, parsed.code, parsed.error);
    if (!(await checkMediaQuota(req.userId, parsed.buffer.length))) {
      return fail(res, 413, 'QUOTA_EXCEEDED', 'Upload storage quota exceeded (200 MB)');
    }
    const row = await insertMusicTrack({ ownerId: req.userId, ...parsed, licence: null });
    return res.status(201).json({ track: publicTrack(row, req.userId) });
  }));

  app.delete('/api/music/:id', auth, wrap(async (req, res) => {
    const trackId = parseId(req.params.id);
    if (!trackId) return fail(res, 400, 'VALIDATION', 'Invalid track id');
    const deleted = await deleteStoredRows(
      'music_tracks', 'id = $1 AND owner_id = $2', [trackId, req.userId]
    );
    if (!deleted) return fail(res, 404, 'NOT_FOUND', 'Track not found');
    return res.json({ ok: true, deletedTrackId: trackId });
  }));

  app.get('/api/music/:id/stream', streamLimiter, wrap(async (req, res) => {
    const trackId = parseId(req.params.id);
    if (!trackId) return fail(res, 404, 'NOT_FOUND', 'Track not found');
    return serveStoredBytes(req, res, 'music_tracks', trackId, 'Track not found');
  }));


  // ---------- Repost / poll vote / follow requests ----------
  app.post('/api/posts/:id/repost', auth, wrap(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return fail(res, 400, 'VALIDATION', 'Invalid post id');
    const original = await getVisiblePost(id, req.userId);
    if (!original) return fail(res, 404, 'NOT_FOUND', 'Post not found');
    if (!(await settingAllows(original.user_id, req.userId, 'whoCanShare'))) {
      return fail(res, 403, 'SHARE_OFF', 'Sharing is turned off for this user');
    }
    const caption = typeof req.body.caption === 'string' ? req.body.caption.trim().slice(0, 2200) : '';
    // A repost can never widen the original's privacy: private stays
    // private (owner only), followers/close stays at most that wide.
    const rank = { public: 0, followers: 1, close: 2, private: 3 };
    const origPrivacy = PRIVACY_VALUES.includes(original.privacy) ? original.privacy : 'public';
    let want = PRIVACY_VALUES.includes(req.body.privacy) ? req.body.privacy : origPrivacy;
    if (rank[want] < rank[origPrivacy]) want = origPrivacy;
    const { rows } = await query(
      `INSERT INTO posts (user_id, caption, image_url, media_type, video_url, media_id, privacy, music_id, video_edit, repost_of_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [req.userId, caption || original.caption || '', original.image_url || null,
       original.media_type || 'image', original.video_url || null, original.media_id || null,
       want, original.music_id || null,
       original.video_edit ? JSON.stringify(original.video_edit) : null, id]);
    if (Number(original.user_id) !== req.userId) await notify(original.user_id, req.userId, 'repost', id);
    const found = await getVisiblePost(rows[0].id, req.userId);
    return res.status(201).json({ post: publicPost(found) });
  }));

  app.post('/api/posts/:id/poll-vote', auth, wrap(async (req, res) => {
    const id = parseId(req.params.id);
    const optionId = parseId(req.body.optionId);
    if (!id || !optionId) return fail(res, 400, 'VALIDATION', 'Invalid poll vote');
    const post = await getVisiblePost(id, req.userId);
    if (!post) return fail(res, 404, 'NOT_FOUND', 'Post not found');
    const opt = await query('SELECT id FROM poll_options WHERE id = $1 AND post_id = $2', [optionId, id]);
    if (!opt.rows[0]) return fail(res, 404, 'NOT_FOUND', 'Poll option not found');
    await query(
      `INSERT INTO poll_votes (post_id, user_id, option_id) VALUES ($1, $2, $3)
       ON CONFLICT (post_id, user_id) DO UPDATE SET option_id = EXCLUDED.option_id`,
      [id, req.userId, optionId]);
    await withPolls([post], req.userId);
    return res.json({ poll: post.poll });
  }));

  app.get('/api/me/follow-requests', auth, wrap(async (req, res) => {
    const { rows } = await query(
      `SELECT u.*, fr.created_at AS requested_at FROM follow_requests fr
       JOIN users u ON u.id = fr.requester_id
       WHERE fr.target_id = $1 ORDER BY fr.created_at DESC LIMIT 100`, [req.userId]);
    return res.json({ requests: rows.map((r) => ({ ...publicUser(r), requestedAt: r.requested_at })) });
  }));

  app.post('/api/me/follow-requests/:id/approve', auth, wrap(async (req, res) => {
    const requesterId = parseId(req.params.id);
    if (!requesterId) return fail(res, 400, 'VALIDATION', 'Invalid user id');
    const del = await query(
      'DELETE FROM follow_requests WHERE requester_id = $1 AND target_id = $2 RETURNING requester_id',
      [requesterId, req.userId]);
    if (!del.rows[0]) return fail(res, 404, 'NOT_FOUND', 'Request not found');
    await query('INSERT INTO follows (follower_id, following_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [requesterId, req.userId]);
    await notify(requesterId, req.userId, 'follow_approved');
    return res.json({ approved: true });
  }));

  app.delete('/api/me/follow-requests/:id', auth, wrap(async (req, res) => {
    const requesterId = parseId(req.params.id);
    if (!requesterId) return fail(res, 400, 'VALIDATION', 'Invalid user id');
    await query('DELETE FROM follow_requests WHERE requester_id = $1 AND target_id = $2', [requesterId, req.userId]);
    return res.json({ removed: true });
  }));

  // ---------- Creator analytics / memories / data export / delete account ----------
  app.get('/api/me/analytics', auth, wrap(async (req, res) => {
    const count = async (sql) => Number((await query(sql, [req.userId])).rows[0].c || 0);
    const totals = {
      posts: await count('SELECT COUNT(*) AS c FROM posts WHERE user_id = $1'),
      followers: await count('SELECT COUNT(*) AS c FROM follows WHERE following_id = $1'),
      following: await count('SELECT COUNT(*) AS c FROM follows WHERE follower_id = $1'),
      likes: await count('SELECT COUNT(*) AS c FROM likes l JOIN posts p ON p.id = l.post_id WHERE p.user_id = $1'),
      comments: await count('SELECT COUNT(*) AS c FROM comments c JOIN posts p ON p.id = c.post_id WHERE p.user_id = $1'),
      views: Number((await query('SELECT COALESCE(SUM(views_count),0) AS c FROM posts WHERE user_id = $1', [req.userId])).rows[0].c || 0),
    };
    const topRows = (await query(
      `SELECT id, caption, COALESCE(views_count,0) AS views FROM posts
       WHERE user_id = $1 ORDER BY views DESC LIMIT 5`, [req.userId])).rows;
    const topPosts = [];
    for (const r of topRows) {
      const lk = await query('SELECT COUNT(*) AS c FROM likes WHERE post_id = $1', [r.id]);
      const cm = await query('SELECT COUNT(*) AS c FROM comments WHERE post_id = $1', [r.id]);
      topPosts.push({ id: Number(r.id), caption: r.caption || '', views: Number(r.views || 0),
        likes: Number(lk.rows[0].c), comments: Number(cm.rows[0].c) });
    }
    const dayRows = (await query(
      `SELECT created_at FROM posts
       WHERE user_id = $1 AND created_at >= now() - INTERVAL '14 days'`, [req.userId])).rows;
    const dayMap = new Map();
    for (const r of dayRows) {
      const day = new Date(r.created_at).toISOString().slice(0, 10);
      dayMap.set(day, (dayMap.get(day) || 0) + 1);
    }
    const days = { rows: [...dayMap.entries()].sort().map(([day, posts]) => ({ day, posts })) };
    return res.json({
      totals,
      topPosts,
      last14Days: days.rows.map((r) => ({ day: r.day, posts: Number(r.posts) })),
    });
  }));

  app.get('/api/me/memories', auth, wrap(async (req, res) => {
    const sql = `${postSelect.replaceAll('$ME', '$1')}
      WHERE p.user_id = $1 AND p.created_at < now() - INTERVAL '1 day'
      ORDER BY (CASE WHEN EXTRACT(MONTH FROM p.created_at) = EXTRACT(MONTH FROM now())
                      AND EXTRACT(DAY FROM p.created_at) = EXTRACT(DAY FROM now()) THEN 0 ELSE 1 END),
               p.created_at DESC LIMIT 30`;
    const { rows } = await query(sql, [req.userId]);
    return res.json({ posts: (await withPolls(rows, req.userId)).map(publicPost) });
  }));

  app.get('/api/me/export', auth, wrap(async (req, res) => {
    const me = await getUserById(req.userId);
    const posts = await query('SELECT id, caption, media_type, privacy, views_count, created_at FROM posts WHERE user_id = $1 ORDER BY created_at DESC LIMIT 500', [req.userId]);
    const comments = await query('SELECT id, post_id, text, created_at FROM comments WHERE user_id = $1 ORDER BY created_at DESC LIMIT 500', [req.userId]);
    const following = await query('SELECT following_id FROM follows WHERE follower_id = $1', [req.userId]);
    const followers = await query('SELECT follower_id FROM follows WHERE following_id = $1', [req.userId]);
    return res.json({
      exportedAt: new Date().toISOString(),
      profile: publicUser(me, req.userId),
      posts: posts.rows, comments: comments.rows,
      followingIds: following.rows.map((r) => Number(r.following_id)),
      followerIds: followers.rows.map((r) => Number(r.follower_id)),
    });
  }));

  app.delete('/api/me', auth, wrap(async (req, res) => {
    const me = await getUserById(req.userId);
    if (!me) return fail(res, 404, 'NOT_FOUND', 'User not found');
    if (me.password_hash) {
      const password = typeof req.body.password === 'string' ? req.body.password : '';
      const ok = password && await bcrypt.compare(password, me.password_hash);
      if (!ok) return fail(res, 403, 'FORBIDDEN', 'Password is incorrect');
    }
    await query('DELETE FROM users WHERE id = $1', [req.userId]);
    return res.json({ deleted: true });
  }));

  app.get('/api/live', auth, wrap(async (req, res) => {
    const list = [...liveStreams.values()]
      .filter((l) => !(l.blockedIds && l.blockedIds.has(req.userId)))
      .map((l) => ({ hostId: l.hostId, host: l.host, title: l.title,
        startedAt: l.startedAt, viewers: l.viewers.size }));
    return res.json({ live: list });
  }));

  // ---------- Stories (24h) ----------
  const storySelect = `
    SELECT s.*, u.name AS author_name, u.username AS author_username,
      u.avatar_url AS author_avatar_url,
      u.is_admin AS author_is_admin, u.verified_until AS author_verified_until,
      mt.title AS music_title, mt.artist AS music_artist,
      mt.access_token AS music_access_token,
      COALESCE(slc.c, 0) AS likes_count,
      (slm.user_id IS NOT NULL) AS liked_by_me
    FROM stories s
    JOIN users u ON u.id = s.user_id
    LEFT JOIN music_tracks mt ON mt.id = s.music_id
    LEFT JOIN (SELECT story_id, COUNT(*) AS c FROM story_likes GROUP BY story_id) slc ON slc.story_id = s.id
    LEFT JOIN story_likes slm ON slm.story_id = s.id AND slm.user_id = $ME`;
  const storyVisibleSql = (viewer) => `(
    (s.user_id = ${viewer}
      OR s.user_id NOT IN (SELECT id FROM users WHERE COALESCE(is_private, false) = true)
      OR s.user_id IN (SELECT following_id FROM follows WHERE follower_id = ${viewer}))
    AND (COALESCE(s.privacy, 'public') = 'public'
    OR s.user_id = ${viewer}
    OR (COALESCE(s.privacy, 'public') = 'followers'
        AND s.user_id IN (SELECT following_id FROM follows WHERE follower_id = ${viewer}))
    OR (COALESCE(s.privacy, 'public') = 'close'
        AND s.user_id IN (SELECT user_id FROM close_friends WHERE friend_id = ${viewer})))
  )`;
  function publicStory(r) {
    return {
      id: Number(r.id),
      imageUrl: r.image_url,
      caption: r.caption,
      storyText: r.story_text || null,
      bgColor: r.bg_color || null,
      privacy: PRIVACY_VALUES.includes(r.privacy) ? r.privacy : 'public',
      music: r.music_id && r.music_title !== undefined && r.music_title !== null
        ? {
          id: Number(r.music_id), title: r.music_title, artist: r.music_artist || '',
          streamUrl: `/api/music/${Number(r.music_id)}/stream?t=${r.music_access_token}`,
        }
        : null,
      likesCount: Number(r.likes_count || 0),
      likedByMe: Boolean(r.liked_by_me),
      createdAt: r.created_at,
      expiresAt: r.expires_at,
      author: {
        id: Number(r.user_id), name: r.author_name, username: r.author_username,
        avatarUrl: r.author_avatar_url || null,
        verified: isVerifiedUser({
          username: r.author_username, is_admin: r.author_is_admin,
          verified_until: r.author_verified_until,
        }),
      },
    };
  }

  app.post('/api/stories', auth, wrap(async (req, res) => {
    const imageUrl = req.body.imageUrl || null;
    const caption = typeof req.body.caption === 'string' ? req.body.caption.trim() : '';
    if (!isValidImageValue(imageUrl)) return fail(res, 400, 'VALIDATION', 'imageUrl is required (https URL or small base64 data image)');
    if (caption.length > 300) return fail(res, 400, 'VALIDATION', 'caption must be at most 300 characters');
    const parsedPrivacy = parsePrivacy(req.body.privacy);
    if (parsedPrivacy.error) return fail(res, 400, 'VALIDATION', parsedPrivacy.error);
    const music = await resolveMusicId(req.body.musicId, req.userId);
    if (music.message) return fail(res, music.status, music.code, music.message);
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const { rows } = await query(
      `INSERT INTO stories (user_id, image_url, caption, expires_at, privacy, music_id)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [req.userId, imageUrl, caption, expiresAt, parsedPrivacy.privacy, music.musicId]
    );
    await notifyMentions(caption, req.userId, null, { privacy: parsedPrivacy.privacy });
    const found = await query(`${storySelect.replaceAll('$ME', '$2')} WHERE s.id = $1`, [rows[0].id, req.userId]);
    return res.status(201).json({ story: publicStory(found.rows[0]) });
  }));

  app.get('/api/stories', auth, wrap(async (req, res) => {
    const { rows } = await query(
      `${storySelect.replaceAll('$ME', '$1')}
       WHERE s.expires_at > now()
         AND (s.user_id = $1 OR s.user_id IN (SELECT following_id FROM follows WHERE follower_id = $1))
         AND ${storyVisibleSql('$1')}
         AND (COALESCE(u.banned, false) = false OR s.user_id = $1)
         AND s.user_id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = $1)
         AND s.user_id NOT IN (SELECT blocker_id FROM blocks WHERE blocked_id = $1)
       ORDER BY s.created_at DESC LIMIT 100`,
      [req.userId]
    );
    return res.json({ stories: rows.map(publicStory) });
  }));

  // Profile tab: one user's active stories (follow not required for
  // public stories; followers/private stories follow the privacy rule).
  app.get('/api/users/:id/stories', auth, wrap(async (req, res) => {
    const userId = parseId(req.params.id);
    if (!userId) return fail(res, 400, 'VALIDATION', 'Invalid user id');
    const { rows } = await query(
      `${storySelect.replaceAll('$ME', '$2')}
       WHERE s.expires_at > now() AND s.user_id = $1
         AND ${storyVisibleSql('$2')}
         AND (COALESCE(u.banned, false) = false OR s.user_id = $2)
         AND s.user_id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = $2)
         AND s.user_id NOT IN (SELECT blocker_id FROM blocks WHERE blocked_id = $2)
       ORDER BY s.created_at DESC LIMIT 100`,
      [userId, req.userId]
    );
    return res.json({ stories: rows.map(publicStory) });
  }));


  async function getVisibleStory(storyId, viewerId) {
    const { rows } = await query(
      `${storySelect.replaceAll('$ME', '$2')} WHERE s.id = $1 AND s.expires_at > now()
        AND ${storyVisibleSql('$2')}
        AND (COALESCE(u.banned, false) = false OR s.user_id = $2)
        AND s.user_id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = $2)
        AND s.user_id NOT IN (SELECT blocker_id FROM blocks WHERE blocked_id = $2)`,
      [storyId, viewerId]);
    return rows[0] || null;
  }
  app.post('/api/stories/:id/like', auth, wrap(async (req, res) => {
    const id = parseId(req.params.id); if (!id) return fail(res, 400, 'VALIDATION', 'Invalid story id');
    const story = await getVisibleStory(id, req.userId);
    if (!story) return fail(res, 404, 'NOT_FOUND', 'Story not found');
    const ex = await query('SELECT user_id FROM story_likes WHERE user_id = $1 AND story_id = $2', [req.userId, id]);
    if (ex.rows[0]) await query('DELETE FROM story_likes WHERE user_id = $1 AND story_id = $2', [req.userId, id]);
    else {
      await query('INSERT INTO story_likes (user_id, story_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [req.userId, id]);
      await notify(story.user_id, req.userId, 'story_like', null);
    }
    const c = await query('SELECT COUNT(*) AS c FROM story_likes WHERE story_id = $1', [id]);
    return res.json({ liked: !ex.rows[0], likesCount: Number(c.rows[0].c) });
  }));
  app.post('/api/stories/:id/reply', auth, wrap(async (req, res) => {
    const id = parseId(req.params.id); if (!id) return fail(res, 400, 'VALIDATION', 'Invalid story id');
    const text = typeof req.body.text === 'string' ? req.body.text.trim() : '';
    if (text.length < 1 || text.length > 1000) return fail(res, 400, 'VALIDATION', 'text must be 1-1000 characters');
    const story = await getVisibleStory(id, req.userId);
    if (!story) return fail(res, 404, 'NOT_FOUND', 'Story not found');
    if (Number(story.user_id) === req.userId) return fail(res, 400, 'VALIDATION', 'You cannot reply to your own story');
    if (await isBlockedEither(req.userId, story.user_id)) return fail(res, 403, 'BLOCKED', 'You cannot message this user');
    const message = await sendMessage(req.userId, Number(story.user_id), `Replied to your story: ${text}`);
    return res.status(201).json({ message });
  }));

  // ---------- Message requests (non-friends) ----------
  async function areFriends(a, b) {
    const { rows } = await query(
      `SELECT EXISTS (SELECT 1 FROM follows WHERE follower_id = $1 AND following_id = $2) AS ab,
              EXISTS (SELECT 1 FROM follows WHERE follower_id = $2 AND following_id = $1) AS ba`,
      [a, b]);
    return Boolean(rows[0].ab || rows[0].ba); // following either way = friend for DM
  }
  async function messageRequestState(meId, partnerId) {
    const { rows } = await query(
      `SELECT sender_id, recipient_id, status FROM message_requests
       WHERE (sender_id = $1 AND recipient_id = $2)
          OR (sender_id = $2 AND recipient_id = $1)`, [meId, partnerId]);
    if (!rows.length) return null;
    const accepted = rows.find((r) => r.status === 'accepted');
    if (accepted) return 'accepted';
    const incoming = rows.find((r) => Number(r.recipient_id) === Number(meId));
    if (incoming) return incoming.status === 'pending' ? 'pending_in' : 'declined_in';
    return rows[0].status === 'pending' ? 'pending_out' : 'declined_out';
  }
  // Returns true when this DM must land in Requests.
  async function dmIsRequest(sender, recipient) {
    if (recipient.is_ai || sender.is_ai) return false;
    if (isAdminUser(sender) || isAdminUser(recipient)) return false;
    if (await areFriends(sender.id, recipient.id)) return false;
    const state = await messageRequestState(sender.id, recipient.id);
    if (state === 'accepted' || state === 'pending_in') return false;
    // Recipient already wrote to sender before requests existed:
    // an existing two-way conversation stays direct.
    const { rows } = await query(
      'SELECT id FROM messages WHERE sender_id = $1 AND recipient_id = $2 LIMIT 1',
      [recipient.id, sender.id]);
    if (rows.length && !state) return false;
    await query(
      `INSERT INTO message_requests (sender_id, recipient_id, status)
       VALUES ($1, $2, 'pending')
       ON CONFLICT (sender_id, recipient_id)
       DO UPDATE SET status = 'pending', updated_at = now()`,
      [sender.id, recipient.id]);
    return true;
  }

  // ---------- Chat ----------
  app.get('/api/conversations', auth, wrap(async (req, res) => {
    await query(
      'UPDATE messages SET delivered_at = now() WHERE recipient_id = $1 AND delivered_at IS NULL',
      [req.userId]).catch(() => {});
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
    const csRows = await query(
      'SELECT * FROM chat_settings WHERE user_id = $1', [req.userId]);
    const chatSettingsByPartner = new Map(csRows.rows.map((r) => [Number(r.partner_id), {
      archived: Boolean(r.archived), pinned: Boolean(r.pinned),
      markedUnread: Boolean(r.marked_unread),
      disappearingHours: Number(r.disappearing_hours || 0),
      wallpaper: r.wallpaper || null,
    }]));
    const favRows = await query(
      'SELECT contact_id FROM favorite_contacts WHERE user_id = $1', [req.userId]);
    const favoriteIds = new Set(favRows.rows.map((r) => Number(r.contact_id)));
    const conversations = [];
    const requests = [];
    for (const conv of byPartner.values()) {
      const partner = await getUserById(conv.partnerId);
      const state = await messageRequestState(req.userId, conv.partnerId);
      const item = { partner: publicUser(partner), lastMessage: conv.lastMessage,
        unreadCount: conv.unreadCount, requestStatus: state,
        isFavorite: favoriteIds.has(conv.partnerId),
        chatSettings: chatSettingsByPartner.get(conv.partnerId) || null };
      if (state === 'pending_in') requests.push(item);
      else if (state !== 'declined_in') conversations.push(item);
    }
    return res.json({ conversations, requests });
  }));


  // Native message-notification long-poll (closed/background app).
  // Events are backed by unread message/group_message notification
  // rows, so a message sent while the phone/service was offline is
  // still delivered on the next poll; `after` is the last
  // notification id the device handled (dedupe cursor). after=-1 is
  // first run: recent (24h) unread only, plus latestId baseline.
  app.get('/api/messages/pending', auth, wrap(async (req, res) => {
    touchPresence(req.userId, true);
    res.set('Cache-Control', 'no-store');
    const rawAfter = req.query.after === undefined ? -1 : Number(req.query.after);
    const after = Number.isInteger(rawAfter) && rawAfter >= -1 ? rawAfter : -1;
    const waitSec = Math.min(25, Math.max(0, Number(req.query.wait ?? 25) || 0));
    async function loadEvents() {
      const params = [req.userId, Math.max(0, after)];
      let recentSql = '';
      if (after < 0) {
        params.push(new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString());
        recentSql = ` AND n.created_at > $${params.length}`;
      }
      const { rows } = await query(
        `SELECT n.id, n.type, n.title, n.message_id, n.group_id, n.text, n.created_at,
                u.id AS actor_id, u.name AS actor_name, u.username AS actor_username,
                u.avatar_url AS actor_avatar, g.name AS group_name,
                m.text AS message_text, m.audio_url, m.attachment_url,
                m.attachment_name, m.attachment_type
         FROM notifications n
         JOIN users u ON u.id = n.actor_id
         LEFT JOIN groups g ON g.id = n.group_id
         LEFT JOIN messages m ON m.id = n.message_id
         WHERE n.user_id = $1 AND n.id > $2 AND n.is_read = false
           AND n.type IN ('message', 'group_message', 'message_request', 'group_mention')${recentSql}
         ORDER BY n.id ASC LIMIT 50`,
        params
      );
      const latest = await query(
        'SELECT COALESCE(MAX(id), 0) AS id FROM notifications WHERE user_id = $1',
        [req.userId]
      );
      return {
        latestId: Number(latest.rows[0].id || 0),
        events: rows.map((r) => ({
          notificationId: Number(r.id),
          type: r.type,
          mention: r.type === 'group_mention',
          mentionEveryone: r.type === 'group_mention' && r.title === 'everyone',
          messageId: r.message_id ? Number(r.message_id) : null,
          groupId: r.group_id ? Number(r.group_id) : null,
          groupName: r.group_name || null,
          preview: r.text || messagePreview(r.message_text || '', {
            audioUrl: r.audio_url, attachmentUrl: r.attachment_url,
            attachmentName: r.attachment_name, attachmentType: r.attachment_type,
          }),
          createdAt: r.created_at,
          sender: {
            id: Number(r.actor_id), name: r.actor_name,
            username: r.actor_username, avatarUrl: r.actor_avatar || null,
          },
        })),
      };
    }
    const first = await loadEvents();
    if (first.events.length || !waitSec) {
      return res.json({ ok: true, ...first });
    }
    const uid = Number(req.userId);
    const waiter = { done: false, timer: null, finish: null };
    waiter.finish = () => {
      if (waiter.done) return;
      waiter.done = true;
      if (waiter.timer) clearTimeout(waiter.timer);
      const set = pendingMessageWaiters.get(uid);
      if (set) { set.delete(waiter); if (!set.size) pendingMessageWaiters.delete(uid); }
      loadEvents()
        .then((data) => { if (!res.writableEnded) res.json({ ok: true, ...data }); })
        .catch(() => { if (!res.writableEnded) res.json({ ok: true, events: [], latestId: first.latestId }); });
    };
    waiter.timer = setTimeout(() => waiter.finish(), waitSec * 1000);
    if (typeof waiter.timer.unref === 'function') waiter.timer.unref();
    if (!pendingMessageWaiters.has(uid)) pendingMessageWaiters.set(uid, new Set());
    pendingMessageWaiters.get(uid).add(waiter);
    req.on('close', () => {
      if (waiter.done) return;
      waiter.done = true;
      if (waiter.timer) clearTimeout(waiter.timer);
      const set = pendingMessageWaiters.get(uid);
      if (set) { set.delete(waiter); if (!set.size) pendingMessageWaiters.delete(uid); }
    });
    return undefined;
  }));

  app.get('/api/messages/unread-count', auth, wrap(async (req, res) => {
    const { rows } = await query(
      `SELECT COUNT(*) AS c FROM messages WHERE recipient_id = $1 AND is_read = false
       AND sender_id NOT IN (SELECT sender_id FROM message_requests
         WHERE recipient_id = $1 AND status IN ('pending', 'declined'))`,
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
    await query(
      `UPDATE messages SET text = '', audio_url = NULL, attachment_url = NULL,
              deleted_at = now()
       WHERE expires_at IS NOT NULL AND expires_at <= now() AND deleted_at IS NULL
         AND ((sender_id = $1 AND recipient_id = $2) OR (sender_id = $2 AND recipient_id = $1))`,
      [req.userId, partnerId]).catch(() => {});
    await query(
      'UPDATE messages SET delivered_at = now() WHERE sender_id = $1 AND recipient_id = $2 AND delivered_at IS NULL',
      [partnerId, req.userId]).catch(() => {});
    const { limit, offset, cursor } = pagination(req, 100, 100);
    const params = [req.userId, partnerId];
    let cursorSql = '';
    if (cursor) { params.push(cursor); cursorSql = ' AND id < $3'; }
    params.push(limit, offset);
    const { rows } = await query(
      `SELECT * FROM messages
       WHERE ((sender_id = $1 AND recipient_id = $2) OR (sender_id = $2 AND recipient_id = $1))${cursorSql}
       ORDER BY created_at DESC, id DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    const requestStatus = await messageRequestState(req.userId, partnerId);
    // Mark read only up to the newest message actually returned, so
    // a message arriving mid-request is not silently marked read.
    // Incoming message requests are not marked read (no Seen) until accepted.
    if (rows.length > 0 && req.user.read_receipts !== false && requestStatus !== 'pending_in' && requestStatus !== 'declined_in') {
      const maxId = Math.max(...rows.map((r) => Number(r.id)));
      await query(
        `UPDATE messages SET is_read = true
         WHERE sender_id = $1 AND recipient_id = $2 AND is_read = false AND id <= $3`,
        [partnerId, req.userId, maxId]
      );
      await query(
        `UPDATE notifications SET is_read = true
         WHERE user_id = $1 AND actor_id = $2 AND type = 'message'
           AND is_read = false AND message_id IS NOT NULL AND message_id <= $3`,
        [req.userId, partnerId, maxId]
      );
    }
    const ordered = rows.reverse();
    if (ordered.length) {
      const ids = ordered.map((r) => Number(r.id));
      const ph = ids.map((_, i) => `$${i + 1}`).join(', ');
      const rx = await query(`SELECT message_id, user_id, reaction FROM message_reactions WHERE message_id IN (${ph})`, ids);
      const byMsg = new Map();
      for (const r of rx.rows) {
        const k = Number(r.message_id);
        if (!byMsg.has(k)) byMsg.set(k, []);
        byMsg.get(k).push({ userId: Number(r.user_id), reaction: r.reaction });
      }
      const replyIds = [...new Set(ordered.map((r) => r.reply_to_id).filter(Boolean).map(Number))];
      const replyText = new Map();
      if (replyIds.length) {
        const ph2 = replyIds.map((_, i) => `$${i + 1}`).join(', ');
        const rp = await query(`SELECT id, text, deleted_at FROM messages WHERE id IN (${ph2})`, replyIds);
        for (const r of rp.rows) replyText.set(Number(r.id), r.deleted_at ? '' : r.text);
      }
      for (const r of ordered) {
        r.reactions = byMsg.get(Number(r.id)) || [];
        if (r.reply_to_id) r.reply_to_text = replyText.get(Number(r.reply_to_id)) || '';
      }
    }
    const messages = ordered.map(publicMessage);
    return res.json({ partner: publicUser(partner), messages, limit, offset, requestStatus });
  }));

  app.post('/api/messages/:userId/read', auth, wrap(async (req, res) => {
    const partnerId = parseId(req.params.userId);
    if (!partnerId) return fail(res, 400, 'VALIDATION', 'Invalid user id');
    const upToId = parseId(req.body && (req.body.upToId ?? req.body.maxId));
    if (upToId) {
      await query(
        `UPDATE messages SET is_read = true
         WHERE sender_id = $1 AND recipient_id = $2 AND is_read = false AND id <= $3`,
        [partnerId, req.userId, upToId]
      );
      await query(
        `UPDATE notifications SET is_read = true
         WHERE user_id = $1 AND actor_id = $2 AND type = 'message'
           AND is_read = false AND message_id IS NOT NULL AND message_id <= $3`,
        [req.userId, partnerId, upToId]
      );
    } else {
      await query(
        'UPDATE messages SET is_read = true WHERE sender_id = $1 AND recipient_id = $2 AND is_read = false',
        [partnerId, req.userId]
      );
      await query(
        `UPDATE notifications SET is_read = true
         WHERE user_id = $1 AND actor_id = $2 AND type = 'message' AND is_read = false`,
        [req.userId, partnerId]
      );
    }
    return res.json({ ok: true });
  }));

  app.post('/api/message-requests/:userId/accept', auth, wrap(async (req, res) => {
    const senderId = parseId(req.params.userId);
    if (!senderId) return fail(res, 400, 'VALIDATION', 'Invalid user id');
    const { rows } = await query(
      `UPDATE message_requests SET status = 'accepted', updated_at = now()
       WHERE sender_id = $1 AND recipient_id = $2 AND status = 'pending'
       RETURNING *`, [senderId, req.userId]);
    if (!rows.length) return fail(res, 404, 'NOT_FOUND', 'No pending message request from this user');
    await notify(senderId, req.userId, 'message_request_accepted', null, null, null,
      { text: 'Your message request was accepted' });
    return res.json({ ok: true, requestStatus: 'accepted' });
  }));

  app.post('/api/message-requests/:userId/decline', auth, wrap(async (req, res) => {
    const senderId = parseId(req.params.userId);
    if (!senderId) return fail(res, 400, 'VALIDATION', 'Invalid user id');
    const { rows } = await query(
      `UPDATE message_requests SET status = 'declined', updated_at = now()
       WHERE sender_id = $1 AND recipient_id = $2 AND status = 'pending'
       RETURNING *`, [senderId, req.userId]);
    if (!rows.length) return fail(res, 404, 'NOT_FOUND', 'No pending message request from this user');
    return res.json({ ok: true, requestStatus: 'declined_in' });
  }));

  app.post('/api/messages', auth, wrap(async (req, res) => {
    const recipientId = parseId(req.body.recipientId);
    const text = typeof req.body.text === 'string' ? req.body.text.trim() : '';
    if (!recipientId) return fail(res, 400, 'VALIDATION', 'recipientId is required');
    if (recipientId === req.userId) return fail(res, 400, 'VALIDATION', 'You cannot message yourself');
    const audioUrl = typeof req.body.audioUrl === 'string' ? req.body.audioUrl : null;
    if (audioUrl && !/^data:audio\/(webm|ogg|mp4|mpeg|wav|x-m4a|aac);base64,[A-Za-z0-9+/=]+$/.test(audioUrl)) {
      return fail(res, 400, 'VALIDATION', 'audioUrl is not valid');
    }
    if (audioUrl && audioUrl.length > 900000) return fail(res, 413, 'TOO_LARGE', 'Voice message is too long');
    const att = validateAttachment(req.body);
    if (att.error) return fail(res, att.status, att.code, att.error);
    const attachmentUrl = att.attachmentUrl;
    if ((!text && !audioUrl && !attachmentUrl) || text.length > 2000) return fail(res, 400, 'VALIDATION', 'text must be 1-2000 characters');
    const recipient = await getUserById(recipientId);
    if (!recipient || recipient.banned) return fail(res, 404, 'NOT_FOUND', 'Recipient not found');
    if (await isBlockedEither(req.userId, recipientId)) {
      return fail(res, 403, 'BLOCKED', 'You cannot message this user');
    }
    {
      const prior = await query(
        `SELECT id FROM messages WHERE (sender_id = $1 AND recipient_id = $2)
           OR (sender_id = $2 AND recipient_id = $1) LIMIT 1`, [req.userId, recipientId]);
      if (!prior.rows[0] && !recipient.is_ai
          && !(await settingAllows(recipientId, req.userId, 'whoCanMessage'))) {
        return fail(res, 403, 'MESSAGE_NOT_ALLOWED', 'This user does not accept messages from you');
      }
      const restricted = await query(
        'SELECT user_id FROM restricted_users WHERE user_id = $1 AND restricted_id = $2',
        [recipientId, req.userId]).catch(() => ({ rows: [] }));
      if (restricted.rows[0] && !prior.rows[0]) {
        return fail(res, 403, 'MESSAGE_NOT_ALLOWED', 'This user does not accept messages from you');
      }
    }
    let replyToId = null;
    if (req.body.replyToId) {
      replyToId = parseId(req.body.replyToId);
      const rp = replyToId ? await query(
        `SELECT id FROM messages WHERE id = $1
          AND ((sender_id = $2 AND recipient_id = $3) OR (sender_id = $3 AND recipient_id = $2))`,
        [replyToId, req.userId, recipientId]) : { rows: [] };
      if (!rp.rows[0]) return fail(res, 400, 'VALIDATION', 'replyToId is not in this conversation');
    }
    const duration = Math.min(300, Math.max(0, parseInt(req.body.audioDuration, 10) || 0)) || null;
    const senderRow = await getUserById(req.userId);
    const isRequest = await dmIsRequest(senderRow, recipient);
    const message = await sendMessage(req.userId, recipientId, text,
      { isRequest, replyToId, audioUrl, audioDuration: audioUrl ? duration : null,
        attachmentUrl,
        attachmentName: att.attachmentName,
        attachmentType: att.attachmentType });
    const cs = await query(
      'SELECT disappearing_hours FROM chat_settings WHERE user_id = $1 AND partner_id = $2',
      [req.userId, recipientId]).catch(() => ({ rows: [] }));
    const disappearH = cs.rows[0] ? Number(cs.rows[0].disappearing_hours || 0) : 0;
    if (disappearH > 0 && message && message.id) {
      const exp = new Date(Date.now() + disappearH * 3600 * 1000).toISOString();
      await query('UPDATE messages SET expires_at = $1 WHERE id = $2', [exp, message.id])
        .catch(() => {});
      message.expiresAt = exp;
    }
    if (recipient.is_ai && (text || attachmentUrl)) {
      const att = attachmentUrl ? { url: attachmentUrl, type: String(req.body.attachmentType || ''), name: String(req.body.attachmentName || 'file') } : null;
      setImmediate(() => { aiReplyDm(recipient, req.userId, text, att); });
    }
    return res.status(201).json({ message, isRequest });
  }));


  // Message actions: react / edit own / delete own (for everyone).
  async function getOwnMessage(req, res) {
    const id = parseId(req.params.id);
    if (!id) { fail(res, 400, 'VALIDATION', 'Invalid message id'); return null; }
    const { rows } = await query('SELECT * FROM messages WHERE id = $1', [id]);
    const row = rows[0];
    if (!row || (Number(row.sender_id) !== req.userId && Number(row.recipient_id) !== req.userId)) {
      fail(res, 404, 'NOT_FOUND', 'Message not found'); return null;
    }
    return row;
  }
  app.post('/api/messages/item/:id/react', auth, wrap(async (req, res) => {
    const row = await getOwnMessage(req, res); if (!row) return undefined;
    const reaction = req.body.reaction;
    if (!REACTION_VALUES.includes(reaction)) return fail(res, 400, 'VALIDATION', 'reaction is not valid');
    const ex = await query('SELECT reaction FROM message_reactions WHERE message_id = $1 AND user_id = $2', [row.id, req.userId]);
    if (ex.rows[0] && ex.rows[0].reaction === reaction) {
      await query('DELETE FROM message_reactions WHERE message_id = $1 AND user_id = $2', [row.id, req.userId]);
    } else {
      await query(`INSERT INTO message_reactions (message_id, user_id, reaction) VALUES ($1, $2, $3)
        ON CONFLICT (message_id, user_id) DO UPDATE SET reaction = EXCLUDED.reaction`, [row.id, req.userId, reaction]);
    }
    const rx = await query('SELECT user_id, reaction FROM message_reactions WHERE message_id = $1', [row.id]);
    const reactions = rx.rows.map((r) => ({ userId: Number(r.user_id), reaction: r.reaction }));
    const otherId = Number(row.sender_id) === req.userId ? Number(row.recipient_id) : Number(row.sender_id);
    io.to(`user:${otherId}`).emit('message:react', { messageId: Number(row.id), reactions });
    io.to(`user:${req.userId}`).emit('message:react', { messageId: Number(row.id), reactions });
    return res.json({ reactions });
  }));
  app.patch('/api/messages/item/:id', auth, wrap(async (req, res) => {
    const row = await getOwnMessage(req, res); if (!row) return undefined;
    if (Number(row.sender_id) !== req.userId) return fail(res, 403, 'FORBIDDEN', 'You can only edit your own messages');
    if (row.deleted_at) return fail(res, 400, 'VALIDATION', 'Message was deleted');
    const text = typeof req.body.text === 'string' ? req.body.text.trim() : '';
    if (text.length < 1 || text.length > 2000) return fail(res, 400, 'VALIDATION', 'text must be 1-2000 characters');
    const { rows } = await query(
      'UPDATE messages SET text = $1, edited_at = now() WHERE id = $2 RETURNING *', [text, row.id]);
    const message = publicMessage(rows[0]);
    io.to(`user:${Number(row.recipient_id)}`).emit('message:edit', message);
    io.to(`user:${req.userId}`).emit('message:edit', message);
    return res.json({ message });
  }));
  app.delete('/api/messages/item/:id', auth, wrap(async (req, res) => {
    const row = await getOwnMessage(req, res); if (!row) return undefined;
    if (Number(row.sender_id) !== req.userId) return fail(res, 403, 'FORBIDDEN', 'You can only delete your own messages');
    const { rows } = await query(
      "UPDATE messages SET text = '', audio_url = NULL, attachment_url = NULL, deleted_at = now() WHERE id = $1 RETURNING *", [row.id]);
    const message = publicMessage(rows[0]);
    io.to(`user:${Number(row.recipient_id)}`).emit('message:edit', message);
    io.to(`user:${req.userId}`).emit('message:edit', message);
    return res.json({ message });
  }));

  // ---------- Group chat ----------
  const MAX_GROUP_MEMBERS = 256;
  /** Reject banned members and anyone blocked either way with adder. */
  async function validateGroupAdds(adderId, ids) {
    if (ids.length === 0) return null;
    const placeholders = ids.map((_, i) => `$${i + 2}`).join(', ');
    const { rows } = await query(
      `SELECT id, banned,
         (id IN (SELECT blocked_id FROM blocks WHERE blocker_id = $1)
          OR id IN (SELECT blocker_id FROM blocks WHERE blocked_id = $1)) AS blocked_either
       FROM users WHERE id IN (${placeholders})`,
      [adderId, ...ids]
    );
    if (rows.length !== ids.length) return 'memberIds contains a user that does not exist';
    if (rows.some((r) => r.banned)) return 'memberIds contains a banned user';
    if (rows.some((r) => r.blocked_either)) {
      return 'memberIds contains a user blocked with you';
    }
    return null;
  }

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
    if (parsed.ids.length + 1 > MAX_GROUP_MEMBERS) {
      return fail(res, 400, 'VALIDATION', `Groups are limited to ${MAX_GROUP_MEMBERS} members`);
    }
    const addError = await validateGroupAdds(req.userId, parsed.ids);
    if (addError) return fail(res, 400, 'VALIDATION', addError);
    const { rows } = await query(
      'INSERT INTO groups (name, created_by) VALUES ($1, $2) RETURNING *',
      [name, req.userId]
    );
    const group = rows[0];
    await addGroupMembers(group.id, [req.userId, ...parsed.ids]);
    await query('UPDATE group_members SET is_admin = true WHERE group_id = $1 AND user_id = $2',
      [group.id, req.userId]).catch(() => {});
    const inviteCode = crypto.randomBytes(9).toString('base64url');
    await query('UPDATE groups SET invite_code = $1 WHERE id = $2', [inviteCode, group.id])
      .catch(() => {});
    group.invite_code = inviteCode;
    const members = await getGroupMembers(group.id);
    return res.status(201).json({ group: await groupWithLevel(group, members) });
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
      groups.push(await groupWithLevel(group, members, { lastMessage, unreadCount }));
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
    return res.json({ group: await groupWithLevel(found.group, members) });
  }));

  app.get('/api/groups/:id/messages', auth, wrap(async (req, res) => {
    const found = await requireGroupMember(req, res);
    if (!found) return undefined;
    const group = found.group;
    const members = await getGroupMembers(group.id);
    const { limit, offset, cursor } = pagination(req, 100, 100);
    const params = [group.id];
    let cursorSql = '';
    if (cursor) { params.push(cursor); cursorSql = ' AND id < $2'; }
    params.push(limit, offset);
    const { rows } = await query(
      `SELECT * FROM group_messages WHERE group_id = $1${cursorSql}
       ORDER BY created_at DESC, id DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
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
    // Mark read only up to the newest message actually returned
    // (never backwards when paging older messages).
    if (rows.length > 0) {
      const newest = rows.reduce((a, b) => (Number(b.id) > Number(a.id) ? b : a));
      await query(
        `UPDATE group_members SET last_read_at = $1
         WHERE group_id = $2 AND user_id = $3
           AND (last_read_at IS NULL OR last_read_at < $1)`,
        [newest.created_at, group.id, req.userId]
      );
    }
    return res.json({
      limit,
      offset,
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
    const att = validateAttachment(req.body);
    if (att.error) return fail(res, att.status, att.code, att.error);
    if ((!text && !att.attachmentUrl) || text.length > 2000) {
      return fail(res, 400, 'VALIDATION', 'text must be 1-2000 characters');
    }
    try {
      const message = await sendGroupMessage(req.userId, found.group, text, att);
      return res.status(201).json({ message });
    } catch (err) {
      if (err && err.status) return fail(res, err.status, err.code || 'ERROR', err.message);
      throw err;
    }
  }));

  app.post('/api/groups/:id/members', auth, wrap(async (req, res) => {
    const found = await requireGroupMember(req, res);
    if (!found) return undefined;
    const adder = await query(
      'SELECT is_admin FROM group_members WHERE group_id = $1 AND user_id = $2',
      [found.group.id, req.userId]);
    const adderAdmin = Boolean(adder.rows[0] && adder.rows[0].is_admin)
      || Number(found.group.created_by) === req.userId;
    if (!adderAdmin) {
      return fail(res, 403, 'FORBIDDEN',
        found.group.only_admins_add
          ? 'Only group admins can add members'
          : 'Only the group creator or admins can add members');
    }
    const parsed = parseMemberIds(req.body.memberIds, req.userId);
    if (parsed.error) return fail(res, 400, 'VALIDATION', parsed.error);
    if (!Array.isArray(req.body.memberIds) || req.body.memberIds.length === 0) {
      return fail(res, 400, 'VALIDATION', 'memberIds must be a non-empty array of user ids');
    }
    const addError = await validateGroupAdds(req.userId, parsed.ids);
    if (addError) return fail(res, 400, 'VALIDATION', addError);
    const current = await getGroupMembers(found.group.id);
    const currentIds = new Set(current.map((m) => Number(m.id)));
    const newCount = parsed.ids.filter((id) => !currentIds.has(id)).length;
    if (current.length + newCount > MAX_GROUP_MEMBERS) {
      return fail(res, 400, 'VALIDATION', `Groups are limited to ${MAX_GROUP_MEMBERS} members`);
    }
    await addGroupMembers(found.group.id, parsed.ids);
    const members = await getGroupMembers(found.group.id);
    return res.json({ group: await groupWithLevel(found.group, members) });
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


  // ---------- 0.0.155: active users, favorites, translation,
  // shared media/links/files, backup ----------
  app.get('/api/active-users', auth, wrap(async (req, res) => {
    touchPresence(req.userId, true);
    const { rows } = await query(
      `SELECT u.*,
         (f.following_id IS NOT NULL) AS is_following,
         (fm.follower_id IS NOT NULL) AS follows_me,
         (fc.contact_id IS NOT NULL) AS is_favorite
       FROM users u
       LEFT JOIN follows f ON f.follower_id = $1 AND f.following_id = u.id
       LEFT JOIN follows fm ON fm.follower_id = u.id AND fm.following_id = $1
       LEFT JOIN favorite_contacts fc ON fc.user_id = $1 AND fc.contact_id = u.id
       WHERE u.id <> $1 AND COALESCE(u.banned, false) = false
         AND u.id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = $1)
         AND u.id NOT IN (SELECT blocker_id FROM blocks WHERE blocked_id = $1)
         AND COALESCE(u.hide_last_seen, false) = false
         AND u.last_seen_at IS NOT NULL
         AND u.last_seen_at > $2
       ORDER BY u.last_seen_at DESC LIMIT 100`,
      [req.userId, new Date(Date.now() - 24*60*60*1000).toISOString()]
    );
    const users = rows.map((row) => ({
      ...publicUser(row),
      isFollowing: Boolean(row.is_following),
      isFavorite: Boolean(row.is_favorite),
      online: isRecentlyActive(row.id, row), presence: presenceState(row.id, row),
      lastSeenAt: row.last_seen_at ? new Date(row.last_seen_at).toISOString() : null,
    })).sort((a, b) => (b.online - a.online)
      || String(b.lastSeenAt).localeCompare(String(a.lastSeenAt)));
    return res.json({ ok: true, users, activeCount: users.filter((u) => u.online).length });
  }));

  app.get('/api/me/favorite-contacts', auth, wrap(async (req, res) => {
    const { rows } = await query(
      `SELECT u.* FROM favorite_contacts fc JOIN users u ON u.id = fc.contact_id
       WHERE fc.user_id = $1 AND COALESCE(u.banned, false) = false
       ORDER BY fc.created_at DESC`,
      [req.userId]
    );
    return res.json({ ok: true, favorites: rows.map((row) => ({
      ...publicUser(row), online: isRecentlyActive(row.id, row), presence: presenceState(row.id, row),
      lastSeenAt: row.last_seen_at ? new Date(row.last_seen_at).toISOString() : null,
    })) });
  }));

  app.post('/api/me/favorite-contacts/:id', auth, wrap(async (req, res) => {
    const contactId = parseId(req.params.id);
    if (!contactId || contactId === req.userId) {
      return fail(res, 400, 'VALIDATION', 'Invalid contact id');
    }
    const target = await getUserById(contactId);
    if (!target || target.banned) return fail(res, 404, 'NOT_FOUND', 'User not found');
    await query(
      `INSERT INTO favorite_contacts (user_id, contact_id) VALUES ($1, $2)
       ON CONFLICT DO NOTHING`,
      [req.userId, contactId]
    );
    return res.json({ ok: true, contactId, isFavorite: true });
  }));

  app.delete('/api/me/favorite-contacts/:id', auth, wrap(async (req, res) => {
    const contactId = parseId(req.params.id);
    if (!contactId) return fail(res, 400, 'VALIDATION', 'Invalid contact id');
    await query(
      'DELETE FROM favorite_contacts WHERE user_id = $1 AND contact_id = $2',
      [req.userId, contactId]
    );
    return res.json({ ok: true, contactId, isFavorite: false });
  }));

  // Translate one chat message. Body: { messageId, groupId?, targetLang }
  // targetLang 'bn' | 'en'; omitted = opposite of detected script.
  app.post('/api/messages/translate', auth, wrap(async (req, res) => {
    const messageId = parseId(req.body && req.body.messageId);
    const groupId = parseId(req.body && req.body.groupId);
    if (!messageId) return fail(res, 400, 'VALIDATION', 'messageId is required');
    let text = '';
    if (groupId) {
      const member = await query(
        'SELECT user_id FROM group_members WHERE group_id = $1 AND user_id = $2',
        [groupId, req.userId]);
      if (!member.rows[0]) return fail(res, 403, 'FORBIDDEN', 'Not a group member');
      const { rows } = await query(
        'SELECT text FROM group_messages WHERE id = $1 AND group_id = $2',
        [messageId, groupId]);
      if (!rows[0]) return fail(res, 404, 'NOT_FOUND', 'Message not found');
      text = rows[0].text || '';
    } else {
      const { rows } = await query(
        `SELECT text, deleted_at FROM messages WHERE id = $1
         AND (sender_id = $2 OR recipient_id = $2)`,
        [messageId, req.userId]);
      if (!rows[0]) return fail(res, 404, 'NOT_FOUND', 'Message not found');
      text = rows[0].deleted_at ? '' : (rows[0].text || '');
    }
    text = String(text).trim().slice(0, 2000);
    if (!text) return fail(res, 400, 'VALIDATION', 'Nothing to translate');
    const hasBengali = /[\u0980-\u09FF]/.test(text);
    let targetLang = String((req.body && req.body.targetLang) || '').toLowerCase();
    if (targetLang !== 'bn' && targetLang !== 'en') targetLang = hasBengali ? 'en' : 'bn';
    const cacheKey = crypto.createHash('sha256')
      .update(`${targetLang}\n${text}`).digest('hex');
    const cached = await query(
      'SELECT translated_text FROM translation_cache WHERE cache_key = $1', [cacheKey]);
    if (cached.rows[0]) {
      return res.json({ ok: true, translatedText: cached.rows[0].translated_text,
        targetLang, cached: true });
    }
    if (!aiConfigured()) {
      return fail(res, 503, 'AI_NOT_CONFIGURED',
        'Translation is not set up on this server yet. Please try again later.');
    }
    const langName = targetLang === 'bn' ? 'Bengali (Bengali script)' : 'English';
    let translated = '';
    try {
      if (options.aiResponder) {
        translated = String(await options.aiResponder({
          member: AI_MEMBERS[0], history: [],
          latest: `Translate to ${langName}, reply with only the translation:\n${text}`,
        }) || '').trim();
      } else {
        translated = await geminiAiReply({
          key: geminiApiKey(), modelEnv: process.env.GEMINI_MODEL,
          system: `You are a translator. Translate the user text to ${langName}. Reply with ONLY the translation, no explanation, no quotes. Keep names, links and emojis as they are.`,
          history: [], latest: text, fetchImpl: options.aiFetch,
          maxOutputTokens: 900, maxChars: 4000,
        });
      }
    } catch (err) {
      return fail(res, 502, 'TRANSLATE_FAILED', 'Translation failed. Please try again.');
    }
    translated = String(translated || '').trim().slice(0, 4000);
    if (!translated) {
      return fail(res, 502, 'TRANSLATE_FAILED', 'Translation failed. Please try again.');
    }
    await query(
      `INSERT INTO translation_cache (cache_key, target_lang, translated_text)
       VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [cacheKey, targetLang, translated]
    ).catch(() => {});
    return res.json({ ok: true, translatedText: translated, targetLang, cached: false });
  }));

  function sharedItems(rows, senderNames) {
    const media = []; const links = []; const files = [];
    const urlRe = /https?:\/\/[^\s<>"']+/g;
    for (const row of rows) {
      const base = {
        messageId: Number(row.id), senderId: Number(row.sender_id),
        senderName: senderNames.get(Number(row.sender_id)) || '',
        createdAt: row.created_at,
      };
      if (row.attachment_url && !row.deleted_at) {
        const type = String(row.attachment_type || '');
        const size = row.attachment_url.startsWith('data:')
          ? Math.floor(row.attachment_url.length * 0.75) : null;
        const item = { ...base, url: row.attachment_url,
          name: row.attachment_name || 'file', type, sizeBytes: size };
        if (type.startsWith('image/') || type.startsWith('video/')) media.push(item);
        else files.push(item);
      }
      if (row.audio_url && !row.deleted_at) {
        files.push({ ...base, url: row.audio_url, name: 'Voice message',
          type: 'audio/*', sizeBytes: row.audio_url.startsWith('data:')
            ? Math.floor(row.audio_url.length * 0.75) : null });
      }
      const found = String(row.deleted_at ? '' : (row.text || '')).match(urlRe) || [];
      for (const url of found) {
        links.push({ ...base, url: url.replace(/[)\].,!?]+$/, ''),
          previewText: String(row.text || '').slice(0, 200) });
      }
    }
    return { media, links, files };
  }

  app.get('/api/conversations/:userId/shared', auth, wrap(async (req, res) => {
    const partnerId = parseId(req.params.userId);
    if (!partnerId) return fail(res, 400, 'VALIDATION', 'Invalid user id');
    const partner = await getUserById(partnerId);
    if (!partner) return fail(res, 404, 'NOT_FOUND', 'User not found');
    const { rows } = await query(
      `SELECT * FROM messages
       WHERE ((sender_id = $1 AND recipient_id = $2)
           OR (sender_id = $2 AND recipient_id = $1))
         AND deleted_at IS NULL
       ORDER BY created_at DESC, id DESC LIMIT 1000`,
      [req.userId, partnerId]
    );
    const names = new Map([[req.userId, req.user.name], [partnerId, partner.name]]);
    return res.json({ ok: true, ...sharedItems(rows, names) });
  }));

  app.get('/api/groups/:id/shared', auth, wrap(async (req, res) => {
    const found = await requireGroupMember(req, res);
    if (!found) return undefined;
    const { rows } = await query(
      `SELECT * FROM group_messages WHERE group_id = $1
       ORDER BY created_at DESC, id DESC LIMIT 1000`,
      [found.group.id]
    );
    const members = await getGroupMembers(found.group.id);
    const names = new Map(members.map((m) => [Number(m.id), m.name]));
    return res.json({ ok: true, ...sharedItems(rows, names) });
  }));

  // Full backup export (no passwords/tokens) + restore of the
  // server-side parts (favorite contacts). Theme/settings restore
  // is applied by the app from the same file.
  app.get('/api/me/backup', auth, wrap(async (req, res) => {
    const me = await getUserById(req.userId);
    const posts = await query(
      `SELECT id, caption, media_type, image_url, video_url, privacy,
              views_count, created_at FROM posts
       WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1000`, [req.userId]);
    const comments = await query(
      'SELECT id, post_id, text, created_at FROM comments WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1000',
      [req.userId]);
    const dms = await query(
      `SELECT m.id, m.sender_id, m.recipient_id, m.text, m.attachment_name,
              m.attachment_type, m.created_at,
              su.username AS sender_username, ru.username AS recipient_username
       FROM messages m
       JOIN users su ON su.id = m.sender_id
       JOIN users ru ON ru.id = m.recipient_id
       WHERE (m.sender_id = $1 OR m.recipient_id = $1) AND m.deleted_at IS NULL
       ORDER BY m.created_at DESC LIMIT 5000`, [req.userId]);
    const groupMsgs = await query(
      `SELECT gm.id, gm.group_id, g.name AS group_name, gm.text, gm.created_at
       FROM group_messages gm JOIN groups g ON g.id = gm.group_id
       WHERE gm.sender_id = $1 ORDER BY gm.created_at DESC LIMIT 5000`, [req.userId]);
    const favorites = await query(
      `SELECT fc.contact_id, u.username FROM favorite_contacts fc
       JOIN users u ON u.id = fc.contact_id WHERE fc.user_id = $1`, [req.userId]);
    const following = await query('SELECT following_id FROM follows WHERE follower_id = $1', [req.userId]);
    const followers = await query('SELECT follower_id FROM follows WHERE following_id = $1', [req.userId]);
    return res.json({
      ok: true,
      backupVersion: 1,
      exportedAt: new Date().toISOString(),
      includes: ['profile', 'posts', 'comments', 'messages (text)',
        'favorite contacts', 'following/followers'],
      profile: publicUser(me, { includeEmail: true }),
      posts: posts.rows, comments: comments.rows,
      messages: dms.rows, groupMessages: groupMsgs.rows,
      favoriteContacts: favorites.rows.map((r) => ({
        id: Number(r.contact_id), username: r.username })),
      followingIds: following.rows.map((r) => Number(r.following_id)),
      followerIds: followers.rows.map((r) => Number(r.follower_id)),
    });
  }));

  app.post('/api/me/backup/restore', auth, wrap(async (req, res) => {
    const list = Array.isArray(req.body && req.body.favoriteContacts)
      ? req.body.favoriteContacts.slice(0, 500) : [];
    let restored = 0;
    for (const item of list) {
      const contactId = parseId(item && (item.id ?? item));
      if (!contactId || contactId === req.userId) continue;
      const target = await getUserById(contactId);
      if (!target || target.banned) continue;
      const { rows } = await query(
        `INSERT INTO favorite_contacts (user_id, contact_id) VALUES ($1, $2)
         ON CONFLICT DO NOTHING RETURNING contact_id`,
        [req.userId, contactId]);
      if (rows[0]) restored += 1;
    }
    return res.json({ ok: true, favoritesRestored: restored });
  }));


  // ---------- 0.0.155b: privacy, chat settings, marks, groups+,
  // text story views ----------
  app.get('/api/me/privacy', auth, wrap(async (req, res) => res.json({
    ok: true, hideLastSeen: Boolean(req.user.hide_last_seen),
    readReceipts: req.user.read_receipts !== false,
  })));
  app.patch('/api/me/privacy', auth, wrap(async (req, res) => {
    let hide = Boolean(req.user.hide_last_seen);
    let receipts = req.user.read_receipts !== false;
    if (typeof req.body.hideLastSeen === 'boolean') hide = req.body.hideLastSeen;
    if (typeof req.body.readReceipts === 'boolean') receipts = req.body.readReceipts;
    await query('UPDATE users SET hide_last_seen = $1, read_receipts = $2 WHERE id = $3',
      [hide, receipts, req.userId]);
    return res.json({ ok: true, hideLastSeen: hide, readReceipts: receipts });
  }));

  app.put('/api/conversations/:userId/settings', auth, wrap(async (req, res) => {
    const partnerId = parseId(req.params.userId);
    if (!partnerId || partnerId === req.userId) {
      return fail(res, 400, 'VALIDATION', 'Invalid user id');
    }
    const partner = await getUserById(partnerId);
    if (!partner) return fail(res, 404, 'NOT_FOUND', 'User not found');
    const cur = await query(
      'SELECT * FROM chat_settings WHERE user_id = $1 AND partner_id = $2',
      [req.userId, partnerId]);
    const old = cur.rows[0] || {};
    const pick = (key, col, dflt) => typeof req.body[key] === 'boolean'
      ? req.body[key] : Boolean(old[col] ?? dflt);
    const archived = pick('archived', 'archived', false);
    const pinned = pick('pinned', 'pinned', false);
    const markedUnread = pick('markedUnread', 'marked_unread', false);
    let disappearing = Number(old.disappearing_hours || 0);
    if (req.body.disappearingHours !== undefined) {
      disappearing = [0, 1, 24, 168].includes(Number(req.body.disappearingHours))
        ? Number(req.body.disappearingHours) : 0;
    }
    let wallpaper = old.wallpaper || null;
    if (req.body.wallpaper !== undefined) {
      wallpaper = req.body.wallpaper === null ? null
        : String(req.body.wallpaper).slice(0, 60);
    }
    await query(
      `INSERT INTO chat_settings (user_id, partner_id, archived, pinned,
         marked_unread, disappearing_hours, wallpaper)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (user_id, partner_id) DO UPDATE SET
         archived = EXCLUDED.archived, pinned = EXCLUDED.pinned,
         marked_unread = EXCLUDED.marked_unread,
         disappearing_hours = EXCLUDED.disappearing_hours,
         wallpaper = EXCLUDED.wallpaper`,
      [req.userId, partnerId, archived, pinned, markedUnread, disappearing, wallpaper]);
    return res.json({ ok: true, chatSettings: {
      archived, pinned, markedUnread, disappearingHours: disappearing, wallpaper } });
  }));

  app.post('/api/messages/item/:id/mark', auth, wrap(async (req, res) => {
    const messageId = parseId(req.params.id);
    const mark = String(req.body.mark || '');
    const groupId = parseId(req.body.groupId);
    if (!messageId || !['pin', 'star'].includes(mark)) {
      return fail(res, 400, 'VALIDATION', 'mark must be pin or star');
    }
    if (groupId) {
      const member = await query(
        'SELECT user_id FROM group_members WHERE group_id = $1 AND user_id = $2',
        [groupId, req.userId]);
      if (!member.rows[0]) return fail(res, 403, 'FORBIDDEN', 'Not a group member');
      const gm = await query('SELECT id FROM group_messages WHERE id = $1 AND group_id = $2',
        [messageId, groupId]);
      if (!gm.rows[0]) return fail(res, 404, 'NOT_FOUND', 'Message not found');
    } else {
      const dm = await query(
        'SELECT id FROM messages WHERE id = $1 AND (sender_id = $2 OR recipient_id = $2)',
        [messageId, req.userId]);
      if (!dm.rows[0]) return fail(res, 404, 'NOT_FOUND', 'Message not found');
    }
    const kind = groupId ? 'group' : 'dm';
    const ex = await query(
      'SELECT message_id FROM message_marks WHERE user_id = $1 AND kind = $2 AND message_id = $3 AND mark = $4',
      [req.userId, kind, messageId, mark]);
    if (ex.rows[0]) {
      await query(
        'DELETE FROM message_marks WHERE user_id = $1 AND kind = $2 AND message_id = $3 AND mark = $4',
        [req.userId, kind, messageId, mark]);
      return res.json({ ok: true, mark, active: false });
    }
    await query(
      'INSERT INTO message_marks (user_id, kind, message_id, mark) VALUES ($1, $2, $3, $4)',
      [req.userId, kind, messageId, mark]);
    return res.json({ ok: true, mark, active: true });
  }));

  app.get('/api/me/starred', auth, wrap(async (req, res) => {
    const { rows } = await query(
      `SELECT m.*, u.name AS sender_name, u.username AS sender_username
       FROM message_marks mk JOIN messages m ON m.id = mk.message_id
       JOIN users u ON u.id = m.sender_id
       WHERE mk.user_id = $1 AND mk.kind = 'dm' AND mk.mark = 'star'
         AND m.deleted_at IS NULL
       ORDER BY mk.created_at DESC LIMIT 200`, [req.userId]);
    return res.json({ ok: true, starred: rows.map((r) => ({
      ...publicMessage(r), senderName: r.sender_name,
      senderUsername: r.sender_username })) });
  }));

  // Group description / invite link / admins / permissions
  async function groupAdminState(groupId, userId) {
    const g = await query('SELECT * FROM groups WHERE id = $1', [groupId]);
    if (!g.rows[0]) return null;
    const m = await query(
      'SELECT is_admin FROM group_members WHERE group_id = $1 AND user_id = $2',
      [groupId, userId]);
    if (!m.rows[0]) return { group: g.rows[0], member: false, admin: false };
    return { group: g.rows[0], member: true,
      admin: Boolean(m.rows[0].is_admin)
        || Number(g.rows[0].created_by) === Number(userId) };
  }
  app.patch('/api/groups/:id/settings', auth, wrap(async (req, res) => {
    const groupId = parseId(req.params.id);
    const state = groupId && await groupAdminState(groupId, req.userId);
    if (!state || !state.member) return fail(res, 403, 'FORBIDDEN', 'Not a group member');
    if (!state.admin) return fail(res, 403, 'FORBIDDEN', 'Only group admins can change settings');
    let description = state.group.description || '';
    if (typeof req.body.description === 'string') {
      description = req.body.description.trim().slice(0, 500);
    }
    let onlyAdminsAdd = Boolean(state.group.only_admins_add);
    if (typeof req.body.onlyAdminsAdd === 'boolean') onlyAdminsAdd = req.body.onlyAdminsAdd;
    let inviteCode = state.group.invite_code;
    if (req.body.resetInvite === true || !inviteCode) {
      inviteCode = crypto.randomBytes(9).toString('base64url');
    }
    await query(
      'UPDATE groups SET description = $1, only_admins_add = $2, invite_code = $3 WHERE id = $4',
      [description, onlyAdminsAdd, inviteCode, groupId]);
    return res.json({ ok: true, description, onlyAdminsAdd,
      inviteCode, invitePath: `/join/${inviteCode}` });
  }));
  app.post('/api/groups/:id/admins', auth, wrap(async (req, res) => {
    const groupId = parseId(req.params.id);
    const targetId = parseId(req.body.userId);
    const state = groupId && await groupAdminState(groupId, req.userId);
    if (!state || !state.admin) return fail(res, 403, 'FORBIDDEN', 'Only group admins can do this');
    if (!targetId) return fail(res, 400, 'VALIDATION', 'userId is required');
    const make = req.body.admin !== false;
    const { rows } = await query(
      'UPDATE group_members SET is_admin = $1 WHERE group_id = $2 AND user_id = $3 RETURNING user_id',
      [make, groupId, targetId]);
    if (!rows[0]) return fail(res, 404, 'NOT_FOUND', 'Member not found');
    return res.json({ ok: true, userId: targetId, isAdmin: make });
  }));
  app.post('/api/groups/join/:code', auth, wrap(async (req, res) => {
    const code = String(req.params.code || '').slice(0, 40);
    const { rows } = await query('SELECT * FROM groups WHERE invite_code = $1', [code]);
    if (!rows[0]) return fail(res, 404, 'NOT_FOUND', 'Invite link is not valid');
    const group = rows[0];
    if (await isBlockedEither(req.userId, group.created_by)) {
      return fail(res, 403, 'BLOCKED', 'You cannot join this group');
    }
    await query(
      `INSERT INTO group_members (group_id, user_id) VALUES ($1, $2)
       ON CONFLICT DO NOTHING`, [group.id, req.userId]);
    return res.json({ ok: true, groupId: Number(group.id), name: group.name });
  }));

  // Text story + viewer list
  app.post('/api/stories/text', auth, wrap(async (req, res) => {
    const text = typeof req.body.text === 'string' ? req.body.text.trim() : '';
    if (text.length < 1 || text.length > 500) {
      return fail(res, 400, 'VALIDATION', 'text must be 1-500 characters');
    }
    const bg = /^#[0-9a-fA-F]{6}$/.test(String(req.body.bgColor || ''))
      ? req.body.bgColor : '#16a34a';
    const parsedPrivacy = parsePrivacy(req.body.privacy);
    if (parsedPrivacy.error) return fail(res, 400, 'VALIDATION', parsedPrivacy.error);
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const { rows } = await query(
      `INSERT INTO stories (user_id, image_url, caption, expires_at, privacy, story_text, bg_color)
       VALUES ($1, NULL, $2, $3, $4, $5, $6) RETURNING id`,
      [req.userId, text.slice(0, 300), expiresAt, parsedPrivacy.privacy, text, bg]);
    const found = await query(
      `${storySelect.replaceAll('$ME', '$2')} WHERE s.id = $1`, [rows[0].id, req.userId]);
    return res.status(201).json({ story: publicStory(found.rows[0]) });
  }));
  app.post('/api/stories/:id/view', auth, wrap(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return fail(res, 400, 'VALIDATION', 'Invalid story id');
    const story = await getVisibleStory(id, req.userId);
    if (!story) return fail(res, 404, 'NOT_FOUND', 'Story not found');
    if (Number(story.user_id) !== req.userId) {
      await query(
        'INSERT INTO story_views (story_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [id, req.userId]);
    }
    return res.json({ ok: true });
  }));
  app.get('/api/stories/:id/viewers', auth, wrap(async (req, res) => {
    const id = parseId(req.params.id);
    const { rows } = await query('SELECT user_id FROM stories WHERE id = $1', [id]);
    if (!rows[0]) return fail(res, 404, 'NOT_FOUND', 'Story not found');
    if (Number(rows[0].user_id) !== req.userId) {
      return fail(res, 403, 'FORBIDDEN', 'Only the story owner can see viewers');
    }
    const views = await query(
      `SELECT u.*, sv.created_at AS viewed_at FROM story_views sv
       JOIN users u ON u.id = sv.user_id WHERE sv.story_id = $1
       ORDER BY sv.created_at DESC LIMIT 500`, [id]);
    return res.json({ ok: true, viewers: views.rows.map((r) => ({
      ...publicUser(r), viewedAt: r.viewed_at })) });
  }));

  // ---------- Notifications ----------
  app.get('/api/notifications', auth, wrap(async (req, res) => {
    await evaluateBadges(req.userId); // surface new claim notifications
    const { limit, offset, cursor } = pagination(req, 50, 100);
    const params = [req.userId];
    let cursorSql = '';
    if (cursor) { params.push(cursor); cursorSql = ' AND n.id < $2'; }
    params.push(limit, offset);
    const { rows } = await query(
      `SELECT n.*, u.name AS actor_name, u.username AS actor_username, u.avatar_url AS actor_avatar_url,
         u.is_admin AS actor_is_admin, u.verified_until AS actor_verified_until,
         (mf.follower_id IS NOT NULL) AS actor_is_following,
         (fm.follower_id IS NOT NULL) AS actor_follows_me
       FROM notifications n JOIN users u ON u.id = n.actor_id
       LEFT JOIN follows mf ON mf.follower_id = $1 AND mf.following_id = u.id
       LEFT JOIN follows fm ON fm.follower_id = u.id AND fm.following_id = $1
       WHERE n.user_id = $1${cursorSql}
       ORDER BY n.created_at DESC, n.id DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    const unread = await query(
      'SELECT COUNT(*) AS c FROM notifications WHERE user_id = $1 AND is_read = false',
      [req.userId]
    );
    return res.json({
      unreadCount: Number(unread.rows[0].c),
      limit,
      offset,
      notifications: rows.map((r) => ({
        id: Number(r.id),
        type: r.type,
        title: r.title || null,
        body: r.body || null,
        text: r.text || null,
        postId: r.post_id ? Number(r.post_id) : null,
        messageId: r.message_id ? Number(r.message_id) : null,
        groupId: r.group_id ? Number(r.group_id) : null,
        badgeId: r.badge_id || null,
        badge: r.badge_id && BADGE_BY_ID[r.badge_id]
          ? { id: r.badge_id, name: BADGE_BY_ID[r.badge_id].name, iconUrl: badgeIconUrl(BADGE_BY_ID[r.badge_id]) }
          : null,
        isRead: Boolean(r.is_read),
        createdAt: r.created_at,
        actor: {
          id: Number(r.actor_id), name: r.actor_name, username: r.actor_username,
          avatarUrl: r.actor_avatar_url || null,
          verified: isVerifiedUser({
            username: r.actor_username, is_admin: r.actor_is_admin,
            verified_until: r.actor_verified_until,
          }),
          isFollowing: Boolean(r.actor_is_following),
          followsMe: Boolean(r.actor_follows_me),
          isFriend: Boolean(r.actor_is_following && r.actor_follows_me),
        },
      })),
    });
  }));

  app.post('/api/notifications/read', auth, wrap(async (req, res) => {
    const upToId = parseId(req.body && (req.body.upToId ?? req.body.maxId));
    if (upToId) {
      await query(
        'UPDATE notifications SET is_read = true WHERE user_id = $1 AND is_read = false AND id <= $2',
        [req.userId, upToId]
      );
    } else {
      await query('UPDATE notifications SET is_read = true WHERE user_id = $1 AND is_read = false', [req.userId]);
    }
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
         caller.is_admin AS caller_is_admin, caller.verified_until AS caller_verified_until,
         callee.name AS callee_name, callee.username AS callee_username,
         callee.avatar_url AS callee_avatar_url,
         callee.is_admin AS callee_is_admin, callee.verified_until AS callee_verified_until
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
        verified: isVerifiedUser({
          username: r.caller_username, is_admin: r.caller_is_admin,
          verified_until: r.caller_verified_until,
        }),
      };
      const callee = {
        id: Number(r.callee_id), name: r.callee_name,
        username: r.callee_username, avatarUrl: r.callee_avatar_url || null,
        verified: isVerifiedUser({
          username: r.callee_username, is_admin: r.callee_is_admin,
          verified_until: r.callee_verified_until,
        }),
      };
      const outgoing = Number(r.caller_id) === req.userId;
      return {
        id: Number(r.id),
        callerId: Number(r.caller_id),
        calleeId: Number(r.callee_id),
        kind: r.kind,
        status: r.status,
        answeredAt: r.answered_at || null,
        durationSec: r.duration_sec != null ? Number(r.duration_sec) : null,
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

  // ---------- Blue-tick subscription + reports + app version ----------
  function publicPayment(row) {
    return {
      id: Number(row.id),
      method: row.method,
      trxid: row.trxid,
      senderNumber: row.sender_number,
      amount: Number(row.amount),
      months: Number(row.plan_months || 1),
      status: row.status,
      note: row.note || null,
      createdAt: row.created_at,
      reviewedAt: row.reviewed_at || null,
    };
  }

  app.post('/api/presence/heartbeat', auth, wrap(async (req, res) => { await touchPresence(req.userId, true); return res.json({ ok: true, online: true, graceMs: PRESENCE_GRACE_MS }); }));

  // Long-poll for native call events (closed-app ringing). The poll
  // itself is a presence heartbeat: a device holding this request is
  // reachable, so callers ring instead of hearing "offline".
  app.get('/api/calls/pending', auth, (req, res) => {
    touchPresence(req.userId, true);
    res.set('Cache-Control', 'no-store');
    const queued = pruneCallEvents(req.userId);
    if (queued.length) {
      pendingCallEvents.delete(Number(req.userId));
      return res.json({ ok: true, events: queued });
    }
    const waitSec = Math.min(25, Math.max(0, Number(req.query.wait ?? 25) || 0));
    if (!waitSec) return res.json({ ok: true, events: [] });
    const uid = Number(req.userId);
    const waiter = { done: false, timer: null, finish: null };
    waiter.finish = (events) => {
      if (waiter.done) return;
      waiter.done = true;
      if (waiter.timer) clearTimeout(waiter.timer);
      const set = pendingCallWaiters.get(uid);
      if (set) { set.delete(waiter); if (!set.size) pendingCallWaiters.delete(uid); }
      if (!res.writableEnded) res.json({ ok: true, events });
    };
    waiter.timer = setTimeout(() => waiter.finish([]), waitSec * 1000);
    if (typeof waiter.timer.unref === 'function') waiter.timer.unref();
    if (!pendingCallWaiters.has(uid)) pendingCallWaiters.set(uid, new Set());
    pendingCallWaiters.get(uid).add(waiter);
    req.on('close', () => {
      if (waiter.done) return;
      waiter.done = true;
      if (waiter.timer) clearTimeout(waiter.timer);
      const set = pendingCallWaiters.get(uid);
      if (set) { set.delete(waiter); if (!set.size) pendingCallWaiters.delete(uid); }
    });
    return undefined;
  });

  // Native Decline button: only the callee, only while ringing.
  app.post('/api/calls/:callId/reject', auth, wrap(async (req, res) => {
    const call = activeCalls.get(String(req.params.callId || ''));
    if (!call) return fail(res, 404, 'CALL_NOT_FOUND', 'Call not found or already ended');
    if (Number(req.userId) !== call.calleeId) {
      return fail(res, 403, 'FORBIDDEN', 'Only the person being called can reject');
    }
    if (call.state !== 'ringing') {
      return fail(res, 409, 'VALIDATION', 'Call is not ringing');
    }
    cleanupCall(call);
    io.to(`user:${call.callerId}`).emit('call:rejected', callPayload(call, req.userId));
    // Stop any in-app incoming UI / other-device ringing for callee.
    io.to(`user:${call.calleeId}`).emit(
      'call:ended', callPayload(call, req.userId, { reason: 'rejected' })
    );
    queueCallCancel(call.calleeId, call, 'rejected');
    await updateCallRow(call, 'rejected', true);
    await insertCallEventMessage(call.callerId, call.calleeId, call.kind, 'declined', call);
    return res.json({ ok: true, callId: call.callId, state: 'rejected' });
  }));

  // Native ack (notification shown / opened): participant-only no-op
  // that also refreshes presence while the app is coming up.
  app.post('/api/calls/:callId/ack', auth, wrap(async (req, res) => {
    const call = activeCalls.get(String(req.params.callId || ''));
    if (!call) return fail(res, 404, 'CALL_NOT_FOUND', 'Call not found or already ended');
    if (Number(req.userId) !== call.callerId && Number(req.userId) !== call.calleeId) {
      return fail(res, 403, 'FORBIDDEN', 'You are not a participant in this call');
    }
    touchPresence(req.userId, true);
    return res.json({ ok: true, callId: call.callId, state: call.state });
  }));
  app.get('/api/app-version', wrap(async (req, res) => {
    const settings = await getSettings();
    return res.json({
      latestVersionCode: settings.latestVersionCode,
      latestVersionName: settings.latestVersionName,
      apkUrl: settings.apkUrl,
      releaseNotes: settings.releaseNotes,
      forceUpdate: settings.forceUpdate,
    });
  }));

  // Update APK redirect: try both release asset names for the current
  // version and redirect to whichever exists. Prevents the 2026-12-28
  // "Download failed" (server pointed at rivo.apk, release asset was
  // rivo-0.0.143.apk) from ever recurring, whatever name is uploaded.
  app.get('/api/update.apk', wrap(async (req, res) => {
    const settings = await getSettings();
    const name = String(settings.latestVersionName || '').trim();
    const candidates = [];
    if (name) {
      candidates.push(`https://github.com/oxybbz/rivo-server/releases/download/v${name}/rivo.apk`);
      candidates.push(`https://github.com/oxybbz/rivo-server/releases/download/v${name}/rivo-${name}.apk`);
    }
    for (const url of candidates) {
      try {
        const head = await fetch(url, { method: 'HEAD', redirect: 'follow' });
        if (head.ok) return res.redirect(302, url);
      } catch { /* try next candidate */ }
    }
    return fail(res, 502, 'APK_NOT_FOUND', 'Update APK is not published yet');
  }));

  app.get('/api/subscription', auth, wrap(async (req, res) => {
    const settings = await getSettings();
    const { rows } = await query(
      `SELECT * FROM payment_requests
       WHERE user_id = $1 AND status = 'pending'
       ORDER BY created_at DESC, id DESC LIMIT 1`,
      [req.userId]
    );
    return res.json({
      price: settings.subscriptionPrice,
      currency: 'USD',
      durationDays: 30,
      plans: [
        { months: 1, days: 30, price: settings.subscriptionPrice },
        { months: 2, days: 60, price: settings.subscriptionPrice2Months },
        { months: 12, days: 365, price: settings.subscriptionPrice12Months },
      ],
      payment: {
        binancePayId: settings.binancePayId,
        usdtAddress: settings.usdtAddress,
        usdtNetwork: settings.usdtNetwork || 'TRC20',
      },
      verified: isVerifiedUser(req.user),
      premium: isPremiumUser(req.user),
      nameSticker: nameStickerFor(req.user),
      verifiedUntil: req.user.verified_until
        ? new Date(req.user.verified_until).toISOString()
        : null,
      pendingRequest: rows[0] ? publicPayment(rows[0]) : null,
    });
  }));

  app.post('/api/subscription/request', auth, wrap(async (req, res) => {
    const method = typeof req.body.method === 'string' ? req.body.method.trim().toLowerCase() : '';
    const trxid = typeof req.body.trxid === 'string' ? req.body.trxid.trim().toUpperCase() : '';
    const months = req.body.months === undefined ? 1 : Number(req.body.months);
    if (![1, 2, 12].includes(months)) {
      return fail(res, 400, 'VALIDATION', 'months must be 1, 2 or 12');
    }
    const senderRaw = typeof req.body.sender === 'string' ? req.body.sender
      : (typeof req.body.senderNumber === 'string' ? req.body.senderNumber : '');
    const senderNumber = senderRaw.trim();
    if (method !== 'binance' && method !== 'usdt') {
      return fail(res, 400, 'VALIDATION', "method must be 'binance' or 'usdt'");
    }
    if (!/^[A-Za-z0-9-]{4,128}$/.test(trxid)) {
      return fail(res, 400, 'VALIDATION', 'trxid must be 4-128 letters, numbers or dashes');
    }
    if (!/^[A-Za-z0-9._-]{4,128}$/.test(senderNumber)) {
      return fail(res, 400, 'VALIDATION',
        'sender must be your Binance ID or wallet address (4-128 characters, no spaces)');
    }
    // One transaction id can fund one subscription: a trxid already
    // used by anyone (pending or approved) is refused. Rejected
    // requests free the trxid again (e.g. after a typo fix).
    const duplicate = await query(
      `SELECT id FROM payment_requests WHERE trxid = $1 AND status <> 'rejected'`,
      [trxid]
    );
    if (duplicate.rows.length > 0) {
      return fail(res, 409, 'DUPLICATE_TRXID', 'This transaction ID has already been submitted');
    }
    const pending = await query(
      `SELECT id FROM payment_requests WHERE user_id = $1 AND status = 'pending'`,
      [req.userId]
    );
    if (pending.rows.length > 0) {
      return fail(res, 409, 'PENDING_EXISTS', 'You already have a pending subscription request');
    }
    const settings = await getSettings();
    const planPrice = months === 12 ? settings.subscriptionPrice12Months
      : months === 2 ? settings.subscriptionPrice2Months
        : settings.subscriptionPrice;
    let rows;
    try {
      ({ rows } = await query(
        `INSERT INTO payment_requests (user_id, method, trxid, sender_number, amount, plan_months)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
        [req.userId, method, trxid, senderNumber, planPrice, months]
      ));
    } catch (err) {
      if (isUniqueViolation(err)) {
        return fail(res, 409, 'DUPLICATE_TRXID',
          'This transaction ID has already been submitted, or you already have a pending request');
      }
      throw err;
    }
    const request = publicPayment(rows[0]);
    return res.status(201).json({ request, pendingRequest: request });
  }));

  app.post('/api/reports', auth, wrap(async (req, res) => {
    const targetType = typeof req.body.targetType === 'string'
      ? req.body.targetType.trim().toLowerCase() : '';
    const targetId = parseId(req.body.targetId);
    const reason = typeof req.body.reason === 'string'
      ? req.body.reason.trim().toLowerCase().replace(/[\s-]+/g, '_') : '';
    const note = typeof req.body.note === 'string' ? req.body.note.trim() : '';
    if (targetType !== 'post' && targetType !== 'user') {
      return fail(res, 400, 'VALIDATION', "targetType must be 'post' or 'user'");
    }
    if (!targetId) return fail(res, 400, 'VALIDATION', 'targetId is required');
    if (!REPORT_REASONS.includes(reason)) {
      return fail(res, 400, 'VALIDATION', `reason must be one of: ${REPORT_REASONS.join(', ')}`);
    }
    if (note.length > 500) return fail(res, 400, 'VALIDATION', 'note must be at most 500 characters');
    if (targetType === 'user') {
      if (targetId === req.userId) return fail(res, 400, 'VALIDATION', 'You cannot report yourself');
      const target = await getUserById(targetId);
      if (!target) return fail(res, 404, 'NOT_FOUND', 'User not found');
    } else {
      const post = await getPostOwner(targetId);
      if (!post || !(await canViewPostMeta(post, req.userId))) {
        return fail(res, 404, 'NOT_FOUND', 'Post not found');
      }
      if (Number(post.user_id) === req.userId) {
        return fail(res, 400, 'VALIDATION', 'You cannot report your own post');
      }
    }
    const existing = await query(
      `SELECT id FROM reports
       WHERE reporter_id = $1 AND target_type = $2 AND target_id = $3 AND status = 'open'`,
      [req.userId, targetType, targetId]
    );
    if (existing.rows.length > 0) {
      return fail(res, 409, 'DUPLICATE_REPORT', 'You already reported this; it is waiting for review');
    }
    let rows;
    try {
      ({ rows } = await query(
        `INSERT INTO reports (reporter_id, target_type, target_id, reason, note)
         VALUES ($1, $2, $3, $4, $5) RETURNING *`,
        [req.userId, targetType, targetId, reason, note || null]
      ));
    } catch (err) {
      if (isUniqueViolation(err)) {
        return fail(res, 409, 'DUPLICATE_REPORT', 'You already reported this; it is waiting for review');
      }
      throw err;
    }
    const row = rows[0];
    return res.status(201).json({
      report: {
        id: Number(row.id), targetType: row.target_type, targetId: Number(row.target_id),
        reason: row.reason, note: row.note || null, status: row.status,
        createdAt: row.created_at,
      },
    });
  }));

  // ---------- Ads (admin-created, labelled "Ad" in the app) ----------
  // Only active ads inside their optional start/end window are
  // served, newest first. Impression/click counters are real: they
  // increment only for an existing, currently-served ad (missing,
  // inactive, or out-of-window ads 404 and count nothing).
  app.get('/api/ads', auth, wrap(async (req, res) => {
    const { rows } = await query(
      `SELECT * FROM ads
       WHERE active = true
         AND (starts_at IS NULL OR starts_at <= now())
         AND (ends_at IS NULL OR ends_at > now())
       ORDER BY created_at DESC, id DESC
       LIMIT 20`
    );
    return res.json({ ok: true, ads: rows.map((row) => publicAd(row)) });
  }));

  async function countAdEvent(req, res, column) {
    const adId = parseId(req.params.id);
    if (!adId) return fail(res, 400, 'VALIDATION', 'Invalid ad id');
    const served = await query(
      `SELECT id FROM ads
       WHERE id = $1 AND active = true
         AND (starts_at IS NULL OR starts_at <= now())
         AND (ends_at IS NULL OR ends_at > now())`,
      [adId]
    );
    if (!served.rows[0]) return fail(res, 404, 'NOT_FOUND', 'Ad not found');
    // One counted impression/click per user per day; counting does
    // not touch updated_at.
    const counted = await claimCounter(
      req.userId, column === 'impressions' ? 'ad_impression' : 'ad_click', adId
    );
    if (counted) {
      // Column name is internal-only ('impressions' | 'clicks').
      await query(
        `UPDATE ads SET ${column} = COALESCE(${column}, 0) + 1 WHERE id = $1`,
        [adId]
      );
    }
    return res.json({ ok: true, counted });
  }
  app.post('/api/ads/:id/impression', auth, wrap((req, res) => countAdEvent(req, res, 'impressions')));
  app.post('/api/ads/:id/click', auth, wrap((req, res) => countAdEvent(req, res, 'clicks')));

  // ---------- Admin API (every endpoint: auth + requireAdmin) ----------
  // Audit log: every successful admin mutation is recorded (actor,
  // action, target, sanitized detail). Intercepting res.json here
  // covers all present/future admin routes; req.user is set by the
  // route's auth middleware by the time the response is sent.
  app.use('/api/admin', (req, res, next) => {
    const originalJson = res.json.bind(res);
    res.json = (body) => {
      const loggable = req.method !== 'GET' && res.statusCode < 400
        && req.user && isAdminUser(req.user);
      if (!loggable) return originalJson(body);
      const fullPath = String(req.originalUrl || req.path || '').split('?')[0];
      const m = /^\/api\/admin\/(users|posts|groups|payments|reports|music|ads|comments|profile-stickers|devices)(?:\/(\d+))?(?:\/([a-z-]+))?/.exec(fullPath);
      const action = m
        ? `${m[1]}.${m[3] || (req.method === 'DELETE' ? 'delete' : req.method.toLowerCase())}`
        : fullPath.replace('/api/admin/', '').replace(/\//g, '.');
      const safeBody = {};
      for (const [k, v] of Object.entries(req.body || {})) {
        if (/password|token|secret|dataBase64/i.test(k)) continue;
        safeBody[k] = typeof v === 'string' ? v.slice(0, 200) : v;
      }
      query(
        `INSERT INTO admin_audit_log
           (actor_id, actor_username, action, target_type, target_id, detail)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [req.userId, req.user.username || '', action,
          m ? m[1].replace(/s$/, '') : null,
          m && m[2] ? Number(m[2]) : null,
          JSON.stringify(safeBody).slice(0, 1000)]
      ).catch(() => {}).finally(() => originalJson(body));
      return res;
    };
    return next();
  });
  async function logAdminExport(req, kind) {
    await query(
      `INSERT INTO admin_audit_log (actor_id, actor_username, action, target_type, detail)
       VALUES ($1, $2, 'export.csv', $3, $4)`,
      [req.userId, req.user.username || '', kind, kind]
    ).catch(() => {});
  }
  function adminPagination(req, defaultLimit = 30, maxLimit = 100) {
    const limit = Math.min(maxLimit, Math.max(1, parseInt(req.query.limit, 10) || defaultLimit));
    const offset = Math.min(MAX_OFFSET, Math.max(0, parseInt(req.query.offset, 10) || 0));
    return { limit, offset };
  }

  /**
   * Guard for harmful admin actions (ban/delete/reset/demote):
   * the env-admin owner can never be targeted by anyone; other
   * admins can only be targeted by the env-admin owner.
   * Returns true when the response has been sent (blocked).
   */
  function adminTargetBlocked(req, res, target, envStatus = 403) {
    if (isEnvAdmin(target)) {
      fail(res, envStatus, 'ENV_ADMIN',
        'The owner account (ADMIN_USERNAME) cannot be banned, deleted, password-reset or demoted via the API');
      return true;
    }
    if (isAdminUser(target) && !isEnvAdmin(req.user)
      && Number(target.id) !== req.userId) {
      fail(res, 403, 'ADMIN_PROTECTED',
        'Only the owner account can ban, delete, password-reset or demote another admin');
      return true;
    }
    return false;
  }

  /** Validate an ad imageUrl media reference (exists, kind image, token). */
  async function validateAdImageRef(imageUrl) {
    if (!imageUrl) return null;
    const match = /^\/api\/media\/(\d+)\?t=([A-Za-z0-9_-]+)$/.exec(imageUrl);
    if (!match) return null; // https/data image already validated
    const mediaId = parseId(match[1]);
    if (!mediaId) return 'imageUrl media reference is not valid';
    const { rows } = await query(
      'SELECT id, kind, access_token FROM media WHERE id = $1', [mediaId]
    );
    if (!rows[0]) return 'imageUrl media does not exist';
    if (rows[0].kind !== 'image') return 'imageUrl media must be an uploaded image';
    if (String(rows[0].access_token) !== match[2]) return 'imageUrl media token is not valid';
    return null;
  }

  function likePattern(q) {
    return `%${q.replace(/[%_\\]/g, '\\$&')}%`;
  }

  function adminUserShape(row, profileBadges = []) {
    return {
      id: Number(row.id),
      name: row.name,
      username: row.username,
      email: row.email,
      avatarUrl: row.avatar_url || null,
      createdAt: row.created_at,
      postsCount: Number(row.posts_count || 0),
      // Admin-only breakdown: total shown to everyone, plus how much
      // of it is the admin-set demo count vs real followers.
      followersCount: Number(row.followers_count ?? row.demo_followers ?? 0),
      realFollowersCount: Number(row.real_followers_count ?? 0),
      demoFollowers: Number(row.demo_followers || 0),
      isAdmin: isAdminUser(row),
      isEnvAdmin: isEnvAdmin(row),
      verified: isVerifiedUser(row),
      verifiedUntil: row.verified_until ? new Date(row.verified_until).toISOString() : null,
      banned: Boolean(row.banned),
      lastSeenAt: row.last_seen_at ? new Date(row.last_seen_at).toISOString() : null,
      online: Boolean(row.online_now),
      // Admin-only: every badge this profile currently holds
      // (claimed + claimable; taken/revoked tombstones excluded),
      // so the panel shows which profile has which badge.
      badges: profileBadges,
      badgeCount: profileBadges.length,
      selectedBadge: row.selected_badge || null,
      showBadges: badgeVisibilityOf(row).showBadges,
    };
  }

  async function countOf(sql, params = []) {
    const { rows } = await query(sql, params);
    return Number(rows[0].c || 0);
  }


  // ---------- 0.01.156: complete settings endpoints ----------
  app.get('/api/settings', auth, wrap(async (req, res) => {
    return res.json({ ok: true, settings: await getUserSettings(req.userId),
      isAdmin: isAdminUser(req.user) });
  }));
  app.put('/api/settings', auth, wrap(async (req, res) => {
    const checked = validateUserSettings(req.body && req.body.settings);
    if (checked.error) return fail(res, 400, 'VALIDATION', checked.error);
    const settings = await saveUserSettings(req.userId, checked.value);
    return res.json({ ok: true, settings });
  }));
  app.post('/api/settings/apply-previous-posts', auth, wrap(async (req, res) => {
    const audience = String(req.body.audience || '');
    if (!POST_AUD.includes(audience)) return fail(res, 400, 'VALIDATION', 'audience is not valid');
    const { rows } = await query(
      `UPDATE posts SET privacy = $1 WHERE user_id = $2
         AND COALESCE(privacy, 'public') = 'public' RETURNING id`,
      [audience, req.userId]);
    await saveUserSettings(req.userId, { whoCanSeePosts: audience });
    return res.json({ ok: true, updated: rows.length, audience });
  }));
  app.get('/api/me/restricted', auth, wrap(async (req, res) => {
    const { rows } = await query(
      `SELECT u.* FROM restricted_users r JOIN users u ON u.id = r.restricted_id
       WHERE r.user_id = $1 ORDER BY r.created_at DESC`, [req.userId]);
    return res.json({ users: rows.map((r) => publicUser(r)) });
  }));
  app.post('/api/users/:id/restrict', auth, wrap(async (req, res) => {
    const targetId = parseId(req.params.id);
    if (!targetId || targetId === req.userId) return fail(res, 400, 'VALIDATION', 'Invalid user id');
    const target = await getUserById(targetId);
    if (!target) return fail(res, 404, 'NOT_FOUND', 'User not found');
    await query(
      `INSERT INTO restricted_users (user_id, restricted_id) VALUES ($1, $2)
       ON CONFLICT DO NOTHING`, [req.userId, targetId]);
    return res.json({ ok: true, restricted: true });
  }));
  app.delete('/api/users/:id/restrict', auth, wrap(async (req, res) => {
    const targetId = parseId(req.params.id);
    if (!targetId) return fail(res, 400, 'VALIDATION', 'Invalid user id');
    await query('DELETE FROM restricted_users WHERE user_id = $1 AND restricted_id = $2',
      [req.userId, targetId]);
    return res.json({ ok: true, restricted: false });
  }));
  app.get('/api/me/tag-reviews', auth, wrap(async (req, res) => {
    const { rows } = await query(
      `SELECT tr.id, tr.post_id, tr.status, tr.created_at, u.name, u.username, u.avatar_url
       FROM tag_reviews tr JOIN users u ON u.id = tr.tagger_id
       WHERE tr.tagged_user_id = $1 ORDER BY tr.created_at DESC LIMIT 100`, [req.userId]);
    return res.json({ reviews: rows.map((r) => ({
      id: Number(r.id), postId: r.post_id ? Number(r.post_id) : null,
      status: r.status, createdAt: r.created_at,
      tagger: { name: r.name, username: r.username, avatarUrl: r.avatar_url || null } })) });
  }));
  app.post('/api/me/tag-reviews/:id/:action', auth, wrap(async (req, res) => {
    const id = parseId(req.params.id);
    const action = String(req.params.action);
    if (!id || !['approve', 'reject'].includes(action)) return fail(res, 400, 'VALIDATION', 'Invalid action');
    const { rows } = await query(
      `UPDATE tag_reviews SET status = $1 WHERE id = $2 AND tagged_user_id = $3 RETURNING *`,
      [action === 'approve' ? 'approved' : 'rejected', id, req.userId]);
    if (!rows[0]) return fail(res, 404, 'NOT_FOUND', 'Tag review not found');
    if (action === 'approve') {
      await notify(rows[0].tagger_id, req.userId, 'mention', rows[0].post_id).catch(() => {});
    }
    return res.json({ ok: true, status: rows[0].status });
  }));
  app.get('/api/me/activity', auth, wrap(async (req, res) => {
    const posts = await query(
      'SELECT id, caption, media_type, created_at FROM posts WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50', [req.userId]);
    const comments = await query(
      'SELECT id, post_id, text, created_at FROM comments WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50', [req.userId]);
    const likes = await query(
      'SELECT post_id, reaction, created_at FROM likes WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50', [req.userId]);
    const searches = await query(
      'SELECT id, query, created_at FROM search_history WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50', [req.userId]).catch(() => ({ rows: [] }));
    const watched = await query(
      'SELECT post_id, created_at FROM watch_history WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50', [req.userId]).catch(() => ({ rows: [] }));
    const sessions = await query(
      `SELECT device_label, ip, created_at, last_active_at FROM sessions
       WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20`, [req.userId]).catch(() => ({ rows: [] }));
    return res.json({ ok: true,
      posts: posts.rows.map((r) => ({ id: Number(r.id), caption: r.caption, mediaType: r.media_type, createdAt: r.created_at })),
      comments: comments.rows.map((r) => ({ id: Number(r.id), postId: Number(r.post_id), text: r.text, createdAt: r.created_at })),
      likes: likes.rows.map((r) => ({ postId: Number(r.post_id), reaction: r.reaction, createdAt: r.created_at })),
      searches: searches.rows.map((r) => ({ id: Number(r.id), query: r.query, createdAt: r.created_at })),
      watched: watched.rows.map((r) => ({ postId: Number(r.post_id), createdAt: r.created_at })),
      logins: sessions.rows.map((r) => ({ device: r.device_label, ip: r.ip || null, createdAt: r.created_at, lastActiveAt: r.last_active_at })) });
  }));
  app.post('/api/me/search-history', auth, wrap(async (req, res) => {
    const q = String(req.body.query || '').trim().slice(0, 100);
    if (!q) return fail(res, 400, 'VALIDATION', 'query is required');
    await query('INSERT INTO search_history (user_id, query) VALUES ($1, $2)', [req.userId, q]);
    return res.json({ ok: true });
  }));
  app.delete('/api/me/search-history', auth, wrap(async (req, res) => {
    await query('DELETE FROM search_history WHERE user_id = $1', [req.userId]);
    return res.json({ ok: true });
  }));
  app.post('/api/me/watch-history', auth, wrap(async (req, res) => {
    const postId = parseId(req.body.postId);
    if (!postId) return fail(res, 400, 'VALIDATION', 'postId is required');
    await query(
      `INSERT INTO watch_history (user_id, post_id) VALUES ($1, $2)
       ON CONFLICT (user_id, post_id) DO UPDATE SET created_at = now()`,
      [req.userId, postId]).catch(() => {});
    return res.json({ ok: true });
  }));
  app.delete('/api/me/watch-history', auth, wrap(async (req, res) => {
    await query('DELETE FROM watch_history WHERE user_id = $1', [req.userId]);
    return res.json({ ok: true });
  }));
  app.post('/api/me/deactivate', auth, wrap(async (req, res) => {
    const me = req.user;
    if (me.password_hash) {
      const password = String(req.body.password || '');
      if (!password || !(await bcrypt.compare(password, me.password_hash))) {
        return fail(res, 401, 'BAD_CREDENTIALS', 'Current password is required to deactivate');
      }
    }
    await query('UPDATE users SET deactivated = true WHERE id = $1', [req.userId]);
    await revokeSessions(req.userId).catch(() => {});
    await bumpTokenVersion(req.userId);
    disconnectUser(req.userId);
    return res.json({ ok: true, deactivated: true });
  }));
  app.patch('/api/me/account-info', auth, wrap(async (req, res) => {
    const dob = req.body.dateOfBirth === undefined ? req.user.date_of_birth
      : (req.body.dateOfBirth === null || req.body.dateOfBirth === '' ? null
        : (/^\d{4}-\d{2}-\d{2}$/.test(String(req.body.dateOfBirth)) ? String(req.body.dateOfBirth) : undefined));
    if (dob === undefined) return fail(res, 400, 'VALIDATION', 'dateOfBirth must be YYYY-MM-DD');
    const gender = req.body.gender === undefined ? (req.user.gender || '')
      : String(req.body.gender || '').slice(0, 40);
    const phone = req.body.phone === undefined ? (req.user.phone || '')
      : String(req.body.phone || '').slice(0, 30);
    await query('UPDATE users SET date_of_birth = $1, gender = $2, phone = $3 WHERE id = $4',
      [dob, gender, phone, req.userId]);
    return res.json({ ok: true, dateOfBirth: dob, gender, phone });
  }));

  app.get('/api/admin/stats', auth, requireAdmin, wrap(async (req, res) => {
    const now = new Date();
    // "Today" in Asia/Dhaka (UTC+6): Dhaka midnight as a UTC instant.
    const dhakaNow = new Date(now.getTime() + 6 * 60 * 60 * 1000);
    const todayStart = new Date(
      Date.UTC(dhakaNow.getUTCFullYear(), dhakaNow.getUTCMonth(), dhakaNow.getUTCDate())
      - 6 * 60 * 60 * 1000
    );
    const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const envName = envAdminUsername();
    const [
      users, bannedUsers, admins, posts, reels, groups,
      messages, groupMessages, activeStories, mediaFiles, mediaBytes,
      newUsersToday, newUsers7d,
      verifiedUsers, pendingPayments, openReports, musicTracks,
    ] = await Promise.all([
      countOf('SELECT COUNT(*) AS c FROM users WHERE COALESCE(is_ai, false) = false'),
      countOf('SELECT COUNT(*) AS c FROM users WHERE banned = true'),
      countOf(
        `SELECT COUNT(*) AS c FROM users
         WHERE is_admin = true OR ($1 <> '' AND lower(username) = $1)`,
        [envName]
      ),
      countOf('SELECT COUNT(*) AS c FROM posts p WHERE p.user_id NOT IN (SELECT id FROM users WHERE COALESCE(is_ai, false) = true)'),
      countOf("SELECT COUNT(*) AS c FROM posts WHERE media_type = 'reel'"),
      countOf('SELECT COUNT(*) AS c FROM groups'),
      countOf('SELECT COUNT(*) AS c FROM messages'),
      countOf('SELECT COUNT(*) AS c FROM group_messages'),
      countOf('SELECT COUNT(*) AS c FROM stories WHERE expires_at > now()'),
      countOf('SELECT COUNT(*) AS c FROM media'),
      countOf(
        `SELECT (SELECT COALESCE(SUM(size_bytes), 0) FROM media)
              + (SELECT COALESCE(SUM(size_bytes), 0) FROM music_tracks) AS c`
      ),
      countOf('SELECT COUNT(*) AS c FROM users WHERE COALESCE(is_ai, false) = false AND created_at >= $1', [todayStart.toISOString()]),
      countOf('SELECT COUNT(*) AS c FROM users WHERE COALESCE(is_ai, false) = false AND created_at >= $1', [weekAgo.toISOString()]),
      countOf(
        `SELECT COUNT(*) AS c FROM users
         WHERE verified_until > now() OR is_admin = true
            OR ($1 <> '' AND lower(username) = $1)`,
        [envName]
      ),
      countOf("SELECT COUNT(*) AS c FROM payment_requests WHERE status = 'pending'"),
      countOf("SELECT COUNT(*) AS c FROM reports WHERE status = 'open'"),
      countOf('SELECT COUNT(*) AS c FROM music_tracks WHERE owner_id IS NULL'),
    ]);
    const [comments, likes, follows, calls, storiesTotal, featuredPosts,
      mediaVideoBytes, mediaImageBytes, musicBytes, avatarBytes,
      payApproved, payRejected, payRevenue, reportsDismissed,
      onlineRows, settings] = await Promise.all([
      countOf('SELECT COUNT(*) AS c FROM comments'),
      countOf('SELECT COUNT(*) AS c FROM likes'),
      countOf('SELECT COUNT(*) AS c FROM follows'),
      countOf('SELECT COUNT(*) AS c FROM calls'),
      countOf('SELECT COUNT(*) AS c FROM stories'),
      countOf('SELECT COUNT(*) AS c FROM posts WHERE featured = true'),
      countOf("SELECT COALESCE(SUM(size_bytes),0) AS c FROM media WHERE kind = 'video'"),
      countOf("SELECT COALESCE(SUM(size_bytes),0) AS c FROM media WHERE kind <> 'video'"),
      countOf('SELECT COALESCE(SUM(size_bytes),0) AS c FROM music_tracks'),
      countOf('SELECT COALESCE(SUM(length(avatar_url)),0) AS c FROM users WHERE avatar_url IS NOT NULL'),
      countOf("SELECT COUNT(*) AS c FROM payment_requests WHERE status = 'approved'"),
      countOf("SELECT COUNT(*) AS c FROM payment_requests WHERE status = 'rejected'"),
      countOf("SELECT COALESCE(SUM(amount),0) AS c FROM payment_requests WHERE status = 'approved'"),
      countOf("SELECT COUNT(*) AS c FROM reports WHERE status = 'dismissed'"),
      query(`SELECT id FROM users WHERE banned = false AND COALESCE(is_ai, false) = false
             AND last_seen_at > now() - interval '5 minutes'`),
      getSettings(),
    ]);
    const onlineIds = new Set(onlineRows.rows.map((r) => Number(r.id)));
    for (const id of onlineSockets.keys()) onlineIds.add(Number(id));
    return res.json({
      stats: {
        users,
        bannedUsers,
        admins,
        posts,
        reels,
        groups,
        messages,
        groupMessages,
        totalMessages: messages + groupMessages,
        activeStories,
        mediaFiles,
        mediaBytes,
        newUsersToday,
        newUsers7d,
        verifiedUsers,
        pendingPayments,
        openReports,
        musicTracks,
        comments, likes, follows, calls, storiesTotal, featuredPosts,
        onlineNow: onlineIds.size,
        storage: {
          totalBytes: mediaBytes, mediaVideoBytes, mediaImageBytes,
          musicBytes, avatarBytes,
        },
        payments: {
          pending: pendingPayments, approved: payApproved,
          rejected: payRejected, approvedRevenueUsd: Math.round(payRevenue * 100) / 100,
        },
        reports: { open: openReports, dismissed: reportsDismissed },
        appVersion: {
          code: settings.latestVersionCode, name: settings.latestVersionName,
          apkUrl: settings.apkUrl, forceUpdate: settings.forceUpdate,
        },
        maintenanceMode: settings.maintenanceMode,
        maintenanceMessage: settings.maintenanceMessage,
        serverUptimeSeconds: Math.floor(process.uptime()),
        dbMode: db.mode,
      },
    });
  }));

  app.get('/api/admin/users', auth, requireAdmin, wrap(async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
    const filter = typeof req.query.filter === 'string' ? req.query.filter.trim() : '';
    if (filter && !['all', 'banned', 'admin', 'verified', 'online'].includes(filter)) {
      return fail(res, 400, 'VALIDATION', "filter must be 'banned', 'admin', 'verified', 'online' or 'all'");
    }
    const { limit, offset } = adminPagination(req);
    const conditions = [];
    const params = [];
    if (q) {
      params.push(likePattern(q));
      conditions.push(`(u.username ILIKE $${params.length} OR u.name ILIKE $${params.length} OR u.email ILIKE $${params.length})`);
    }
    if (filter === 'banned') conditions.push('u.banned = true');
    if (filter === 'admin') {
      params.push(envAdminUsername());
      conditions.push(`(u.is_admin = true OR ($${params.length} <> '' AND lower(u.username) = $${params.length}))`);
    }
    if (filter === 'verified') {
      params.push(envAdminUsername());
      conditions.push(`(u.verified_until > now() OR u.is_admin = true OR ($${params.length} <> '' AND lower(u.username) = $${params.length}))`);
    }
    if (filter === 'online') conditions.push("u.last_seen_at > now() - interval '5 minutes'");
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const total = await countOf(`SELECT COUNT(*) AS c FROM users u ${where}`, params);
    const limitIdx = params.length + 1;
    params.push(limit, offset);
    const { rows } = await query(
      `SELECT u.*,
         COALESCE(pc.c, 0) AS posts_count,
         COALESCE(fer.c, 0) AS real_followers_count,
         (COALESCE(fer.c, 0) + COALESCE(u.demo_followers, 0)) AS followers_count,
         (u.last_seen_at > now() - interval '5 minutes') AS online_now
       FROM users u
       LEFT JOIN (SELECT user_id, COUNT(*) AS c FROM posts GROUP BY user_id) pc ON pc.user_id = u.id
       LEFT JOIN (SELECT following_id, COUNT(*) AS c FROM follows GROUP BY following_id) fer ON fer.following_id = u.id
       ${where}
       ORDER BY u.created_at DESC, u.id DESC
       LIMIT $${limitIdx} OFFSET $${limitIdx + 1}`,
      params
    );
    const badgesByUser = new Map();
    if (rows.length) {
      const ids = rows.map((row) => Number(row.id));
      const badgeRows = await query(
        `SELECT user_id, badge_id, status, source, earned_at, claimed_at
           FROM user_badges
          WHERE user_id = ANY($1::bigint[])
            AND status IN ('claimed', 'claimable')
          ORDER BY user_id, earned_at, badge_id`,
        [ids]
      );
      const rowById = new Map(rows.map((row) => [Number(row.id), row]));
      for (const br of badgeRows.rows) {
        const badge = BADGE_BY_ID[br.badge_id];
        if (!badge) continue;
        const owner = rowById.get(Number(br.user_id));
        const hidden = owner
          ? badgeVisibilityOf(owner).hiddenBadges.includes(badge.id) : false;
        const list = badgesByUser.get(Number(br.user_id)) || [];
        list.push({
          id: badge.id,
          name: badge.name,
          iconUrl: badgeIconUrl(badge),
          status: br.status,
          source: br.source || null,
          staff: Boolean(badge.staff),
          premium: Boolean(badge.premium),
          hidden,
          pinned: Boolean(owner && owner.selected_badge === badge.id),
          earnedAt: br.earned_at || null,
          claimedAt: br.claimed_at || null,
        });
        badgesByUser.set(Number(br.user_id), list);
      }
    }
    return res.json({
      users: rows.map((row) => adminUserShape(
        row, badgesByUser.get(Number(row.id)) || [])),
      total, limit, offset,
    });
  }));

  async function adminTargetUser(req, res) {
    const targetId = parseId(req.params.id);
    if (!targetId) {
      fail(res, 400, 'VALIDATION', 'Invalid user id');
      return null;
    }
    const target = await getUserById(targetId);
    if (!target) {
      fail(res, 404, 'NOT_FOUND', 'User not found');
      return null;
    }
    return target;
  }

  app.post('/api/admin/users/:id/ban', auth, requireAdmin, wrap(async (req, res) => {
    if (typeof req.body.banned !== 'boolean') {
      return fail(res, 400, 'VALIDATION', 'banned must be true or false');
    }
    const target = await adminTargetUser(req, res);
    if (!target) return undefined;
    if (req.body.banned && Number(target.id) === req.userId) {
      return fail(res, 400, 'CANNOT_BAN_SELF', 'You cannot ban yourself');
    }
    if (req.body.banned && adminTargetBlocked(req, res, target)) return undefined;
    // Banning also bumps token_version, so existing tokens die at
    // once; unbanning does not revive them (the user logs in again).
    const { rows } = await query(
      `UPDATE users SET banned = $1,
         token_version = CASE WHEN $1 THEN COALESCE(token_version, 0) + 1 ELSE token_version END
       WHERE id = $2 RETURNING *`,
      [req.body.banned, target.id]
    );
    if (req.body.banned) {
      await deleteCodes(target.id);
      await revokeSessions(target.id);
      disconnectUser(target.id);
    }
    return res.json({ ok: true, user: adminUserShape(rows[0]) });
  }));

  app.post('/api/admin/users/:id/admin', auth, requireAdmin, wrap(async (req, res) => {
    if (typeof req.body.isAdmin !== 'boolean') {
      return fail(res, 400, 'VALIDATION', 'isAdmin must be true or false');
    }
    const target = await adminTargetUser(req, res);
    if (!target) return undefined;
    if (!req.body.isAdmin && adminTargetBlocked(req, res, target, 400)) return undefined;
    if (!req.body.isAdmin && Number(target.id) === req.userId) {
      return fail(res, 400, 'CANNOT_DEMOTE_SELF', 'You cannot remove your own admin access');
    }
    const { rows } = await query(
      'UPDATE users SET is_admin = $1 WHERE id = $2 RETURNING *',
      [req.body.isAdmin, target.id]
    );
    return res.json({ ok: true, user: adminUserShape(rows[0]) });
  }));

  // Demo followers: admin sets a count that is added to the
  // displayed follower total everywhere. No fake people are created
  // and the followers list still shows real followers only. Normal
  // users never see the demo portion separately (publicUser and the
  // public profile page only expose the combined total).
  app.patch('/api/admin/users/:id/demo-followers', auth, requireAdmin, wrap(async (req, res) => {
    const count = req.body ? req.body.count : undefined;
    if (!Number.isInteger(count) || count < 0 || count > 100000000) {
      return fail(res, 400, 'VALIDATION', 'count must be an integer between 0 and 100000000');
    }
    const target = await adminTargetUser(req, res);
    if (!target) return undefined;
    const previousDemoFollowers = Number(target.demo_followers || 0);
    await query('UPDATE users SET demo_followers = $1 WHERE id = $2', [count, target.id]);
    const { rows } = await query(
      `SELECT u.*,
         COALESCE(pc.c, 0) AS posts_count,
         COALESCE(fer.c, 0) AS real_followers_count,
         (COALESCE(fer.c, 0) + COALESCE(u.demo_followers, 0)) AS followers_count
       FROM users u
       LEFT JOIN (SELECT user_id, COUNT(*) AS c FROM posts GROUP BY user_id) pc ON pc.user_id = u.id
       LEFT JOIN (SELECT following_id, COUNT(*) AS c FROM follows GROUP BY following_id) fer ON fer.following_id = u.id
       WHERE u.id = $1`,
      [target.id]
    );
    return res.json({
      ok: true,
      user: adminUserShape(rows[0]),
      demoFollowers: count,
      previousDemoFollowers,
      changedBy: req.userId,
    });
  }));

  app.post('/api/admin/users/:id/reset-password', auth, requireAdmin, wrap(async (req, res) => {
    const target = await adminTargetUser(req, res);
    if (!target) return undefined;
    if (adminTargetBlocked(req, res, target)) return undefined;
    // Readable temporary password, e.g. Rivo-K7QX2M. Returned once in
    // this response, never stored or logged in plain text.
    const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    let suffix = '';
    for (let i = 0; i < 6; i += 1) suffix += alphabet[crypto.randomInt(0, alphabet.length)];
    const tempPassword = `Rivo-${suffix}`;
    const passwordHash = await bcrypt.hash(tempPassword, 12);
    const { rows } = await query(
      `UPDATE users SET password_hash = $1,
         token_version = COALESCE(token_version, 0) + 1
       WHERE id = $2 RETURNING *`,
      [passwordHash, target.id]
    );
    await deleteCodes(target.id);
    await revokeSessions(target.id);
    disconnectUser(target.id);
    return res.json({
      ok: true,
      tempPassword,
      user: { id: Number(rows[0].id), username: rows[0].username },
    });
  }));

  app.delete('/api/admin/users/:id', auth, requireAdmin, wrap(async (req, res) => {
    const target = await adminTargetUser(req, res);
    if (!target) return undefined;
    if (Number(target.id) === req.userId) {
      return fail(res, 400, 'CANNOT_DELETE_SELF', 'You cannot delete yourself');
    }
    if (adminTargetBlocked(req, res, target)) return undefined;
    // FK cascades remove posts (+likes/comments), media, stories,
    // messages, follows, notifications, group memberships/messages,
    // groups this user created, calls, and any password-reset row.
    // Collect S3 keys first so their objects are cleaned up too.
    const mediaKeys = await query(
      'SELECT storage_key FROM media WHERE owner_id = $1 AND storage_key IS NOT NULL',
      [target.id]
    );
    const musicKeys = await query(
      'SELECT storage_key FROM music_tracks WHERE owner_id = $1 AND storage_key IS NOT NULL',
      [target.id]
    );
    await query('DELETE FROM users WHERE id = $1', [target.id]);
    await deleteS3Keys([
      ...mediaKeys.rows.map((r) => r.storage_key),
      ...musicKeys.rows.map((r) => r.storage_key),
    ]);
    disconnectUser(target.id);
    return res.json({ ok: true, deletedUserId: Number(target.id) });
  }));

  app.get('/api/admin/posts', auth, requireAdmin, wrap(async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
    const type = typeof req.query.type === 'string' ? req.query.type.trim() : '';
    if (type && type !== 'all' && type !== 'image' && type !== 'reel') {
      return fail(res, 400, 'VALIDATION', "type must be 'image', 'reel', or 'all'");
    }
    const { limit, offset } = adminPagination(req);
    const conditions = [];
    const params = [];
    if (q) {
      params.push(likePattern(q));
      conditions.push(
        `(p.caption ILIKE $${params.length} OR u.username ILIKE $${params.length} OR u.name ILIKE $${params.length})`
      );
    }
    if (type && type !== 'all') {
      params.push(type);
      conditions.push(`p.media_type = $${params.length}`);
    }
    if (req.query.featured === '1' || req.query.featured === 'true') {
      conditions.push('p.featured = true');
    }
    const privacy = typeof req.query.privacy === 'string' ? req.query.privacy.trim() : '';
    if (privacy) {
      if (!PRIVACY_VALUES.includes(privacy)) {
        return fail(res, 400, 'VALIDATION', `privacy must be one of: ${PRIVACY_VALUES.join(', ')}`);
      }
      params.push(privacy);
      conditions.push(`COALESCE(p.privacy, 'public') = $${params.length}`);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const total = await countOf(
      `SELECT COUNT(*) AS c FROM posts p JOIN users u ON u.id = p.user_id ${where}`,
      params
    );
    const { rows } = await query(
      `SELECT p.*, u.name AS author_name, u.username AS author_username,
         u.avatar_url AS author_avatar_url,
         u.is_admin AS author_is_admin, u.verified_until AS author_verified_until,
         mt.title AS music_title, mt.artist AS music_artist,
         mt.access_token AS music_access_token,
         COALESCE(lc.c, 0) AS likes_count,
         COALESCE(cc.c, 0) AS comments_count
       FROM posts p
       JOIN users u ON u.id = p.user_id
       LEFT JOIN music_tracks mt ON mt.id = p.music_id
       LEFT JOIN (SELECT post_id, COUNT(*) AS c FROM likes GROUP BY post_id) lc ON lc.post_id = p.id
       LEFT JOIN (SELECT post_id, COUNT(*) AS c FROM comments GROUP BY post_id) cc ON cc.post_id = p.id
       ${where}
       ORDER BY p.created_at DESC, p.id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset]
    );
    return res.json({
      posts: rows.map((r) => ({
        id: Number(r.id),
        caption: r.caption || '',
        type: r.media_type,
        mediaType: r.media_type,
        imageUrl: r.image_url || null,
        videoUrl: r.video_url || null,
        mediaId: r.media_id ? Number(r.media_id) : null,
        privacy: r.privacy || 'public',
        music: r.music_id && r.music_title
          ? {
            id: Number(r.music_id), title: r.music_title, artist: r.music_artist || '',
            streamUrl: `/api/music/${Number(r.music_id)}/stream?t=${r.music_access_token}`,
          }
          : null,
        likesCount: Number(r.likes_count || 0),
        commentsCount: Number(r.comments_count || 0),
        viewsCount: Number(r.views_count || 0),
        featured: Boolean(r.featured),
        createdAt: r.created_at,
        author: {
          id: Number(r.user_id),
          name: r.author_name,
          username: r.author_username,
          avatarUrl: r.author_avatar_url || null,
          verified: isVerifiedUser({
            username: r.author_username, is_admin: r.author_is_admin,
            verified_until: r.author_verified_until,
          }),
        },
      })),
      total,
      limit,
      offset,
    });
  }));

  app.delete('/api/admin/posts/:id', auth, requireAdmin, wrap(async (req, res) => {
    const postId = parseId(req.params.id);
    if (!postId) return fail(res, 400, 'VALIDATION', 'Invalid post id');
    const { rows } = await query('SELECT id, media_id FROM posts WHERE id = $1', [postId]);
    if (!rows[0]) return fail(res, 404, 'NOT_FOUND', 'Post not found');
    const mediaId = rows[0].media_id ? Number(rows[0].media_id) : null;
    // Likes/comments/notifications cascade with the post.
    await query('DELETE FROM posts WHERE id = $1', [postId]);
    if (mediaId) {
      // Only delete the uploaded video when no other post uses it.
      const refs = await countOf('SELECT COUNT(*) AS c FROM posts WHERE media_id = $1', [mediaId]);
      if (refs === 0) await deleteStoredRows('media', 'id = $1', [mediaId]);
    }
    return res.json({ ok: true, deletedPostId: postId });
  }));

  app.get('/api/admin/groups', auth, requireAdmin, wrap(async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
    const { limit, offset } = adminPagination(req);
    const where = q ? 'WHERE g.name ILIKE $1' : '';
    const total = await countOf(
      `SELECT COUNT(*) AS c FROM groups g ${where}`,
      q ? [likePattern(q)] : []
    );
    const params = q ? [likePattern(q), limit, offset] : [limit, offset];
    const limitIdx = q ? 2 : 1;
    const { rows } = await query(
      `SELECT g.*, u.name AS creator_name, u.username AS creator_username,
         COALESCE(mc.c, 0) AS member_count,
         COALESCE(gm.c, 0) AS message_count
       FROM groups g
       JOIN users u ON u.id = g.created_by
       LEFT JOIN (SELECT group_id, COUNT(*) AS c FROM group_members GROUP BY group_id) mc ON mc.group_id = g.id
       LEFT JOIN (SELECT group_id, COUNT(*) AS c FROM group_messages GROUP BY group_id) gm ON gm.group_id = g.id
       ${where}
       ORDER BY g.created_at DESC, g.id DESC
       LIMIT $${limitIdx} OFFSET $${limitIdx + 1}`,
      params
    );
    return res.json({
      groups: rows.map((r) => ({
        id: Number(r.id),
        name: r.name,
        createdAt: r.created_at,
        memberCount: Number(r.member_count || 0),
        messageCount: Number(r.message_count || 0),
        creator: {
          id: Number(r.created_by),
          name: r.creator_name,
          username: r.creator_username,
        },
      })),
      total,
      limit,
      offset,
    });
  }));

  app.delete('/api/admin/groups/:id', auth, requireAdmin, wrap(async (req, res) => {
    const groupId = parseId(req.params.id);
    if (!groupId) return fail(res, 400, 'VALIDATION', 'Invalid group id');
    const { rows } = await query('DELETE FROM groups WHERE id = $1 RETURNING id', [groupId]);
    if (!rows[0]) return fail(res, 404, 'NOT_FOUND', 'Group not found');
    return res.json({ ok: true, deletedGroupId: groupId });
  }));

  // ---------- Admin: subscription payments ----------
  app.get('/api/admin/payments', auth, requireAdmin, wrap(async (req, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';
    if (status && !['pending', 'approved', 'rejected'].includes(status)) {
      return fail(res, 400, 'VALIDATION', "status must be 'pending', 'approved' or 'rejected'");
    }
    const { limit, offset } = adminPagination(req);
    const where = status ? 'WHERE pr.status = $1' : '';
    const total = await countOf(
      `SELECT COUNT(*) AS c FROM payment_requests pr ${where}`,
      status ? [status] : []
    );
    const params = status ? [status, limit, offset] : [limit, offset];
    const limitIdx = status ? 2 : 1;
    const { rows } = await query(
      `SELECT pr.*, u.name AS user_name, u.username AS user_username,
         u.email AS user_email, u.avatar_url AS user_avatar_url,
         u.is_admin AS user_is_admin, u.verified_until AS user_verified_until
       FROM payment_requests pr JOIN users u ON u.id = pr.user_id
       ${where}
       ORDER BY (CASE WHEN pr.status = 'pending' THEN 0 ELSE 1 END),
         pr.created_at DESC, pr.id DESC
       LIMIT $${limitIdx} OFFSET $${limitIdx + 1}`,
      params
    );
    return res.json({
      payments: rows.map((r) => ({
        ...publicPayment(r),
        user: {
          id: Number(r.user_id), name: r.user_name, username: r.user_username,
          email: r.user_email, avatarUrl: r.user_avatar_url || null,
          verified: isVerifiedUser({
            username: r.user_username, is_admin: r.user_is_admin,
            verified_until: r.user_verified_until,
          }),
          verifiedUntil: r.user_verified_until
            ? new Date(r.user_verified_until).toISOString() : null,
        },
      })),
      total,
      limit,
      offset,
    });
  }));

  async function adminPendingPayment(req, res) {
    const paymentId = parseId(req.params.id);
    if (!paymentId) {
      fail(res, 400, 'VALIDATION', 'Invalid payment id');
      return null;
    }
    const { rows } = await query('SELECT * FROM payment_requests WHERE id = $1', [paymentId]);
    if (!rows[0]) {
      fail(res, 404, 'NOT_FOUND', 'Payment request not found');
      return null;
    }
    if (rows[0].status !== 'pending') {
      fail(res, 409, 'ALREADY_REVIEWED', 'This payment request was already reviewed');
      return null;
    }
    return rows[0];
  }

  app.post('/api/admin/payments/:id/approve', auth, requireAdmin, wrap(async (req, res) => {
    const paymentId = parseId(req.params.id);
    if (!paymentId) return fail(res, 400, 'VALIDATION', 'Invalid payment id');
    let outcome;
    try {
      outcome = await withTransaction(async (q) => {
        // Atomic status transition: only a still-pending row moves.
        const claimed = await q(
          `UPDATE payment_requests
           SET status = 'approved', reviewed_at = now(), reviewed_by = $1
           WHERE id = $2 AND status = 'pending' RETURNING *`,
          [req.userId, paymentId]
        );
        if (!claimed.rows[0]) return { conflict: true };
        const payment = claimed.rows[0];
        const userRows = await q('SELECT * FROM users WHERE id = $1', [payment.user_id]);
        const user = userRows.rows[0];
        if (!user) return { noUser: true };
        const planMonths = Number(payment.plan_months || 1);
        const planDays = planMonths === 12 ? 365 : planMonths * 30;
        const currentUntil = user.verified_until
          ? new Date(user.verified_until).getTime() : 0;
        const verifiedUntil = new Date(
          Math.max(Date.now(), currentUntil) + planDays * 24 * 60 * 60 * 1000
        ).toISOString();
        await q('UPDATE users SET verified_until = $1 WHERE id = $2', [verifiedUntil, user.id]);
        return { payment, user, planDays, verifiedUntil };
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        return fail(res, 409, 'ALREADY_REVIEWED', 'This payment request was already reviewed');
      }
      throw err;
    }
    if (outcome.conflict) {
      const existing = await query('SELECT id FROM payment_requests WHERE id = $1', [paymentId]);
      if (!existing.rows[0]) return fail(res, 404, 'NOT_FOUND', 'Payment request not found');
      return fail(res, 409, 'ALREADY_REVIEWED', 'This payment request was already reviewed');
    }
    if (outcome.noUser) return fail(res, 404, 'NOT_FOUND', 'User not found');
    const { payment, user, planDays, verifiedUntil } = outcome;
    await notify(user.id, req.userId, 'subscription', null, null, null, {
      allowSelf: true,
      title: 'Blue tick activated',
      body: `Your Rivo blue tick is active for ${planDays} days. Thank you for subscribing.`,
      text: `Blue tick activated\nYour Rivo blue tick is active for ${planDays} days. Thank you for subscribing.`,
    });
    return res.json({
      ok: true,
      payment: publicPayment(payment),
      user: { id: Number(user.id), username: user.username, verified: true, verifiedUntil },
    });
  }));

  app.post('/api/admin/payments/:id/reject', auth, requireAdmin, wrap(async (req, res) => {
    const note = typeof req.body.note === 'string' ? req.body.note.trim() : '';
    if (note.length > 500) return fail(res, 400, 'VALIDATION', 'note must be at most 500 characters');
    const paymentId = parseId(req.params.id);
    if (!paymentId) return fail(res, 400, 'VALIDATION', 'Invalid payment id');
    const outcome = await withTransaction(async (q) => {
      const claimed = await q(
        `UPDATE payment_requests
         SET status = 'rejected', note = $1, reviewed_at = now(), reviewed_by = $2
         WHERE id = $3 AND status = 'pending' RETURNING *`,
        [note || null, req.userId, paymentId]
      );
      return claimed.rows[0] ? { payment: claimed.rows[0] } : { conflict: true };
    });
    if (outcome.conflict) {
      const existing = await query('SELECT id FROM payment_requests WHERE id = $1', [paymentId]);
      if (!existing.rows[0]) return fail(res, 404, 'NOT_FOUND', 'Payment request not found');
      return fail(res, 409, 'ALREADY_REVIEWED', 'This payment request was already reviewed');
    }
    const payment = outcome.payment;
    const body = note
      ? `Your blue-tick payment could not be verified: ${note}`
      : 'Your blue-tick payment could not be verified. Please check the transaction ID and try again.';
    await notify(payment.user_id, req.userId, 'subscription', null, null, null, {
      allowSelf: true,
      title: 'Blue tick payment not verified',
      body,
      text: `Blue tick payment not verified\n${body}`,
    });
    return res.json({ ok: true, payment: publicPayment(payment) });
  }));

  // ---------- Admin: reports ----------
  app.get('/api/admin/reports', auth, requireAdmin, wrap(async (req, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';
    if (status && !['open', 'dismissed'].includes(status)) {
      return fail(res, 400, 'VALIDATION', "status must be 'open' or 'dismissed'");
    }
    const { limit, offset } = adminPagination(req);
    const where = status ? 'WHERE r.status = $1' : '';
    const total = await countOf(`SELECT COUNT(*) AS c FROM reports r ${where}`, status ? [status] : []);
    const params = status ? [status, limit, offset] : [limit, offset];
    const limitIdx = status ? 2 : 1;
    const { rows } = await query(
      `SELECT r.*, u.name AS reporter_name, u.username AS reporter_username,
         u.avatar_url AS reporter_avatar_url,
         u.is_admin AS reporter_is_admin, u.verified_until AS reporter_verified_until
       FROM reports r JOIN users u ON u.id = r.reporter_id
       ${where}
       ORDER BY (CASE WHEN r.status = 'open' THEN 0 ELSE 1 END),
         r.created_at DESC, r.id DESC
       LIMIT $${limitIdx} OFFSET $${limitIdx + 1}`,
      params
    );
    const reports = [];
    for (const r of rows) {
      let target = null;
      if (r.target_type === 'user') {
        const targetUser = await getUserById(r.target_id);
        if (targetUser) {
          target = {
            type: 'user', id: Number(targetUser.id), name: targetUser.name,
            username: targetUser.username, avatarUrl: targetUser.avatar_url || null,
            verified: isVerifiedUser(targetUser), banned: Boolean(targetUser.banned),
            isAdmin: isAdminUser(targetUser), isEnvAdmin: isEnvAdmin(targetUser),
          };
        }
      } else {
        const post = await query(
          `SELECT p.id, p.caption, p.media_type, p.privacy, p.image_url, p.user_id,
             u.username AS author_username, u.name AS author_name,
             u.is_admin AS author_is_admin
           FROM posts p JOIN users u ON u.id = p.user_id WHERE p.id = $1`,
          [r.target_id]
        );
        if (post.rows[0]) {
          target = {
            type: 'post', id: Number(post.rows[0].id), caption: post.rows[0].caption || '',
            mediaType: post.rows[0].media_type, privacy: post.rows[0].privacy || 'public',
            imageUrl: post.rows[0].image_url || null,
            author: {
              id: Number(post.rows[0].user_id), name: post.rows[0].author_name,
              username: post.rows[0].author_username,
              isAdmin: isAdminUser({
                username: post.rows[0].author_username,
                is_admin: post.rows[0].author_is_admin,
              }),
              isEnvAdmin: isEnvAdmin({ username: post.rows[0].author_username }),
            },
          };
        }
      }
      reports.push({
        id: Number(r.id),
        targetType: r.target_type,
        targetId: Number(r.target_id),
        reason: r.reason,
        note: r.note || null,
        status: r.status,
        createdAt: r.created_at,
        reviewedAt: r.reviewed_at || null,
        reviewedBy: r.reviewed_by ? Number(r.reviewed_by) : null,
        reporter: {
          id: Number(r.reporter_id), name: r.reporter_name, username: r.reporter_username,
          avatarUrl: r.reporter_avatar_url || null,
          verified: isVerifiedUser({
            username: r.reporter_username, is_admin: r.reporter_is_admin,
            verified_until: r.reporter_verified_until,
          }),
        },
        target,
      });
    }
    return res.json({ reports, total, limit, offset });
  }));

  app.post('/api/admin/reports/:id/dismiss', auth, requireAdmin, wrap(async (req, res) => {
    const reportId = parseId(req.params.id);
    if (!reportId) return fail(res, 400, 'VALIDATION', 'Invalid report id');
    const { rows } = await query(
      `UPDATE reports SET status = 'dismissed', reviewed_at = now(), reviewed_by = $1
       WHERE id = $2 RETURNING *`,
      [req.userId, reportId]
    );
    if (!rows[0]) return fail(res, 404, 'NOT_FOUND', 'Report not found');
    return res.json({
      ok: true,
      report: {
        id: Number(rows[0].id), targetType: rows[0].target_type,
        targetId: Number(rows[0].target_id), reason: rows[0].reason,
        status: rows[0].status,
      },
    });
  }));

  // ---------- Admin: music library ----------
  app.get('/api/admin/music', auth, requireAdmin, wrap(async (req, res) => {
    const { limit, offset } = adminPagination(req, 200, 200);
    const total = await countOf(
      'SELECT COUNT(*) AS c FROM music_tracks WHERE owner_id IS NULL'
    );
    const { rows } = await query(
      `SELECT id, owner_id, title, artist, mime_type, size_bytes, access_token, licence, created_at
       FROM music_tracks WHERE owner_id IS NULL
       ORDER BY title ASC, id ASC LIMIT $1 OFFSET $2`,
      [limit, offset]
    );
    return res.json({
      total,
      limit,
      offset,
      tracks: rows.map((r) => ({
        ...publicTrack(r, req.userId),
        mimeType: r.mime_type,
        sizeBytes: Number(r.size_bytes),
        licence: r.licence || null,
        createdAt: r.created_at,
      })),
    });
  }));

  app.post('/api/admin/music', auth, requireAdmin, wrap(async (req, res) => {
    const licence = typeof req.body.licence === 'string' ? req.body.licence.trim() : '';
    if (licence.length < 1 || licence.length > 500) {
      return fail(res, 400, 'VALIDATION', 'licence is required (where this track may legally be used)');
    }
    const parsed = parseMusicUpload(req.body);
    if (parsed.error) return fail(res, parsed.status, parsed.code, parsed.error);
    const row = await insertMusicTrack({ ownerId: null, ...parsed, licence });
    return res.status(201).json({
      track: {
        ...publicTrack(row, req.userId),
        mimeType: row.mime_type, sizeBytes: Number(row.size_bytes), licence: row.licence,
      },
    });
  }));

  app.delete('/api/admin/music/:id', auth, requireAdmin, wrap(async (req, res) => {
    const trackId = parseId(req.params.id);
    if (!trackId) return fail(res, 400, 'VALIDATION', 'Invalid track id');
    const deleted = await deleteStoredRows(
      'music_tracks', 'id = $1 AND owner_id IS NULL', [trackId]
    );
    if (!deleted) return fail(res, 404, 'NOT_FOUND', 'Track not found');
    return res.json({ ok: true, deletedTrackId: trackId });
  }));

  // ---------- Admin: ads ----------
  app.get('/api/admin/ads', auth, requireAdmin, wrap(async (req, res) => {
    const { limit, offset } = adminPagination(req, 200, 200);
    const total = await countOf('SELECT COUNT(*) AS c FROM ads');
    const { rows } = await query(
      'SELECT * FROM ads ORDER BY created_at DESC, id DESC LIMIT $1 OFFSET $2',
      [limit, offset]
    );
    return res.json({
      ok: true, total, limit, offset,
      ads: rows.map((row) => publicAd(row, { admin: true })),
    });
  }));

  app.post('/api/admin/ads', auth, requireAdmin, wrap(async (req, res) => {
    const parsed = parseAdInput(req.body);
    if (parsed.error) return fail(res, 400, 'VALIDATION', parsed.error);
    const v = parsed.values;
    const imageError = await validateAdImageRef(v.imageUrl);
    if (imageError) return fail(res, 400, 'VALIDATION', imageError);
    const { rows } = await query(
      `INSERT INTO ads
         (title, body, image_url, link_url, cta_text, active,
          starts_at, ends_at, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING *`,
      [v.title, v.body, v.imageUrl, v.linkUrl, v.ctaText, v.active,
        v.startsAt, v.endsAt, req.userId]
    );
    return res.status(201).json({ ok: true, ad: publicAd(rows[0], { admin: true }) });
  }));

  app.patch('/api/admin/ads/:id', auth, requireAdmin, wrap(async (req, res) => {
    const adId = parseId(req.params.id);
    if (!adId) return fail(res, 400, 'VALIDATION', 'Invalid ad id');
    const existing = await query('SELECT * FROM ads WHERE id = $1', [adId]);
    if (!existing.rows[0]) return fail(res, 404, 'NOT_FOUND', 'Ad not found');
    const parsed = parseAdInput(req.body, existing.rows[0]);
    if (parsed.error) return fail(res, 400, 'VALIDATION', parsed.error);
    const v = parsed.values;
    const imageError = await validateAdImageRef(v.imageUrl);
    if (imageError) return fail(res, 400, 'VALIDATION', imageError);
    const { rows } = await query(
      `UPDATE ads SET title = $1, body = $2, image_url = $3,
         link_url = $4, cta_text = $5, active = $6,
         starts_at = $7, ends_at = $8, updated_at = now()
       WHERE id = $9 RETURNING *`,
      [v.title, v.body, v.imageUrl, v.linkUrl, v.ctaText, v.active,
        v.startsAt, v.endsAt, adId]
    );
    return res.json({ ok: true, ad: publicAd(rows[0], { admin: true }) });
  }));

  app.delete('/api/admin/ads/:id', auth, requireAdmin, wrap(async (req, res) => {
    const adId = parseId(req.params.id);
    if (!adId) return fail(res, 400, 'VALIDATION', 'Invalid ad id');
    const { rows } = await query('DELETE FROM ads WHERE id = $1 RETURNING id', [adId]);
    if (!rows[0]) return fail(res, 404, 'NOT_FOUND', 'Ad not found');
    return res.json({ ok: true, deletedAdId: adId });
  }));

  // ---------- Admin: profile sticker maker ----------
  // Owner/admin creates the stickers users can put on their profile
  // pic: uploaded transparent image (png/webp/gif) or a drawn style
  // (frame/hanging/top/sides/sparkle) with three colors, position,
  // size and animation. Active stickers appear in Edit profile >
  // Premium profile stickers immediately (catalog cache refresh).
  app.get('/api/admin/profile-stickers', auth, requireAdmin, wrap(async (req, res) => {
    await refreshProfileStickers();
    return res.json({ ok: true,
      stickers: allProfileStickers({ activeOnly: false }),
      customStickers: customProfileStickers,
      builtinStickers: builtinProfileStickers() });
  }));

  app.post('/api/admin/profile-stickers', auth, requireAdmin, wrap(async (req, res) => {
    const parsed = parseProfileStickerInput(req.body);
    if (parsed.error) return fail(res, 400, 'VALIDATION', parsed.error);
    const v = parsed.values;
    const imageError = await validateAdImageRef(v.imageUrl);
    if (imageError) return fail(res, 400, 'VALIDATION', imageError);
    const slug = v.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '').slice(0, 36) || 'sticker';
    const id = `custom-${slug}-${crypto.randomBytes(4).toString('hex')}`;
    const { rows } = await query(
      `INSERT INTO profile_stickers
         (id, name, kind, colors, image_url, position, size, animation,
          premium_only, active, sort_order, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING *`,
      [id, v.name, v.kind, JSON.stringify(v.colors), v.imageUrl,
        v.position, v.size, v.animation, v.premiumOnly, v.active,
        v.sortOrder, req.userId]);
    await refreshProfileStickers();
    return res.status(201).json({ ok: true, sticker: profileStickerShape(rows[0]) });
  }));

  app.patch('/api/admin/profile-stickers/:id', auth, requireAdmin, wrap(async (req, res) => {
    const id = String(req.params.id || '');
    if (AVATAR_DECORATION_BY_ID[id]) {
      return fail(res, 400, 'VALIDATION', 'Built-in stickers cannot be edited');
    }
    const existing = await query('SELECT * FROM profile_stickers WHERE id = $1', [id]);
    if (!existing.rows[0]) return fail(res, 404, 'NOT_FOUND', 'Profile sticker not found');
    const parsed = parseProfileStickerInput(req.body, existing.rows[0]);
    if (parsed.error) return fail(res, 400, 'VALIDATION', parsed.error);
    const v = parsed.values;
    const imageError = await validateAdImageRef(v.imageUrl);
    if (imageError) return fail(res, 400, 'VALIDATION', imageError);
    const { rows } = await query(
      `UPDATE profile_stickers SET name = $1, kind = $2, colors = $3,
         image_url = $4, position = $5, size = $6, animation = $7,
         premium_only = $8, active = $9, sort_order = $10,
         updated_at = now()
       WHERE id = $11 RETURNING *`,
      [v.name, v.kind, JSON.stringify(v.colors), v.imageUrl, v.position,
        v.size, v.animation, v.premiumOnly, v.active, v.sortOrder, id]);
    await refreshProfileStickers();
    return res.json({ ok: true, sticker: profileStickerShape(rows[0]) });
  }));

  app.delete('/api/admin/profile-stickers/:id', auth, requireAdmin, wrap(async (req, res) => {
    const id = String(req.params.id || '');
    if (AVATAR_DECORATION_BY_ID[id]) {
      return fail(res, 400, 'VALIDATION', 'Built-in stickers cannot be deleted');
    }
    const { rows } = await query(
      'DELETE FROM profile_stickers WHERE id = $1 RETURNING id', [id]);
    if (!rows[0]) return fail(res, 404, 'NOT_FOUND', 'Profile sticker not found');
    // Users wearing it fall back to no sticker (cache no longer has it);
    // clear the stored id too so it cannot reappear.
    await query('UPDATE users SET avatar_decoration = NULL WHERE avatar_decoration = $1', [id]);
    await refreshProfileStickers();
    return res.json({ ok: true, deletedStickerId: id });
  }));

  // ---------- Admin: analytics / online / extra actions ----------
  app.get('/api/admin/analytics', auth, requireAdmin, wrap(async (req, res) => {
    const days = Math.min(90, Math.max(1, parseInt(req.query.days, 10) || 14));
    // Dhaka (UTC+6) calendar days, oldest first, zero-filled.
    const dhakaKey = (d) => new Date(new Date(d).getTime() + 6 * 3600e3)
      .toISOString().slice(0, 10);
    const keys = [];
    for (let i = days - 1; i >= 0; i -= 1) {
      keys.push(dhakaKey(Date.now() - i * 86400e3));
    }
    const since = new Date(Date.now() - days * 86400e3).toISOString();
    async function series(sql, params = [since]) {
      const { rows } = await query(sql, params);
      const map = Object.fromEntries(keys.map((k) => [k, 0]));
      for (const r of rows) {
        const k = dhakaKey(r.created_at);
        if (k in map) map[k] += 1;
      }
      return keys.map((k) => map[k]);
    }
    const [users, posts, reels, messages, groupMessages, comments,
      reports, payments, likes] = await Promise.all([
      series('SELECT created_at FROM users WHERE created_at >= $1'),
      series('SELECT created_at FROM posts WHERE created_at >= $1'),
      series("SELECT created_at FROM posts WHERE created_at >= $1 AND media_type = 'reel'"),
      series('SELECT created_at FROM messages WHERE created_at >= $1'),
      series('SELECT created_at FROM group_messages WHERE created_at >= $1'),
      series('SELECT created_at FROM comments WHERE created_at >= $1'),
      series('SELECT created_at FROM reports WHERE created_at >= $1'),
      series('SELECT created_at FROM payment_requests WHERE created_at >= $1'),
      series('SELECT created_at FROM likes WHERE created_at >= $1'),
    ]);
    return res.json({
      days, dates: keys,
      series: {
        users, posts, reels, comments, reports, payments, likes,
        messages: messages.map((v, i) => v + groupMessages[i]),
      },
    });
  }));

  app.get('/api/admin/online', auth, requireAdmin, wrap(async (req, res) => {
    const { rows } = await query(
      `SELECT u.*, (u.last_seen_at > now() - interval '5 minutes') AS online_now
       FROM users u
       WHERE u.banned = false AND u.last_seen_at > now() - interval '5 minutes'
       ORDER BY u.last_seen_at DESC LIMIT 200`
    );
    const byId = new Map(rows.map((r) => [Number(r.id), r]));
    const missing = [...onlineSockets.keys()].map(Number).filter((id) => !byId.has(id));
    if (missing.length) {
      const extra = await query(
        `SELECT u.*, true AS online_now FROM users u
         WHERE u.id IN (${missing.map((_, i) => `$${i + 1}`).join(',')}) AND u.banned = false`,
        missing
      );
      for (const r of extra.rows) byId.set(Number(r.id), r);
    }
    const users = [...byId.values()].map(adminUserShape);
    return res.json({ onlineNow: users.length, users });
  }));

  // Blue tick grant/revoke: days > 0 stacks on any remaining time,
  // days = 0 revokes the subscription (admins stay verified anyway).
  app.post('/api/admin/users/:id/verified', auth, requireAdmin, wrap(async (req, res) => {
    const days = req.body ? req.body.days : undefined;
    if (!Number.isInteger(days) || days < 0 || days > 3650) {
      return fail(res, 400, 'VALIDATION', 'days must be an integer between 0 and 3650 (0 = revoke)');
    }
    const target = await adminTargetUser(req, res);
    if (!target) return undefined;
    let verifiedUntil = null;
    if (days > 0) {
      const current = target.verified_until ? new Date(target.verified_until).getTime() : 0;
      verifiedUntil = new Date(
        Math.max(Date.now(), current) + days * 86400e3
      ).toISOString();
    }
    const { rows } = await query(
      'UPDATE users SET verified_until = $1 WHERE id = $2 RETURNING *',
      [verifiedUntil, target.id]
    );
    if (days > 0) {
      await notify(target.id, req.userId, 'subscription', null, null, null, {
        allowSelf: true,
        title: 'Blue tick activated',
        body: `Your Rivo blue tick is active for ${days} days.`,
        text: `Blue tick activated\nYour Rivo blue tick is active for ${days} days.`,
      });
    }
    return res.json({ ok: true, user: adminUserShape(rows[0]), verifiedUntil });
  }));

  // Admin grant/revoke Premium (same blue-tick plan clock): days > 0
  // stacks, days = 0 revokes (name sticker hides automatically).
  app.post('/api/admin/users/:id/premium', auth, requireAdmin, wrap(async (req, res) => {
    const days = req.body ? req.body.days : undefined;
    if (!Number.isInteger(days) || days < 0 || days > 3650) {
      return fail(res, 400, 'VALIDATION', 'days must be an integer between 0 and 3650 (0 = revoke)');
    }
    const target = await adminTargetUser(req, res);
    if (!target) return undefined;
    let premiumUntil = null;
    if (days > 0) {
      const current = target.verified_until ? new Date(target.verified_until).getTime() : 0;
      premiumUntil = new Date(Math.max(Date.now(), current) + days * 86400e3).toISOString();
    }
    const { rows } = await query(
      'UPDATE users SET verified_until = $1 WHERE id = $2 RETURNING *',
      [premiumUntil, target.id]);
    if (days > 0) {
      await notify(target.id, req.userId, 'subscription', null, null, null, {
        allowSelf: true,
        title: 'Premium activated',
        body: `Your Rivo Premium (blue tick + name sticker) is active for ${days} days.`,
        text: `Premium activated\nYour Rivo Premium (blue tick + name sticker) is active for ${days} days.`,
      });
    }
    return res.json({ ok: true, user: adminUserShape(rows[0]), premiumUntil });
  }));

  // Force logout everywhere: tokens + sessions revoked, sockets cut.
  app.post('/api/admin/users/:id/force-logout', auth, requireAdmin, wrap(async (req, res) => {
    const target = await adminTargetUser(req, res);
    if (!target) return undefined;
    if (Number(target.id) === req.userId) {
      return fail(res, 400, 'CANNOT_LOGOUT_SELF', 'You cannot force-logout yourself');
    }
    if (adminTargetBlocked(req, res, target)) return undefined;
    await bumpTokenVersion(target.id);
    const revoked = await revokeSessions(target.id);
    disconnectUser(target.id);
    return res.json({
      ok: true, user: { id: Number(target.id), username: target.username },
      sessionsRevoked: revoked,
    });
  }));

  // Featured/pinned post: shown first in followers' feeds.
  app.post('/api/admin/posts/:id/feature', auth, requireAdmin, wrap(async (req, res) => {
    if (typeof (req.body || {}).featured !== 'boolean') {
      return fail(res, 400, 'VALIDATION', 'featured must be true or false');
    }
    const postId = parseId(req.params.id);
    if (!postId) return fail(res, 400, 'VALIDATION', 'Invalid post id');
    const { rows } = await query(
      'UPDATE posts SET featured = $1 WHERE id = $2 RETURNING id, featured',
      [req.body.featured, postId]
    );
    if (!rows[0]) return fail(res, 404, 'NOT_FOUND', 'Post not found');
    return res.json({ ok: true, postId, featured: Boolean(rows[0].featured) });
  }));

  app.get('/api/admin/comments', auth, requireAdmin, wrap(async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
    const { limit, offset } = adminPagination(req);
    const where = q
      ? 'WHERE (c.text ILIKE $1 OR u.username ILIKE $1 OR u.name ILIKE $1)'
      : '';
    const total = await countOf(
      `SELECT COUNT(*) AS c FROM comments c JOIN users u ON u.id = c.user_id ${where}`,
      q ? [likePattern(q)] : []
    );
    const params = q ? [likePattern(q), limit, offset] : [limit, offset];
    const li = q ? 2 : 1;
    const { rows } = await query(
      `SELECT c.*, u.name AS author_name, u.username AS author_username,
         u.avatar_url AS author_avatar_url, p.caption AS post_caption,
         p.media_type AS post_type
       FROM comments c
       JOIN users u ON u.id = c.user_id
       JOIN posts p ON p.id = c.post_id
       ${where}
       ORDER BY c.created_at DESC, c.id DESC
       LIMIT $${li} OFFSET $${li + 1}`,
      params
    );
    return res.json({
      total, limit, offset,
      comments: rows.map((r) => ({
        id: Number(r.id), text: r.text, createdAt: r.created_at,
        postId: Number(r.post_id),
        postCaption: r.post_caption || '', postType: r.post_type,
        author: {
          id: Number(r.user_id), name: r.author_name,
          username: r.author_username, avatarUrl: r.author_avatar_url || null,
        },
      })),
    });
  }));

  app.delete('/api/admin/comments/:id', auth, requireAdmin, wrap(async (req, res) => {
    const commentId = parseId(req.params.id);
    if (!commentId) return fail(res, 400, 'VALIDATION', 'Invalid comment id');
    const { rows } = await query(
      'DELETE FROM comments WHERE id = $1 RETURNING id', [commentId]
    );
    if (!rows[0]) return fail(res, 404, 'NOT_FOUND', 'Comment not found');
    return res.json({ ok: true, deletedCommentId: commentId });
  }));

  // Devices: every phone/browser seen, block the device itself.
  app.get('/api/admin/devices', auth, requireAdmin, wrap(async (req, res) => {
    const { limit, offset } = adminPagination(req, 30, 100);
    const q = String(req.query.q || '').trim().toLowerCase();
    const where = q ? `WHERE user_devices.device_hash IN
        (SELECT ud2.device_hash FROM user_devices ud2
         JOIN users u2 ON u2.id = ud2.user_id
         WHERE lower(u2.username) LIKE $3 OR lower(u2.name) LIKE $3)` : '';
    const params = q ? [limit, offset, '%' + q + '%'] : [limit, offset];
    const { rows } = await query(
      `SELECT user_devices.device_hash AS device_hash,
              MAX(user_devices.model) AS model, MAX(user_devices.platform) AS platform,
              MAX(user_devices.last_ip) AS last_ip,
              MIN(user_devices.first_seen_at) AS first_seen_at,
              MAX(user_devices.last_seen_at) AS last_seen_at,
              MAX(b.reason) AS block_reason,
              MAX(CASE WHEN b.device_hash IS NULL THEN 0 ELSE 1 END) AS blocked
       FROM user_devices
       LEFT JOIN blocked_devices b ON b.device_hash = user_devices.device_hash
       ${where}
       GROUP BY user_devices.device_hash
       ORDER BY MAX(user_devices.last_seen_at) DESC LIMIT $1 OFFSET $2`, params);
    const devices = [];
    for (const r of rows) {
      const { rows: us } = await query(
        `SELECT u.id, u.username, u.name, u.is_admin, ud.last_seen_at
         FROM user_devices ud JOIN users u ON u.id = ud.user_id
         WHERE ud.device_hash = $1 ORDER BY ud.last_seen_at DESC`, [r.device_hash]);
      devices.push({
        deviceHash: r.device_hash, model: r.model, platform: r.platform,
        lastIp: r.last_ip, firstSeenAt: r.first_seen_at, lastSeenAt: r.last_seen_at,
        blocked: Boolean(r.blocked), blockReason: r.block_reason || '',
        users: us.map((u) => ({ id: Number(u.id), username: u.username, name: u.name,
          isAdmin: isAdminUser(u) || Boolean(u.is_admin), lastSeenAt: u.last_seen_at })),
      });
    }
    const { rows: c } = await query(
      `SELECT COUNT(DISTINCT device_hash) AS c FROM user_devices ${q ? where.split('$3').join('$1') : ''}`,
      q ? ['%' + q + '%'] : []);
    return res.json({ devices, total: Number(c[0].c || 0) });
  }));
  app.post('/api/admin/devices/:hash/block', auth, requireAdmin, wrap(async (req, res) => {
    const hash = String(req.params.hash || '').toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(hash)) return fail(res, 400, 'VALIDATION', 'Invalid device');
    const reason = String((req.body || {}).reason || '').slice(0, 200);
    await query(
      `INSERT INTO blocked_devices (device_hash, reason, blocked_by) VALUES ($1, $2, $3)
       ON CONFLICT (device_hash) DO UPDATE SET reason = EXCLUDED.reason,
         blocked_by = EXCLUDED.blocked_by, created_at = now()`,
      [hash, reason, req.userId]);
    blockedDeviceCache.set(hash, { blocked: true, at: Date.now() });
    return res.json({ ok: true, blocked: true });
  }));
  app.post('/api/admin/devices/:hash/unblock', auth, requireAdmin, wrap(async (req, res) => {
    const hash = String(req.params.hash || '').toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(hash)) return fail(res, 400, 'VALIDATION', 'Invalid device');
    await query('DELETE FROM blocked_devices WHERE device_hash = $1', [hash]);
    blockedDeviceCache.set(hash, { blocked: false, at: Date.now() });
    return res.json({ ok: true, blocked: false });
  }));

  app.get('/api/admin/audit-log', auth, requireAdmin, wrap(async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
    const { limit, offset } = adminPagination(req, 50, 200);
    const where = q
      ? 'WHERE (action ILIKE $1 OR actor_username ILIKE $1 OR detail ILIKE $1)'
      : '';
    const total = await countOf(
      `SELECT COUNT(*) AS c FROM admin_audit_log ${where}`,
      q ? [likePattern(q)] : []
    );
    const params = q ? [likePattern(q), limit, offset] : [limit, offset];
    const li = q ? 2 : 1;
    const { rows } = await query(
      `SELECT * FROM admin_audit_log ${where}
       ORDER BY created_at DESC, id DESC LIMIT $${li} OFFSET $${li + 1}`,
      params
    );
    return res.json({
      total, limit, offset,
      entries: rows.map((r) => ({
        id: Number(r.id),
        actorId: r.actor_id ? Number(r.actor_id) : null,
        actorUsername: r.actor_username || '',
        action: r.action, targetType: r.target_type || null,
        targetId: r.target_id ? Number(r.target_id) : null,
        detail: r.detail || null, createdAt: r.created_at,
      })),
    });
  }));

  // CSV export (users/posts/payments/reports/comments), max 5000 rows.
  app.get('/api/admin/export/:kind', auth, requireAdmin, wrap(async (req, res) => {
    const kind = String(req.params.kind || '').replace(/\.csv$/, '');
    const specs = {
      users: {
        sql: `SELECT id, name, username, email, is_admin, banned,
                verified_until, demo_followers, created_at, last_seen_at
              FROM users ORDER BY id ASC LIMIT 5000`,
        cols: ['id', 'name', 'username', 'email', 'is_admin', 'banned',
          'verified_until', 'demo_followers', 'created_at', 'last_seen_at'],
      },
      posts: {
        sql: `SELECT p.id, p.user_id, u.username AS author, p.media_type,
                p.privacy, p.featured, p.caption, p.views_count, p.created_at
              FROM posts p JOIN users u ON u.id = p.user_id
              ORDER BY p.id ASC LIMIT 5000`,
        cols: ['id', 'user_id', 'author', 'media_type', 'privacy',
          'featured', 'caption', 'views_count', 'created_at'],
      },
      payments: {
        sql: `SELECT pr.id, pr.user_id, u.username, pr.method, pr.trxid,
                pr.amount, pr.plan_months, pr.status, pr.created_at, pr.reviewed_at
              FROM payment_requests pr JOIN users u ON u.id = pr.user_id
              ORDER BY pr.id ASC LIMIT 5000`,
        cols: ['id', 'user_id', 'username', 'method', 'trxid', 'amount',
          'plan_months', 'status', 'created_at', 'reviewed_at'],
      },
      reports: {
        sql: `SELECT r.id, r.reporter_id, u.username AS reporter,
                r.target_type, r.target_id, r.reason, r.note, r.status,
                r.created_at, r.reviewed_at
              FROM reports r JOIN users u ON u.id = r.reporter_id
              ORDER BY r.id ASC LIMIT 5000`,
        cols: ['id', 'reporter_id', 'reporter', 'target_type', 'target_id',
          'reason', 'note', 'status', 'created_at', 'reviewed_at'],
      },
      comments: {
        sql: `SELECT c.id, c.post_id, c.user_id, u.username AS author,
                c.text, c.created_at
              FROM comments c JOIN users u ON u.id = c.user_id
              ORDER BY c.id ASC LIMIT 5000`,
        cols: ['id', 'post_id', 'user_id', 'author', 'text', 'created_at'],
      },
    };
    const spec = specs[kind];
    if (!spec) return fail(res, 404, 'NOT_FOUND', 'Export kind must be users, posts, payments, reports or comments');
    const { rows } = await query(spec.sql);
    const cell = (v) => {
      let t = v === null || v === undefined ? '' : String(v);
      if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`; // spreadsheet formula guard
      return `"${t.replace(/"/g, '""')}"`;
    };
    const csv = [spec.cols.join(',')]
      .concat(rows.map((r) => spec.cols.map((c) => cell(r[c])).join(',')))
      .join('\r\n');
    await logAdminExport(req, kind);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="rivo-${kind}.csv"`);
    return res.send(`\uFEFF${csv}`);
  }));

  // ---------- Admin: settings ----------
  app.get('/api/admin/settings', auth, requireAdmin, wrap(async (req, res) => {
    const settings = await getSettings();
    return res.json({ settings, ...settings });
  }));

  app.patch('/api/admin/settings', auth, requireAdmin, wrap(async (req, res) => {
    const updates = {};
    const body = req.body || {};
    for (const key of ['subscriptionPrice', 'subscriptionPrice2Months',
      'subscriptionPrice12Months']) {
      if (body[key] !== undefined) {
        const price = Number(body[key]);
        if (!Number.isFinite(price) || price <= 0 || price > 100000) {
          return fail(res, 400, 'VALIDATION', `${key} must be a number greater than 0 and at most 100000`);
        }
        updates[key] = Math.round(price * 100) / 100;
        updates.subscriptionPriceCurrency = 'USD';
      }
    }
    for (const key of ['binancePayId', 'usdtAddress', 'usdtNetwork']) {
      if (body[key] !== undefined) {
        const value = typeof body[key] === 'string' ? body[key].trim() : null;
        const max = key === 'usdtNetwork' ? 30 : 128;
        if (value === null || value.length > max
          || (value !== '' && /\s/.test(value))) {
          return fail(res, 400, 'VALIDATION',
            `${key} must be at most ${max} characters with no spaces`);
        }
        updates[key] = value;
      }
    }
    if (body.latestVersionCode !== undefined) {
      const code = Number(body.latestVersionCode);
      if (!Number.isInteger(code) || code < 1 || code > 1000000) {
        return fail(res, 400, 'VALIDATION', 'latestVersionCode must be a positive integer');
      }
      updates.latestVersionCode = code;
    }
    if (body.latestVersionName !== undefined) {
      const value = typeof body.latestVersionName === 'string' ? body.latestVersionName.trim() : null;
      if (!value || value.length > 30) {
        return fail(res, 400, 'VALIDATION', 'latestVersionName must be 1-30 characters');
      }
      updates.latestVersionName = value;
    }
    if (body.apkUrl !== undefined) {
      const value = typeof body.apkUrl === 'string' ? body.apkUrl.trim() : null;
      if (value === null || (value !== '' && !isValidHttpsUrl(value))) {
        return fail(res, 400, 'VALIDATION', 'apkUrl must be empty or an https URL');
      }
      updates.apkUrl = value;
    }
    if (body.releaseNotes !== undefined) {
      const value = typeof body.releaseNotes === 'string' ? body.releaseNotes.trim() : null;
      if (value === null || value.length > 2000) {
        return fail(res, 400, 'VALIDATION', 'releaseNotes must be at most 2000 characters');
      }
      updates.releaseNotes = value;
    }
    if (body.forceUpdate !== undefined) {
      if (typeof body.forceUpdate !== 'boolean') {
        return fail(res, 400, 'VALIDATION', 'forceUpdate must be true or false');
      }
      updates.forceUpdate = body.forceUpdate;
    }
    if (body.maintenanceMode !== undefined) {
      if (typeof body.maintenanceMode !== 'boolean') {
        return fail(res, 400, 'VALIDATION', 'maintenanceMode must be true or false');
      }
      updates.maintenanceMode = body.maintenanceMode;
    }
    if (body.maintenanceMessage !== undefined) {
      const value = typeof body.maintenanceMessage === 'string'
        ? body.maintenanceMessage.trim() : null;
      if (!value || value.length > 300) {
        return fail(res, 400, 'VALIDATION', 'maintenanceMessage must be 1-300 characters');
      }
      updates.maintenanceMessage = value;
    }
    const settings = await saveSettings(updates);
    maintenanceCache = { at: 0, on: false, message: '' };
    return res.json({ settings, ...settings });
  }));

  // Admin: send a real DM from a labelled AI member (e.g. oxy.ai)
  // to one user, for live tests/support. Uses sendMessage so the
  // message row, notification, FCM and background wake all fire.
  app.post('/api/admin/ai-message', auth, requireAdmin, wrap(async (req, res) => {
    const username = typeof req.body.username === 'string' ? req.body.username.trim().replace(/^@/, '') : '';
    const aiKey = typeof req.body.aiKey === 'string' && req.body.aiKey ? req.body.aiKey : 'oxy';
    const text = typeof req.body.text === 'string' ? req.body.text.trim() : '';
    if (!username || text.length < 1 || text.length > 2000) {
      return fail(res, 400, 'VALIDATION', 'username and text (1-2000) required');
    }
    const ai = (await query('SELECT * FROM users WHERE ai_key = $1', [aiKey])).rows[0];
    if (!ai) return fail(res, 404, 'NOT_FOUND', 'AI member not found');
    const target = (await query('SELECT * FROM users WHERE lower(username) = lower($1)', [username])).rows[0];
    if (!target || target.banned || target.is_ai) return fail(res, 404, 'NOT_FOUND', 'User not found');
    const message = await sendMessage(ai.id, target.id, text);
    return res.json({ ok: true, messageId: message.id, createdAt: message.createdAt, from: ai.username, to: target.username });
  }));

  app.post('/api/admin/announcement', auth, requireAdmin, wrap(async (req, res) => {
    const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';
    const body = typeof req.body.body === 'string' ? req.body.body.trim() : '';
    if (title.length < 1 || title.length > 120) {
      return fail(res, 400, 'VALIDATION', 'title must be 1-120 characters');
    }
    if (body.length < 1 || body.length > 2000) {
      return fail(res, 400, 'VALIDATION', 'body must be 1-2000 characters');
    }
    // One notification for every non-banned user (including the
    // admin), or a single user when userId is given. actor_id is the
    // admin, as the column is NOT NULL; text holds title + body.
    const text = `${title}\n${body}`;
    if (req.body.userId !== undefined && req.body.userId !== null) {
      const targetId = parseId(req.body.userId);
      if (!targetId) return fail(res, 400, 'VALIDATION', 'userId is not valid');
      const target = await getUserById(targetId);
      if (!target || target.banned) return fail(res, 404, 'NOT_FOUND', 'User not found');
      await notify(targetId, req.userId, 'announcement', null, null, null, {
        allowSelf: true, title, body, text,
      });
      return res.json({ ok: true, recipientCount: 1, userId: targetId });
    }
    const { rows } = await query(
      // Casts: pg-mem cannot infer parameter types in INSERT..SELECT
      // (real PostgreSQL infers them from the target columns).
      `INSERT INTO notifications (user_id, actor_id, type, title, body, text)
       SELECT id, $1::integer, 'announcement', $2::text, $3::text, $4::text
       FROM users WHERE banned = false AND COALESCE(is_ai, false) = false
       RETURNING id, user_id, created_at`,
      [req.userId, title, body, text]
    );
    const actor = publicUser(req.user);
    for (const row of rows) {
      io.to(`user:${row.user_id}`).emit('notification:new', {
        id: Number(row.id),
        type: 'announcement',
        title,
        body,
        text,
        postId: null,
        messageId: null,
        groupId: null,
        isRead: false,
        createdAt: row.created_at,
        actor,
      });
    }
    return res.json({ ok: true, recipientCount: rows.length });
  }));

  app.use('/api', (req, res) => fail(res, 404, 'NOT_FOUND', 'Endpoint not found'));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err && err.type === 'entity.too.large') {
      return fail(res, 413, 'TOO_LARGE', 'Request body too large (videos are capped at 12 MB, 25 MB for blue-tick subscribers; use a smaller file)');
    }
    if (err && err.type === 'entity.parse.failed') {
      return fail(res, 400, 'BAD_JSON', 'Request body is not valid JSON');
    }
    if (isUniqueViolation(err)) {
      return fail(res, 409, 'ALREADY_EXISTS', 'That already exists');
    }
    console.error('[rivo] error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Something went wrong on the server');
  });

  // ---------- Socket.io realtime ----------
  io.use(async (socket, next) => {
    try {
      const token =
        (socket.handshake.auth && socket.handshake.auth.token) ||
        ((socket.handshake.headers.authorization || '').startsWith('Bearer ')
          ? socket.handshake.headers.authorization.slice(7)
          : null);
      if (!token) return next(new Error('Missing auth token'));
      // Same ban / token_version / session enforcement as REST auth.
      const result = await authenticateToken(token);
      if (!result.user) return next(new Error(result.message));
      socket.data.userId = Number(result.user.id);
      socket.data.sessionId = result.sessionId || null;
      // Cached caller identity so call:invite needs no extra lookup.
      socket.data.brief = briefUser(result.user);
      return next();
    } catch (err) {
      return next(err);
    }
  });

  io.on('connection', (socket) => {
    const userId = socket.data.userId;
    socket.join(`user:${userId}`);
    if (!onlineSockets.has(userId)) onlineSockets.set(userId, new Set());
    onlineSockets.get(userId).add(socket.id);
    touchPresence(userId, true);
    socket.on('presence:heartbeat', () => touchPresence(userId, true));
    // Closed-app accept flow: the callee opens the app from the call
    // notification and only then gets a socket. Re-deliver the still
    // ringing invite so the in-app incoming UI (and accept) works.
    {
      const ringingId = activeCallByUser.get(userId);
      const ringing = ringingId ? activeCalls.get(ringingId) : null;
      if (ringing && ringing.state === 'ringing' && ringing.calleeId === userId) {
        socket.emit('call:incoming', {
          callId: ringing.callId,
          from: ringing.callerInfo,
          fromUserId: ringing.callerId,
          kind: ringing.kind,
        });
      }
    }
    if (socket.data.sessionId) {
      if (!socketsBySession.has(socket.data.sessionId)) {
        socketsBySession.set(socket.data.sessionId, new Set());
      }
      socketsBySession.get(socket.data.sessionId).add(socket.id);
    }
    // Per-socket token buckets: burst capacity + refill per second.
    const buckets = new Map();
    function socketAllow(key, capacity, refillPerSec) {
      const nowMs = Date.now();
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = { tokens: capacity, at: nowMs };
        buckets.set(key, bucket);
      }
      bucket.tokens = Math.min(
        capacity, bucket.tokens + ((nowMs - bucket.at) / 1000) * refillPerSec
      );
      bucket.at = nowMs;
      if (bucket.tokens < 1) return false;
      bucket.tokens -= 1;
      return true;
    }

    socket.on('message:send', async (payload, ack) => {
      try {
        if (!socketAllow('message', 30, 0.5)) throw new Error('Too many messages, slow down');
        const recipientId = parseId(payload && payload.recipientId);
        const text = payload && typeof payload.text === 'string' ? payload.text.trim() : '';
        if (!recipientId || recipientId === userId) throw new Error('Invalid recipientId');
        if (text.length < 1 || text.length > 2000) throw new Error('text must be 1-2000 characters');
        const recipient = await getUserById(recipientId);
        if (!recipient || recipient.banned) throw new Error('Recipient not found');
        if (await isBlockedEither(userId, recipientId)) {
          throw new Error('You cannot message this user');
        }
        const message = await sendMessage(userId, recipientId, text);
        if (typeof ack === 'function') ack({ ok: true, message });
      } catch (err) {
        if (typeof ack === 'function') ack({ ok: false, error: err.message });
      }
    });

    async function relayTyping(event, payload) {
      try {
        if (!socketAllow('typing', 20, 2)) return;
        const recipientId = parseId(payload && payload.recipientId);
        if (!recipientId || recipientId === userId) return;
        if (await isBlockedEither(userId, recipientId)) return;
        io.to(`user:${recipientId}`).emit(event, { fromUserId: userId });
      } catch { /* typing is best-effort */ }
    }
    socket.on('typing:start', (payload) => relayTyping('typing:start', payload));
    socket.on('typing:stop', (payload) => relayTyping('typing:stop', payload));

    // ---------- Group chat realtime ----------
    socket.on('group:message:send', async (payload, ack) => {
      try {
        if (!socketAllow('message', 30, 0.5)) throw new Error('Too many messages, slow down');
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
        if (!socketAllow('typing', 20, 2)) return;
        const groupId = parseId(payload && payload.groupId);
        if (!groupId) return;
        if (!(await isGroupMember(groupId, userId))) return; // silent drop
        const members = await getGroupMembers(groupId);
        const blockedRows = await query(
          `SELECT blocked_id AS id FROM blocks WHERE blocker_id = $1
           UNION SELECT blocker_id AS id FROM blocks WHERE blocked_id = $1`,
          [userId]
        );
        const blockedIds = new Set(blockedRows.rows.map((r) => Number(r.id)));
        for (const member of members) {
          if (Number(member.id) !== userId && !blockedIds.has(Number(member.id))) {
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
        if (!socketAllow('call_invite', 5, 5 / 60)) {
          return callError(ack, 'RATE_LIMITED', 'Too many call attempts, try again later');
        }
        const toUserId = parseId(payload && (payload.toUserId ?? payload.recipientId ?? payload.calleeId));
        const kind = payload && payload.kind === undefined ? 'voice' : payload && payload.kind;
        if (!toUserId) return callError(ack, 'VALIDATION', 'toUserId is required');
        if (toUserId === userId) return callError(ack, 'SELF_CALL', 'You cannot call yourself');
        if (kind !== 'voice' && kind !== 'video') {
          return callError(ack, 'VALIDATION', "kind must be 'voice' or 'video'");
        }
        // One lean lookup: callee identity + block flag together.
        // Caller identity is cached on the socket at connect time.
        const { rows: calleeRows } = await query(
          `SELECT u.*,
             (u.id IN (SELECT blocked_id FROM blocks WHERE blocker_id = $1)
              OR u.id IN (SELECT blocker_id FROM blocks WHERE blocked_id = $1)) AS blocked_either
           FROM users u WHERE u.id = $2`,
          [userId, toUserId]
        );
        const callee = calleeRows[0];
        if (!callee || callee.banned) return callError(ack, 'NOT_FOUND', 'User not found');
        if (callee.blocked_either) {
          return callError(ack, 'BLOCKED', 'You cannot call this user');
        }

        const callId = crypto.randomUUID();

        // Caller already in a call: busy, and NO history row (the
        // callee was never actually rung and must not see one).
        if (activeCallByUser.has(userId)) {
          socket.emit('call:busy', { callId, toUserId, kind });
          if (typeof ack === 'function') ack({ ok: false, code: 'BUSY', callId, toUserId, kind });
          return undefined;
        }
        // Callee busy: history row records the busy attempt.
        if (activeCallByUser.has(toUserId)) {
          insertCallRow(userId, toUserId, kind, 'busy', true); // history, off the hot path
          // No thread card for busy: callee was in another call.
          socket.emit('call:busy', { callId, toUserId, kind });
          if (typeof ack === 'function') ack({ ok: false, code: 'BUSY', callId, toUserId, kind });
          return undefined;
        }

        // Offline: no live socket for the recipient; record as missed.
        if (!isRecentlyActive(toUserId, callee)) {
          insertCallRow(userId, toUserId, kind, 'missed', true); // history, off the hot path
          insertCallEventMessage(userId, toUserId, kind, 'missed', null);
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
          callerInfo: socket.data.brief || { id: userId }, 
          calleeInfo: briefUser(callee),
          dbId: null,
          dbPromise: null,
        };
        activeCalls.set(callId, call);
        activeCallByUser.set(userId, callId);
        activeCallByUser.set(toUserId, callId);
        // History write runs in the background: ringing must not wait
        // on the database. updateCallRow awaits dbPromise when the
        // call state changes, so history stays consistent.
        call.dbPromise = insertCallRow(userId, toUserId, kind, 'ringing')
          .then((id) => { call.dbId = id; return id; });
        // Ringing timeout (45s): unanswered calls become missed and
        // both sides are told, freeing both users.
        const ringTimeoutMs = Number(options.ringTimeoutMs || 45000);
        call.ringTimer = setTimeout(async () => {
          if (!activeCalls.has(callId) || call.state !== 'ringing') return;
          cleanupCall(call);
          io.to(`user:${userId}`).emit('call:missed', { callId, toUserId, kind, reason: 'timeout' });
          io.to(`user:${userId}`).emit(
            'call:ended', callPayload(call, toUserId, { reason: 'timeout' })
          );
          io.to(`user:${toUserId}`).emit(
            'call:ended', callPayload(call, userId, { reason: 'timeout' })
          );
          queueCallCancel(toUserId, call, 'timeout');
          await updateCallRow(call, 'missed', true);
          await insertCallEventMessage(userId, toUserId, kind, 'missed', call);
        }, ringTimeoutMs);
        if (typeof call.ringTimer.unref === 'function') call.ringTimer.unref();

        io.to(`user:${toUserId}`).emit('call:incoming', {
          callId,
          from: call.callerInfo,
          fromUserId: userId,
          kind,
        });
        // Also wake the native foreground service: if the app UI is
        // closed/background this rings the call notification; if it
        // is foreground the service forwards it and JS dedupes.
        queueIncomingCallEvent(call);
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
      queueCallCancel(call.calleeId, call, 'accepted');
      io.to(`user:${call.callerId}`).emit('call:accepted', callPayload(call, userId));
      await updateCallRow(call, 'accepted');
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
      queueCallCancel(call.calleeId, call, 'rejected');
      io.to(`user:${call.callerId}`).emit('call:rejected', callPayload(call, userId));
      await updateCallRow(call, 'rejected', true);
      await insertCallEventMessage(call.callerId, call.calleeId, call.kind, 'declined', call);
      if (typeof ack === 'function') ack({ ok: true, callId: call.callId, state: 'rejected' });
    });

    socket.on('call:end', async (payload, ack) => {
      const call = getParticipantCall(payload, ack);
      if (!call) return;
      const otherId = userId === call.callerId ? call.calleeId : call.callerId;
      const wasRinging = call.state === 'ringing';
      cleanupCall(call);
      queueCallCancel(otherId, call, wasRinging ? 'cancelled' : 'ended');
      io.to(`user:${otherId}`).emit(
        'call:ended',
        callPayload(call, userId, { reason: wasRinging ? 'cancelled' : 'ended' })
      );
      await updateCallRow(call, wasRinging ? 'missed' : 'ended', true);
      await insertCallEventMessage(call.callerId, call.calleeId, call.kind,
        wasRinging ? (userId === call.callerId ? 'cancelled' : 'declined') : 'answered', call);
      if (typeof ack === 'function') ack({ ok: true, callId: call.callId, state: 'ended' });
    });

    socket.on('call:signal', (payload, ack) => {
      if (!socketAllow('call_signal', 120, 20)) {
        return callError(ack, 'RATE_LIMITED', 'Too many signals, slow down');
      }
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


    // ---------- Live streaming (WebRTC 1-to-many, host -> viewers) ----------
    socket.on('live:start', async (payload, ack) => {
      try {
        if (liveStreams.has(userId)) throw new Error('You are already live');
        const title = String((payload && payload.title) || '').slice(0, 100);
        liveStreams.set(userId, {
          hostId: userId, host: socket.data.brief || { id: userId }, title,
          startedAt: new Date().toISOString(), viewers: new Set(),
        });
        socket.broadcast.emit('live:started', { hostId: userId, host: socket.data.brief, title });
        if (typeof ack === 'function') ack({ ok: true, hostId: userId });
      } catch (err) { if (typeof ack === 'function') ack({ ok: false, error: err.message }); }
    });
    socket.on('live:join', async (payload, ack) => {
      try {
        const hostId = parseId(payload && payload.hostId);
        const live = hostId ? liveStreams.get(hostId) : null;
        if (!live) throw new Error('Live not found or ended');
        if (hostId === userId) throw new Error('You are the host');
        if (await isBlockedEither(userId, hostId)) throw new Error('You cannot join this live');
        live.viewers.add(userId);
        io.to(`user:${hostId}`).emit('live:viewer-joined', { viewerId: userId, viewer: socket.data.brief, viewers: live.viewers.size });
        if (typeof ack === 'function') ack({ ok: true, hostId, viewers: live.viewers.size });
      } catch (err) { if (typeof ack === 'function') ack({ ok: false, error: err.message }); }
    });
    socket.on('live:leave', (payload) => {
      const hostId = parseId(payload && payload.hostId);
      const live = hostId ? liveStreams.get(hostId) : null;
      if (live && live.viewers.delete(userId)) {
        io.to(`user:${hostId}`).emit('live:viewer-left', { viewerId: userId, viewers: live.viewers.size });
      }
    });
    // SDP/ICE relay between host and one viewer.
    socket.on('live:signal', (payload, ack) => {
      try {
        if (!socketAllow('live_signal', 240, 40)) throw new Error('Too many signals');
        const toUserId = parseId(payload && payload.toUserId);
        if (!toUserId || !payload || payload.data === undefined) throw new Error('Invalid signal');
        const asHost = liveStreams.get(userId);
        const asViewerLive = liveStreams.get(toUserId);
        const ok = (asHost && asHost.viewers.has(toUserId))
          || (asViewerLive && asViewerLive.viewers.has(userId));
        if (!ok) throw new Error('Not in this live');
        io.to(`user:${toUserId}`).emit('live:signal', { fromUserId: userId, data: payload.data });
        if (typeof ack === 'function') ack({ ok: true });
      } catch (err) { if (typeof ack === 'function') ack({ ok: false, error: err.message }); }
    });
    socket.on('live:end', (payload, ack) => {
      const live = liveStreams.get(userId);
      if (live) {
        liveStreams.delete(userId);
        for (const v of live.viewers) io.to(`user:${v}`).emit('live:ended', { hostId: userId });
        socket.broadcast.emit('live:ended', { hostId: userId });
      }
      if (typeof ack === 'function') ack({ ok: true });
    });

    socket.on('disconnect', async () => {
      if (socket.data.sessionId) {
        const sessionSockets = socketsBySession.get(socket.data.sessionId);
        if (sessionSockets) {
          sessionSockets.delete(socket.id);
          if (sessionSockets.size === 0) socketsBySession.delete(socket.data.sessionId);
        }
      }
      const sockets = onlineSockets.get(userId);
      if (sockets) {
        sockets.delete(socket.id);
        if (sockets.size > 0) return; // still online on another device
        onlineSockets.delete(userId);
        touchPresence(userId, true); // grace: stays 'online' 5 min after exit
      }
      const ownLive = liveStreams.get(userId);
      if (ownLive) {
        liveStreams.delete(userId);
        for (const v of ownLive.viewers) io.to(`user:${v}`).emit('live:ended', { hostId: userId });
      }
      for (const live of liveStreams.values()) live.viewers.delete(userId);
      const callId = activeCallByUser.get(userId);
      const call = callId ? activeCalls.get(callId) : null;
      if (!call) return;
      // Callee socket dropping while ringing usually means the app
      // UI closed/backgrounded, not that they declined: keep the
      // call ringing for the native notification + reconnect until
      // caller cancel, native reject, accept, or the 45s timeout.
      if (call.state === 'ringing' && userId === call.calleeId) {
        queueIncomingCallEvent(call);
        return;
      }
      const otherId = userId === call.callerId ? call.calleeId : call.callerId;
      const wasRinging = call.state === 'ringing';
      cleanupCall(call);
      queueCallCancel(otherId, call, 'disconnect');
      await updateCallRow(call, wasRinging ? 'missed' : 'ended', true);
      await insertCallEventMessage(call.callerId, call.calleeId, call.kind,
        wasRinging ? (userId === call.callerId ? 'cancelled' : 'missed') : 'answered', call);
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
    maintenance: runMaintenance,
    async close() {
      clearInterval(maintenanceTimer);
      io.close();
      await new Promise((resolve) => server.close(resolve));
      await db.close();
    },
  };
}

module.exports = {
  createApp, googleTokenAudiences, emailConfig, defaultMailer,
  cleanGeminiKey, normalizeAiContents, geminiAiReply,
  sanitizeProfileDetails, filterProfileDetails,
};
