const test = require('node:test');
const assert = require('node:assert/strict');
const normalizeAttention = require('../scripts/normalize-attention.cjs');

const row = (author, impressions, avatar = '') => ({ author, impressions, avatar, reactions: 5, posts: 1, pct: 100 });
const snapshot = (dailyHistory) => ({
  daily: [row('Target', 100)], weekly: [row('Stale', 9999)], monthly: [row('Stale', 9999)],
  lastUpdatedDaily: '2026-09-17T17:52:23.753Z',
  lastUpdatedWeekly: '2026-09-16T17:52:47.748Z',
  lastUpdatedMonthly: '2026-08-01T14:53:36.068Z',
  dailyHistory,
});

test('sample sizes include every qualifying account and only recorded dates in the selected period', () => {
  const authors = Array.from({ length: 16 }, (_, index) => ({ ...row(`Author${index}`, 100), posts: 2 }));
  const data = normalizeAttention(snapshot({
    '2026-09-10': [{ ...row('OutsideWeek', 100), posts: 50 }],
    '2026-09-11': [{ ...row('Author0', 100), posts: 3 }],
    '2026-09-17': authors,
    '2026-09-18': [{ ...row('Future', 100), posts: 100 }],
  }));
  assert.equal(data.daily.length, 15);
  assert.equal(data.periods.daily.totalPosts, 32);
  assert.equal(data.periods.weekly.totalPosts, 35);
  assert.equal(data.periods.monthly.totalPosts, 85);
  assert.equal(data.periods.weekly.complete, false);
});

test('empty recorded samples have zero posts while missing or invalid sample sizes remain unknown', () => {
  assert.equal(normalizeAttention(snapshot({ '2026-09-17': [] })).periods.daily.totalPosts, 0);
  for (const posts of [undefined, null, -1, 1.5, '2', NaN]) {
    const data = normalizeAttention(snapshot({ '2026-09-17': [{ ...row('Target', 100), posts }] }));
    assert.equal(data.periods.daily.totalPosts, null);
  }
  const fallback = normalizeAttention(snapshot({}));
  assert.equal(fallback.periods.daily.totalPosts, null);
  assert.equal(fallback.periods.weekly.totalPosts, null);
});

test('measured counts come from the entire captured window and invalid counts remain unknown', () => {
  const source = {metric:'observed-view-gains-v1', lastUpdatedDaily:'2026-12-01T14:10:00Z',
    daily:[{...row('OnlyVisible',12), posts:-1}], periods:{
      daily:{available:true,totalImpressions:403,totalPosts:99,totalAuthors:28},
      weekly:{available:true,totalImpressions:1.5,totalPosts:'7',totalAuthors:Number.MAX_SAFE_INTEGER+1},
    }};
  const data = normalizeAttention(source);
  assert.equal(data.daily[0].posts,null);
  assert.equal(data.periods.daily.totalPosts,99);
  assert.equal(data.periods.weekly.totalAuthors,null);
  assert.equal(data.periods.weekly.totalPosts,null);
  assert.equal(data.periods.weekly.totalImpressions,null);
});

test('unknown or overflowing legacy counts stay unknown across days and authors', () => {
  for (const posts of [undefined, Number.MAX_SAFE_INTEGER]) {
    const data = normalizeAttention(snapshot({
      '2026-09-16': [{...row('First',5),posts}],
      '2026-09-17': [row('First',4),row('Second',3)],
    }));
    assert.equal(data.weekly[0].posts,null);
    assert.equal(data.periods.weekly.totalPosts,null);
    assert.equal(data.periods.weekly.totalAuthors,2);
  }
});
