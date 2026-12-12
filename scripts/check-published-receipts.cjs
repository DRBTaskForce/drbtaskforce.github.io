'use strict';
const assert = require('node:assert/strict');
const {assess} = require('../src/assets/js/data-freshness.js');

function checkEvidence(manifest, home, wallet) {
  const source = manifest.sources.receipts;
  assert.equal(source.file, 'wethReceipts.json', 'Missing independent WETH receipt record');
  assert.match(source.sha256, /^[a-f0-9]{64}$/);
  assert.ok(['receipts', 'wallet'].includes(source.schedule), 'Unknown published receipt schedule');
  const marker = `data-snapshot-source="receipts" data-snapshot-sha256="${source.sha256}"><span data-freshness="${source.schedule}" data-collected-at="${source.observedAt}"`;
  const amount = manifest.metrics.wethReceived;
  assert.match(amount, /^[\d,]+(?:\.\d+)?$/);
  for (const [page, html] of [['Home', home], ['Wallet', wallet]]) {
    assert.ok(html.includes(marker), `${page} receipt evidence differs from the published manifest`);
    assert.ok(html.includes(`>${amount} WETH<`), `${page} receipt total differs from the published manifest`);
  }
}
function check(manifest, home, wallet, now = Date.now()) {
  checkEvidence(manifest, home, wallet);
  const {observedAt} = manifest.sources.receipts;
  const {state} = assess('receipts', observedAt, now);
  assert.equal(state, 'scheduled', `Published WETH receipts are ${state}. Last observation: ${observedAt}`);
}
module.exports = check;
module.exports.checkEvidence = checkEvidence;

async function verifyPublished() {
  const read = async path => {
    const response = await fetch(new URL(path, 'https://drbtaskforce.com'), {
      cache: 'no-store', signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}`);
    return response.text();
  };
  const [json, home, wallet] = await Promise.all(['/data-status.json', '/', '/wallet/'].map(read));
  const manifest = JSON.parse(json);
  check(manifest, home, wallet);
  console.log(`Home and Wallet show ${manifest.metrics.wethReceived} WETH through ${manifest.sources.receipts.observedAt}.`);
}
if (require.main === module) verifyPublished().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
