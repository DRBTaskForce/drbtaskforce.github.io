(function () {
  'use strict';

  const DRB = '0x3ec2156d4c0a9cbdab4a016633b7bcf6a8d68ea2';
  const WETH = '0x4200000000000000000000000000000000000006';
  const POOL = '0x5116773e18a9c7bb03ebb961b38678e45e238923';
  const poolUrl = 'https://api.geckoterminal.com/api/v2/networks/base/pools/' + POOL;

  function candleUrl({ minutes = 5, before, limit = 96 } = {}) {
    if (![1, 5, 15, 60].includes(minutes)) throw new RangeError('Unsupported candle interval');
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new RangeError('Invalid candle limit');
    const hour = minutes === 60;
    const url = new URL(poolUrl + '/ohlcv/' + (hour ? 'hour' : 'minute'));
    url.searchParams.set('aggregate', String(hour ? 1 : minutes));
    url.searchParams.set('limit', String(limit));
    url.searchParams.set('currency', 'usd');
    url.searchParams.set('token', DRB);
    if (before != null) {
      if (!Number.isSafeInteger(before) || before <= 0) throw new RangeError('Invalid candle cursor');
      url.searchParams.set('before_timestamp', String(before));
    }
    return url.href;
  }

  const urls = { candles: candleUrl(), trades: poolUrl + '/trades',
    posts: 'https://raw.githubusercontent.com/DRBTaskForce/drbtaskforce.github.io/main/src/_data/movement.json' };

  function normalizePosts(payload) {
    if (!Array.isArray(payload?.posts)) throw new Error('Invalid published post feed');
    const rows = [];
    for (const post of payload.posts) {
      if (!post || typeof post.id !== 'string' || !/^\d{1,20}$/.test(post.id) ||
          typeof post.authorUsername !== 'string' || !/^\w{1,15}$/.test(post.authorUsername) ||
          typeof post.text !== 'string' || !post.text.trim() || !Number.isFinite(Date.parse(post.createdAt))) continue;
      const { id, text, createdAt, authorUsername } = post;
      const engagement = Number.isSafeInteger(post.engagement) && post.engagement >= 0 ? post.engagement : null;
      const row = { id, text, createdAt, authorUsername, engagement, url: 'https://x.com/' + authorUsername + '/status/' + id };
      if (typeof post.authorAvatar === 'string' && /^https:\/\/pbs\.twimg\.com\/profile_images\//.test(post.authorAvatar)) {
        row.authorAvatar = post.authorAvatar;
      }
      rows.push(row);
    }
    if (payload.posts.length && !rows.length) throw new Error('No valid published posts');
    return rows;
  }
  function normalizeCreatorPosts(cache) {
    if (!cache?.posts || Array.isArray(cache.posts) || typeof cache.posts !== 'object') {
      throw new Error('Invalid public creator cache');
    }
    const posts = [];
    for (const { post, user } of Object.values(cache.posts)) {
      if (!post || !user || post.referenced_tweets?.some(ref => ref.type === 'retweeted')) continue;
      const counts = ['like_count', 'reply_count', 'retweet_count', 'quote_count'].map(key => post.public_metrics?.[key]);
      posts.push({ id: post.id, text: post.note_tweet?.text || post.text, createdAt: post.created_at,
        authorUsername: user.username, authorAvatar: user.profile_image_url,
        engagement: counts.every(Number.isSafeInteger) ? counts.reduce((a, b) => a + b, 0) : null });
    }
    return normalizePosts({ posts });
  }
  function nonnegative(value) {
    if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : null;
  }

  function normalizeCandles(payload) {
    const list = payload?.data?.attributes?.ohlcv_list;
    if (!Array.isArray(list)) throw new Error('Invalid candle response');
    if (payload.meta?.base?.address?.toLowerCase() !== DRB || payload.meta?.quote?.address?.toLowerCase() !== WETH) {
      throw new Error('Unexpected candle pool');
    }
    const candles = new Map();
    for (const row of list) {
      if (!Array.isArray(row) || row.length < 6) continue;
      const [time, open, high, low, close, volume] = row.slice(0, 6).map(nonnegative);
      if (!Number.isSafeInteger(time) || time <= 0 || !open || !high || !low || !close || volume === null) continue;
      if (low > Math.min(open, close) || high < Math.max(open, close)) continue;
      if (!candles.has(time)) candles.set(time, { time, open, high, low, close, volume });
    }
    if (list.length && !candles.size) throw new Error('No usable candle records');
    return Array.from(candles.values()).sort((a, b) => a.time - b.time);
  }

  function normalizeTrades(payload) {
    if (!Array.isArray(payload?.data)) throw new Error('Invalid trade response');
    const trades = new Map();
    for (const item of payload.data) {
      const attrs = item?.attributes;
      if (!attrs || !item.id) continue;
      const from = attrs.from_token_address?.toLowerCase();
      const to = attrs.to_token_address?.toLowerCase();
      const buy = from === WETH && to === DRB;
      if (!buy && !(from === DRB && to === WETH)) continue;
      const time = Date.parse(attrs.block_timestamp) / 1000;
      if (!Number.isFinite(time) || time <= 0) continue;
      const address = /^0x[0-9a-f]{40}$/i.test(attrs.tx_from_address) ? attrs.tx_from_address : null;
      const tx = /^0x[0-9a-f]{64}$/i.test(attrs.tx_hash) ? attrs.tx_hash : null;
      const log = /^base_(\d+)_(0x[0-9a-f]{64})_(\d+)_(\d+)$/i.exec(item.id);
      const anchored = log && tx && Number(log[1]) === attrs.block_number &&
        log[2].toLowerCase() === tx.toLowerCase() && Number.isSafeInteger(Number(log[3]));
      const id = anchored ? tx.toLowerCase() + '-' + hex(Number(log[3])) : item.id;
      if (trades.has(id)) continue;
      const amount = nonnegative(buy ? attrs.to_token_amount : attrs.from_token_amount);
      const amountWeth = nonnegative(buy ? attrs.from_token_amount : attrs.to_token_amount);
      trades.set(id, {
        id, time: Math.floor(time), side: buy ? 'buy' : 'sell',
        amount, price: nonnegative(buy ? attrs.price_to_in_usd : attrs.price_from_in_usd),
        volume: nonnegative(attrs.volume_in_usd), address, tx, amountWeth,
        priceWeth: amount > 0 && amountWeth !== null ? amountWeth / amount : null,
      });
    }
    return Array.from(trades.values()).sort((a, b) => b.time - a.time);
  }

  function tradeWindow(trades, side, limit) {
    const filtered = side === 'all' ? trades : trades.filter(trade => trade.side === side);
    return { rows: filtered.slice(0, limit), total: filtered.length };
  }

  const swapTopic = '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67';
  const rpcUrl = 'https://base.gateway.tenderly.co';
  const hex = number => '0x' + number.toString(16);

  async function historicalWindow({ start, signal }, fetcher = fetch) {
    if (!Number.isSafeInteger(start) || start <= 0) throw new RangeError('Invalid historical start time');
    const end = start + 300;

    async function rpc(calls) {
      const body = calls.map(([method, params], id) => ({ jsonrpc: '2.0', id, method, params }));
      const response = await fetcher(rpcUrl, {
        method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body.length === 1 ? body[0] : body),
      });
      if (!response.ok) throw new Error('Historical Base RPC unavailable');
      const payload = await response.json();
      const byId = new Map([].concat(payload).map(row => [row?.id, row]));
      return body.map(({ id }) => {
        const row = byId.get(id);
        if (!row || row.error || !('result' in row)) throw new Error('Historical Base RPC could not complete the request');
        return row.result;
      });
    }

    const blocks = new Map();
    function blockAt(height) {
      if (!blocks.has(height)) {
        const tag = height === 'latest' ? height : hex(height);
        const block = rpc([['eth_getBlockByNumber', [tag, false]]]).then(([raw]) => {
          const number = Number(raw?.number), time = Number(raw?.timestamp);
          if (!Number.isSafeInteger(number) || !Number.isSafeInteger(time) || time <= 0 ||
              (height !== 'latest' && number !== height)) throw new Error('Missing historical block');
          return { number, time, hash: raw.hash };
        });
        blocks.set(height, block);
      }
      return blocks.get(height);
    }

    const head = await blockAt('latest');
    if (end > head.time) throw new RangeError('The full historical interval is not yet available');
    blocks.set(head.number, Promise.resolve(head));

    // Use the local cadence to jump between eras. Verify both ends using chain
    // timestamps. Base can put multiple blocks in one Unix second.
    async function outerBlock(target, before) {
      let low = 0, high = head.number, height = high;
      for (let attempt = 0; attempt < 36; attempt++) {
        const block = await blockAt(height);
        const delta = target - block.time;
        if ((before && delta > 0 && delta <= 10) || (!before && delta <= 0 && delta >= -10)) return height;
        if (height === 0 && delta <= 0) throw new RangeError('Requested interval precedes Base history');
        if (delta > 0) low = height;
        else high = height;
        if (high - low <= 1) return before ? low : high;
        const sampleHeight = height >= 500 ? height - 500 : Math.min(head.number, height + 500);
        const sample = await blockAt(sampleHeight);
        const rate = (height - sample.number) / (block.time - sample.time);
        const estimate = Math.round(height + (delta + (before ? -2 : 2)) * rate);
        height = Number.isSafeInteger(estimate) && estimate > low && estimate < high && attempt % 4 !== 3
          ? estimate : Math.floor((low + high) / 2);
      }
      throw new Error('Unable to resolve historical block range');
    }

    const [first, last] = await Promise.all([outerBlock(start, true), outerBlock(end, false)]);
    if (last < first || last - first > 5000) throw new Error('Unexpected five-minute block range');
    const queries = [];
    for (let from = first; from <= last; from += 1000) {
      queries.push(['eth_getLogs', [{ address: POOL, topics: [swapTopic],
        fromBlock: hex(from), toBlock: hex(Math.min(from + 999, last)) }]]);
    }
    const pages = await rpc(queries);
    if (!pages.every(Array.isArray)) throw new Error('Missing historical swap logs');
    const trades = new Map();
    for (const log of pages.flat()) {
      if (log?.removed) continue;
      if (log?.address?.toLowerCase() !== POOL || log.topics?.[0] !== swapTopic ||
          !/^0x[0-9a-f]{320}$/i.test(log.data) || !/^0x[0-9a-f]{64}$/i.test(log.transactionHash) ||
          !/^0x[0-9a-f]+$/i.test(log.logIndex) || !/^0x[0-9a-f]+$/i.test(log.blockNumber)) {
        throw new Error('Invalid historical swap log');
      }
      const number = Number(log.blockNumber);
      let time;
      if (log.blockTimestamp) time = Number(log.blockTimestamp);
      else {
        const block = await blockAt(number);
        if (block.hash !== log.blockHash) throw new Error('Historical block changed during lookup');
        time = block.time;
      }
      if (!Number.isSafeInteger(time)) throw new Error('Missing swap timestamp');
      if (time < start || time >= end) continue;
      // In this pool token0 is DRB and token1 is WETH, both with 18 decimals.
      // Signed event deltas are transfers into (+) or out of (-) the pool.
      const drb = BigInt.asIntN(256, BigInt('0x' + log.data.slice(2, 66)));
      const weth = BigInt.asIntN(256, BigInt('0x' + log.data.slice(66, 130)));
      if (!drb || !weth || (drb > 0n) === (weth > 0n)) continue;
      const amount = Math.abs(Number(drb)) / 1e18, amountWeth = Math.abs(Number(weth)) / 1e18;
      const tx = log.transactionHash, index = Number(log.logIndex);
      const id = tx.toLowerCase() + '-' + hex(index);
      trades.set(id, { id, time, side: drb < 0n ? 'buy' : 'sell', amount, amountWeth,
        priceWeth: amountWeth / amount, price: null, volume: null, address: null, tx,
        blockNumber: number, blockHash: log.blockHash, logIndex: index });
    }
    const hashes = Array.from(new Set(Array.from(trades.values(), trade => trade.tx)));
    const receipts = new Map();
    for (let i = 0; i < hashes.length; i += 10) {
      const chunk = hashes.slice(i, i + 10);
      try {
        const results = await rpc(chunk.map(hash => ['eth_getTransactionReceipt', [hash]]));
        for (const receipt of results) {
          if (receipt && /^0x[0-9a-f]{40}$/i.test(receipt.from)) receipts.set(receipt.transactionHash, receipt);
        }
      } catch (error) {
        if (signal?.aborted) throw error;
        // A receipt lookup is optional. The pool event itself proves the swap.
      }
    }
    const rows = Array.from(trades.values()).sort((a, b) => b.blockNumber - a.blockNumber || b.logIndex - a.logIndex);
    for (const trade of rows) {
      const receipt = receipts.get(trade.tx);
      if (receipt && receipt.blockHash === trade.blockHash) trade.address = receipt.from;
    }
    return { start, end, trades: rows };
  }

  function createPoller(interval, fetcher, onSuccess, onError) {
    let active = false;
    let controller = null;
    let timer;
    function finish(request) {
      if (controller !== request) return;
      clearTimeout(timer);
      controller = null;
      if (active) timer = setTimeout(refresh, interval);
    }
    async function refresh() {
      const request = new AbortController();
      controller = request;
      timer = setTimeout(() => {
        request.abort();
        finish(request);
        onError(new Error('Market feed request timed out'));
      }, 15000);
      try {
        const data = await fetcher(request.signal);
        if (!request.signal.aborted) onSuccess(data);
      } catch (error) {
        if (!request.signal.aborted) onError(error);
      } finally {
        finish(request);
      }
    }
    return {
      resume() {
        if (active) return;
        active = true;
        refresh();
      },
      pause() {
        active = false;
        clearTimeout(timer);
        controller?.abort();
        controller = null;
      },
    };
  }

  const feed = { urls, candleUrl, normalizeCandles, normalizeTrades, normalizePosts, normalizeCreatorPosts, tradeWindow, createPoller, historicalWindow };
  if (typeof module !== 'undefined' && module.exports) module.exports = feed;
  if (typeof window !== 'undefined') window.DRBMarketFeed = feed;
})();
