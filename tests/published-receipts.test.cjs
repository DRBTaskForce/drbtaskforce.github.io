const test = require('node:test');
const assert = require('node:assert/strict');
const check = require('../scripts/check-published-receipts.cjs');

test('published receipts must be recent and agree across the manifest, Home and Wallet', () => {
  const now = Date.parse('2026-12-03T12:00:00Z');
  const observedAt = '2026-12-03T10:19:00Z';
  const hash = 'a'.repeat(64);
  const manifest = {sources: {receipts: {observedAt, sha256: hash, file: 'wethReceipts.json', schedule: 'wallet'}}, metrics: {wethReceived: '171.0012'}};
  const html = `<span>171.0012 WETH</span><p data-snapshot-source="receipts" data-snapshot-sha256="${hash}"><span data-freshness="wallet" data-collected-at="${observedAt}"></span></p>`;
  assert.doesNotThrow(() => check(manifest, html, html, now));
  for (const wrong of [html.replace(hash, 'f'.repeat(64)), html.replace(observedAt,'2026-10-23'), html.replace('171.0012 WETH','1 WETH')]) {
    assert.throws(() => check(manifest, wrong, html, now), /Home/);
    assert.throws(() => check(manifest, html, wrong, now), /Wallet/);
  }
  assert.throws(() => check(manifest, html, html, now + 86400000), /overdue/i);
});
