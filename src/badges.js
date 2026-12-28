'use strict';

// Rivo achievement badges. Targets are deliberately HARD:
// nobody earns a badge quickly; every badge takes real effort. Every badge lives in the profile collection
// (below the name); the user may pin ONE claimed badge beside their
// name everywhere. Earning a badge creates a claimable row + a claim
// notification; only claimed badges show in the collection / can pin.
//
// group-guardian and trusted-friend icons are the owner's supplied
// pictures, transformed into colourful glow badges (badge-icons/*.png).
// The rest are original glossy SVG badges generated here.

const BADGES = [
  {
    id: 'group-guardian', name: 'Group Guardian', icon: 'png',
    colors: ['#22d3ee', '#6366f1', '#a855f7'],
    description: 'Own a group that is 365 days old',
    rule: { stat: 'groupOwnerDays', target: 365 },
  },
  {
    id: 'trusted-friend', name: 'Trusted Friend', icon: 'png',
    colors: ['#fb923c', '#ec4899', '#8b5cf6'],
    description: 'Have 100 mutual friends',
    rule: { stat: 'mutualFriends', target: 100 },
  },
  {
    id: 'first-post', name: 'Post Starter', symbol: 'feather',
    colors: ['#34d399', '#0ea5e9', '#6366f1'],
    description: 'Publish 50 posts',
    rule: { stat: 'posts', target: 50 },
  },
  {
    id: 'creator', name: 'Creator', symbol: 'palette',
    colors: ['#f472b6', '#a855f7', '#6366f1'],
    description: 'Publish 250 posts',
    rule: { stat: 'posts', target: 250 },
  },
  {
    id: 'pro-creator', name: 'Pro Creator', symbol: 'crown',
    colors: ['#fbbf24', '#f97316', '#ef4444'],
    description: 'Publish 1,000 posts',
    rule: { stat: 'posts', target: 1000 },
  },
  {
    id: 'reel-star', name: 'Reel Star', symbol: 'play',
    colors: ['#ef4444', '#ec4899', '#a855f7'],
    description: 'Upload 100 reels',
    rule: { stat: 'reels', target: 100 },
  },
  {
    id: 'rising-star', name: 'Rising Star', symbol: 'star',
    colors: ['#facc15', '#fb923c', '#ec4899'],
    description: 'Reach 1,000 followers',
    rule: { stat: 'followers', target: 1000 },
  },
  {
    id: 'superstar', name: 'Superstar', symbol: 'sparkles',
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Reach 50,000 followers',
    rule: { stat: 'followers', target: 50000 },
  },
  {
    id: 'early-member', name: 'Early Member', symbol: 'rocket',
    colors: ['#38bdf8', '#818cf8', '#e879f9'],
    description: 'One of the first 10 Rivo members',
    rule: { stat: 'earlyMember', target: 1 },
  },
  {
    id: 'helpful', name: 'Helpful', symbol: 'heart-hands',
    colors: ['#4ade80', '#2dd4bf', '#0ea5e9'],
    description: 'Write 1,000 comments',
    rule: { stat: 'comments', target: 1000 },
  },
  {
    id: 'commenter', name: 'Commenter', symbol: 'chat',
    colors: ['#60a5fa', '#a78bfa', '#f472b6'],
    description: 'Write 250 comments',
    rule: { stat: 'comments', target: 250 },
  },
  {
    id: 'loved', name: 'Loved', symbol: 'heart',
    colors: ['#fb7185', '#ef4444', '#a855f7'],
    description: 'Receive 5,000 likes on your posts',
    rule: { stat: 'likesReceived', target: 5000 },
  },
  {
    id: 'storyteller', name: 'Storyteller', symbol: 'book',
    colors: ['#f59e0b', '#ef4444', '#8b5cf6'],
    description: 'Share 250 stories',
    rule: { stat: 'stories', target: 250 },
  },
  {
    id: 'social-butterfly', name: 'Social Butterfly', symbol: 'butterfly',
    colors: ['#2dd4bf', '#38bdf8', '#a78bfa'],
    description: 'Follow 500 people',
    rule: { stat: 'following', target: 500 },
  },
  {
    id: 'group-founder', name: 'Group Founder', symbol: 'users',
    colors: ['#34d399', '#22d3ee', '#818cf8'],
    description: 'Create 10 groups',
    rule: { stat: 'groupsCreated', target: 10 },
  },
  {
    id: 'chatty', name: 'Chatty', symbol: 'bolt-chat',
    colors: ['#facc15', '#4ade80', '#22d3ee'],
    description: 'Send 5,000 messages',
    rule: { stat: 'messagesSent', target: 5000 },
  },
  {
    id: 'loyal', name: 'Loyal Member', symbol: 'gem',
    colors: ['#22d3ee', '#34d399', '#a3e635'],
    description: 'Be on Rivo for 365 days',
    rule: { stat: 'accountDays', target: 365 },
  },
  {
    id: 'verified-star', name: 'Verified Star', symbol: 'badge-check',
    colors: ['#38bdf8', '#2563eb', '#7c3aed'],
    description: 'Have an active blue tick',
    rule: { stat: 'verified', target: 1 },
  },
  {
    id: 'crown-royal', name: 'Crown Royal', icon: 'png',
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Reach 10,000 followers',
    rule: { stat: 'followers', target: 10000 },
  },
  {
    id: 'pink-crystal', name: 'Crystal Creator', icon: 'png',
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Publish 500 posts',
    rule: { stat: 'posts', target: 500 },
  },
  {
    id: 'eagle', name: 'Eagle', icon: 'png',
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Upload 250 reels',
    rule: { stat: 'reels', target: 250 },
  },
  {
    id: 'tools', name: 'Helper Pro', icon: 'png',
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Write 2,500 comments',
    rule: { stat: 'comments', target: 2500 },
  },
  {
    id: 'connector', name: 'Connector', icon: 'png',
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Follow 1,000 people',
    rule: { stat: 'following', target: 1000 },
  },
  {
    id: 'link-badge', name: 'Social Star', icon: 'png',
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Have 50 mutual friends',
    rule: { stat: 'mutualFriends', target: 50 },
  },
  {
    id: 'connected', name: 'Connected', icon: 'png',
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Have 250 mutual friends',
    rule: { stat: 'mutualFriends', target: 250 },
  },
  {
    id: 'ninja', name: 'Chat Ninja', icon: 'png',
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Send 25,000 messages',
    rule: { stat: 'messagesSent', target: 25000 },
  },
  {
    id: 'brain', name: 'Smart Creator', icon: 'png',
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Share 500 stories',
    rule: { stat: 'stories', target: 500 },
  },
  {
    id: 'pixel-crown', name: 'Royal Member', icon: 'png',
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Be on Rivo for 730 days',
    rule: { stat: 'accountDays', target: 730 },
  },
  {
    id: 'diamond', name: 'Diamond', icon: 'png',
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Receive 25,000 likes on your posts',
    rule: { stat: 'likesReceived', target: 25000 },
  },
  {
    id: 'gears', name: 'Group Builder', icon: 'png',
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Create 25 groups',
    rule: { stat: 'groupsCreated', target: 25 },
  },
  {
    id: 'swords', name: 'Challenger', icon: 'png',
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Write 500 comments',
    rule: { stat: 'comments', target: 500 },
  },
  {
    id: 'crystal-star', name: 'Crystal Star', icon: 'png',
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Reach 5,000 followers',
    rule: { stat: 'followers', target: 5000 },
  },
  {
    id: 'royal-star', name: 'Royal Star', icon: 'png',
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Reach 100,000 followers',
    rule: { stat: 'followers', target: 100000 },
  },
  {
    id: 'flame', name: 'Flame', icon: 'png',
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Receive 50,000 likes on your posts',
    rule: { stat: 'likesReceived', target: 50000 },
  },
  {
    id: 'warrior-sword', name: 'Warrior', icon: 'png',
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Write 5,000 comments',
    rule: { stat: 'comments', target: 5000 },
  },
  {
    id: 'lightning', name: 'Lightning', icon: 'png',
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Send 50,000 messages',
    rule: { stat: 'messagesSent', target: 50000 },
  },
  {
    id: 'bolt', name: 'Bolt', icon: 'png',
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Upload 500 reels',
    rule: { stat: 'reels', target: 500 },
  },
  {
    id: 'shield-star', name: 'Shield Star', icon: 'png',
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Own a group that is 730 days old',
    rule: { stat: 'groupOwnerDays', target: 730 },
  },
  {
    id: 'phoenix', name: 'Phoenix', icon: 'png',
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Publish 2,000 posts',
    rule: { stat: 'posts', target: 2000 },
  },
  {
    id: 'wave', name: 'Wave', icon: 'png',
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Share 1,000 stories',
    rule: { stat: 'stories', target: 1000 },
  },
  {
    id: 'sun-badge', name: 'Sun', icon: 'png',
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Reach 25,000 followers',
    rule: { stat: 'followers', target: 25000 },
  },
  {
    id: 'vortex', name: 'Vortex', icon: 'png',
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Follow 2,500 people',
    rule: { stat: 'following', target: 2500 },
  },
  {
    id: 'ghost-blob', name: 'Ghost', icon: 'png',
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'One of the first 5 Rivo members',
    rule: { stat: 'early50', target: 1 },
  },
  {
    id: 'blue-diamond', name: 'Blue Diamond', icon: 'png', premium: true,
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Have an active Premium blue tick',
    rule: { stat: 'verified', target: 1 },
  },
  {
    id: 'earth', name: 'Global Member', icon: 'png',
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Follow 5,000 people',
    rule: { stat: 'following', target: 5000 },
  },
  {
    id: 'vip', name: 'VIP', icon: 'png', premium: true,
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Rivo Premium member',
    rule: { stat: 'verified', target: 1 },
  },
  {
    id: 'owner-crown', name: 'Owner', icon: 'png', staff: true,
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Rivo owner',
    rule: null,
  },
  {
    id: 'super-admin', name: 'Super Admin', icon: 'png', staff: true,
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Rivo super admin team',
    rule: null,
  },
  {
    id: 'admin-badge', name: 'Admin', icon: 'png', staff: true,
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Rivo admin team',
    rule: null,
  },
  {
    id: 'manager', name: 'Manager', icon: 'png', staff: true,
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Rivo manager team',
    rule: null,
  },
  {
    id: 'national-manager', name: 'National Manager', icon: 'png', staff: true,
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Rivo national manager team',
    rule: null,
  },
  {
    id: 'cs-admin', name: 'Support Admin', icon: 'png', staff: true,
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Rivo support admin team',
    rule: null,
  },
  {
    id: 'agent', name: 'Agent', icon: 'png', staff: true,
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Rivo agent team',
    rule: null,
  },
  {
    id: 'oxzai-skull', name: 'OXZAi Member', icon: 'png', staff: true,
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'OXZAi team member',
    rule: null,
  },
  {
    id: 'staff-1', name: 'Staff Level 1', icon: 'png', staff: true,
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Rivo staff level 1',
    rule: null,
  },
  {
    id: 'staff-2', name: 'Staff Level 2', icon: 'png', staff: true,
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Rivo staff level 2',
    rule: null,
  },
  {
    id: 'staff-3', name: 'Staff Level 3', icon: 'png', staff: true,
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Rivo staff level 3',
    rule: null,
  },
  {
    id: 'staff-4', name: 'Staff Level 4', icon: 'png', staff: true,
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Rivo staff level 4',
    rule: null,
  },
  {
    id: 'staff-5', name: 'Staff Level 5', icon: 'png', staff: true,
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Rivo staff level 5',
    rule: null,
  },
  {
    id: 'staff-6', name: 'Staff Level 6', icon: 'png', staff: true,
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Rivo staff level 6',
    rule: null,
  },
];

const BADGE_BY_ID = Object.fromEntries(BADGES.map((b) => [b.id, b]));

function badgeIconUrl(badge) {
  return `/badges/${badge.id}.${badge.icon === 'png' ? 'png' : 'svg'}`;
}

function publicBadge(badge, row, stats) {
  const progress = stats && badge.rule
    ? Math.min(Number(stats[badge.rule.stat] || 0), badge.rule.target)
    : null;
  return {
    id: badge.id,
    name: badge.name,
    description: badge.description,
    iconUrl: badgeIconUrl(badge),
    colors: badge.colors,
    staff: Boolean(badge.staff),
    premium: Boolean(badge.premium),
    status: row ? row.status : 'locked', // locked | claimable | claimed
    earnedAt: row ? row.earned_at : null,
    claimedAt: row ? row.claimed_at : null,
    progress,
    target: badge.rule ? badge.rule.target : null,
  };
}

// Original glossy symbol paths (24x24), drawn white on a colourful
// gradient disc with glow + highlight for a 3D look.
const SYMBOLS = {
  feather: 'M20 4c-6 0-12 4-14 11l-2 5 5-2C16 16 20 10 20 4zM6 18c2-5 6-9 10-11-3 4-7 8-10 11z',
  palette: 'M12 3a9 9 0 1 0 0 18c1.4 0 2-1 2-2s-.6-1.6-.6-2.4c0-1 .8-1.6 2-1.6H18a3.5 3.5 0 0 0 3.5-3.5C21.4 6.6 17.2 3 12 3zM7.5 10.5h.01M12 7.5h.01M16.5 10.5h.01',
  crown: 'M3 18h18M4 16l-1-9 5.5 4L12 5l3.5 6L21 7l-1 9H4z',
  play: 'M8 5v14l11-7z',
  star: 'M12 3l2.7 5.6 6.1.8-4.5 4.2 1.1 6L12 16.7 6.6 19.6l1.1-6L3.2 9.4l6.1-.8z',
  sparkles: 'M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9zM5 15l.7 1.8L7.5 17.5l-1.8.7L5 20l-.7-1.8L2.5 17.5l1.8-.7z',
  rocket: 'M12 2c3 2 5 6 5 10l-5 5-5-5c0-4 2-8 5-10zM7 13l-3 1 2 4M17 13l3 1-2 4M12 21c-1-1.5-1-3 0-4 1 1 1 2.5 0 4zM12 8h.01',
  'heart-hands': 'M12 20s-7-4.5-7-10a4 4 0 0 1 7-2.5A4 4 0 0 1 19 10c0 5.5-7 10-7 10z',
  chat: 'M4 5h16v11H9l-5 4zM8 9h8M8 12h5',
  heart: 'M12 20s-8-5-8-11a4.5 4.5 0 0 1 8-3 4.5 4.5 0 0 1 8 3c0 6-8 11-8 11z',
  book: 'M5 4h13a1 1 0 0 1 1 1v15H6a1 1 0 0 1-1-1zM5 19a1 1 0 0 1 1-1h13M9 8h6',
  butterfly: 'M12 5v14M12 8C9 4 4 4 4 8c0 3 4 4 8 2M12 8c3-4 8-4 8 0 0 3-4 4-8 2M12 13c-3 0-7 1-7 4 0 2.5 4 2.5 7-1M12 13c3 0 7 1 7 4 0 2.5-4 2.5-7-1',
  users: 'M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM2.5 20c.8-3.4 3.4-5 6.5-5s5.7 1.6 6.5 5M16 4.6a3.5 3.5 0 0 1 0 6.8M17.8 15.3c2 .6 3.3 2.1 3.9 4.7',
  'bolt-chat': 'M13 2L4 14h6l-1 8 9-12h-6z',
  gem: 'M7 3h10l4 6-9 12L3 9zM3 9h18M12 21L8.5 9l2-6M12 21l3.5-12-2-6',
  'badge-check': 'M12 2l2.4 2 3.1-.4 1 3 3 1-.4 3.1L23 13l-2 2.4.4 3.1-3 1-1 3-3.1-.4L12 24l-2.4-2-3.1.4-1-3-3-1 .4-3.1L1 13l2-2.4-.4-3.1 3-1 1-3 3.1.4zM8.5 12.5l2.5 2.5 4.5-5',
};

function badgeSvg(badge) {
  const [c1, c2, c3] = badge.colors;
  const d = SYMBOLS[badge.symbol] || SYMBOLS.star;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">`
    + `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">`
    + `<stop offset="0" stop-color="${c1}"/><stop offset=".55" stop-color="${c2}"/>`
    + `<stop offset="1" stop-color="${c3}"/></linearGradient>`
    + `<radialGradient id="h" cx=".35" cy=".22" r=".85">`
    + `<stop offset="0" stop-color="#ffffff" stop-opacity=".6"/>`
    + `<stop offset=".5" stop-color="#ffffff" stop-opacity="0"/></radialGradient>`
    + `<filter id="blur" x="-40%" y="-40%" width="180%" height="180%">`
    + `<feGaussianBlur stdDeviation="20"/></filter></defs>`
    + `<circle cx="256" cy="256" r="214" fill="url(#g)" filter="url(#blur)" opacity=".85"/>`
    + `<circle cx="256" cy="256" r="226" fill="url(#g)"/>`
    + `<circle cx="256" cy="256" r="226" fill="url(#h)"/>`
    + `<circle cx="256" cy="256" r="221" fill="none" stroke="#ffffff" stroke-opacity=".65" stroke-width="5"/>`
    + `<g transform="translate(126 126) scale(10.83)" fill="none" stroke="#ffffff" `
    + `stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">`
    + `<path d="${d}"/></g></svg>`;
}


// ---------- Premium name stickers (Telegram-style) ----------
// Premium = active blue-tick plan (or admin). A premium user puts ONE
// animated sticker/emoji beside their name: a premium-pack emoji, one
// of their claimed badges (animated), or their own sticker.
const PREMIUM_STICKERS = [
  { emoji: '🔥', anim: 'bounce' }, { emoji: '⭐', anim: 'spin' },
  { emoji: '💎', anim: 'pulse' }, { emoji: '👑', anim: 'swing' },
  { emoji: '⚡', anim: 'bounce' }, { emoji: '❤️', anim: 'pulse' },
  { emoji: '😎', anim: 'swing' }, { emoji: '🚀', anim: 'bounce' },
  { emoji: '🌙', anim: 'swing' }, { emoji: '✨', anim: 'spin' },
  { emoji: '🦅', anim: 'bounce' }, { emoji: '🐉', anim: 'swing' },
  { emoji: '💀', anim: 'pulse' }, { emoji: '🎧', anim: 'bounce' },
  { emoji: '🏆', anim: 'swing' }, { emoji: '🌈', anim: 'pulse' },
  { emoji: '🍀', anim: 'spin' }, { emoji: '🎵', anim: 'bounce' },
  { emoji: '⚽', anim: 'spin' }, { emoji: '🦋', anim: 'swing' },
];
const PREMIUM_STICKER_BY_EMOJI = Object.fromEntries(
  PREMIUM_STICKERS.map((s) => [s.emoji, s]));

// value: 'emoji:<emoji>' | 'badge:<id>' | 'custom:<url>'
function nameStickerShape(value) {
  if (!value || typeof value !== 'string') return null;
  if (value.startsWith('emoji:')) {
    const st = PREMIUM_STICKER_BY_EMOJI[value.slice(6)];
    return st ? { type: 'emoji', emoji: st.emoji, anim: st.anim } : null;
  }
  if (value.startsWith('badge:')) {
    const badge = BADGE_BY_ID[value.slice(6)];
    return badge ? { type: 'badge', badgeId: badge.id, name: badge.name,
      iconUrl: badgeIconUrl(badge), anim: 'pulse' } : null;
  }
  if (value.startsWith('custom:')) {
    const url = value.slice(7);
    return /^\/[A-Za-z0-9/_.\-]+$/.test(url)
      ? { type: 'custom', iconUrl: url, anim: 'bounce' } : null;
  }
  return null;
}

// ---------- Group level badge ----------
// Shown ONLY on the group (list + group header). Nobody can claim,
// pin or use it beside their name — it is not in the badge catalog.
// Level 1-100 from group age + activity (messages + members).
const GROUP_LEVEL_TIERS = [
  { min: 100, name: 'Legend', colors: ['#f87171', '#dc2626', '#7f1d1d'] },
  { min: 90, name: 'Flame', colors: ['#fb923c', '#ea580c', '#9a3412'] },
  { min: 80, name: 'Magenta', colors: ['#f472b6', '#d946ef', '#86198f'] },
  { min: 70, name: 'Sky', colors: ['#7dd3fc', '#0284c7', '#1e3a8a'] },
  { min: 60, name: 'Emerald', colors: ['#4ade80', '#16a34a', '#14532d'] },
  { min: 50, name: 'Purple', colors: ['#c084fc', '#9333ea', '#581c87'] },
  { min: 40, name: 'Gold', colors: ['#fde68a', '#f59e0b', '#92400e'] },
  { min: 30, name: 'Teal', colors: ['#5eead4', '#14b8a6', '#134e4a'] },
  { min: 20, name: 'Blue', colors: ['#93c5fd', '#3b82f6', '#1e40af'] },
  { min: 10, name: 'Pink', colors: ['#f9a8d4', '#ec4899', '#9d174d'] },
  { min: 1, name: 'Bronze', colors: ['#d6a05a', '#b45309', '#78350f'] },
];

function groupLevel({ ageDays = 0, messages = 0, members = 0 } = {}) {
  const points = Math.max(0, ageDays) * 2
    + Math.floor(Math.max(0, messages) / 10)
    + Math.max(0, members) * 5;
  // 20 points per level: a 100-day group with 10 members is level 13;
  // level 100 needs 1,980 points (old + active + many members).
  let level = 1 + Math.floor(points / 20);
  level = Math.min(100, Math.max(1, level));
  const tier = GROUP_LEVEL_TIERS.find((t) => level >= t.min);
  const nextPoints = level >= 100 ? null : level * 20;
  return {
    level, tier: tier.name, colors: tier.colors, points,
    ageDays: Math.max(0, Math.floor(ageDays)),
    messages: Math.max(0, Math.floor(messages)),
    members: Math.max(0, Math.floor(members)),
    nextLevelPoints: nextPoints,
    progress: nextPoints ? Math.min(1, points / nextPoints) : 1,
    iconUrl: `/group-level/${level}.svg`,
  };
}

// Original glow pill icon (shield + level number), tier colours.
function groupLevelSvg(level) {
  const n = Math.min(100, Math.max(1, Math.floor(Number(level) || 1)));
  const tier = GROUP_LEVEL_TIERS.find((t) => n >= t.min);
  const [c1, c2, c3] = tier.colors;
  const fontSize = n >= 100 ? 118 : 140;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 256">`
    + `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">`
    + `<stop offset="0" stop-color="${c1}"/><stop offset=".55" stop-color="${c2}"/>`
    + `<stop offset="1" stop-color="${c3}"/></linearGradient>`
    + `<radialGradient id="h" cx=".3" cy=".15" r=".95">`
    + `<stop offset="0" stop-color="#ffffff" stop-opacity=".65"/>`
    + `<stop offset=".55" stop-color="#ffffff" stop-opacity="0"/></radialGradient>`
    + `<filter id="blur" x="-30%" y="-60%" width="160%" height="220%">`
    + `<feGaussianBlur stdDeviation="16"/></filter></defs>`
    + `<rect x="26" y="48" width="460" height="160" rx="80" fill="url(#g)" filter="url(#blur)" opacity=".85"/>`
    + `<rect x="26" y="48" width="460" height="160" rx="80" fill="url(#g)"/>`
    + `<rect x="26" y="48" width="460" height="160" rx="80" fill="url(#h)"/>`
    + `<rect x="33" y="55" width="446" height="146" rx="73" fill="none" stroke="#ffffff" stroke-opacity=".7" stroke-width="5"/>`
    + `<path d="M128 74 L178 94 V132 C178 164 158 182 128 194 C98 182 78 164 78 132 V94 Z" fill="#ffffff" opacity=".95"/>`
    + `<path d="M128 92 l8 17 19 2 -14 13 4 19 -17 -9 -17 9 4 -19 -14 -13 19 -2z" fill="${c2}"/>`
    + `<text x="322" y="172" text-anchor="middle" font-family="Arial, sans-serif" `
    + `font-size="${fontSize}" font-weight="800" fill="#ffffff" `
    + `stroke="rgba(0,0,0,.25)" stroke-width="3">${n}</text></svg>`;
}

module.exports = { BADGES, BADGE_BY_ID, badgeIconUrl, publicBadge, badgeSvg,
  PREMIUM_STICKERS, PREMIUM_STICKER_BY_EMOJI, nameStickerShape,
  GROUP_LEVEL_TIERS, groupLevel, groupLevelSvg };


// ---------- Avatar decorations (Premium, original) ----------
// Hanging character / frames / effects drawn as original SVG+CSS in
// the app. No copied Discord or character assets. Premium unlock;
// expired premium hides the decoration.
const AVATAR_DECORATIONS = [
  { id: 'hanging-ghost', name: 'Hanging Ghost', kind: 'hanging', colors: ['#a5f3fc', '#818cf8', '#ec4899'] },
  { id: 'hanging-blob', name: 'Hanging Blob', kind: 'hanging', colors: ['#fbcfe8', '#f472b6', '#a855f7'] },
  { id: 'neon-frame', name: 'Neon Frame', kind: 'frame', colors: ['#22d3ee', '#a855f7', '#ec4899'] },
  { id: 'fire-frame', name: 'Fire Frame', kind: 'frame', colors: ['#facc15', '#f97316', '#ef4444'] },
  { id: 'gold-frame', name: 'Gold Frame', kind: 'frame', colors: ['#fde68a', '#f59e0b', '#b45309'] },
  { id: 'ice-frame', name: 'Ice Frame', kind: 'frame', colors: ['#a5f3fc', '#38bdf8', '#2563eb'] },
  { id: 'crown-top', name: 'Crown', kind: 'top', colors: ['#fde68a', '#f59e0b', '#dc2626'] },
  { id: 'cat-ears', name: 'Cat Ears', kind: 'top', colors: ['#fbcfe8', '#ec4899', '#8b5cf6'] },
  { id: 'wings', name: 'Wings', kind: 'sides', colors: ['#e0f2fe', '#38bdf8', '#818cf8'] },
  { id: 'sparkles', name: 'Sparkles', kind: 'sparkle', colors: ['#facc15', '#ec4899', '#a855f7'] },
  { id: 'sakura', name: 'Sakura', kind: 'sparkle', colors: ['#fbcfe8', '#f472b6', '#fb7185'] },
  { id: 'galaxy', name: 'Galaxy', kind: 'frame', colors: ['#818cf8', '#6366f1', '#0ea5e9'] },
];
const AVATAR_DECORATION_BY_ID = Object.fromEntries(
  AVATAR_DECORATIONS.map((d) => [d.id, d]));

module.exports.AVATAR_DECORATIONS = AVATAR_DECORATIONS;
module.exports.AVATAR_DECORATION_BY_ID = AVATAR_DECORATION_BY_ID;
