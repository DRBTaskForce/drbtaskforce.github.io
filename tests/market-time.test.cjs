const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const seconds = iso => Date.parse(iso) / 1000;
const marketSource = fs.readFileSync(path.join(__dirname, '../src/assets/js/market.js'), 'utf8');

function chartOptions(zone) {
  const previous = process.env.TZ;
  process.env.TZ = zone;
  let options;
  const captured = new Error('Chart options captured');
  const library = {
    CrosshairMode: { Normal: 0 },
    TickMarkType: { Year: 0, Month: 1, DayOfMonth: 2, Time: 3, TimeWithSeconds: 4 },
    createChart(element, settings) { options = settings; throw captured; },
  };
  try {
    assert.throws(() => vm.runInNewContext(marketSource, {
      window: { LightweightCharts: library }, document: { getElementById: () => ({}) },
      getComputedStyle: () => ({}), location: { href: 'https://example.test/market/' }, URL,
    }), error => error === captured);
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
  return options;
}

test('chart ticks include fractional-hour offsets and display the local calendar date', () => {
  const { timeScale } = chartOptions('Asia/Kathmandu');
  const instant = seconds('2026-04-30T18:30:00Z');
  assert.equal(timeScale.tickMarkFormatter?.(instant, 3), '00:15');
  assert.match(timeScale.tickMarkFormatter(instant, 2), /May 1/);
});

test('crosshair labels distinguish both occurrences of 01:00 in Chicago', () => {
  const { localization } = chartOptions('America/Chicago');
  assert.match(localization.timeFormatter?.(seconds('2026-11-01T06:00:00Z')) || '', /01:00.*CDT/);
  assert.match(localization.timeFormatter(seconds('2026-11-01T07:00:00Z')), /01:00.*CST/);
});
