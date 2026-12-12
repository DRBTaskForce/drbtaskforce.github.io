#!/usr/bin/env node
/**
 * Fetches $DRB, WETH, USDC, and native ETH fee wallet data + historical prices,
 * writes to src/_data/wallet.json. No API key required.
 *
 * Data sources:
 *   - Base RPC             — balances at one verified block
 *   - DexScreener          — current DRB and ETH USD pool prices
 *   - Blockscout Base API  — wallet transfer history
 *   - GeckoTerminal API    — DRB/WETH daily price history
 *   - Kraken public API    — ETH/USD daily price history
 *
 * Usage:
 *   node scripts/fetch-wallet-data.mjs             # full historical rebuild
 *   node scripts/fetch-wallet-data.mjs --incremental  # fast daily update (new transfers + last 8 days of prices)
 */

import { writeFileSync, readFileSync, existsSync, renameSync, unlinkSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import recordWethReceipts from './weth-receipts.cjs';
import fetchWethReceiptsRpc from './weth-receipts-rpc.cjs';
import freshness from '../src/assets/js/data-freshness.js';
import fetchWethHistoryV2 from './weth-history-v2.cjs';
import walletObservation from './wallet-observation.cjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

const WALLET_ADDRESS = "0xb1058c959987e3513600eb5b4fd82aeee2a0e4f9";
const DRB_CONTRACT   = "0x3ec2156d4c0a9cbdab4a016633b7bcf6a8d68ea2";
const WETH_CONTRACT  = "0x4200000000000000000000000000000000000006";
const USDC_CONTRACT  = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const DRB_POOL       = "0x5116773e18a9c7bb03ebb961b38678e45e238923"; // DRB/WETH pool on Base
const ETH_POOL       = "0xd0b53d9277642d899df5c87a3966a349a798f224";
const BASE_RPC       = "https://mainnet.base.org";
const TOKEN_DECIMALS = 18;
const USDC_DECIMALS  = 6;
const BLOCKSCOUT_API = "https://base.blockscout.com/api";
const OUTPUT_PATH    = join(__dirname, "../src/_data/wallet.json");
const OBSERVATION_PATH = join(__dirname, '../src/_data/walletObservation.json');
const RECEIPTS_PATH = join(__dirname, '../src/_data/wethReceipts.json');
const RECEIPT_REVIEW_PATH = join(__dirname, '../data/weth-receipt-review.json');
const INDEXER_PENDING_MESSAGE = "Some internal transactions within this block range have not yet been processed";

class IndexerPendingError extends Error {}
class HistoryUnavailableError extends Error {}

// ---------------------------------------------------------------------------
// Resilient fetch — retries transient 5xx / 429 / network errors with
// exponential backoff + jitter. Permanent errors (4xx) are returned as-is so
// the existing `if (!res.ok) throw` checks still surface them.
// ---------------------------------------------------------------------------

async function fetchWithRetry(url, options = {}, { retries = 5, baseDelay = 1000, timeoutMs = 30000 } = {}) {
  const label = typeof url === "string" ? url : url.toString();
  for (let attempt = 0; ; attempt++) {
    const controller = new AbortController();
    let timer;
    try {
      // Read JSON inside the deadline: receiving headers alone is not completion.
      const res = await Promise.race([
        (async () => {
          const response = await fetch(url, { ...options, signal: controller.signal });
          const body = response.ok ? await response.json() : null;
          if (!response.ok) await response.body?.cancel();
          return { ok: response.ok, status: response.status, json: async () => body };
        })(),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error(`Request timed out after ${timeoutMs}ms: ${label}`));
          }, timeoutMs);
        }),
      ]);
      clearTimeout(timer);
      if ((res.status >= 500 || res.status === 429) && attempt < retries) {
        const delay = baseDelay * 2 ** attempt + Math.floor(Math.random() * 500);
        console.warn(`HTTP ${res.status} from ${label} — retry ${attempt + 1}/${retries} in ${delay}ms`);
        await new Promise(r => setTimeout(r, delay));
        continue;
      }
      return res;
    } catch (err) {
      clearTimeout(timer);
      if (attempt < retries) {
        const delay = baseDelay * 2 ** attempt + Math.floor(Math.random() * 500);
        console.warn(`Fetch failed for ${label}: ${err.message} — retry ${attempt + 1}/${retries} in ${delay}ms`);
        await new Promise(r => setTimeout(r, delay));
        continue;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}

// ---------------------------------------------------------------------------
// Blockscout rate-limited fetch — enforces a minimum gap between requests,
// then delegates to fetchWithRetry for 5xx/429/network resilience.
// ---------------------------------------------------------------------------

const BLOCKSCOUT_MIN_GAP_MS = 500;
let lastBlockscoutCallAt = 0;

async function blockscoutFetch(url) {
  const gap = BLOCKSCOUT_MIN_GAP_MS - (Date.now() - lastBlockscoutCallAt);
  if (gap > 0) await new Promise(r => setTimeout(r, gap));
  lastBlockscoutCallAt = Date.now();
  const response = await fetchWithRetry(url);
  if (response.status === 403 || response.status === 429) {
    const action = new URL(url).searchParams.get("action");
    const reason = response.status === 403 ? "history access denied" : "history request rate limited";
    throw new HistoryUnavailableError(`Blockscout ${action} HTTP ${response.status}: ${reason}. Saved history has been retained.`);
  }
  return response;
}

// ---------------------------------------------------------------------------
// Blockscout — token transfer history
// ---------------------------------------------------------------------------

async function fetchAllTransfers(contractAddress, fromBlock = 0, endBlock = 'latest') {
  const transfers = [];
  const pageSize = 10000;
  let page = 1;
  const seenPages = new Set();

  while (true) {
    if (page > 20) throw new Error('Incomplete history: page limit reached');
    const url = new URL(BLOCKSCOUT_API);
    url.searchParams.set("module", "account");
    url.searchParams.set("action", "tokentx");
    url.searchParams.set("contractaddress", contractAddress);
    url.searchParams.set("address", WALLET_ADDRESS);
    url.searchParams.set("startblock", fromBlock);
    url.searchParams.set("endblock", String(endBlock));
    url.searchParams.set("sort", "asc");
    url.searchParams.set("offset", pageSize);
    url.searchParams.set("page", page);

    const res = await blockscoutFetch(url.toString());
    if (!res.ok) throw new Error(`Blockscout HTTP error: ${res.status}`);
    const data = await res.json();

    if (data.status === "0") {
      if (data.message === "No transactions found" || data.message === "No token transfers found") break;
      throw new Error(`Blockscout tokentx status ${data.status}: ${data.message} — ${data.result}`);
    }

    if (data.status !== "1" || !Array.isArray(data.result)) throw new Error(`Blockscout tokentx status ${data.status}: ${data.message ?? "invalid transfer response"}`);
    const signature = JSON.stringify(data.result);
    if (seenPages.has(signature)) throw new Error('Incomplete token history: repeated page or page limit');
    seenPages.add(signature);
    transfers.push(...data.result);
    if (data.result.length < pageSize) break;
    page++;
  }

  return transfers;
}

// ---------------------------------------------------------------------------
// Blockscout — native ETH transaction history
// ---------------------------------------------------------------------------

async function fetchAllEthTxs(action, fromBlock = 0) {
  const txs = [];
  const pageSize = 10000;
  let page = 1;
  const seenPages = new Set();

  while (true) {
    if (page > 20) throw new Error(`Incomplete ${action} history: page limit reached`);
    const url = new URL(BLOCKSCOUT_API);
    url.searchParams.set("module", "account");
    url.searchParams.set("action", action); // "txlist" or "txlistinternal"
    url.searchParams.set("address", WALLET_ADDRESS);
    url.searchParams.set("startblock", fromBlock);
    url.searchParams.set("endblock", "latest");
    url.searchParams.set("sort", "asc");
    url.searchParams.set("offset", pageSize);
    url.searchParams.set("page", page);

    const res = await blockscoutFetch(url.toString());
    if (!res.ok) throw new Error(`Blockscout ${action} HTTP error: ${res.status}`);
    const data = await res.json();

    // Status 2 is a partial result, even when it contains hundreds of rows.
    // Keep it distinct from arbitrary API failures; never consume these rows.
    if (action === "txlistinternal" && data.status === "2" && Array.isArray(data.result)
      && data.message === INDEXER_PENDING_MESSAGE) {
      throw new IndexerPendingError(`Blockscout ${action} status 2: ${data.message}`);
    }

    if (data.status === "0") {
      if (data.message === "No transactions found") break;
      throw new Error(`Blockscout ${action} status ${data.status}: ${data.message} — ${data.result}`);
    }

    if (data.status !== "1" || !Array.isArray(data.result)) throw new Error(`Blockscout ${action} status ${data.status}: ${data.message ?? "invalid transaction response"}`);
    const signature = JSON.stringify(data.result);
    if (seenPages.has(signature)) throw new Error(`Incomplete ${action} history: repeated page`);
    seenPages.add(signature);
    txs.push(...data.result);
    if (data.result.length < pageSize) break;
    page++;
  }

  return txs;
}

// ---------------------------------------------------------------------------
// Current balances are independent of the historical indexer's progress.
// RPC balances share one block; spot USD prices are observations, not block data.
// ---------------------------------------------------------------------------

let rpcRequestId = 0;

async function baseRpc(method, params, endpoint = BASE_RPC) {
  const id = ++rpcRequestId;
  const response = await fetchWithRetry(endpoint, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  if (!response.ok) throw new Error(`Base RPC ${method} HTTP error: ${response.status}`);
  const data = await response.json();
  if (!data || data.jsonrpc !== "2.0" || data.id !== id || data.error != null || !Object.hasOwn(data, "result")) {
    throw new Error(`Invalid Base RPC ${method} response${data?.error?.message ? `: ${data.error.message}` : ""}`);
  }
  return data.result;
}

function rpcInteger(value, label, abiWord = false) {
  const pattern = abiWord ? /^0x[\da-fA-F]{64}$/ : /^0x[\da-fA-F]{1,64}$/;
  if (typeof value !== "string" || !pattern.test(value)) throw new Error(`Invalid Base RPC ${label} hex value`);
  return BigInt(value);
}

function validateBlock(block) {
  if (!block || typeof block.hash !== "string" || !/^0x[\da-fA-F]{64}$/.test(block.hash)) throw new Error("Invalid Base RPC block hash");
  const number = Number(rpcInteger(block.number, "block number"));
  if (!Number.isSafeInteger(number) || number < 0) throw new Error("Invalid Base RPC block number");
  return number;
}

async function fetchSpotPrice(pool, token) {
  const response = await fetchWithRetry(`https://api.dexscreener.com/latest/dex/pairs/base/${pool}`);
  if (!response.ok) throw new Error(`DexScreener ${pool} HTTP error: ${response.status}`);
  const data = await response.json();
  const pairs = Array.isArray(data?.pairs) ? data.pairs : data?.pair ? [data.pair] : [];
  const pair = pairs.find(p => p?.chainId === "base" && p.pairAddress?.toLowerCase() === pool
    && [p.baseToken?.address?.toLowerCase(), p.quoteToken?.address?.toLowerCase()].includes(token.toLowerCase()));
  const priceUsd = Number(pair?.priceUsd);
  if (!validPrice(priceUsd)) throw new Error(`Invalid DexScreener USD price for ${pool}`);
  if (pair.baseToken?.address?.toLowerCase() === token.toLowerCase()) return priceUsd;
  const priceNative = Number(pair.priceNative);
  const quoteUsd = priceUsd / priceNative;
  if (!validPrice(priceNative) || !validPrice(quoteUsd)) throw new Error(`Invalid DexScreener quote-token price for ${pool}`);
  return quoteUsd;
}

async function fetchCurrentSnapshot() {
  if (rpcInteger(await baseRpc("eth_chainId", []), "chain ID") !== 8453n) throw new Error("Base RPC returned the wrong chain ID");
  const block = await baseRpc("eth_getBlockByNumber", ["latest", false]);
  const blockNumber = validateBlock(block);
  const blockTag = `0x${blockNumber.toString(16)}`;
  const balanceOf = `0x70a08231${WALLET_ADDRESS.slice(2).padStart(64, "0")}`;
  const [drbRaw, wethRaw, usdcRaw, ethRaw, drbPrice, ethPrice] = await Promise.all([
    baseRpc("eth_call", [{ to: DRB_CONTRACT, data: balanceOf }, blockTag]),
    baseRpc("eth_call", [{ to: WETH_CONTRACT, data: balanceOf }, blockTag]),
    baseRpc("eth_call", [{ to: USDC_CONTRACT, data: balanceOf }, blockTag]),
    baseRpc("eth_getBalance", [WALLET_ADDRESS, blockTag]),
    fetchSpotPrice(DRB_POOL, DRB_CONTRACT), fetchSpotPrice(ETH_POOL, WETH_CONTRACT),
  ]);
  const confirmed = await baseRpc("eth_getBlockByNumber", [blockTag, false]);
  if (validateBlock(confirmed) !== blockNumber || confirmed.hash.toLowerCase() !== block.hash.toLowerCase()) {
    throw new Error("Base RPC block changed while reading balances; snapshot not published");
  }
  const rawBalances = Object.fromEntries(Object.entries({ drb: drbRaw, weth: wethRaw, usdc: usdcRaw, eth: ethRaw })
    .map(([asset, raw]) => [asset, String(rpcInteger(raw, `${asset} balance`, asset !== "eth"))]));
  const amounts = Object.fromEntries(Object.entries(rawBalances)
    .map(([asset, raw]) => [asset, Number(formatUnits(raw, asset === "usdc" ? USDC_DECIMALS : TOKEN_DECIMALS))]));
  const usd = amounts.drb * drbPrice + (amounts.weth + amounts.eth) * ethPrice + amounts.usdc;
  if ([...Object.values(amounts), usd, usd * 100].some(value => !Number.isFinite(value) || value < 0)) throw new Error("Invalid current wallet valuation");
  const observedAt = new Date().toISOString();
  return {
    date: observedAt.slice(0, 10), observedAt, blockNumber, blockHash: block.hash,
    source: "Base RPC", rawBalances, ...amounts, drbPrice, ethPrice, usd: Math.round(usd * 100) / 100,
  };
}

// ---------------------------------------------------------------------------
// Price history
// ---------------------------------------------------------------------------

/**
 * GeckoTerminal daily OHLCV for the DRB/WETH pool.
 * Returns {date → priceUsd} map (close price — GeckoTerminal returns USD).
 */
async function fetchDrbPriceHistory(limit = 1000) {
  const url = `https://api.geckoterminal.com/api/v2/networks/base/pools/${DRB_POOL}/ohlcv/day?limit=${limit}`;
  const res = await fetchWithRetry(url, { headers: { Accept: "application/json;version=20230302" } });
  if (!res.ok) throw new Error(`GeckoTerminal HTTP error: ${res.status}`);
  const data = await res.json();
  const candles = data.data?.attributes?.ohlcv_list ?? [];

  const result = {};
  for (const [ts, , , , close] of candles) {
    const date = new Date(ts * 1000).toISOString().slice(0, 10);
    result[date] = close; // DRB price in USD (GeckoTerminal OHLCV returns USD)
  }
  validatePrices(result, "DRB");
  return result;
}

/**
 * Kraken public API — ETH/USD daily close prices.
 * No API key required. Returns {date → priceUsd} map.
 */
async function fetchEthPriceHistory(days = 400) {
  const since = Math.floor(Date.now() / 1000) - days * 86400;
  const url = `https://api.kraken.com/0/public/OHLC?pair=ETHUSD&interval=1440&since=${since}`;
  const res = await fetchWithRetry(url);
  if (!res.ok) throw new Error(`Kraken HTTP error: ${res.status}`);
  const data = await res.json();
  if (data.error?.length) throw new Error(`Kraken API error: ${data.error.join(", ")}`);

  const candles = data.result?.XETHZUSD ?? data.result?.ETHUSD ?? [];
  const result = {};
  for (const [ts, , , , close] of candles) {
    const date = new Date(ts * 1000).toISOString().slice(0, 10);
    result[date] = Number(close);
  }
  validatePrices(result, "ETH");
  return result;
}

// ---------------------------------------------------------------------------
// Exact accounting. Chart rows are presentation only; never use their rounded
// balances or decimal totals as the opening state for a later run.
// ---------------------------------------------------------------------------

const LEDGER_VERSION = 1;

function toDateString(unixTimestamp) {
  return new Date(Number(unixTimestamp) * 1000).toISOString().slice(0, 10);
}

function formatUnits(rawValue, decimals = TOKEN_DECIMALS) {
  const big = BigInt(rawValue);
  const magnitude = big < 0n ? -big : big;
  const divisor = 10n ** BigInt(decimals);
  const fraction = (magnitude % divisor).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${big < 0n ? "-" : ""}${magnitude / divisor}${fraction ? `.${fraction}` : ""}`;
}

function addDelta(dailyNet, date, value) {
  dailyNet[date] = (dailyNet[date] ?? 0n) + value;
}

function cumulativeFromDeltas(dailyNet, decimals = TOKEN_DECIMALS) {
  const cumByDate = {};
  const sortedDates = Object.keys(dailyNet).sort();
  let balance = 0n;
  for (const date of sortedDates) {
    balance += BigInt(dailyNet[date]);
    if (balance < 0n) throw new Error(`Negative wallet balance on ${date}; transfer history is incomplete or inconsistent`);
    cumByDate[date] = Number(formatUnits(balance, decimals));
  }
  return { cumByDate, sortedDates, balance };
}

function buildCumulativeBalanceMap(transfers, incomingOnly = false, decimals = TOKEN_DECIMALS, replay = true) {
  const dailyNet = {};
  let totalIn = 0n, countIn = 0;
  for (const tx of transfers) {
    if (tx.isError === "1") continue;
    const date = toDateString(tx.timeStamp);
    const value = BigInt(tx.value);
    const incoming = tx.to?.toLowerCase() === WALLET_ADDRESS;
    const outgoing = tx.from?.toLowerCase() === WALLET_ADDRESS;
    // A self-transfer has two equal legs and is not external income.
    if (incoming && !outgoing) { totalIn += value; countIn++; }
    if (incoming && (!incomingOnly || !outgoing)) addDelta(dailyNet, date, value);
    if (outgoing && !incomingOnly) addDelta(dailyNet, date, -value);
  }
  return { dailyNet, totalIn, countIn, ...(replay ? cumulativeFromDeltas(dailyNet, decimals) : {}) };
}

function buildCumulativeEthBalanceMap(normalTxs, internalTxs, replay = true) {
  const dailyNet = {};
  let totalIn = 0n, countIn = 0;
  let missingL1FeeTransactions = 0;
  function applyValue(tx) {
    if (tx.isError === "1" || tx.txreceipt_status === "0") return;
    const date = toDateString(tx.timeStamp);
    const value = BigInt(tx.value || "0");
    const incoming = tx.to?.toLowerCase() === WALLET_ADDRESS;
    const outgoing = tx.from?.toLowerCase() === WALLET_ADDRESS;
    if (incoming && !outgoing && value > 0n) { totalIn += value; countIn++; }
    if (incoming) addDelta(dailyNet, date, value);
    if (outgoing) addDelta(dailyNet, date, -value);
  }
  for (const tx of normalTxs) {
    applyValue(tx);
    if (tx.from?.toLowerCase() === WALLET_ADDRESS) {
      // Failed execution still pays fees. Base's supplied L1 fee is separate
      // from execution gas. If the provider omits it we cannot infer it.
      const gasCost = BigInt(tx.gasUsed || "0") * BigInt(tx.gasPrice || "0");
      const l1Fee = BigInt(tx.l1Fee || "0");
      if (tx.l1Fee == null || tx.l1Fee === "") missingL1FeeTransactions++;
      addDelta(dailyNet, toDateString(tx.timeStamp), -gasCost - l1Fee);
    }
  }
  for (const tx of internalTxs) applyValue(tx);
  return { dailyNet, totalIn, countIn, missingL1FeeTransactions, ...(replay ? cumulativeFromDeltas(dailyNet) : {}) };
}

function mergeAsset(previous, delta, decimals = TOKEN_DECIMALS) {
  const dailyNet = Object.fromEntries(Object.entries(previous?.dailyNet ?? {}).map(([date, raw]) => [date, BigInt(raw)]));
  for (const [date, raw] of Object.entries(delta.dailyNet)) addDelta(dailyNet, date, raw);
  const cumulative = cumulativeFromDeltas(dailyNet, decimals);
  return {
    ...cumulative,
    dailyNet: Object.fromEntries(Object.entries(dailyNet).sort(([a], [b]) => a.localeCompare(b)).map(([date, raw]) => [date, String(raw)])),
    totalIn: String(BigInt(previous?.totalIn ?? "0") + delta.totalIn),
    countIn: (previous?.countIn ?? 0) + delta.countIn,
  };
}

function persistedAsset(asset, cursors) {
  return { dailyNet: asset.dailyNet, totalIn: asset.totalIn, countIn: asset.countIn, ...cursors };
}

function maxBlock(txs, initial = 0) {
  return txs.reduce((max, tx) => {
    const block = Number(tx.blockNumber);
    if (!Number.isSafeInteger(block) || block < 0) throw new Error("Invalid transaction block number");
    return Math.max(max, block);
  }, initial);
}

function validateReplayCoverage(existing, streams) {
  if (!existing) return;
  function requireCheckpoint(label, transactions, checkpoint) {
    if (checkpoint === undefined) return;
    if (!Number.isSafeInteger(checkpoint) || checkpoint < 0) throw new Error(`Invalid saved ${label} history checkpoint`);
    const reached = maxBlock(transactions);
    if (reached < checkpoint) {
      throw new Error(`Incomplete ${label} history: saved checkpoint ${checkpoint} was not reached (latest ${reached}); previous snapshot retained`);
    }
  }
  // Empty-success and truncated API replies are not a valid replacement for
  // history we already observed. Check both public and exact-ledger anchors.
  for (const [asset, field] of [["drb", "lastBlockDrb"], ["weth", "lastBlockWeth"], ["usdc", "lastBlockUsdc"]]) {
    requireCheckpoint(asset.toUpperCase(), streams[asset], existing[field]);
    requireCheckpoint(asset.toUpperCase(), streams[asset], existing.ledger?.[asset]?.lastBlock);
  }
  requireCheckpoint("ETH", [...streams.normal, ...streams.internal], existing.lastBlockEth);
  requireCheckpoint("normal ETH", streams.normal, existing.ledger?.eth?.lastNormalBlock);
  requireCheckpoint("internal ETH", streams.internal, existing.ledger?.eth?.lastInternalBlock);
}

function validDate(date) {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date;
}

function validateLedger(ledger) {
  if (ledger.version !== LEDGER_VERSION) throw new Error("Unsupported wallet ledger version; run a full rebuild");
  for (const key of ["drb", "weth", "usdc", "eth"]) {
    const asset = ledger[key];
    if (!asset || !asset.dailyNet || typeof asset.dailyNet !== "object" || Array.isArray(asset.dailyNet)
      || typeof asset.totalIn !== "string" || !/^\d+$/.test(asset.totalIn)
      || !Number.isSafeInteger(asset.countIn) || asset.countIn < 0) throw new Error(`Invalid ${key} ledger`);
    for (const [date, raw] of Object.entries(asset.dailyNet)) {
      if (!validDate(date) || typeof raw !== "string" || !/^-?\d+$/.test(raw)) throw new Error(`Invalid ${key} ledger delta`);
    }
    for (const cursor of key === "eth" ? ["lastNormalBlock", "lastInternalBlock"] : ["lastBlock"]) {
      if (!Number.isSafeInteger(asset[cursor]) || asset[cursor] < 0) throw new Error(`Invalid ${key} ledger cursor`);
    }
    if (key === "eth" && (!Number.isSafeInteger(asset.missingL1FeeTransactions) || asset.missingL1FeeTransactions < 0)) {
      throw new Error("Invalid ETH ledger fee coverage");
    }
  }
}

// ---------------------------------------------------------------------------
// Prices and chart projections
// ---------------------------------------------------------------------------

function validPrice(price) { return typeof price === "number" && Number.isFinite(price) && price > 0; }

function validatePrices(prices, label) {
  if (!Object.keys(prices).length || Object.entries(prices).some(([date, price]) => !validDate(date) || !validPrice(price))) {
    throw new Error(`${label} price feed is empty or invalid`);
  }
}

function buildValueHistory(drbCumByDate, wethCumByDate, usdcCumByDate, ethCumByDate, drbPriceUsd, ethPriceUsd) {
  const balances = [drbCumByDate, wethCumByDate, usdcCumByDate, ethCumByDate];
  const dates = balances.map(map => Object.keys(map).sort());
  const indices = [0, 0, 0, 0], latest = [0, 0, 0, 0];
  const history = [];
  for (const date of Object.keys(drbPriceUsd).sort()) {
    if (!validPrice(drbPriceUsd[date]) || !validPrice(ethPriceUsd[date])) continue;
    for (let i = 0; i < balances.length; i++) {
      while (indices[i] < dates[i].length && dates[i][indices[i]] <= date) {
        latest[i] = balances[i][dates[i][indices[i]++]];
      }
    }
    const [drb, weth, usdc, eth] = latest;
    const drbPrice = drbPriceUsd[date], ethPrice = ethPriceUsd[date];
    const usd = drb * drbPrice + weth * ethPrice + usdc + eth * ethPrice;
    if (!Number.isFinite(usd)) throw new Error("Invalid wallet valuation");
    history.push({
      date, usd: Math.round(usd * 100) / 100, drb: Math.round(drb),
      weth: Math.round(weth * 10000) / 10000, usdc: Math.round(usdc * 100) / 100,
      eth: Math.round(eth * 10000) / 10000, drbPrice, ethPrice: Math.round(ethPrice * 100) / 100,
    });
  }
  return history;
}

function last30DaysFrom(fullHistory) {
  const sorted = [...fullHistory].sort((a, b) => a.date.localeCompare(b.date));
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const result = [];
  let index = 0, last = null;
  for (let i = 29; i >= 0; i--) {
    const day = new Date(today);
    day.setUTCDate(day.getUTCDate() - i);
    const date = day.toISOString().slice(0, 10);
    while (index < sorted.length && sorted[index].date <= date) last = sorted[index++];
    if (last) result.push({ ...last, date, valuationDate: last.date, carriedForward: last.date !== date });
  }
  return result;
}

function savedPrices(existing) {
  const drb = {}, eth = {};
  // The historical price window may be longer than the providers still serve.
  // Preserve prices, but never preserve the old, possibly corrupted balances.
  for (const row of existing?.walletValueAllTime ?? []) {
    if (validDate(row.date) && validPrice(row.drbPrice) && validPrice(row.ethPrice)) {
      drb[row.date] = row.drbPrice;
      eth[row.date] = row.ethPrice;
    }
  }
  for (const [asset, target] of [["drb", drb], ["eth", eth]]) {
    for (const [date, price] of Object.entries(existing?.priceHistory?.[asset] ?? {})) {
      if (validDate(date) && validPrice(price)) target[date] = price;
    }
  }
  return { drb, eth };
}

function writeSnapshot(output, destination = OUTPUT_PATH) {
  const temporary = `${destination}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(output, null, 2) + "\n");
    renameSync(temporary, destination);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

// ---------------------------------------------------------------------------
// Historical collection returns data only when all transfers and prices succeed.
// Legacy data has no exact ledger; its first incremental run must replay all
// history to recover skipped intervals. Rounded chart balances cannot repair it.
// ---------------------------------------------------------------------------

async function collect(incremental, existing, currentSnapshot, separateReceipts) {
  const previous = incremental ? existing?.ledger : null;
  if (previous) validateLedger(previous);
  if (incremental && !previous) console.log("No exact ledger — rebuilding full transfer history and retaining historical prices.");
  const from = (asset, cursor = "lastBlock") => previous ? previous[asset][cursor] + 1 : 0;

  // Sequential Blockscout calls respect rate limits. No partial result is saved.
  // Collect WETH first and publish its independent record before any unrelated
  // asset/history/price request. The same response serves the old ledger too.
  const savedReceipts = existsSync(RECEIPTS_PATH) ? JSON.parse(readFileSync(RECEIPTS_PATH, 'utf8')) : null;
  if (savedReceipts) recordWethReceipts.validate(savedReceipts);
  // The old cursor permanently skipped transfers indexed behind it. Replay the
  // complete WETH prefix each time so newly indexed old events fail closed for
  // reconciliation instead of disappearing behind a successful newer run.
  const wethStart = 0;
  const observedWeth = await fetchWethHistoryV2(blockscoutFetch, wethStart, currentSnapshot.blockNumber);
  let receipts;
  try {
    receipts = recordWethReceipts(savedReceipts, observedWeth, currentSnapshot, existing || {}, wethStart);
    if (separateReceipts && savedReceipts && observedWeth.some(tx =>
      Number(tx.blockNumber) > savedReceipts.checkpointBlock && Number(tx.blockNumber) <= savedReceipts.queriedThroughBlock)) {
      throw new Error('Indexed WETH event appeared inside a previously checked interval');
    }
  } catch (error) {
    // Carry contradictory evidence between CLI processes and scheduled runs.
    // Only a canonical replay of the disputed prefix can clear this marker.
    if (savedReceipts && !existsSync(RECEIPT_REVIEW_PATH)) {
      writeSnapshot({checkpointBlock: savedReceipts.checkpointBlock, reason: error.message}, RECEIPT_REVIEW_PATH);
    }
    throw error;
  }
  if (!separateReceipts || !savedReceipts) writeSnapshot(receipts, RECEIPTS_PATH);
  // Receipt validation has already rejected ambiguous or conflicting identities.
  // Share its duplicate policy with the older all-asset ledger.
  const seenWeth = new Set();
  const wethTx = observedWeth.filter(tx => {
    if (Number(tx.blockNumber) < from('weth')) return false;
    if (tx.logIndex === undefined) return true;
    const key = tx.hash.toLowerCase() + ':' + BigInt(tx.logIndex).toString();
    if (seenWeth.has(key)) return false;
    seenWeth.add(key);
    return true;
  });
  const drbTx = await fetchAllTransfers(DRB_CONTRACT, from("drb"));
  const usdcTx = await fetchAllTransfers(USDC_CONTRACT, from("usdc"));
  const normalTx = await fetchAllEthTxs("txlist", from("eth", "lastNormalBlock"));
  const internalTx = await fetchAllEthTxs("txlistinternal", from("eth", "lastInternalBlock"));
  if (!previous) validateReplayCoverage(existing, {
    drb: drbTx, weth: wethTx, usdc: usdcTx, normal: normalTx, internal: internalTx,
  });
  const [drbPrices, ethPrices] = await Promise.all([
    fetchDrbPriceHistory(previous ? 8 : 1000), fetchEthPriceHistory(previous ? 8 : 400),
  ]);
  if (!Object.keys(drbPrices).some(date => ethPrices[date] !== undefined)) throw new Error("Fresh price feeds have no shared valuation date");

  const drb = mergeAsset(previous?.drb, buildCumulativeBalanceMap(drbTx, false, TOKEN_DECIMALS, false));
  const weth = mergeAsset(previous?.weth, buildCumulativeBalanceMap(wethTx, false, TOKEN_DECIMALS, false));
  const usdc = mergeAsset(previous?.usdc, buildCumulativeBalanceMap(usdcTx, false, USDC_DECIMALS, false), USDC_DECIMALS);
  const ethDelta = buildCumulativeEthBalanceMap(normalTx, internalTx, false);
  const eth = mergeAsset(previous?.eth, ethDelta);
  const prices = savedPrices(existing);
  Object.assign(prices.drb, drbPrices);
  Object.assign(prices.eth, ethPrices);
  const walletValueAllTime = buildValueHistory(drb.cumByDate, weth.cumByDate, usdc.cumByDate, eth.cumByDate, prices.drb, prices.eth);
  if (!walletValueAllTime.length) throw new Error("No usable wallet valuations; previous snapshot retained");

  const ledger = {
    version: LEDGER_VERSION,
    drb: persistedAsset(drb, { lastBlock: maxBlock(drbTx, previous?.drb.lastBlock) }),
    weth: persistedAsset(weth, { lastBlock: maxBlock(wethTx, previous?.weth.lastBlock) }),
    usdc: persistedAsset(usdc, { lastBlock: maxBlock(usdcTx, previous?.usdc.lastBlock) }),
    eth: persistedAsset(eth, {
      lastNormalBlock: maxBlock(normalTx, previous?.eth.lastNormalBlock),
      lastInternalBlock: maxBlock(internalTx, previous?.eth.lastInternalBlock),
      missingL1FeeTransactions: (previous?.eth.missingL1FeeTransactions ?? 0) + ethDelta.missingL1FeeTransactions,
    }),
  };
  const output = {
    lastUpdated: new Date().toISOString(),
    priceAsOfDate: walletValueAllTime.at(-1).date,
    accountingCoverage: {
      chainBalancesReconciled: false,
      missingL1FeeTransactions: ledger.eth.missingL1FeeTransactions,
      note: "Balances replay indexed transfers; omitted Base L1 fees are not inferred. Chain balances and indexer completeness are not independently reconciled.",
    },
    walletAddress: WALLET_ADDRESS, tokenContract: DRB_CONTRACT,
    wethContract: WETH_CONTRACT, usdcContract: USDC_CONTRACT,
    tokenSymbol: "DRB", tokenDecimals: TOKEN_DECIMALS,
    lastBlockDrb: ledger.drb.lastBlock, lastBlockWeth: ledger.weth.lastBlock,
    lastBlockUsdc: ledger.usdc.lastBlock,
    lastBlockEth: Math.max(ledger.eth.lastNormalBlock, ledger.eth.lastInternalBlock),
    cumulativeDrbReceived: formatUnits(drb.totalIn), totalDrbTransactions: drb.countIn,
    // Backward-compatible field name: this counts external WETH received,
    // not independently classified liquidity-provider earnings.
    cumulativeWethEarned: formatUnits(weth.totalIn), totalWethTransactions: weth.countIn,
    cumulativeUsdcReceived: formatUnits(usdc.totalIn, USDC_DECIMALS), totalUsdcTransactions: usdc.countIn,
    cumulativeEthReceived: formatUnits(eth.totalIn), totalEthTransactions: eth.countIn,
    walletValueAllTime, walletValueLast30Days: last30DaysFrom(walletValueAllTime),
    ledger, priceHistory: prices,
  };
  return output;
}

function requireSavedHistory(existing) {
  const rows = existing?.walletValueAllTime;
  if (existing?.walletAddress?.toLowerCase() !== WALLET_ADDRESS
    || typeof existing.lastUpdated !== "string" || !Number.isFinite(Date.parse(existing.lastUpdated))
    || !Array.isArray(rows) || rows.length === 0
    || rows.some(row => !row || !validDate(row.date) || !validPrice(row.drbPrice) || !validPrice(row.ethPrice)
      || ["usd", "drb", "weth", "usdc", "eth"].some(key => typeof row[key] !== "number" || !Number.isFinite(row[key]) || row[key] < 0))) {
    throw new Error("Blockscout history is unavailable and no valid saved wallet history is available; snapshot not published");
  }
  if (existing.ledger) validateLedger(existing.ledger);
}

function recordObservedBalances(existing, currentSnapshot) {
  const rows = existing.walletValueAllTime;
  // An observation is a chart point, never a transfer-ledger checkpoint or a
  // claim about balances on unobserved dates. Keep its exact block provenance.
  if (rows.some(row => row.date > currentSnapshot.date
    || (row.observedAt && Date.parse(row.observedAt) > Date.parse(currentSnapshot.observedAt))
    || (Number.isSafeInteger(row.blockNumber) && row.blockNumber > currentSnapshot.blockNumber))) {
    throw new Error("Current balance observation is older than saved chart evidence; snapshot not published");
  }
  const walletValueAllTime = [
    ...rows.filter(row => row.date !== currentSnapshot.date), { ...currentSnapshot },
  ];
  const cutoff = new Date(`${currentSnapshot.date}T00:00:00Z`);
  cutoff.setUTCDate(cutoff.getUTCDate() - 29);
  const startDate = cutoff.toISOString().slice(0, 10);
  return {
    walletValueAllTime,
    // Missing dates remain missing: do not carry an old balance into a gap.
    walletValueLast30Days: walletValueAllTime.filter(row => row.date >= startDate),
  };
}

async function refreshWallet(incremental, separateReceipts = false) {
  const existing = existsSync(OUTPUT_PATH) ? JSON.parse(readFileSync(OUTPUT_PATH, "utf8")) : null;
  if (existing?.walletAddress && existing.walletAddress.toLowerCase() !== WALLET_ADDRESS) throw new Error("Existing snapshot belongs to another wallet");
  const currentSnapshot = await fetchCurrentSnapshot();
  const previousObservation = existsSync(OBSERVATION_PATH) ? JSON.parse(readFileSync(OBSERVATION_PATH,'utf8')) : null;
  const observation = walletObservation.create(currentSnapshot, existing, previousObservation);
  writeSnapshot(observation, OBSERVATION_PATH);
  let output;
  try {
    output = {
      ...await collect(incremental, existing, currentSnapshot, separateReceipts), currentSnapshot,
      historyStatus: { state: "updated", checkedAt: new Date().toISOString() },
    };
  } catch (error) {
    const unavailable = error instanceof HistoryUnavailableError;
    if (!(error instanceof IndexerPendingError) && !unavailable) throw error;
    requireSavedHistory(existing);
    console.warn(unavailable ? `::warning::${error.message} Verified current balances were recorded in the chart; transfer history remains pending.` : error.message);
    // Record independently verified balances for their observation date only.
    // Partial transactions, ledger cursors, historical prices and lastUpdated
    // remain unchanged until complete transfer collection succeeds.
    output = {
      ...existing, ...recordObservedBalances(existing, currentSnapshot), currentSnapshot,
      historyStatus: {
        state: "pending", checkedAt: new Date().toISOString(),
        reason: unavailable ? error.message
          : "Blockscout is still indexing internal transactions. Saved history has been retained.",
      },
    };
  }
  writeSnapshot(output);
  console.log(`Written current balances; history ${output.historyStatus.state}; ${output.walletValueAllTime.length} valuation days in ${OUTPUT_PATH}`);
}

async function refreshReceipts() {
  const previous = JSON.parse(readFileSync(RECEIPTS_PATH, 'utf8'));
  const rpc = (method, params) => baseRpc(method, params, 'https://base-rpc.publicnode.com');
  const block = await rpc('eth_getBlockByNumber', ['finalized', false]);
  const blockNumber = validateBlock(block);
  const observedAt = new Date(Number(rpcInteger(block.timestamp, 'block timestamp')) * 1000).toISOString();
  const age = Date.now() - Date.parse(observedAt);
  if (age < 0 || age > freshness.grace) {
    throw new Error('Finalized WETH receipt observation is stale or in the future; saved receipts retained');
  }
  const reviewPrefix = existsSync(RECEIPT_REVIEW_PATH);
  const receiptSnapshot = await fetchWethReceiptsRpc(rpc, previous, {
    blockNumber, blockHash: block.hash, observedAt,
  }, {reviewPrefix});
  writeSnapshot(receiptSnapshot, RECEIPTS_PATH);
  if (reviewPrefix) unlinkSync(RECEIPT_REVIEW_PATH);
  console.log(`WETH receipts through finalized Base block ${blockNumber} (${observedAt}): ${receiptSnapshot.total} WETH, ${receiptSnapshot.count} incoming transfers.`);
}

async function main(separateReceipts) { return refreshWallet(false, separateReceipts); }
async function mainIncremental(separateReceipts) { return refreshWallet(true, separateReceipts); }

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function run(args) {
  const incremental = args.includes("--incremental");
  if (args.includes('--receipts-only')) return refreshReceipts();
  const collectWallet = incremental ? mainIncremental : main;
  if (args.includes('--wallet-only')) return collectWallet(true);
  // Run both independent collectors for manual invocations as well. Bootstrap
  // a missing receipts file only from a validated full indexed history.
  const outcomes = [];
  try { await collectWallet(true); } catch (error) { outcomes.push(error); }
  try { await refreshReceipts(); } catch (error) { outcomes.push(error); }
  if (outcomes.length) throw new AggregateError(outcomes, 'Wallet collection incomplete');
}

run(process.argv.slice(2)).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
