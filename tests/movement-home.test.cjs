const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const bin = path.join(path.dirname(require.resolve('@11ty/eleventy/package.json')), 'cmd.js');
const panel = html => html.slice(html.indexOf('<section id="movement"'), html.indexOf('<section id="wallet"'));
function render(creators) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drb-movement-home-'));
  try {
    for (const name of ['src', 'scripts']) fs.cpSync(path.join(root, name), path.join(dir, name), { recursive: true });
    fs.copyFileSync(path.join(root, '.eleventy.js'), path.join(dir, '.eleventy.js'));
    fs.writeFileSync(path.join(dir, 'src/_data/creators.json'), JSON.stringify(creators));
    execFileSync(process.execPath, [bin, '--quiet'], { cwd: dir, stdio: 'pipe', timeout: 15000 });
    return { home: fs.readFileSync(path.join(dir, '_site/index.html'), 'utf8'), movement: fs.readFileSync(path.join(dir, '_site/movement/index.html'), 'utf8') };
  } finally {
    if (!process.env.KEEP_TEST_FIXTURES) fs.rmSync(dir, { recursive: true, force: true });
  }
}
const row = (author, impressions) => ({ author, impressions, reactions: 10, posts: 1, pct: 0 });
const rows = html => [...panel(html).matchAll(/class="account"[^>]*><a[^>]*>@([^<]+)<\/a><\/td><td class="metric"><span class="metric-value">([^<]+)/g)].map(m => [m[1], Number(m[2].replaceAll(',', ''))]);
const movementRows = html => [...html.slice(html.indexOf('id="lb-period-daily"'), html.indexOf('id="lb-period-weekly"')).matchAll(/data-author="([^"]+)"[^>]*data-impressions="([^"]+)"/g)].map(m => [m[1], Number(m[2])]);

test('home and Movement advance together from saved creator data, without changing other home sections', () => {
  const first = render({ lastUpdatedDaily: '2026-02-01T23:59:00Z', dailyHistory: { '2026-02-01': [row('Sixth', 1), row('Fifth', 25), row('Third', 750), row('First', 3000), row('Fourth', 100), row('Second', 1500)] } });
  const week = first.movement.split('id="lb-period-weekly"')[1].split('</section>')[0];
  assert.match(week, /Partial history · 1 of 7 days recorded/);
  const expected = [['First', 3000], ['Second', 1500], ['Third', 750], ['Fourth', 100], ['Fifth', 25]];
  assert.deepEqual(rows(first.home), expected);
  assert.deepEqual(movementRows(first.movement).slice(0, 5), expected);
  assert.match(panel(first.home), /datetime="2026-02-01T23:59:00.000Z"/);
  assert.match(panel(first.home), /Feb 1, 2026/);
  assert.match(panel(first.home), /--bar:50(?:\.0+)?%/);
  const second = render({ lastUpdatedDaily: '2026-02-02T00:01:00Z', dailyHistory: { '2026-02-02': [row('DRBTaskForce', 1800), row('NewLeader', 7200)] }, metricRechecks: { unavailablePosts: 1 } });
  assert.deepEqual(rows(second.home), [['NewLeader', 7200], ['DRBTaskForce', 1800]]);
  assert.deepEqual(rows(second.home), movementRows(second.movement));
  assert.match(panel(second.home), /datetime="2026-02-02T00:01:00.000Z"/);
  assert.match(panel(second.home), /Feb 2, 2026/);
  assert.match(panel(second.home), /--bar:25(?:\.0+)?%/);
  assert.match(panel(second.home), /href="#official-x-profile">@DRBTaskForce/);
  assert.ok(/id="official-x-profile"[^>]*href="https:\/\/x.com\/DRBTaskForce"/.test(second.home), "official account link must resolve to the existing footer profile");
  assert.match(panel(second.home), /earlier saved counts/);
  assert.equal(first.home.replace(panel(first.home), ''), second.home.replace(panel(second.home), ''));
});

test('missing and empty rankings never leave old homepage accounts or invent a collection date', () => {
  for (const input of [{}, { lastUpdatedDaily: '2026-02-03T01:00:00Z', dailyHistory: { '2026-02-03': [] } }]) {
    const result = render(input);
    assert.deepEqual(rows(result.home), []);
    assert.match(panel(result.home), /No saved daily ranking available/);
    assert.doesNotMatch(panel(result.home), /Sep 18|NaN|Infinity/);
    if (!input.lastUpdatedDaily) assert.match(panel(result.home), /date unavailable/);
  }
});

test('saved-list fallback preserves counts and handles zero totals and escaped author text', () => {
  const result = render({ lastUpdatedDaily: '2026-02-04T12:00:00Z', daily: [row('Zero', 0), row('A&B', 0)] });
  assert.deepEqual(rows(result.home), [['Zero', 0], ['A&amp;B', 0]]);
  assert.match(panel(result.home), /--bar:0%/);
  assert.doesNotMatch(panel(result.home), /NaN|Infinity|>\s*@A&B</);
});

test('both pages show observed view gains and distinct contributing posts in each window', () => {
  const coverage = (expectedDays, coveredDays, totalImpressions, totalAuthors, totalPosts) => ({
    expectedDays, coveredDays, complete: expectedDays === coveredDays, available: true,
    totalImpressions, totalAuthors, totalPosts,
  });
  const result = render({
    metric: 'observed-view-gains-v1',
    lastUpdatedDaily: '2026-02-08T14:00:00Z',
    daily: [{ author: 'Visible', impressions: 12, posts: 2, pct: 100 }],
    weekly: [{ author: 'Visible', impressions: 18, posts: 2, pct: 100 }],
    monthly: [{ author: 'Visible', impressions: 22, posts: 3, pct: 100 }],
    periods: {
      daily: { ...coverage(1, 1, 12, 1, 2), windowStart: '2026-02-07T14:00:00.000Z', windowEnd: '2026-02-08T14:00:00.000Z' },
      weekly: coverage(7, 2, 18, 1, 2),
      monthly: coverage(30, 3, 22, 1, 3),
    },
    dailyHistory: {
      '2026-02-08': [row('Cumulative', 5000)],
    },
  });
  const home = panel(result.home);
  assert.deepEqual(rows(result.home), [['Visible', 12]]);
  assert.match(home, /<th scope="col">View gains<\/th>/);
  assert.match(home, /12<\/span>\s*<span[^>]+>2 posts<\/span>/);
  assert.match(result.movement, /aria-controls="lb-period-daily">24 hours<\/button>/);
  for (const [period, gains, posts] of [['daily', 12, 2], ['weekly', 18, 2], ['monthly', 22, 3]]) {
    const html = result.movement.split(`id="lb-period-${period}"`)[1].split('</section>')[0];
    assert.match(html, new RegExp(`<span data-number>${gains}</span>.*${posts} posts`, 's'));
    assert.doesNotMatch(html, /Cumulative/);
  }
  assert.match(result.movement, /2 of 7 days with saved checks/);
  assert.match(result.movement, /3 of 30 days with saved checks/);
  assert.match(result.movement, /datetime="2026-02-07T14:00:00.000Z">Feb 7, 2026, 14:00 UTC/);
  assert.match(result.movement, /first view count establishes a baseline/i);
  assert.match(result.movement, /both readings.*inside.*window/i);
  assert.doesNotMatch(result.movement, /at least five reactions|first collection date/);
});

test('a baseline-only check shows unavailable follow-ups without reporting gains from saved cumulative rows', () => {
  const result = render({
    metric: 'observed-view-gains-v1',
    lastUpdatedDaily: '2026-02-09T14:00:00Z',
    periods: { daily: { expectedDays: 1, coveredDays: 1, complete: true, available: true } },
    daily: [],
    dailyHistory: { '2026-02-09': [] },
    metricRechecks: { unavailablePosts: 1 },
  });
  for (const html of [panel(result.home), result.movement]) {
    assert.match(html, /No view gains recorded/);
    assert.match(html, /follow-up.*unavailable/i);
    assert.doesNotMatch(html, /earlier saved counts/);
  }
});

test('Movement shows full measured totals and only known legacy sample counts', () => {
  const capture = {lastUpdatedDaily:'2026-12-01T14:00:00.000Z', daily:[row('SingleVisible',1)]};
  const measured = render({...capture,metric:'observed-view-gains-v1',periods:{
    daily:{available:true,complete:true,expectedDays:1,coveredDays:1,totalImpressions:400,totalPosts:72,totalAuthors:28}
  }}).movement;
  const summary = html => html.match(/<p[^>]*data-ranking-sample[^>]*>([\s\S]*?)<\/p>/)[1].replace(/<[^>]*>/g,'').replace(/\s+/g,' ').trim();
  assert.equal(summary(measured),'400 view gains · 72 contributing posts · 28 accounts');
  const legacy = render({...capture,dailyHistory:{'2026-12-01':[{...row('A',3),posts:null},row('B',7)]}}).movement;
  assert.equal(summary(legacy),'10 saved impressions · 2 accounts');
  const fallback = render(capture).movement;
  assert.equal(summary(fallback),'Full sample size unavailable.');
});
