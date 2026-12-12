// Refresh the offline chart using GeckoTerminal's public DRB/WETH pool.
const { readFileSync, renameSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { urls, candleUrl, normalizeCandles, normalizeTrades } = require('../src/assets/js/market-feed.js');

const file = join(__dirname, '../src/assets/data/market-snapshot.json');
// A few extra intervals keep the left edge visible during the current candle.
const resolutions = [[1, 364], [5, 292], [15, 676], [60, 724]];

async function read(url, normalize) {
  const request = () => fetch(url, { signal: AbortSignal.timeout(20000) });
  let response = await request();
  if (response.status === 429) {
    const retry = response.headers.get('retry-after');
    const wait = Math.max(60, Number(retry) || (Date.parse(retry) - Date.now()) / 1000 || 0);
    if (wait > 120) throw new Error('Provider rate limit: retry after ' + retry);
    console.warn('Provider rate limit: waiting', Math.ceil(wait), 'seconds');
    await delay(wait * 1000);
    response = await request();
  }
  if (!response.ok) throw new Error(`GeckoTerminal HTTP ${response.status} at ${url}`);
  const rows = normalize(await response.json());
  if (!rows.length) throw new Error('Empty market reading at ' + url);
  return { asOf: new Date().toISOString(), rows };
}

async function main() {
  const intervals = {};
  for (const [minutes, limit] of resolutions) {
    const { asOf, rows: candles } = await read(candleUrl({ minutes, limit }), normalizeCandles);
    const step = minutes * 60;
    if (candles.some(row => row.time % step || row.time > Date.parse(asOf) / 1000) ||
        candles.at(-1).time - candles[0].time < (limit - 4) * step) {
      throw new Error('Invalid or incomplete ' + minutes + '-minute candle window');
    }
    intervals[minutes] = { asOf, candles };
  }
  const { asOf: tradeAsOf, rows: trades } = await read(urls.trades, normalizeTrades);
  if (trades.some(row => row.time > Date.parse(tradeAsOf) / 1000 || !row.tx || !(row.amount > 0))) {
    throw new Error('Invalid trade reading');
  }
  const previous = JSON.parse(readFileSync(file, 'utf8'));
  const previousIntervals = previous.intervals || { [previous.minutes]: previous };
  for (const [minutes, saved] of Object.entries(previousIntervals)) {
    if (intervals[minutes].candles.at(-1).time < saved.candles.at(-1).time) {
      throw new Error('Provider returned older ' + minutes + '-minute candles');
    }
  }
  if (trades[0].time < previous.trades[0]?.time) throw new Error('Provider returned older trades');
  const { asOf, candles } = intervals[5];
  const snapshot = { minutes: 5, asOf, candles: candles.slice(-96), tradeAsOf, trades, intervals };
  // Publish the capture as one file only after every input has been validated.
  const temporary = file + '.' + process.pid + '.tmp';
  writeFileSync(temporary, JSON.stringify(snapshot) + '\n');
  renameSync(temporary, file);
  for (const [minutes, interval] of Object.entries(intervals)) {
    console.log(minutes + 'm:', interval.candles.length, 'candles checked', interval.asOf);
  }
  console.log(trades.length, 'swaps checked', tradeAsOf);
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
