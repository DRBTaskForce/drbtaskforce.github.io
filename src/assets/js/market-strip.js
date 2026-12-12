(() => {
  'use strict';
  const strip = document.querySelector('.market-strip');
  const feed = window.DRBMarketFeed;
  if (!strip || !feed) return;
  const price = strip.querySelector('[data-market-price]');
  const change = strip.querySelector('[data-market-change]');
  const status = strip.querySelector('[data-market-status]');
  const line = strip.querySelector('path');
  const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumSignificantDigits: 5 });
  const stamp = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short' });
  const poolURL = new URL(feed.urls.trades);
  poolURL.pathname = poolURL.pathname.replace(/\/trades$/, '');
  poolURL.search = '';
  let visible = true, fresh = false, lineChecked = 0, lastObservation = '';
  async function json(url, signal) {
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error('Market provider unavailable');
    return response.json();
  }
  function draw(candles) {
    const values = candles.map(row => row.close).filter(value => Number.isFinite(value) && value > 0);
    if (values.length < 2) return;
    const low = Math.min(...values), high = Math.max(...values);
    line.setAttribute('d', values.map((value, i) => {
      const y = high === low ? 20 : 36 - (value - low) / (high - low) * 32;
      return (i ? 'L' : 'M') + (i * 148 / (values.length - 1) + 1).toFixed(1) + ',' + y.toFixed(1);
    }).join(' '));
  }
  json('/assets/data/market-strip.json').then(saved => {
    if (fresh || !saved.candles?.length) return;
    price.textContent = usd.format(saved.close);
    draw(saved.candles);
    lastObservation = 'Saved pool candles · ' + stamp.format(saved.time * 1000);
    status.textContent = lastObservation;
  }).catch(() => {});
  const poll = feed.createPoller(60000, async signal => {
    const refreshLine = Date.now() - lineChecked > 300000;
    const [pool, history] = await Promise.allSettled([
      json(poolURL, signal),
      refreshLine ? json(feed.candleUrl({ minutes: 60, limit: 24 }), signal).then(feed.normalizeCandles) : null,
    ]);
    return { pool, history };
  }, ({ pool, history }) => {
    if (history.status === 'fulfilled' && history.value?.length) { draw(history.value); lineChecked = Date.now(); }
    const attrs = pool.status === 'fulfilled' && pool.value?.data?.attributes;
    if (!(Number(attrs?.base_token_price_usd) > 0)) {
      status.textContent = lastObservation ? lastObservation + ' · refresh delayed' : 'Pool feed unavailable';
      return;
    }
    fresh = true;
    price.textContent = usd.format(Number(attrs.base_token_price_usd));
    const percent = attrs.price_change_percentage?.h24;
    change.textContent = percent != null && Number.isFinite(Number(percent))
      ? new Intl.NumberFormat('en', { signDisplay: 'exceptZero', maximumFractionDigits: 2 }).format(Number(percent)) + '% · 24h' : 'Price in USD';
    lastObservation = 'GeckoTerminal · checked ' + stamp.format(Date.now());
    status.textContent = lastObservation;
  }, () => { status.textContent = lastObservation ? lastObservation + ' · refresh delayed' : 'Pool feed unavailable'; });
  function update() { if (visible && !document.hidden) poll.resume(); else poll.pause(); }
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; update(); }, { rootMargin: '150px' }).observe(strip);
  } else update();
  document.addEventListener('visibilitychange', update);
  window.addEventListener('pagehide', () => poll.pause());
  window.addEventListener('pageshow', update);
})();
