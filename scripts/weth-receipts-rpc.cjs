'use strict';
const receipts = require('./weth-receipts.cjs');
const WALLET = '0xb1058c959987e3513600eb5b4fd82aeee2a0e4f9';
const TOKEN = '0x4200000000000000000000000000000000000006';
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const DEPOSIT = '0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c';
const WITHDRAWAL = '0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65';
const RPC_SOURCE = 'Base RPC WETH Transfer logs; continued from validated receipts checkpoint';
const BLOCKS_PER_QUERY = 50000;

function* scanRanges(previous, target, reviewPrefix) {
  let start = reviewPrefix ? 0 : previous.checkpointBlock;
  // The finalized hash commits to the entire previously scanned prefix. Read
  // the last event block again so the existing receipt validator checks it.
  if (!reviewPrefix && previous.source === RPC_SOURCE) {
    yield [start, start];
    start = previous.queriedThroughBlock + 1;
  }
  while (start <= target) {
    const end = Math.min(start + BLOCKS_PER_QUERY - 1, target);
    yield [start, end];
    start = end + 1;
  }
}
const ZERO = '0x' + '0'.repeat(40);
const ACCOUNT = '0x' + WALLET.slice(2).padStart(64, '0');
const hash = value => typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value);
const integer = value => {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{1,64}$/i.test(value)) throw new Error('Invalid WETH RPC log integer');
  const number = Number(BigInt(value));
  if (!Number.isSafeInteger(number)) throw new Error('Invalid WETH RPC log integer');
  return number;
};

// Continue an already validated total using canonical chain logs. Unlike an
// indexer cursor, a chain block cannot acquire newly indexed historical events.
// Preserve the original boundary and verify the old and new block identities.
module.exports = async function collectWethReceiptsRpc(rpc, previous, snapshot, {reviewPrefix = false} = {}) {
  receipts.validate(previous);
  if (!snapshot || !Number.isSafeInteger(snapshot.blockNumber) || !hash(snapshot.blockHash)
      || !Number.isFinite(Date.parse(snapshot.observedAt)) || snapshot.blockNumber < previous.queriedThroughBlock
      || Date.parse(snapshot.observedAt) < Date.parse(previous.observedAt)) {
    throw new Error('WETH RPC observation is older than the saved checkpoint or invalid');
  }
  if (integer(await rpc('eth_chainId', [])) !== 8453) throw new Error('WETH RPC returned the wrong chain');
  const verifyBlock = async (number, expectedHash) => {
    const block = await rpc('eth_getBlockByNumber', ['0x' + number.toString(16), false]);
    if (!block || integer(block.number) !== number || !hash(block.hash)
        || block.hash.toLowerCase() !== expectedHash.toLowerCase()) throw new Error('WETH RPC block identity changed');
  };
  await verifyBlock(previous.queriedThroughBlock, previous.blockHash);
  await verifyBlock(snapshot.blockNumber, snapshot.blockHash);
  const transfers = [];
  for (const [start, end] of scanRanges(previous, snapshot.blockNumber, reviewPrefix)) {
    // Include outgoing and self-transfers to reproduce the complete old boundary.
    for (const topics of [[TRANSFER, null, ACCOUNT], [TRANSFER, ACCOUNT], [[DEPOSIT, WITHDRAWAL], ACCOUNT]]) {
      const logs = await rpc('eth_getLogs', [{address: TOKEN, fromBlock: '0x' + start.toString(16),
        toBlock: '0x' + end.toString(16), topics}]);
      if (!Array.isArray(logs)) throw new Error('Incomplete WETH RPC logs response');
      for (const log of logs) {
        const event = log?.topics?.[0]?.toLowerCase();
        const wrapping = event === DEPOSIT || event === WITHDRAWAL;
        if (!log || log.address?.toLowerCase() !== TOKEN || log.removed !== false
            || !hash(log.blockHash) || !hash(log.transactionHash) || !hash(log.data)
            || !Array.isArray(log.topics) || log.topics.length !== (wrapping ? 2 : 3)
            || (!wrapping && event !== TRANSFER)
            || log.topics.slice(1).some(value => typeof value !== 'string' || !/^0x0{24}[0-9a-f]{40}$/i.test(value))
            || topics.some((value, index) => value !== null && (Array.isArray(value)
              ? !value.includes(log.topics[index]?.toLowerCase()) : log.topics[index]?.toLowerCase() !== value))) {
          throw new Error('Invalid WETH RPC transfer log');
        }
        const block = integer(log.blockNumber);
        if (block < start || block > end) throw new Error('WETH RPC log outside the requested range');
        transfers.push({blockNumber: String(block), blockHash: log.blockHash, hash: log.transactionHash,
          logIndex: String(integer(log.logIndex)), contractAddress: TOKEN, tokenDecimal: '18',
          // Match Blockscout's WETH9 mint/burn representation and log identity.
          from: event === DEPOSIT ? ZERO : '0x' + log.topics[1].slice(-40),
          to: event === WITHDRAWAL ? ZERO : '0x' + log.topics[wrapping ? 1 : 2].slice(-40),
          value: BigInt(log.data).toString()});
      }
    }
  }
  await verifyBlock(snapshot.blockNumber, snapshot.blockHash);
  const result = receipts(previous, transfers, snapshot, {}, reviewPrefix ? 0 : previous.checkpointBlock);
  return {...result, source: RPC_SOURCE};
};
