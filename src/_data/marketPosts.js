const { replayPosts } = require('../../scripts/market-posts.cjs');
const fs = require('node:fs');
const path = require('node:path');
module.exports = () => {
  const cache = path.join(__dirname, '../../data/creator-post-cache.json');
  const current = fs.existsSync(cache) ? JSON.parse(fs.readFileSync(cache, 'utf8')) : {};
  const { posts } = require('./marketReplayBackfill.json');
  const movementArchivePath = path.join(__dirname, '../../data/movement-post-archive.json');
  const movementArchive = fs.existsSync(movementArchivePath) ? JSON.parse(fs.readFileSync(movementArchivePath, 'utf8')).posts : [];
  return replayPosts(require('./movement.json'), current, [...posts, ...movementArchive], require('./creators.json'));
};
