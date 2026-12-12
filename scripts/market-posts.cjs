// Use only public post fields. Sorting reactions uses the saved reading.
function replayPosts(movement = {}, cache = {}, backfill = [], creators = {}) {
  const byId = new Map();
  const portraits = new Map();
  function remember(author, avatar) {
    if (typeof author === 'string' && typeof avatar === 'string' && /^https:\/\/pbs\.twimg\.com\/profile_images\//.test(avatar)) {
      portraits.set(author.toLowerCase(), avatar);
    }
  }
  for (const period of ['monthly', 'weekly', 'daily']) {
    for (const row of creators[period] || []) remember(row.author, row.avatar);
  }
  function add(id, createdAt, authorUsername, text, engagement) {
    if (typeof id !== 'string' || !/^\d+$/.test(id) || !/^[\w]{1,15}$/.test(authorUsername || '') ||
        typeof text !== 'string' || !text.trim() || !Number.isFinite(Date.parse(createdAt))) return;
    byId.set(id, { id, createdAt, authorUsername, text,
      engagement: Number.isSafeInteger(engagement) && engagement >= 0 ? engagement : null,
      url: 'https://x.com/' + authorUsername + '/status/' + id });
  }
  for (const post of backfill) {
    remember(post.authorUsername, post.authorAvatar);
    add(post.id, post.createdAt, post.authorUsername, post.text, post.engagement);
  }
  const { normalizeCreatorPosts } = require('../src/assets/js/market-feed.js');
  for (const post of normalizeCreatorPosts({ posts: cache.posts || {} })) {
    remember(post.authorUsername, post.authorAvatar);
    add(post.id, post.createdAt, post.authorUsername, post.text, post.engagement);
  }
  for (const post of movement.posts || []) {
    remember(post.authorUsername, post.authorAvatar);
    add(post.id, post.createdAt, post.authorUsername, post.text, post.engagement);
  }
  for (const row of byId.values()) row.authorAvatar = portraits.get(row.authorUsername.toLowerCase()) || '';
  return [...byId.values()].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id));
}
module.exports = { replayPosts };
