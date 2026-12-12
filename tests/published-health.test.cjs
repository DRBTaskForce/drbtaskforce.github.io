const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const check = require('../scripts/check-published-health.cjs');
const recover = require('../scripts/recover-wallet-run.cjs');

const now = Date.parse('2026-12-05T22:00:00Z');
const stamp = '2026-12-05T21:00:00.000Z';
const schedule = {balances: 'wallet', receipts: 'receipts', rankings: 'rankings', posts: 'posts'};
const files = {balances: 'walletObservation.json', receipts: 'wethReceipts.json', rankings: 'creators.json', posts: 'movement.json'};
function fixture(override = {}) {
  const sources = {};
  const markers = {};
  for (const key of Object.keys(files)) {
    sources[key] = {file: files[key], schedule: schedule[key], sha256: 'a'.repeat(64), observedAt: override[key] || stamp};
    const s = sources[key];
    markers[key] = '<p data-snapshot-source="' + key + '" data-snapshot-sha256="' + s.sha256 + '"><span data-freshness="' + s.schedule + '" data-collected-at="' + s.observedAt + '"></span></p>';
  }
  const time = (key, snapshot) => {
    const s = sources[key].observedAt;
    const date = new Date(s).toLocaleDateString('en-US', {month:'short',day:'numeric',year:'numeric',timeZone:'UTC'});
    return '<time datetime="' + s + '"' + (snapshot ? ' data-snapshot' : '') + '>' + date + (snapshot ? ', ' + s.slice(11,16) + ' UTC' : '') + '</time>';
  };
  const receipt = '<strong>3 WETH</strong>' + markers.receipts;
  const pages = {'/': time('rankings',false) + markers.rankings + markers.balances + receipt,
    '/wallet/': markers.balances + receipt,
    '/movement/': '<div class="movement-ranking-status">' + time('rankings',true) + markers.rankings + '</div><div class="feed-freshness">' + time('posts',true) + markers.posts + '</div>'};
  return {manifest: {version:1,sources,metrics:{wethReceived:'3'}},pages};
}
test('checks public data sources, hashes, rendered Movement dates and independently reports each overdue stream', () => {
  const fresh = fixture();
  assert.deepEqual(check.inspect(fresh.manifest,fresh.pages,now), {errors:[],walletOverdue:false});
  const old = '2026-11-22T20:00:00.000Z';
  const stale = fixture({balances:old, receipts:old, rankings:old, posts:old});
  const report = check.inspect(stale.manifest,stale.pages,now);
  assert.equal(report.walletOverdue,true);
  for (const key of Object.keys(files)) assert.ok(report.errors.some(message=>message.includes(key)&&message.includes('overdue')),key);
  const social = fixture({rankings:old,posts:old});
  assert.equal(check.inspect(social.manifest,social.pages,now).walletOverdue,false);
  stale.pages['/wallet/'] = stale.pages['/wallet/'].replaceAll('a'.repeat(64),'f'.repeat(64));
  assert.equal(check.inspect(stale.manifest,stale.pages,now).walletOverdue,false);
  fresh.pages['/movement/'] = fresh.pages['/movement/'].replaceAll('Dec 5, 2026', 'Jan 1, 1970');
  assert.match(check.inspect(fresh.manifest,fresh.pages,now).errors.join(' '), /date/i);
});
test('a fresh zero-result X search and a 24-hour baseline with no measured gains remain healthy', () => {
  const {manifest, pages} = fixture();
  manifest.metrics.dailyLeaders = [];
  manifest.metrics.rankingCoverage = {daily:{available:true, totalImpressions:0, totalAuthors:0}};
  pages['/movement/'] += '<h4>No view gains recorded in this window.</h4><h3>No saved posts available.</h3>';
  assert.deepEqual(check.inspect(manifest, pages, now), {errors:[],walletOverdue:false});
});
const origin = 'https://drbtaskforce.com';
function documents(data) {
  const docs = {'/data-status.json': JSON.stringify(data.manifest)};
  for (const path of ['/', '/wallet/', '/movement/', '/market/', '/token/', '/community/', '/origin/']) {
    docs[path] = `<link rel="canonical" href="${origin}${path}">` + (data.pages[path] || '');
  }
  return docs;
}
test('an unavailable public route or soft 404 fails the availability check', async () => {
  const docs = documents(fixture());
  for (const status of [503,200]) {
    const read = async url => {
      const route = new URL(url).pathname;
      if (route === '/market/') return new Response('<title>Not found</title>', {status});
      return new Response(docs[route]);
    };
    await assert.rejects(check.readPages(read), /market.*HTTP 503|market.*canonical/);
  }
});
test('published health CLI emits an Actions failure annotation and bounds recovery to overdue wallet evidence', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drb-health-'));
  try {
    const output = path.join(dir,'output');
    const fixtureModule = path.join(dir,'pages.cjs');
    const old = '2026-11-22T20:00:00.000Z';
    for (const [override, expected, status] of [[{balances:old},'true',1], [{posts:old},'false',1], [{},'false',0]]) {
      fs.writeFileSync(output,'');
      const docs = documents(fixture(override));
      fs.writeFileSync(fixtureModule, `const docs=${JSON.stringify(docs)};Date.now=()=>${now};
        global.fetch=async url=>new Response(docs[new URL(url).pathname]);`);
      const result = spawnSync(process.execPath, ['--require', fixtureModule, require.resolve('../scripts/check-published-health.cjs')],
        {encoding:'utf8', env:{...process.env, GITHUB_ACTIONS:'true', GITHUB_OUTPUT:output}});
      assert.equal(result.status,status,result.stderr);
      assert.equal(fs.readFileSync(output,'utf8').trim(), 'wallet_overdue='+expected);
      if (status) assert.match(result.stderr,/::error title=Published site health::.*overdue/);
    }
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
const run = {id:123, event:'schedule', status:'completed',conclusion:'failure',run_attempt:1,
  path:'.github/workflows/update-wallet-data.yml',head_sha:'d'.repeat(40),head_branch:'main',created_at:'2026-12-05T20:24:00Z'};
const walletWorkflow = fs.readFileSync(path.join(__dirname, '../.github/workflows/update-wallet-data.yml'));
const expectedWorkflow = {type:'file', path:run.path, encoding:'base64', content:walletWorkflow.toString('base64')};
test('retries only the latest eligible first-attempt scheduled wallet failure once', async () => {
  const calls = [];
  let latest = {...run};
  let version = expectedWorkflow;
  const request = async (url, options={}) => {
    calls.push([url,options.method||'GET']);
    if (options.method==='POST') {latest.run_attempt++; return new Response(null,{status:201});}
    if (url.includes('/contents/')) return Response.json(version);
    return Response.json({workflow_runs:[latest]});
  };
  const invoke = () => recover('DRBTaskForce/drbtaskforce.github.io','fixture',request,now);
  assert.equal(await invoke(),true);
  assert.equal(await invoke(),false);
  assert.deepEqual(calls.filter(([,m])=>m==='POST').map(([url])=>url),[
    'https://api.github.com/repos/DRBTaskForce/drbtaskforce.github.io/actions/runs/123/rerun-failed-jobs']);
  for (const change of [{event:'workflow_dispatch'},{status:'queued'},{conclusion:'success'},{head_branch:'elsewhere'},
    {path:'.github/workflows/update-creators-data.yml'},{created_at:'2026-12-03T10:00:00Z'}]) {
    latest={...run,...change};
    assert.equal(await invoke(),false);
  }
  latest = {...run};
  version = {...expectedWorkflow, content:Buffer.from('old wallet workflow').toString('base64')};
  assert.equal(await invoke(),false);
  assert.equal(calls.filter(([,m])=>m==='POST').length,1);
});

test('a rejected wallet retry reports failure without a second Actions request', async () => {
  let writes = 0;
  const request = async (url, options) => {
    if (options.method === 'POST') { writes++; return new Response(null,{status:403}); }
    if (url.includes('/contents/')) return Response.json(expectedWorkflow);
    return Response.json({workflow_runs:[run]});
  };
  await assert.rejects(recover('DRBTaskForce/drbtaskforce.github.io','fixture',request,now),/HTTP 403/);
  assert.equal(writes,1);
});
