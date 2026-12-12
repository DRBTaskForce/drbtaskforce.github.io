const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = relative => fs.readFileSync(path.join(__dirname, '..', relative), 'utf8');

test('replay joins the two saved post sets by X ID and orders them by publication time', () => {
  const { replayPosts } = require('../scripts/market-posts.cjs');
  const first = '2026-11-01T03:25:07.000Z';
  const second = '2026-11-02T03:25:07.000Z';
  const entry = (id, created_at) => ({
    post: { id, created_at, text: 'Market tweet', public_metrics: { like_count: 2, reply_count: 1, quote_count: 0, retweet_count: 0 } },
    user: { username: 'drb' }
  });
  const movement = { posts: [{ id: '22', authorUsername: 'drb', createdAt: second, text: 'Full text', engagement: 5 }] };
  const output = replayPosts(movement, { posts: { 11: entry('11', first), 22: entry('22', second), 33: entry('33', 'invalid') } });
  assert.deepEqual(output.map(row => row.id), ['11', '22']);
  assert.equal(output[0].engagement, 3);
  assert.equal(output[1].text, 'Full text');
  assert.equal(output[0].url, 'https://x.com/drb/status/11');
});

test('Movement posts open timed replays, and the market is reachable from both site navigation layouts', () => {
  assert.match(source('src/movement/index.njk'), /View on chart/);
  for (const file of ['src/index.njk', 'src/_includes/base.njk']) {
    assert.match(source(file), /<a [^>]*href="\/market\/"/);
  }
  const exchanges = source('src/token/index.njk').split('id="exchanges"')[1].split('</section>')[0];
  assert.match(exchanges, /coinbase\.com[^]*?fractionai\.xyz\/dapp\/index\?tab=tokens&amp;token=0x3ec2156d4c0a9cbdab4a016633b7bcf6a8d68ea2/);
});

test('the replay archive includes posts recovered inside the November 23 saved chart', () => {
  const posts = require('../src/_data/marketPosts.js')();
  const index = require('../src/assets/js/market-replay.js').createIndex(posts);
  const time = Date.parse('2026-11-23T11:37:18.000Z') / 1000;
  const match = index.frame(time, time, time);
  assert.equal(match.post?.id, '2124829641470869777');
  assert.equal(new Set(posts.map(post => post.id)).size, posts.length);
});
