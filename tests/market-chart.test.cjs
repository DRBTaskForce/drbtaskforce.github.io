const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = path.join(__dirname, '../src/assets/js/market.js');
const market = fs.existsSync(source) ? require(source) : {};
const bar = (time, close) => ({ time, open: close, high: close, low: close, close, volume: 40 });

test('RSI uses Wilder smoothing after fourteen changes and MACD seeds its moving averages', () => {
  assert.equal(typeof market.indicators, 'function');
  const bars = Array.from({ length: 40 }, (_, i) => bar(i * 60, i + 1));
  const result = market.indicators(bars);
  assert.equal(result.rsi[0].time, 14 * 60);
  assert.equal(result.rsi[0].value, 100);
  assert.deepEqual(result.macd[0], { time: 25 * 60, value: 7 });
  assert.deepEqual(result.signal[0], { time: 33 * 60, value: 7 });
  assert.deepEqual(market.indicators(bars.slice(0, 5)), { rsi: [], macd: [], signal: [] });
  assert.equal(market.indicators(bars.map(x => bar(x.time, 2))).rsi[0].value, 50);
});

test('overlapping live candles replace old closes while keeping unique chronological history', () => {
  assert.equal(typeof market.mergeCandles, 'function');
  assert.deepEqual(market.mergeCandles([bar(900, 8), bar(1200, 9)], [bar(600, 5), bar(900, 7)]),
    [bar(600, 5), bar(900, 7), bar(1200, 9)]);
});

test('posts during price gaps retain their interval without creating a trade or shifting adjacent counts', () => {
  const candles = [bar(3600, 1), bar(14400, 2)];
  const posts = [3599, 3600, 7199, 7200, 7201, 10800, 14399, 14400, 18000];
  assert.deepEqual(market.postTimeline(candles, posts, 3600), [
    candles[0], { time: 7200 }, { time: 10800 }, candles[1], { time: 18000 },
  ]);
});
