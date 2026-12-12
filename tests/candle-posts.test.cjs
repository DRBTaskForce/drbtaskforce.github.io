const test = require('node:test');
const assert = require('node:assert/strict');
const { replayPosts } = require('../scripts/market-posts.cjs');

const start = Date.UTC(2026, 10, 26) / 1000;
function post(id, seconds, author, engagement) {
  return { id: String(id), createdAt: new Date((start + seconds) * 1000).toISOString(),
    authorUsername: author, text: 'Saved text ' + id, engagement };
}

test('saved and recovered posts reuse a real portrait for the same handle', () => {
  const cachedImage = 'https://pbs.twimg.com/profile_images/1/alice_normal.jpg';
  const rankedImage = 'https://pbs.twimg.com/profile_images/2/bob_normal.jpg';
  const cache = { posts: { 8: {
    post: { id: '8', text: 'cached', created_at: post(8, 0, 'alice', 2).createdAt },
    user: { username: 'Alice', profile_image_url: cachedImage }
  } } };
  const movement = { posts: [{ ...post(8, 0, 'Alice', 3), authorAvatar: '' }] };
  const archive = replayPosts(movement, cache, [post(1, -2, 'aLiCe', 0), post(2, -1, 'bob', 0), post(3, -1, 'eve', null)],
    { weekly: [{author: 'BOB', avatar: rankedImage}, {author: 'eve', avatar: 'https://evil.example/1.jpg'}] });
  assert.deepEqual(archive.map(row => row.authorAvatar), [cachedImage, rankedImage, '', cachedImage]);
  assert.equal(archive.at(-1).engagement, 3);
});

test('the exact candle excludes its upper boundary and includes subsecond posts until then', () => {
  const { createIndex } = require('../src/assets/js/candle-posts.js');
  const rows = [post(1, 0, 'alice', 1), post(2, 299.999, 'bob', 9), post(3, 300, 'bob', 12),
    post(4, -0.001, 'eve', 20), post(5, 120, 'alice', null), post(6, 121, 'stella', 0), post(2, 1, 'bob', 100)];
  const index = createIndex(rows);
  assert.equal(index.count(start, 300), 4);
  assert.equal(index.count(start + 300, 300), 1);
  const ranked = index.ranked(start, 300);
  assert.deepEqual(ranked.map(p => p.id), ['2', '1', '6', '5']);
});

function mountInspector() {
  const doc = Object.assign(new EventTarget(), { defaultView: { AbortController } });
  class Element extends EventTarget {
    constructor(tagName) {
      super();
      Object.assign(this, { tagName, ownerDocument: doc, children: [], dataset: {}, style: {} });
    }
    setAttribute() {}
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
    contains(node) { return node === this || this.children.some(child => child.contains(node)); }
    get childElementCount() { return this.children.length; }
  }
  doc.createElement = tag => new Element(tag);
  const root = doc.createElement('section');
  const chart = doc.createElement('div');
  chart.parentElement = doc.createElement('div');
  const inspector = require('../src/assets/js/candle-posts.js').mount({ root, chartElement: chart });
  const tip = chart.parentElement.children[0];
  function descendants(element) { return [element, ...element.children.flatMap(descendants)]; }
  const labels = element => descendants(element).map(node => node.textContent).filter(Boolean).join(' ');
  return { root, tip, inspector, labels };
}

test('hover follows another candle without replacing the pinned post list until the next click', () => {
  const { root, tip, inspector, labels } = mountInspector();
  inspector.setPosts([post(1, 0, 'alice', 3), post(2, 301, 'bob', 4), post(3, 302, 'eve', 5)]);
  inspector.show(start, 300, { pinned: true });
  const heading = root.children[0];
  inspector.show(start + 300, 300, { x: 20, y: 20 });
  assert.equal(tip.hidden, false);
  assert.match(labels(tip), /2 archived posts/);
  assert.match(labels(tip), /EV BO/);
  assert.equal(root.children[0], heading);
  assert.match(labels(root), /@alice/);
  inspector.hideHover();
  assert.equal(tip.hidden, true);
  assert.equal(root.children[0], heading);
  inspector.show(start + 300, 300, { pinned: true });
  assert.match(labels(root), /@eve/);
  assert.doesNotMatch(labels(root), /@alice/);
});

test('archive refresh updates coverage for an empty pinned candle and a separate hover', () => {
  const { root, tip, inspector, labels } = mountInspector();
  const first = post(1, 299.999, 'alice', 1);
  inspector.setPosts([first]);
  inspector.show(start + 300, 300, { pinned: true });
  inspector.show(start + 600, 300, { x: 20, y: 20 });
  assert.match(labels(root), /Awaiting newer posts/);
  assert.match(labels(tip), /Awaiting newer posts/);
  assert.equal(inspector.count(start + 300, 300), null);
  inspector.setPosts([first, post(2, 600, 'bob', 2)]);
  assert.match(labels(root), /0 archived posts/);
  assert.match(labels(tip), /1 archived post/);
  assert.equal(inspector.count(start + 300, 300), 0);
});
