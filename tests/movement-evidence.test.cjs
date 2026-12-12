const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const bin = path.join(path.dirname(require.resolve('@11ty/eleventy/package.json')), 'cmd.js');

function render(snapshot) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drb-movement-evidence-'));
  try {
    for (const name of ['src', 'scripts', '.eleventy.js']) {
      fs.cpSync(path.join(root, name), path.join(dir, name), { recursive: true });
    }
    fs.writeFileSync(path.join(dir, 'src/_data/creators.json'), JSON.stringify(snapshot));
    execFileSync(process.execPath, [bin, '--quiet'], { cwd: dir, stdio: 'pipe', timeout: 15000 });
    return fs.readFileSync(path.join(dir, '_site/movement/index.html'), 'utf8');
  } finally {
    if (!process.env.KEEP_TEST_FIXTURES) fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('saved gain evidence links complete post lists and global 24-hour post leaders', () => {
  const html = render({
    metric: 'observed-view-gains-v1',
    lastUpdatedDaily: '2026-02-08T14:00:00Z',
    periods: { daily: { available: true, complete: true } },
    daily: [
      { author: 'First', impressions: 37, pct: 37, posts: 1, contributions: [{ id: '9', views: 37 }] },
      { author: 'DRBTaskForce', impressions: 22, pct: 22, posts: 2, contributions: [{ id: '10', views: 20 }, { id: '11', views: 2 }] },
      { author: 'NoEvidence', impressions: 4, pct: 4, posts: 1, contributions: [{ id: 'missing', views: 4 }] },
    ],
    postDetails: {
      9: { author: 'First', text: 'Collected $DRB post.', url: 'https://x.com/First/status/9' },
      10: { author: 'DRBTaskForce', text: 'Another $DRB post.', url: 'https://x.com/DRBTaskForce/status/10' },
      11: { author: 'DRBTaskForce', text: '<script>alert(1)</script>', url: 'https://x.com/DRBTaskForce/status/11' },
      12: { author: 'Outside', text: 'Independent post.', url: 'https://x.com/Outside/status/12' },
    },
    topPosts24h: [{ id: '9', views: 37 }, { id: '12', views: 23 }, { id: '10', views: 20 }],
  });
  const daily = html.split('id="lb-period-daily"')[1].split('id="lb-period-weekly"')[0];
  assert.match(daily, /style="--share:37%"/);
  assert.match(daily, /37% share/);
  assert.match(daily, /data-author="DRBTaskForce"[^>]+data-rank="2"/);
  assert.match(daily, /Project account/);
  const disclosures = [...daily.matchAll(/<details\b[^>]*>\s*<summary[^>]*>View (\d+) posts?/g)].map(match => match[1]);
  assert.deepEqual(disclosures, ['1', '2']);
  assert.match(daily, /https:\/\/x\.com\/DRBTaskForce\/status\/11/);
  assert.match(daily, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(daily, /<script>alert\(1\)/);
  const topPosts = html.split('id="posts-gaining-title"')[1].split('</section>')[0];
  assert.match(topPosts, /Posts gaining views/);
  assert.match(topPosts, /@Outside/);
  assert.match(topPosts, /<span data-number>23<\/span>/);
});

test('the legacy impressions table keeps a real share and never exposes post evidence', () => {
  const html = render({
    lastUpdatedDaily: '2026-02-08T14:00:00Z',
    daily: [{ author: 'Saved', impressions: 10, pct: 12.5, posts: 1 }],
    topPosts24h: [{ id: '9', views: 10 }],
    postDetails: { 9: { author: 'Saved', text: 'Unavailable in legacy.', url: 'https://x.com/Saved/status/9' } },
  });
  assert.match(html, /style="--share:12\.5%"/);
  assert.match(html, /12\.5% share/);
  assert.doesNotMatch(html, /View 1 post|Posts gaining views|\/Saved\/status\/9/);
});
