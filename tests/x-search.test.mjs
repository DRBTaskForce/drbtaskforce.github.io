import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchRecentPosts } from '../scripts/x-search.mjs';

const author = { id: '500', username: 'Today' };
const post = (id, impressions = 100) => ({
  id: String(id),
  author_id: author.id,
  text: '$DRB',
  created_at: '2026-09-11T02:00:00.000Z',
  public_metrics: { impression_count: impressions, like_count: 5 },
});
const page = (data, nextToken, users = [author]) => ({
  data,
  includes: { users },
  meta: { result_count: data.length, next_token: nextToken },
});

function search(t, responses) {
  let index = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    const fixture = responses[index++];
    assert.ok(fixture, 'unexpected extra request');
    const params = new URL(url).searchParams;
    assert.equal(params.get('next_token'), fixture.cursor ?? null);
    assert.equal(params.get('query'), '$DRB');
    return new Response(fixture.raw ?? JSON.stringify(fixture.body), { status: fixture.status ?? 200 });
  });
  const result = fetchRecentPosts(new URLSearchParams({ query: '$DRB' }), 'test-only');
  return { result, requestCount: () => index };
}

test('follows more than twenty pages and returns each post and user once', async t => {
  const responses = [{ body: page([post(1)], 'cursor-2') }];
  for (let index = 2; index <= 24; index++) {
    responses.push({
      cursor: `cursor-${index}`,
      body: page([post(index), post(1, 999)], index < 24 ? `cursor-${index + 1}` : undefined),
    });
  }
  const { result, requestCount } = search(t, responses);
  const collected = await result;
  assert.deepEqual(collected.data.map(row => row.id), Array.from({ length: 24 }, (_, i) => String(i + 1)));
  assert.equal(collected.data[0].public_metrics.impression_count, 100);
  assert.deepEqual(collected.includes.users, [author]);
  assert.equal(requestCount(), 24);
});

test('records the receipt time from each retained post’s first page', async t => {
  const firstReceipt = '2026-11-23T23:59:59.000Z';
  const secondReceipt = '2026-11-24T00:00:00.000Z';
  let now;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async url => {
    const cursor = new URL(url).searchParams.get('next_token');
    const receipt = cursor === null ? firstReceipt : secondReceipt;
    const body = cursor === null ? page([post(1)], 'next') : page([post(1, 999), post(2)]);
    const response = new Response(JSON.stringify(body));
    const readBody = response.json.bind(response);
    now = Date.parse(receipt);
    response.json = async () => {
      now += 1000;
      return readBody();
    };
    return response;
  });

  const result = await fetchRecentPosts(new URLSearchParams({ query: '$DRB' }), 'test-only');
  assert.deepEqual(result.observedAtById, new Map([['1', firstReceipt], ['2', secondReceipt]]));
  assert.deepEqual(result.data, [post(1), post(2)]);
});

test('rejects a cursor that appeared on an earlier page', async t => {
  const { result, requestCount } = search(t, [
    { body: page([post(1)], 'first') },
    { cursor: 'first', body: page([post(2)], 'second') },
    { cursor: 'second', body: page([post(3)], 'first') },
  ]);
  await assert.rejects(result, /pagination cursor/);
  assert.equal(requestCount(), 3);
});

test('rejects malformed pagination cursors without returning partial results', async t => {
  for (const token of [null, false, 0, '', '   ', 'bad cursor', {}]) {
    await t.test(JSON.stringify(token), async t => {
      const { result, requestCount } = search(t, [
        { body: page([post(1)], 'next') },
        { cursor: 'next', body: page([post(2)], token) },
      ]);
      await assert.rejects(result, /pagination cursor/);
      assert.equal(requestCount(), 2);
    });
  }
});

test('rejects malformed later pages and preserves the whole-search failure', async t => {
  const fixtures = {
    'invalid JSON': { raw: '{' },
    'invalid metadata': { body: { ...page([post(2)]), meta: [] } },
    'inconsistent result count': { body: { ...page([post(2)]), meta: { result_count: 2 } } },
    'missing results': { body: { meta: { result_count: 1 } } },
    'invalid users': { body: page([post(2)], undefined, [null]) },
    'API errors with partial data': { body: { ...page([post(2)]), errors: [{ title: 'Unavailable' }] } },
  };
  for (const [name, fixture] of Object.entries(fixtures)) {
    await t.test(name, async t => {
      const { result, requestCount } = search(t, [
        { body: page([post(1)], 'next') },
        { cursor: 'next', ...fixture },
      ]);
      await assert.rejects(result, /malformed search response/);
      assert.equal(requestCount(), 2);
    });
  }
});

test('rejects an HTTP error on a later page without retrying', async t => {
  const { result, requestCount } = search(t, [
    { body: page([post(1)], 'next') },
    { cursor: 'next', status: 429, body: { title: 'Too Many Requests' } },
  ]);
  await assert.rejects(result, /X API HTTP 429/);
  assert.equal(requestCount(), 2);
});

test('accepts a terminal results page without optional metadata', async t => {
  const { result } = search(t, [
    { body: page([post(1)], 'next') },
    { cursor: 'next', body: { data: [post(2)] } },
  ]);
  const { data, includes } = await result;
  assert.deepEqual({ data, includes }, { data: [post(1), post(2)], includes: { users: [author] } });
});

test('accepts an empty search declared in metadata', async t => {
  const { result } = search(t, [{ body: { meta: { result_count: 0 } } }]);
  assert.deepEqual(await result, { data: [], includes: { users: [] }, observedAtById: new Map() });
});
