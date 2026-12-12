import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readPostCache, savePostCache, updatePostCache } from '../scripts/creator-post-cache.mjs';

const author = { id: 'a', username: 'Example' };
const post = (count, likes = 0) => ({
  id: '1', author_id: 'a', created_at: '2026-09-01T14:00:00Z', text: '$DRB',
  public_metrics: { impression_count: count, like_count: likes },
});

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'creator-cache-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'cache.json');
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-09-01T15:00:00Z') });
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw Error('Unexpected lookup'); });
  const save = cache => savePostCache(path, cache);
  const read = () => readPostCache(path);
  const run = async (date, posts, checkpoint = save) => {
    t.mock.timers.setTime(Date.parse(date));
    const cache = read();
    await updatePostCache(cache, posts, { a: author }, new Date(), 'offline', checkpoint);
    return read();
  };
  return { path, fetch, read, save, run };
}

function gains(cache, id = '1') {
  return cache.posts[id].gains.map(({ from, to, impressions }) => [from, to, impressions]);
}

test('same-day reruns, decreases and recoveries only credit a new high water on the date observed', async t => {
  const f = fixture(t);
  const first = await f.run('2026-09-01T15:00:00Z', [post(100)]);
  assert.deepEqual(first.dates, ['2026-09-01']);
  assert.deepEqual(gains(first), []);
  await f.run('2026-09-01T23:00:00Z', [post(120, 4)]);
  await f.run('2026-09-02T01:00:00Z', [post(115)]);
  await f.run('2026-09-02T02:00:00Z', [post(120)]);
  await f.run('2026-09-02T03:00:00Z', [post(135, 5)]);
  await f.run('2026-09-02T03:00:00Z', [post(135, 5)]);
  const all = await f.run('2026-09-02T04:00:00Z', [post(145, 6)]);
  assert.deepEqual(gains(all), [
    ['2026-09-01T15:00:00.000Z', '2026-09-01T23:00:00.000Z', 20],
    ['2026-09-02T02:00:00.000Z', '2026-09-02T03:00:00.000Z', 15],
    ['2026-09-02T03:00:00.000Z', '2026-09-02T04:00:00.000Z', 10],
  ]);
  assert.equal(f.fetch.mock.callCount(), 0);
});

test('migration uses v1 observations as baselines without creating historical gain dates or new paid attempts', async t => {
  const f = fixture(t);
  f.save({ version: 1, dates: ['2026-09-01'], posts: {
    '1': { post: post(130), user: author, snapshotDate: '2026-09-01', checkedAt: '2026-09-01T15:10:00Z', initialImpressions: 100, recheckStatus: 'final' },
    '2': { post: { ...post(80), id: '2' }, user: author, snapshotDate: '2026-09-01', initialImpressions: 100, recheckStatus: 'attempted' },
  } });
  assert.deepEqual(f.read().dates, []);
  await f.run('2026-09-02T15:00:00Z', [post(140), { ...post(105), id: '2' }]);
  const all = await f.run('2026-09-03T15:00:00Z', [{ ...post(115), id: '2' }]);
  assert.deepEqual(gains(all), [['2026-09-01T15:10:00.000Z', '2026-09-02T15:00:00.000Z', 10]]);
  assert.deepEqual(gains(all, '2'), [['2026-09-02T15:00:00.000Z', '2026-09-03T15:00:00.000Z', 10]]);
  assert.equal(f.read().version, 2);
  assert.equal(f.read().posts['1'].recheckStatus, 'final');
  assert.equal(f.read().posts['2'].recheckStatus, 'attempted');
  assert.equal(f.fetch.mock.callCount(), 0);
});

test('paid response and rediscovery share a high water and survive a crash after the completed batch checkpoint', async t => {
  const f = fixture(t);
  await f.run('2026-09-01T15:00:00Z', [post(100)]);
  f.fetch.mock.mockImplementation(async () => {
    assert.equal(f.read().posts['1'].recheckStatus, 'attempted');
    t.mock.timers.setTime(Date.parse('2026-09-03T00:00:01Z'));
    return Response.json({ data: [{ id: '1', public_metrics: post(170).public_metrics }] });
  });
  await assert.rejects(f.run('2026-09-02T23:59:59Z', [post(140)], cache => {
    f.save(cache);
    if (cache.posts['1'].recheckStatus === 'final') throw Error('interrupted');
  }), /interrupted/);
  const all = await f.run('2026-09-03T15:00:00Z', [post(170)]);
  assert.deepEqual(gains(all), [
    ['2026-09-01T15:00:00.000Z', '2026-09-02T23:59:59.000Z', 40],
    ['2026-09-02T23:59:59.000Z', '2026-09-03T00:00:01.000Z', 30],
  ]);
  assert.deepEqual(all.dates, ['2026-09-01', '2026-09-02', '2026-09-03']);
  assert.equal(f.fetch.mock.callCount(), 1);
});

test('retention keeps an observation exactly 30 days old, even after its discovery day expired', async t => {
  const f = fixture(t);
  await f.run('2026-09-01T15:00:00Z', [post(100)]);
  await f.run('2026-09-02T01:00:00Z', [post(120)]);
  const retained = await f.run('2026-10-02T01:00:00Z', []);
  assert.deepEqual(gains(retained), [['2026-09-01T15:00:00.000Z', '2026-09-02T01:00:00.000Z', 20]]);
  assert.deepEqual(retained.dates, ['2026-09-02', '2026-10-02']);
  const expired = await f.run('2026-10-02T01:00:00.001Z', []);
  assert.deepEqual(expired.posts, {});
  assert.equal(f.fetch.mock.callCount(), 0);
});

test('cache reload rejects inconsistent counters, overlapping intervals, and corrupt dates before any lookup', async t => {
  const f = fixture(t);
  await f.run('2026-09-01T15:00:00Z', [post(100)]);
  const original = await f.run('2026-09-01T20:00:00Z', [post(115)]);
  for (const corrupt of [
    cache => { cache.posts['1'].post.public_metrics.impression_count = 200; },
    cache => { cache.posts['1'].gains[0].impressions = -15; },
    cache => { cache.posts['1'].gains.push({ ...cache.posts['1'].gains[0] }); },
    cache => { cache.posts['1'].gains[0].to = '2026-09-02T00:00:00.000Z'; },
    cache => { cache.dates = ['2026-09-31']; },
  ]) {
    const broken = structuredClone(original);
    assert.ok(broken.posts['1'].gains, 'cache must persist measured intervals');
    corrupt(broken);
    f.save(broken);
    assert.throws(f.read, /invalid/i);
  }
  assert.equal(f.fetch.mock.callCount(), 0);
});

test('records observations at search-page receipt across midnight and refreshes a renamed contributor by author ID', async t => {
  const f = fixture(t);
  const runPages = async (posts, pageTimes, now, users) => {
    t.mock.timers.setTime(Date.parse(now));
    await updatePostCache(f.read(), posts, users, new Date(), 'offline', f.save, new Map(pageTimes));
    return f.read();
  };
  const second = { ...post(500), id: '2' };
  const first = await runPages([post(100), second],
    [['1', '2026-09-01T23:59:58.000Z'], ['2', '2026-09-02T00:00:02.000Z']],
    '2026-09-02T00:00:04.000Z', { a: author });
  assert.deepEqual(first.dates, ['2026-09-01', '2026-09-02']);
  assert.equal(first.posts['1'].snapshotDate, '2026-09-01');
  assert.equal(first.posts['2'].checkedAt, '2026-09-02T00:00:02.000Z');
  const again = await runPages([post(130)], [['1', '2026-09-02T01:59:59.000Z']],
    '2026-09-02T02:00:05.000Z', { a: { id: 'a', username: 'Renamed', profile_image_url: 'new.jpg' } });
  assert.deepEqual(gains(again), [['2026-09-01T23:59:58.000Z', '2026-09-02T01:59:59.000Z', 30]]);
  assert.deepEqual(again.posts['1'].user, { id: 'a', username: 'Renamed', profile_image_url: 'new.jpg' });
  assert.equal(again.posts['2'].user.username, 'Renamed');
  const now = new Date();
  await assert.rejects(updatePostCache(again, [{ ...post(140), author_id: 'b' }],
    { b: { id: 'b', username: 'Wrong' } }, now, 'offline', f.save), /author/i);
  assert.equal(f.read().posts['1'].post.author_id, 'a');
  assert.equal(f.fetch.mock.callCount(), 0);
});
