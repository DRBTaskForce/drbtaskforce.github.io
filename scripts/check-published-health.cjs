'use strict';
const {appendFileSync} = require('node:fs');
const assert = require('node:assert/strict');
const {assess} = require('../src/assets/js/data-freshness.js');
const {checkEvidence} = require('./check-published-receipts.cjs');

const origin = 'https://drbtaskforce.com';
const paths = ['/', '/wallet/', '/movement/', '/market/', '/token/', '/community/', '/origin/'];
const sources = {
  balances: {schedule: 'wallet', files: ['wallet.json', 'walletObservation.json'], paths: ['/', '/wallet/']},
  receipts: {schedule: 'receipts'},
  rankings: {schedule: 'rankings', files: ['creators.json'], paths: ['/', '/movement/']},
  posts: {schedule: 'posts', files: ['movement.json'], paths: ['/movement/']},
};
const dateLabel = new Intl.DateTimeFormat('en-US', {year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC'});

function checkSource(key, spec, manifest, pages) {
  const source = manifest.sources[key];
  if (key === 'receipts') {
    checkEvidence(manifest, pages['/'], pages['/wallet/']);
    return;
  }
  assert.ok(spec.files.includes(source.file) && source.schedule === spec.schedule, 'unexpected source file or schedule');
  assert.match(source.sha256, /^[0-9a-f]{64}$/);
  const marker = `data-snapshot-source="${key}" data-snapshot-sha256="${source.sha256}"><span data-freshness="${source.schedule}" data-collected-at="${source.observedAt}"`;
  for (const path of spec.paths) {
    const html = pages[path];
    const at = html.indexOf(marker);
    assert.ok(at >= 0, `${path} snapshot differs from manifest`);
    if (key === 'rankings' || key === 'posts') {
      // Both dates can coincide. Check the time immediately preceding this source marker.
      const block = html.slice(0, at);
      const timeTag = block.slice(block.lastIndexOf('<time '), block.lastIndexOf('</time>') + 7);
      const day = dateLabel.format(new Date(source.observedAt));
      const label = path === '/' ? day : `${day}, ${source.observedAt.slice(11,16)} UTC`;
      assert.ok(timeTag.includes(`datetime="${source.observedAt}"`) && timeTag.endsWith(`>${label}</time>`),
        `${path} displayed ${key} date differs from manifest`);
    }
  }
}

function inspect(manifest, pages, now = Date.now()) {
  assert.equal(manifest.version, 1, 'Unsupported public data manifest');
  const errors = [];
  let walletOverdue = false;
  let consistent = true;
  for (const [key, spec] of Object.entries(sources)) {
    try {
      checkSource(key, spec, manifest, pages);
      const observedAt = manifest.sources[key].observedAt;
      const {state} = assess(spec.schedule, observedAt, now);
      if (state !== 'scheduled') {
        errors.push(`${key} ${state}: ${observedAt}`);
        if (state === 'unknown') consistent = false;
        if (state === 'overdue' && (key === 'balances' || key === 'receipts')) walletOverdue = true;
      }
    } catch (error) {
      consistent = false;
      errors.push(`${key}: ${error.message}`);
    }
  }
  return {errors, walletOverdue: consistent && walletOverdue};
}

async function readPages(request = fetch) {
  const read = async path => {
    const response = await request(origin + path, {
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) throw new Error(`${path} HTTP ${response.status}`);
    const html = await response.text();
    if (path === '/data-status.json') return JSON.parse(html);
    if (!html.includes(`<link rel="canonical" href="${origin}${path}">`)) {
      throw new Error(`${path} missing expected canonical URL`);
    }
    return html;
  };
  const [manifest, ...documents] = await Promise.all(['/data-status.json', ...paths].map(read));
  return {manifest, pages: Object.fromEntries(paths.map((path, index) => [path, documents[index]]))};
}

async function main() {
  const {manifest, pages} = await readPages();
  const {errors, walletOverdue} = inspect(manifest, pages);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `wallet_overdue=${walletOverdue}\n`);
  if (errors.length) throw new Error(errors.join('\n'));
  console.log('All seven published routes are available and wallet, receipt, ranking and post evidence is current.');
}

module.exports = {inspect, readPages};
if (require.main === module) main().catch(error => {
  if (process.env.GITHUB_ACTIONS) {
    const annotation = error.message.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
    console.error('::error title=Published site health::' + annotation);
  } else console.error(error.message);
  process.exitCode = 1;
});
