const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeTrades, normalizeCandles, createPoller, tradeWindow, candleUrl, historicalWindow, urls } = require('../src/assets/js/market-feed.js');

const DRB = '0x3ec2156d4c0a9cbdab4a016633b7bcf6a8d68ea2';
const WETH = '0x4200000000000000000000000000000000000006';
const TX = '0x' + '1'.repeat(64);
const SENDER = '0x' + '2'.repeat(40);
const buy = {
  block_timestamp: '2026-11-23T11:32:04Z', tx_hash: TX, tx_from_address: SENDER,
  from_token_address: WETH, to_token_address: DRB, kind: 'sell',
  to_token_amount: '570', from_token_amount: '0.01', price_to_in_usd: '0.0001', price_from_in_usd: '2000',
};
const resource = (id, attrs) => ({ id, type: 'trade', attributes: attrs });
const candles = list => ({ data: { attributes: { ohlcv_list: list } }, meta: { base: { address: DRB }, quote: { address: WETH } } });

test('published Movement refresh uses validated original post IDs, dates, authors and links', () => {
  const { normalizePosts, urls } = require('../src/assets/js/market-feed.js');
  const row = { id: '2124829641470869777', createdAt: '2026-11-23T11:37:18.000Z',
    text: 'Original $DRB post', authorUsername: 'drb', engagement: 0, url: 'https://example.com' };
  const rows = normalizePosts({ posts: [row, { ...row, authorUsername: 'bad/handle' }, { ...row, id: 'no' }] });
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], { ...row, url: 'https://x.com/drb/status/2124829641470869777' });
  const portrait = 'https://pbs.twimg.com/profile_images/123/creator_normal.jpg';
  const withPortrait = authorAvatar => normalizePosts({ posts: [{ ...row, authorAvatar }] })[0].authorAvatar;
  assert.equal(withPortrait(portrait), portrait);
  assert.equal(withPortrait('https://pbs.twimg.com.example.com/profile_images/123/creator.jpg'), undefined);
  assert.equal(withPortrait('https://pbs.twimg.com/media/unrelated.jpg'), undefined);
  assert.throws(() => normalizePosts({}), /post/i);
  assert.match(urls.posts, /^https:\/\/raw\.githubusercontent\.com\/DRBTaskForce\/drbtaskforce\.github\.io\/main\/src\/_data\/movement\.json$/);
});

test('saved market feed covers the selectable horizons and the homepage ships a compact quote', () => {
  const snapshot = require('../src/assets/data/market-snapshot.json');
  for (const [minutes, hours] of [[1, 6], [5, 24], [15, 168], [60, 720]]) {
    const { candles, asOf } = snapshot.intervals[minutes];
    assert.ok(candles.at(-1).time - candles[0].time >= hours * 3600);
    assert.ok(candles.at(-1).time <= Date.parse(asOf) / 1000);
    assert.ok(candles.every((bar, i) => bar.time % (minutes * 60) === 0 &&
      (i === 0 || candles[i - 1].time < bar.time) &&
      bar.low > 0 && bar.low <= Math.min(bar.open, bar.close) &&
      bar.high >= Math.max(bar.open, bar.close) && bar.volume >= 0));
  }
  assert.ok(snapshot.trades[0].time <= Date.parse(snapshot.tradeAsOf) / 1000);
  const strip = require('../src/_data/marketStrip.js')();
  const latest = snapshot.intervals[1].candles.at(-1);
  assert.equal(strip.time, latest.time);
  assert.equal(strip.close, latest.close);
  assert.equal(strip.candles.length, 24);
  assert.ok(JSON.stringify(strip).length < 2048);
});

test('token direction determines side, DRB amount and USD price for every distinct swap log', () => {
  const sell = { ...buy, from_token_address: DRB.toUpperCase(), to_token_address: WETH,
    from_token_amount: '2100', price_from_in_usd: '0.0002', tx_from_address: null, kind: 'buy' };
  const rows = normalizeTrades({ data: [resource('log1', buy), resource('log2', sell), resource('log1', buy),
    resource('unrelated', { ...buy, from_token_address: SENDER })] });
  assert.equal(rows.length, 2);
  const [a, b] = ['log1', 'log2'].map(id => rows.find(row => row.id === id));
  assert.deepEqual([a.side, a.amount, a.price, a.address, a.tx], ['buy', 570, 0.0001, SENDER, TX]);
  assert.equal(a.time, 1795433524);
  assert.deepEqual([b.side, b.amount, b.price, b.address, b.tx], ['sell', 2100, 0.0002, null, TX]);
  assert.equal(normalizeTrades({ data: [resource('3', { ...buy, tx_hash: 'invalid', tx_from_address: 'invalid',
    price_to_in_usd: null, to_token_amount: '' })] })[0].price, null);
  assert.throws(() => normalizeTrades({}), /trade/i);
  assert.deepEqual(normalizeTrades({ data: [] }), []);
});

test('historical chart queries use the requested candle interval and an exclusive Unix seconds cursor', () => {
  for (const [minutes, timeframe, aggregate] of [[1, 'minute', '1'], [5, 'minute', '5'], [15, 'minute', '15'], [60, 'hour', '1']]) {
    const url = new URL(candleUrl({ minutes, before: 1795420000, limit: 280 }));
    assert.equal(url.pathname, '/api/v2/networks/base/pools/0x5116773e18a9c7bb03ebb961b38678e45e238923/ohlcv/' + timeframe);
    assert.equal(url.searchParams.get('aggregate'), aggregate);
    assert.equal(url.searchParams.get('before_timestamp'), '1795420000');
    assert.equal(url.searchParams.get('limit'), '280');
    assert.equal(url.searchParams.get('token'), DRB);
    assert.equal(url.searchParams.get('currency'), 'usd');
  }
  assert.equal(new URL(candleUrl()).searchParams.has('before_timestamp'), false);
});

test('newest-first swaps preserve source ordering within a block and only expose valid addresses', () => {
  const older = { ...buy, block_timestamp: '2026-11-23T11:30:00Z' };
  const [first, second, third] = normalizeTrades({ data: [
    resource('older', older),
    resource('new-a', { ...buy, tx_hash: 'invalid', tx_from_address: 'invalid', volume_in_usd: '12.3' }),
    resource('new-b', buy),
    resource('bad-time', { ...buy, block_timestamp: null }),
  ] });
  assert.deepEqual([first.id, second.id, third.id], ['new-a', 'new-b', 'older']);
  assert.deepEqual([first.address, first.tx, first.volume], [null, null, 12.3]);
});

test('a GeckoTerminal swap shares its base transaction and log identity with archive replay', () => {
  const tx = '0x60c27ab6ce45b90aaf0220b477ea6ed581d6a169241d28ede83ea4fe6aaadadf';
  const attrs = { ...buy, block_number: 61224910, tx_hash: tx };
  const rows = normalizeTrades({ data: [
    resource('base_61224910_' + tx + '_89_1795435453', attrs),
    resource('base_61224910_' + tx + '_89_1795435499', attrs),
    resource('base_61224910_' + tx + '_127_1795435453', attrs),
  ] });
  assert.deepEqual(rows.map(row => row.id), [tx + '-0x59', tx + '-0x7f']);
});

test('candle rows use ascending unique Unix seconds and reject non-finite prices or impossible OHLC ranges', () => {
  const valid = [1700000100, '5', 9, 4, '7', 0];
  assert.deepEqual(normalizeCandles(candles([[1700000400, 8, 10, 8, 9, 5], valid, valid,
    [1700000700, 5, 4, 3, 8, 0], [1700001000, null, 5, 1, 2, 3], [1700001300, 7, 8, 4, 5, Infinity]])), [
    { time: 1700000100, open: 5, high: 9, low: 4, close: 7, volume: 0 },
    { time: 1700000400, open: 8, high: 10, low: 8, close: 9, volume: 5 },
  ]);
  assert.throws(() => normalizeCandles(candles([[1, 2, 3]])), /candle/i);
  assert.deepEqual(normalizeCandles(candles([])), []);
  const wrong = candles([valid]);
  wrong.meta.base.address = SENDER;
  assert.throws(() => normalizeCandles(wrong), /pair|pool/i);
  const chart = new URL(urls.candles);
  assert.equal(chart.searchParams.get('aggregate'), '5');
  assert.equal(chart.searchParams.get('limit'), '96');
  assert.equal(chart.searchParams.get('currency'), 'usd');
  assert.equal(chart.searchParams.get('token'), DRB);
  assert.equal(new URL(urls.trades).pathname.split('/').pop(), 'trades');
});

test('filter pagination exposes all matching trades while preserving its requested size', () => {
  const rows = Array.from({ length: 70 }, (_, i) => ({ id: i, side: i % 2 ? 'buy' : 'sell' }));
  assert.deepEqual(tradeWindow(rows, 'buy', 15), { rows: rows.filter(row => row.side === 'buy').slice(0, 15), total: 35 });
  assert.equal(tradeWindow(rows, 'all', 30).rows.length, 30);
  assert.equal(tradeWindow(rows, 'sell', 45).rows.length, 35);
});

test('polling coalesces requests, resumes on schedule and suppresses late responses from hidden pages', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const requests = [], results = [], failures = [];
  const poll = createPoller(30000, signal => new Promise((resolve, reject) => requests.push({ signal, resolve, reject })),
    data => results.push(data), () => failures.push('failed'));
  const flush = async () => { await new Promise(resolve => setImmediate(resolve)); };
  poll.resume();
  poll.resume();
  assert.equal(requests.length, 1);
  poll.pause();
  assert.equal(requests[0].signal.aborted, true);
  requests[0].resolve('late');
  await flush();
  t.mock.timers.tick(60000);
  assert.equal(requests.length, 1);
  poll.resume();
  requests[1].resolve('fresh');
  await flush();
  t.mock.timers.tick(29999);
  assert.equal(requests.length, 2);
  t.mock.timers.tick(1);
  requests[2].reject(new Error('provider down'));
  await flush();
  assert.deepEqual(results, ['fresh']);
  assert.deepEqual(failures, ['failed']);
  poll.pause();
});

test('a hung price request times out and the next scheduled refresh can recover', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = [], errors = [], values = [];
  const poll = createPoller(30000, signal => new Promise(resolve => pending.push({ signal, resolve })),
    value => values.push(value), error => errors.push(error));
  poll.resume();
  t.mock.timers.tick(15000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pending[0].signal.aborted, true);
  assert.equal(errors.length, 1);
  t.mock.timers.tick(30000);
  pending[0].resolve('late');
  pending[1].resolve('recovered');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(values, ['recovered']);
  poll.pause();
});

test('historical windows select exactly five minutes of pool swaps, preserving log identity and WETH execution values', async () => {
  // This chain moved from two-second blocks to five blocks per second.
  const epoch = 1795000000;
  const timestamp = n => epoch + (n < 500 ? n * 2 : 1000 + Math.floor((n - 500) / 5));
  const hex = n => '0x' + n.toString(16);
  const word = n => BigInt.asUintN(256, n).toString(16).padStart(64, '0');
  const pool = '0x5116773e18a9c7bb03ebb961b38678e45e238923';
  const topic = '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67';
  const unit = 10n ** 18n;
  const records = [
    [1999, 1, -40n * unit, 2n * unit],
    [2000, 1, -60n * unit, 3n * unit],
    [2000, 2, 80n * unit, -2n * unit],
    [3499, 3, -50n * unit, unit],
    [3500, 4, -40n * unit, 2n * unit],
  ].map(([block, index, drb, weth]) => ({
    address: pool, topics: [topic], transactionHash: TX, logIndex: hex(index),
    blockNumber: hex(block), blockHash: '0x' + block.toString(16).padStart(64, '0'),
    blockTimestamp: hex(timestamp(block)), removed: false,
    data: '0x' + [drb, weth, 0n, 0n, 0n].map(word).join(''),
  }));
  // Make one trade rely on a block lookup, as blockTimestamp is optional in the RPC protocol.
  delete records[3].blockTimestamp;
  records[3].transactionHash = '0x' + '3'.repeat(64);
  const rpc = async (_, options) => {
    const read = ({ id, method, params }) => {
      let result;
      if (method === 'eth_getBlockByNumber') {
        const n = params[0] === 'latest' ? 10000 : Number(params[0]);
        result = { number: hex(n), timestamp: hex(timestamp(n)), hash: '0x' + n.toString(16).padStart(64, '0') };
      } else if (method === 'eth_getLogs') {
        const [query] = params;
        assert.equal(query.address, pool);
        assert.deepEqual(query.topics, [topic]);
        result = records.filter(record => Number(record.blockNumber) >= Number(query.fromBlock) && Number(record.blockNumber) <= Number(query.toBlock));
      } else if (method === 'eth_getTransactionReceipt') {
        const log = records.find(record => record.transactionHash === params[0] && Number(record.blockNumber) >= 2000);
        result = { from: SENDER, blockHash: log.blockHash, transactionHash: params[0] };
      } else throw new Error('Unexpected method ' + method);
      return { jsonrpc: '2.0', id, result };
    };
    const request = JSON.parse(options.body);
    const response = Array.isArray(request) ? request.map(read).reverse() : read(request);
    return { ok: true, async json() { return response; } };
  };
  const start = epoch + 1300;
  const window = await historicalWindow({ start }, rpc);
  assert.deepEqual([window.start, window.end], [start, start + 300]);
  assert.equal(new Set(window.trades.map(row => row.id)).size, 3);
  assert.deepEqual(window.trades.map(row => [row.time, row.side, row.amount, row.amountWeth, row.priceWeth, row.price, row.volume, row.address]), [
    [start + 299, 'buy', 50, 1, 0.02, null, null, SENDER],
    [start, 'sell', 80, 2, 0.025, null, null, SENDER],
    [start, 'buy', 60, 3, 0.05, null, null, SENDER],
  ]);
});
