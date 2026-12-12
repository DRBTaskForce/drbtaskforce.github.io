const test = require('node:test');
const assert = require('node:assert/strict');
const replay = require('../src/assets/js/market-replay.js');
const at = 1800000000;
const row = (id, seconds, reactions) => ({
  id: String(id), createdAt: new Date(seconds * 1000).toISOString(),
  authorUsername: 'drb', text: 'Saved post ' + id, engagement: reactions,
});

test('the replay clock releases only reached posts inside its selected interval and reverses cleanly', () => {
  const index = replay.createIndex([row(3, at + 60, 9), row(1, at, 2), row(2, at + 8, 4),
    row(4, at + 8.2, 3), row(1, at + 9, 2), row(5, at - 1, 10)]);
  const state = cursor => index.frame(at, at + 59, cursor);
  assert.equal(state(at - 1).count, 0);
  assert.equal(state(at).post.id, '1');
  assert.deepEqual([state(at + 8).count, state(at + 8).minuteCount], [2, 2]);
  assert.equal(state(at + 9).post.id, '4');
  assert.equal(state(at + 300).count, 3);
  assert.equal(state(at + 8).post.id, '2');
});

test('a dense minute exposes all crossed posts through bounded chronological and reaction pages', () => {
  const posts = Array.from({ length: 5000 }, (_, i) => row(i + 1, at + Math.floor(i / 100), i === 0 ? null : i));
  const index = replay.createIndex(posts);
  const state = index.frame(at, at + 59, at + 20);
  assert.equal(state.count, 2100);
  assert.equal(state.minuteCount, 2100);
  const first = index.page(at, at + 20, 'reactions', 0);
  assert.equal(first.rows[0].id, '2100');
  assert.ok(first.rows.length > 0 && first.rows.length <= 20);
  const seen = new Set();
  for (let i = 0; i < first.pages; i++) {
    for (const p of index.page(at, at + 20, 'chronological', i).rows) seen.add(p.id);
  }
  assert.equal(seen.size, 2100);
  assert.ok(!seen.has('2101'));
  const last = index.page(at, at + 20, 'reactions', first.pages - 1);
  assert.equal(last.rows.at(-1).id, '1');
  assert.equal(index.frame(at, at + 59, at + 20, '2027').post.id, '2027');
  assert.notEqual(index.frame(at, at + 59, at + 20, '2101').post.id, '2101');
});

test('density keeps time positions, bounds the number of controls and excludes future posts', () => {
  const index = replay.createIndex([row(4, at + 2, 1), row(2, at + 65, 1), row(3, at + 185, 1)]);
  const bins = index.density(at, at + 239, at + 80, 4);
  assert.deepEqual(bins.map(b => b.count), [1, 1, 0, 0]);
  assert.deepEqual(bins.map(b => b.start), [at, at + 60, at + 120, at + 180]);
  assert.equal(bins[1].first.time, at + 65);
  assert.ok(index.density(at, at + 86_399, at + 86_399, 10_000).length <= 24);
});

test('Movement opens thirty seconds before a post across a candle boundary and shared moments restore the cursor', () => {
  const index = replay.createIndex([row(12, at + 4, 8)]);
  const base = 'https://example.org/market/?lang=en&at=1800000004&post=12&lead=30#old';
  const lead = replay.entryMoment(base, index);
  assert.equal(lead.cursor, at - 26);
  assert.ok(lead.start <= at - 26 && lead.end >= at + 4);
  assert.equal(index.frame(lead.start, lead.end, lead.cursor, '12').post, null);
  const share = new URL(replay.momentUrl(base, at + 9, '12'));
  assert.deepEqual([...share.searchParams], [['lang','en'], ['at','1800000009'], ['post','12']]);
  assert.equal(share.hash, '');
  const restored = replay.entryMoment(share.href, index);
  assert.equal(restored.cursor, at + 9);
  assert.equal(index.frame(restored.start, restored.end, restored.cursor, restored.postId).post.id, '12');
  assert.equal(replay.entryMoment('https://example.org/market/?at=1800000004000', index), null);
  assert.equal(replay.entryMoment('https://example.org/market/?at=bad', index), null);
  assert.equal(replay.entryMoment('https://example.org/market/?at=1800000004&post=19', index).cursor, at + 4);
});

test('playback uses elapsed seconds, pauses without drift, scrubs precisely and stops at the interval end', t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1000 });
  const observed = [];
  const clock = replay.createClock(cursor => observed.push(cursor), () => {});
  clock.select(at, at + 59, at + 4);
  clock.play();
  t.mock.timers.tick(3600);
  assert.equal(clock.cursor, at + 7);
  clock.pause();
  t.mock.timers.tick(30000);
  assert.equal(clock.cursor, at + 7);
  clock.seek(at + 9);
  clock.setSpeed(10);
  clock.play();
  t.mock.timers.tick(9000);
  assert.equal(clock.cursor, at + 59);
  assert.equal(clock.playing, false);
  assert.ok(observed.every(v => v >= at && v <= at + 59));
  clock.play();
  assert.equal(clock.cursor, at);
  clock.pause();
});

test('a named post wins a simultaneous burst at its timestamp and yields when a later post arrives', () => {
  const index = replay.createIndex([row(4, at + 1, 1), row(8, at + 10, 2), row(9, at + 10, 3), row(10, at + 12, 4)]);
  assert.equal(index.frame(at, at + 30, at + 4, '8').post.id, '4');
  assert.equal(index.frame(at, at + 30, at + 10, '8').post.id, '8');
  assert.equal(index.frame(at, at + 30, at + 11, '8').post.id, '8');
  assert.equal(index.frame(at, at + 30, at + 12, '8').post.id, '10');
  assert.equal(index.frame(at, at + 30, at + 12, '8', at + 12).post.id, '8');
  const late = replay.entryMoment('https://example.org/market/?at=1800000011&post=8', replay.createIndex([]));
  assert.equal(late.postId, '8');
});

test('sharing later in a long chart interval also restores the earlier post still on screen', () => {
  const index = replay.createIndex([row(12, at + 5, 8)]);
  const link = replay.momentUrl('https://example.org/market/', at + 3601, '12');
  const restored = replay.entryMoment(link, index);
  assert.equal(restored.cursor, at + 3601);
  assert.equal(index.frame(restored.start, restored.end, restored.cursor, restored.postId).post?.id, '12');
  assert.equal(replay.entryMoment('https://example.org/market/?at=1', index).start, 1);
});

test('a density interval follows completed candles and never borrows an unfinished or overlapping candle close', () => {
  const prices = replay.createPriceIndex();
  prices.setCandles([
    { time: at, open: 10, close: 13 },
    { time: at + 60, open: 13, close: 8 },
  ], 60);
  const read = (start, end, cursor) => prices.direction(start, end, cursor);
  assert.deepEqual(read(at, at + 59, at + 59), { side: 'unknown' });
  assert.deepEqual(read(at, at + 59, at + 60), { side: 'up', unit: 'USD' });
  assert.deepEqual(read(at, at + 119, at + 120), { side: 'down', unit: 'USD' });
  assert.deepEqual(read(at + 5, at + 30, at + 500), { side: 'unknown' });
});

test('timestamped trades update color during the same post count and use comparable prices through the cursor', () => {
  const prices = replay.createPriceIndex();
  prices.setTrades([
    { time: at + 30, price: 5 }, { time: at + 25, price: 15 },
    { time: at + 20, priceWeth: 4 }, { time: at + 15, priceWeth: 4 },
    { time: at + 10, price: 10, priceWeth: 2 },
  ]);
  const read = cursor => prices.direction(at, at + 59, cursor);
  assert.deepEqual(read(at + 10), { side: 'unknown' });
  assert.deepEqual(read(at + 15), { side: 'up', unit: 'WETH' });
  assert.deepEqual(prices.direction(at + 15, at + 20, at + 20), { side: 'flat', unit: 'WETH' });
  assert.deepEqual(read(at + 25), { side: 'up', unit: 'USD' });
  assert.deepEqual(read(at + 30), { side: 'down', unit: 'USD' });
  assert.deepEqual(read(at + 9), { side: 'unknown' });
  prices.setTrades([]);
  assert.deepEqual(read(at + 30), { side: 'unknown' });
});

test('USD swaps can extend a completed candle on either end of a density interval', () => {
  const prices = replay.createPriceIndex();
  prices.setCandles([{ time: at + 60, open: 10, close: 20 }], 60);
  prices.setTrades([{ time: at + 125, price: 5 }, { time: at + 30, price: 25 }]);
  assert.deepEqual(prices.direction(at, at + 119, at + 120), { side: 'down', unit: 'USD' });
  assert.deepEqual(prices.direction(at + 60, at + 150, at + 125), { side: 'down', unit: 'USD' });
});
