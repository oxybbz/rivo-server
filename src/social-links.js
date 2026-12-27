'use strict';

// Social profile link validation + normalization for Rivo profiles.
// Accepts a bare username/@handle or a full profile URL per platform
// and returns one canonical https URL, or null when invalid.
// Only the platform's own domains are accepted for URL input, so a
// "Facebook" field can never point at a look-alike/phishing site.

const PLATFORMS = {
  facebook: {
    hosts: ['facebook.com', 'www.facebook.com', 'm.facebook.com', 'fb.com', 'www.fb.com'],
    username: /^[A-Za-z0-9.]{3,80}$/,
    build: (u) => `https://www.facebook.com/${u}`,
  },
  instagram: {
    hosts: ['instagram.com', 'www.instagram.com'],
    username: /^[A-Za-z0-9._]{1,30}$/,
    build: (u) => `https://www.instagram.com/${u}/`,
  },
  youtube: {
    hosts: ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'],
    username: /^@?[A-Za-z0-9._-]{3,60}$/,
    build: (u) => `https://www.youtube.com/@${u.replace(/^@/, '')}`,
  },
  tiktok: {
    hosts: ['tiktok.com', 'www.tiktok.com', 'vm.tiktok.com', 'vt.tiktok.com'],
    username: /^@?[A-Za-z0-9._]{2,24}$/,
    build: (u) => `https://www.tiktok.com/@${u.replace(/^@/, '')}`,
  },
  x: {
    hosts: ['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'],
    username: /^@?[A-Za-z0-9_]{1,15}$/,
    build: (u) => `https://x.com/${u.replace(/^@/, '')}`,
  },
  telegram: {
    hosts: ['t.me', 'www.t.me', 'telegram.me', 'www.telegram.me'],
    username: /^@?[A-Za-z][A-Za-z0-9_]{4,31}$/,
    build: (u) => `https://t.me/${u.replace(/^@/, '')}`,
  },
};

function parseUrl(raw) {
  let value = String(raw || '').trim();
  if (!value || /\s/.test(value)) return null;
  if (/^(javascript|data|vbscript|file|intent):/i.test(value)) return null;
  if (!/^https?:\/\//i.test(value)) {
    // Bare domain/path like instagram.com/name or www.example.com
    if (!/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+(\/\S*)?$/.test(value)) return null;
    value = `https://${value}`;
  }
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password) return null;
  url.protocol = 'https:';
  url.hash = '';
  return url;
}

function normalizeSocialLink(platform, raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  if (platform === 'website') {
    const url = parseUrl(value);
    if (!url) return null;
    const host = url.hostname.toLowerCase();
    if (!host.includes('.') || host === 'localhost'
      || /^\d+\.\d+\.\d+\.\d+$/.test(host)) return null;
    return url.toString();
  }
  if (platform === 'other') {
    const lines = value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length || lines.length > 5) return null;
    const out = [];
    for (const line of lines) {
      const url = parseUrl(line);
      if (!url || !url.hostname.includes('.')) return null;
      out.push(url.toString());
    }
    return out.join('\n');
  }
  const spec = PLATFORMS[platform];
  if (!spec) return null;
  // URL (or bare domain/path) input: host must belong to the platform.
  if (value.includes('/') || value.includes('.com') || value.includes('.me')
    || value.includes('.be')) {
    const url = parseUrl(value);
    if (!url) return null;
    if (!spec.hosts.includes(url.hostname.toLowerCase())) return null;
    if (url.pathname === '/' || url.pathname === '') return null;
    return url.toString();
  }
  const username = value.replace(/^@/, '');
  if (!spec.username.test(value) && !spec.username.test(username)) return null;
  if (username.includes('..')) return null;
  return spec.build(username);
}

// Normalize every links field in place on a sanitized details object.
// Returns false when any non-empty field is invalid. With lenient=true
// invalid fields are cleared instead (for reading legacy rows).
function normalizeProfileLinks(details, { lenient = false } = {}) {
  if (!details || !details.links) return true;
  for (const field of Object.keys(details.links)) {
    if (field === 'privacy') continue;
    const normalized = normalizeSocialLink(field, details.links[field]);
    if (normalized === null) {
      if (!lenient) return false;
      details.links[field] = '';
    } else {
      details.links[field] = normalized;
    }
  }
  return true;
}

module.exports = { PLATFORMS, normalizeSocialLink, normalizeProfileLinks };
