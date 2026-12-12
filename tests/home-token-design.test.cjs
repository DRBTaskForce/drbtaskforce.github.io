const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const source = path.join(__dirname, '../src');
const read = file => fs.readFileSync(path.join(source, file), 'utf8');
const home = read('index.njk');
const token = read('token/index.njk');

test('the homepage references the original badge, smile and rooftop as reusable assets', () => {
  assert.equal(home.includes('data:image/png;base64,'), false, 'PNG payloads should stay out of the homepage HTML');
  const images = [
    ['assets/images/taskforce-logo.png', '3c0393c7c943', 2],
    ['assets/images/assembly/drb.png', 'b9502ce472b8', 2],
    ['assets/images/assembly/rooftop-cap.png', 'dcf4c7bb8dff', 1],
  ];
  const imageTags = home.match(/<(?:img|image)\b[^>]*>/g);
  for (const [file, fingerprint, count] of images) {
    assert.equal(imageTags.filter(tag => tag.includes('"/' + file + '"')).length, count, file);
    const bytes = fs.readFileSync(path.join(source, file));
    assert.equal(createHash('sha256').update(bytes).digest('hex').slice(0, 12), fingerprint, file);
  }
});

test('Home and Token offer the same contract-specific Fraction AI link and retain the exchange choices', () => {
  const buyUrl = 'https://fractionai.xyz/dapp/index?tab=tokens&amp;token=0x3ec2156d4c0a9cbdab4a016633b7bcf6a8d68ea2';
  const exchange = token.split('<section id="exchanges">')[1].split('</section>')[0];
  for (const section of [home.split('class="hero-lockup"')[1].split('</section>')[0],
    token.split('id="token-heading"')[1].split('</section>')[0], exchange]) {
    assert.ok(section.includes('href="' + buyUrl + '"'), 'Missing Fraction AI contract link');
  }
  for (const host of ['coinbase.com', 'aerodrome.finance', 'app.uniswap.org']) {
    assert.ok(exchange.includes(host), host);
  }
});

test('Token describes the limits of its liquidity lock and distinguishes received WETH from fee attribution', () => {
  assert.ok(token.includes('restricts withdrawal of that position'));
  assert.ok(token.includes('does not classify every incoming transfer as a trading-fee payment'));
  assert.ok(!/cannot be rug-pulled|fixed 0\.4%/i.test(token));
});
