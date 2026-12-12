const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../scripts/fetch-movement-data.mjs'), 'utf8');
const code = source.replace(/^#!.*\n/, '').replace(/^import .*;\n/gm, '')
  .replace('const __dirname = dirname(fileURLToPath(import.meta.url));', 'const __dirname = "/fixture/scripts";')
  .split('main().catch')[0] + '\nglobalThis.collect = main;';
let search;
test.before(async () => { search = await import('../scripts/x-search.mjs'); });
function fixture(t, data, status = 200, previous = {}, laterPages = []) {
  const writes = [];
  const files = new Map(Object.entries(previous));
  let requests = 0, query;
  const pages = [{ data, status }, ...laterPages];
  t.mock.method(globalThis, 'fetch', async url => {
    const params = new URL(url).searchParams;
    query = params.get('query');
    const page = pages[requests++];
    assert.ok(page, 'unexpected extra page request');
    assert.equal(params.get('next_token'), page.cursor ?? null);
    return new Response(JSON.stringify(page.data), { status: page.status ?? 200 });
  });
  const context = vm.createContext({ ...search, fetch, URLSearchParams, Date, join: path.join,
    process: { env: { TWITTER_BEARER_TOKEN: 'fixture' }, exit: code => { throw new Error(`exit ${code}`); } },
    console: { log() {}, error() {} }, existsSync: file => files.has(path.basename(file)),
    readFileSync: file => JSON.stringify(files.get(path.basename(file))),
    writeFileSync: (file, bytes) => {
      const value = JSON.parse(bytes);
      files.set(path.basename(file), value);
      if (path.basename(file) === 'movement.json') writes.push(value);
    },
  });
  vm.runInContext(code, context);
  return { collect: context.collect, writes, files, get requests() { return requests; }, get query() { return query; } };
}
for (const [name, data, status] of [
  ['denied request', {}, 403],
  ['HTTP 200 partial error', { data: [], errors: [{ title: 'Partial response' }] }, 200],
  ['malformed success', {}, 200],
  ['missing author', { data: [{ id: '123', text: 'DRB', author_id: '456', created_at: '2026-10-23T00:00:00Z', public_metrics: {} }] }, 200],
]) {
  test(`${name} retains the last saved Movement snapshot and fails without retry`, async t => {
    const run = fixture(t, data, status);
    await assert.rejects(run.collect());
    assert.equal(run.writes.length, 0);
    assert.equal(run.requests, 1);
  });
}
test('an explicit valid empty search publishes an empty observation', async t => {
  const run = fixture(t, { meta: { result_count: 0 } });
  await run.collect();
  assert.deepEqual(run.writes[0].posts, []);
  assert.equal(run.writes.length, 1);
});
test('complete posts retain author, date and engagement ranking', async t => {
  const run = fixture(t, { data: [{ id: '123', text: 'DRB', author_id: '456', created_at: '2026-10-23T00:00:00Z',
    public_metrics: { like_count: 5, retweet_count: 2, reply_count: 1, quote_count: 1 } }],
    includes: { users: [{ id: '456', username: 'author', name: 'Author' }] }, meta: { result_count: 1 } });
  await run.collect();
  assert.ok(run.query.includes('"0x3ec2156d4c0a9cbdab4a016633b7bcf6a8d68ea2"'));
  assert.ok(run.query.includes('"base:0x3ec2156d4c0a9cbdab4a016633b7bcf6a8d68ea2"'));
  assert.ok(run.query.includes('-is:retweet -is:reply lang:en'));
  assert.equal(run.writes[0].posts[0].engagement, 9);
  assert.equal(run.writes[0].posts[0].url, 'https://x.com/author/status/123');
  assert.equal(run.writes[0].posts[0].createdAt, '2026-10-23T00:00:00Z');
});

test('the chart retains all collected originals across pages and runs while Movement features its top 20', async t => {
  const created = new Date(Date.now() - 3600_000).toISOString();
  const data = Array.from({ length: 23 }, (_, i) => ({
    id: String(i + 1), text: 'DRB example ' + i, author_id: '789', created_at: created,
    public_metrics: { like_count: i, reply_count: 0, retweet_count: 0, quote_count: 0 }
  }));
  data.at(-1).referenced_tweets = [{type: 'retweeted', id: '1234'}];
  const older = { id: '99', text: '$DRB', createdAt: created, authorUsername: 'holder', engagement: 2 };
  const later = { ...data[0], id: '24', author_id: '800', public_metrics: { ...data[0].public_metrics, like_count: 1000 } };
  const run = fixture(t, { data, includes: { users: [{ id: '789', username: 'writer' }] }, meta: { next_token: 'next' } }, 200,
    { 'movement-post-archive.json': { posts: [older] } }, [{
      cursor: 'next', data: { data: [data[21], later], includes: { users: [{ id: '800', username: 'later' }] } }
    }]);
  await run.collect();
  const featured = run.writes[0].posts;
  assert.equal(featured.length, 20);
  assert.equal(featured[0].url, 'https://x.com/later/status/24');
  assert.equal(featured.filter(post => post.id === '22').length, 1);
  const saved = run.files.get('movement-post-archive.json').posts;
  assert.equal(saved.length, 24);
  assert.equal(saved.filter(post => post.id === '22').length, 1);
  assert.ok(saved.some(post => post.id === '1'));
  assert.ok(saved.some(post => post.id === '99'));
  assert.ok(!saved.some(post => post.id === '23'));
  assert.equal(run.requests, 2);
});

test('a failed later page retains both saved Movement files and timestamps', async t => {
  const previous = {
    'movement-post-archive.json': { lastUpdated: '2026-10-23T00:00:00Z', posts: [{ id: '10' }] },
    'movement.json': { lastUpdated: '2026-10-23T00:00:00Z', posts: [{ id: '20' }] },
  };
  const run = fixture(t, { meta: { result_count: 0, next_token: 'next' } }, 200, previous,
    [{ cursor: 'next', status: 429, data: {} }]);
  await assert.rejects(run.collect(), /429/);
  assert.deepEqual(Object.fromEntries(run.files), previous);
  assert.equal(run.requests, 2);
});
