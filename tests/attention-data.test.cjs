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

test('replaces stale periods with inclusive UTC windows containing the latest daily snapshot', () => {
  const input = snapshot({
    '2026-08-18': [row('Expired', 9000)],
    '2026-08-19': [row('MonthBoundary', 400)],
    '2026-09-10': [row('OutsideWeek', 500)],
    '2026-09-11': [row('WeekBoundary', 300)],
    '2026-09-16': [row('target', 200)],
    '2026-09-17': [row('Target', 100), row('Other', 100)],
    '2026-09-18': [row('Future', 8000)],
  });
  const original = structuredClone(input);
  const data = normalizeAttention(input);
  assert.deepEqual(data.weekly.map(r => [r.author.toLowerCase(), r.impressions]).sort(), [
    ['other', 100], ['target', 300], ['weekboundary', 300],
  ]);
  assert.deepEqual(data.monthly.map(r => r.author.toLowerCase()).sort(), ['monthboundary', 'other', 'outsideweek', 'target', 'weekboundary']);
  assert.equal(data.weekly.find(r => r.author.toLowerCase() === 'target').pct, 42.9);
  assert.equal(data.monthly.find(r => r.author.toLowerCase() === 'target').pct, 18.8);
  assert.equal(data.asOf, input.lastUpdatedDaily);
  assert.equal(data.sourceUpdated.monthly, input.lastUpdatedMonthly);
  assert.deepEqual(input, original, 'normalizing a display must not change source history or timestamps');
  assert.equal(data.periods.weekly.startDate, '2026-09-11');
  assert.equal(data.periods.monthly.startDate, '2026-08-19');
  assert.equal(data.periods.weekly.endDate, '2026-09-17');
  assert.equal(data.periods.weekly.totalImpressions, 700);
  assert.equal(data.periods.monthly.totalImpressions, 1600);
});

test('reports missing dates explicitly and counts collected empty days as covered', () => {
  const data = normalizeAttention(snapshot({
    '2026-08-01': [row('Old', 9000)],
    '2026-09-11': [],
    '2026-09-17': [row('Target', 100)],
  }));
  assert.deepEqual(data.periods.weekly.coveredDates, ['2026-09-11', '2026-09-17']);
  assert.deepEqual(data.periods.weekly.missingDates, ['2026-09-12', '2026-09-13', '2026-09-14', '2026-09-15', '2026-09-16']);
  assert.equal(data.periods.weekly.coveredDays, 2);
  assert.equal(data.periods.weekly.expectedDays, 7);
  assert.equal(data.periods.weekly.complete, false);
  assert.equal(data.periods.monthly.coveredDays, 2);
  assert.equal(data.periods.monthly.expectedDays, 30);
  assert.equal(data.periods.monthly.missingDates.length, 28);
  assert.equal(data.periods.daily.complete, true);
});

test('daily top fifteen retain shares of all qualifying authors and are contained in both rollups', () => {
  const authors = Array.from({ length: 16 }, (_, index) => row(`Author${index}`, 100));
  const data = normalizeAttention(snapshot({ '2026-09-17': authors }));
  assert.equal(data.daily.length, 15);
  assert.equal(data.periods.daily.totalAuthors, 16);
  assert.equal(data.periods.daily.totalImpressions, 1600);
  assert.equal(data.daily[0].pct, 6.3);
  assert.equal(data.weekly.length, 16);
  for (const daily of data.daily) {
    assert.ok(data.weekly.find(r => r.author === daily.author).impressions >= daily.impressions);
    assert.ok(data.monthly.find(r => r.author === daily.author).impressions >= daily.impressions);
  }
});

test('missing daily history preserves saved daily data but makes comparable rollups unavailable', () => {
  const input = snapshot({ '2026-09-16': [row('Old', 9000)] });
  const data = normalizeAttention(input);
  assert.deepEqual(data.daily, input.daily);
  assert.equal(data.periods.daily.source, 'saved-daily');
  assert.equal(data.periods.daily.totalImpressions, null);
  for (const period of ['weekly', 'monthly']) {
    assert.deepEqual(data[period], []);
    assert.equal(data.periods[period].available, false);
    assert.equal(data.periods[period].reason, 'missing-daily-history');
  }
});

test('invalid or absent anchor cannot invent a current collection date', () => {
  for (const lastUpdatedDaily of [null, undefined, '', 'invalid']) {
    const input = { ...snapshot({ '2026-09-17': [row('Target', 100)] }), lastUpdatedDaily };
    const data = normalizeAttention(input);
    assert.equal(data.asOf, null);
    assert.deepEqual(data.weekly, []);
    assert.deepEqual(data.monthly, []);
    assert.equal(data.periods.daily.available, false);
  }
});

test('UTC windows include leap days and use the timestamp instant rather than its text date', () => {
  const input = { ...snapshot({
    '2024-02-01': [row('OutsideMonth', 9999)],
    '2024-02-02': [row('MonthBoundary', 100)],
    '2024-02-24': [row('OutsideWeek', 200)],
    '2024-02-25': [row('WeekBoundary', 300)],
    '2024-02-29': [row('LeapDay', 400)],
    '2024-03-02': [row('Today', 500)],
  }), lastUpdatedDaily: '2024-03-01T23:30:00-02:00' };
  const data = normalizeAttention(input);
  assert.equal(data.asOf, '2024-03-02T01:30:00.000Z');
  assert.equal(data.periods.weekly.startDate, '2024-02-25');
  assert.equal(data.periods.monthly.startDate, '2024-02-02');
  assert.equal(data.periods.weekly.totalImpressions, 1200);
  assert.equal(data.periods.monthly.totalImpressions, 1500);
});

test('missing avatars use the newest known image for that handle, excluding future snapshots', () => {
  const input = snapshot({
    '2026-08-01': [row('target', 10, 'old.jpg')],
    '2026-09-16': [row('TARGET', 20, 'recent.jpg')],
    '2026-09-17': [row('Target', 100)],
    '2026-09-18': [row('Target', 30, 'future.jpg')],
  });
  const data = normalizeAttention(input);
  for (const period of ['daily', 'weekly', 'monthly']) assert.equal(data[period][0].avatar, 'recent.jpg');
});

test('normalizer can run as a standalone function without filesystem or CommonJS globals', () => {
  const standalone = new Function(`return (${normalizeAttention.toString()});`)();
  const data = standalone(snapshot({ '2026-09-17': [row('Target', 100)] }));
  assert.equal(data.monthly[0].impressions, 100);
  assert.equal(data.periods.monthly.coveredDays, 1);
});

test('a collected empty latest day does not revive a stale saved daily list', () => {
  const data = normalizeAttention(snapshot({ '2026-09-17': [] }));
  assert.deepEqual(data.daily, []);
  assert.deepEqual(data.weekly, []);
  assert.equal(data.periods.daily.available, true);
  assert.equal(data.periods.daily.complete, true);
  assert.equal(data.periods.daily.totalImpressions, 0);
  assert.equal(data.periods.weekly.available, true);
  assert.equal(data.periods.weekly.coveredDays, 1);
});
