'use strict';

// Rivo achievement badges. Every badge lives in the profile collection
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
    description: 'Own a group that is 100 days old',
    rule: { stat: 'groupOwnerDays', target: 100 },
  },
  {
    id: 'trusted-friend', name: 'Trusted Friend', icon: 'png',
    colors: ['#fb923c', '#ec4899', '#8b5cf6'],
    description: 'Have 10 mutual friends',
    rule: { stat: 'mutualFriends', target: 10 },
  },
  {
    id: 'first-post', name: 'First Post', symbol: 'feather',
    colors: ['#34d399', '#0ea5e9', '#6366f1'],
    description: 'Publish your first post',
    rule: { stat: 'posts', target: 1 },
  },
  {
    id: 'creator', name: 'Creator', symbol: 'palette',
    colors: ['#f472b6', '#a855f7', '#6366f1'],
    description: 'Publish 10 posts',
    rule: { stat: 'posts', target: 10 },
  },
  {
    id: 'pro-creator', name: 'Pro Creator', symbol: 'crown',
    colors: ['#fbbf24', '#f97316', '#ef4444'],
    description: 'Publish 50 posts',
    rule: { stat: 'posts', target: 50 },
  },
  {
    id: 'reel-star', name: 'Reel Star', symbol: 'play',
    colors: ['#ef4444', '#ec4899', '#a855f7'],
    description: 'Upload 5 reels',
    rule: { stat: 'reels', target: 5 },
  },
  {
    id: 'rising-star', name: 'Rising Star', symbol: 'star',
    colors: ['#facc15', '#fb923c', '#ec4899'],
    description: 'Reach 100 followers',
    rule: { stat: 'followers', target: 100 },
  },
  {
    id: 'superstar', name: 'Superstar', symbol: 'sparkles',
    colors: ['#a855f7', '#ec4899', '#f59e0b'],
    description: 'Reach 1,000 followers',
    rule: { stat: 'followers', target: 1000 },
  },
  {
    id: 'early-member', name: 'Early Member', symbol: 'rocket',
    colors: ['#38bdf8', '#818cf8', '#e879f9'],
    description: 'One of the first 100 Rivo members',
    rule: { stat: 'earlyMember', target: 1 },
  },
  {
    id: 'helpful', name: 'Helpful', symbol: 'heart-hands',
    colors: ['#4ade80', '#2dd4bf', '#0ea5e9'],
    description: 'Write 50 comments',
    rule: { stat: 'comments', target: 50 },
  },
  {
    id: 'commenter', name: 'Commenter', symbol: 'chat',
    colors: ['#60a5fa', '#a78bfa', '#f472b6'],
    description: 'Write 10 comments',
    rule: { stat: 'comments', target: 10 },
  },
  {
    id: 'loved', name: 'Loved', symbol: 'heart',
    colors: ['#fb7185', '#ef4444', '#a855f7'],
    description: 'Receive 100 likes on your posts',
    rule: { stat: 'likesReceived', target: 100 },
  },
  {
    id: 'storyteller', name: 'Storyteller', symbol: 'book',
    colors: ['#f59e0b', '#ef4444', '#8b5cf6'],
    description: 'Share 10 stories',
    rule: { stat: 'stories', target: 10 },
  },
  {
    id: 'social-butterfly', name: 'Social Butterfly', symbol: 'butterfly',
    colors: ['#2dd4bf', '#38bdf8', '#a78bfa'],
    description: 'Follow 50 people',
    rule: { stat: 'following', target: 50 },
  },
  {
    id: 'group-founder', name: 'Group Founder', symbol: 'users',
    colors: ['#34d399', '#22d3ee', '#818cf8'],
    description: 'Create your first group',
    rule: { stat: 'groupsCreated', target: 1 },
  },
  {
    id: 'chatty', name: 'Chatty', symbol: 'bolt-chat',
    colors: ['#facc15', '#4ade80', '#22d3ee'],
    description: 'Send 100 messages',
    rule: { stat: 'messagesSent', target: 100 },
  },
  {
    id: 'loyal', name: 'Loyal Member', symbol: 'gem',
    colors: ['#22d3ee', '#34d399', '#a3e635'],
    description: 'Be on Rivo for 100 days',
    rule: { stat: 'accountDays', target: 100 },
  },
  {
    id: 'verified-star', name: 'Verified Star', symbol: 'badge-check',
    colors: ['#38bdf8', '#2563eb', '#7c3aed'],
    description: 'Have an active blue tick',
    rule: { stat: 'verified', target: 1 },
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

module.exports = { BADGES, BADGE_BY_ID, badgeIconUrl, publicBadge, badgeSvg };
