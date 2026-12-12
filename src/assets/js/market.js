(() => {
  'use strict';

  function mergeCandles(previous, incoming) {
    const byTime = new Map(previous.map(row => [row.time, row]));
    incoming.forEach(row => byTime.set(row.time, row));
    return Array.from(byTime.values()).sort((a, b) => a.time - b.time);
  }

  function postTimeline(bars, timestamps, step) {
    if (!bars.length || !timestamps.length) return bars;
    const first = bars[0].time;
    const occupied = new Set(bars.map(bar => bar.time));
    const missing = [];
    for (const time of timestamps) {
      const start = Math.floor(time / step) * step;
      if (start >= first && !occupied.has(start)) {
        occupied.add(start);
        missing.push({ time: start });
      }
    }
    return missing.length ? mergeCandles(bars, missing) : bars;
  }

  function ema(points, period) {
    if (points.length < period) return [];
    let value = points.slice(0, period).reduce((sum, p) => sum + p.value, 0) / period;
    return points.slice(period - 1).map((point, index) => {
      if (index) value += (point.value - value) * 2 / (period + 1);
      return { time: point.time, value };
    });
  }

  function indicators(bars) {
    const points = bars.map(row => ({ time: row.time, value: row.close }));
    const fast = ema(points, 12);
    const macd = ema(points, 26).map((point, index) => ({
      time: point.time, value: fast[index + 14].value - point.value,
    }));
    const rsi = [];
    let gain = 0, loss = 0;
    for (let i = 1; i < bars.length; i++) {
      const change = bars[i].close - bars[i - 1].close;
      const up = Math.max(change, 0), down = Math.max(-change, 0);
      if (i <= 14) {
        gain += up / 14;
        loss += down / 14;
      } else {
        gain = (13 * gain + up) / 14;
        loss = (13 * loss + down) / 14;
      }
      if (i >= 14) rsi.push({ time: bars[i].time, value: loss ? 100 - 100 / (1 + gain / loss) : gain ? 100 : 50 });
    }
    return { rsi, macd, signal: ema(macd, 9) };
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { mergeCandles, postTimeline, indicators };
    return;
  }

  const $ = id => document.getElementById(id);
  const page = $('market');
  if (!page) return;
  const feed = window.DRBMarketFeed;
  const lib = window.LightweightCharts;
  const palette = getComputedStyle(page);
  const color = token => palette.getPropertyValue(token).trim();
  const usdPrice = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 5 });
  const usdValue = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
  const quantity = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
  const monthDay = { month: 'short', day: 'numeric' };
  const clock = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
  const timestamp = { ...monthDay, ...clock, second: '2-digit', timeZoneName: 'short' };
  const tradeClock = new Intl.DateTimeFormat('en-US', timestamp);
  const feedClock = new Intl.DateTimeFormat('en-US', { ...timestamp, year: 'numeric' });
  const money = n => Number.isFinite(n) ? '$' + usdPrice.format(n) : '—';
  const stamp = seconds => feedClock.format(seconds * 1000);
  const ranges = { '1H': 3600, '6H': 21600, '1D': 86400, '7D': 604800, '30D': 2592000 };
  const intervals = [1, 5, 15, 60];
  let range = '7D', minutes = 60;
  const step = () => minutes * 60;
  const chartElement = $('market-chart');
  const setText = (id, value) => { if ($(id).textContent !== value) $(id).textContent = value; };
  const hint = 'Hover for post counts. Select a candle to read posts. Times are local.';
  const params = new URL(location.href).searchParams;
  const rawTime = params.get('at') || '';
  const at = /^\d{1,12}$/.test(rawTime) ? Number(rawTime) : 0;
  let linked = Number.isSafeInteger(at) && at > 0 && at <= 253402300799
    ? { time: at, postId: /^\d{1,20}$/.test(params.get('post') || '') ? params.get('post') : null } : null;
  let linkedOpened = false, inspectedTime = null;
  let chart, plot, postActivity, volume, rsi, macd, signal, drawing;
  const inspector = window.DRBCandlePosts?.mount({ root: $('candle-posts'), chartElement, onClear: clearSelection });
  const savedIntervals = new Map();
  let candles = [], visible = [], recentTrades = [], postTimes = [];
  let lastCandleCheck = null, lastTradeCheck = null, liveCandles = false, liveTrades = false;
  let candlesFailed = false, tradesFailed = false, historyMessage = '', historyPending = false;
  let candlePoll, tradePoll, postPoll, archivePoll, creatorPoll, historicPrices;
  let tradeSide = 'all', rowLimit = 15, tableKey = '', viewNeedsFit = true, pageActive = true;

  function clearSelection(returnToLatest = true) {
    inspectedTime = null;
    chart?.clearCrosshairPosition();
    if (!linked) return;
    linked = null;
    const url = new URL(location.href);
    for (const key of ['at', 'post', 'lead']) url.searchParams.delete(key);
    window.history.replaceState(window.history.state, '', url);
    historicPrices?.abort();
    historyPending = false;
    historyMessage = '';
    if (returnToLatest) { viewNeedsFit = true; drawChart(); }
  }

  async function json(url, signal, cache = 'default') {
    const response = await fetch(url, { signal, cache });
    if (!response.ok) throw new Error('Feed HTTP ' + response.status);
    return response.json();
  }

  function setPressed(attribute, value) {
    page.querySelectorAll('button[data-' + attribute + ']').forEach(button =>
      button.setAttribute('aria-pressed', String(button.dataset[attribute] === value)));
  }

  function drawTrades() {
    const windowed = feed.tradeWindow(recentTrades, tradeSide, rowLimit);
    const rows = windowed.rows;
    let state = lastTradeCheck ? (liveTrades ? 'Checked ' : 'Saved ') + stamp(lastTradeCheck)
      : tradesFailed ? 'The swap feed is unavailable.' : 'Connecting to the swap feed…';
    if (tradesFailed && lastTradeCheck) state += ' · Refresh unavailable';
    setText('market-trade-state', state);
    $('market-trade-empty').hidden = Boolean(rows.length);
    const noRows = lastTradeCheck ? 'No matching swaps in the latest feed.'
      : tradesFailed ? 'No saved trades available.' : 'Loading swaps…';
    setText('market-trade-empty', noRows);
    $('market-more').hidden = rows.length >= windowed.total;
    const key = tradeSide + ':' + rows.map(row => row.id).join('|');
    if (key === tableKey) return;
    tableKey = key;
    const fragment = document.createDocumentFragment();
    for (const row of rows) {
      const tr = document.createElement('tr');
      const td = (value, className) => {
        const cell = tr.insertCell();
        if (className) cell.className = className;
        cell.textContent = value;
        return cell;
      };
      const first = td('');
      const time = document.createElement('time');
      time.dateTime = new Date(row.time * 1000).toISOString();
      time.textContent = tradeClock.format(row.time * 1000);
      if (row.tx && /^0x[0-9a-f]{64}$/i.test(row.tx)) {
        const link = document.createElement('a');
        link.href = 'https://basescan.org/tx/' + row.tx;
        link.target = '_blank'; link.rel = 'noopener noreferrer';
        link.title = 'View transaction on BaseScan';
        link.append(time); first.append(link);
      } else first.append(time);
      const side = document.createElement('span');
      side.className = 'market-side';
      side.dataset.side = row.side;
      side.textContent = row.side === 'buy' ? 'Buy' : 'Sell';
      td('').append(side);
      td(Number.isFinite(row.volume) ? usdValue.format(row.volume) :
        Number.isFinite(row.amountWeth) ? usdPrice.format(row.amountWeth) + ' WETH' : '—');
      td(Number.isFinite(row.amount) ? quantity.format(row.amount) : '—');
      td(Number.isFinite(row.price) ? money(row.price) :
        Number.isFinite(row.priceWeth) ? usdPrice.format(row.priceWeth) + ' WETH' : '—');
      const sender = td('');
      if (/^0x[0-9a-f]{40}$/i.test(row.address || '')) {
        const address = document.createElement('a');
        address.href = 'https://basescan.org/address/' + row.address;
        address.textContent = row.address.slice(0, 6) + '…' + row.address.slice(-4);
        address.title = 'View sender ' + row.address + ' on BaseScan';
        address.target = '_blank'; address.rel = 'noopener noreferrer';
        const copy = document.createElement('button');
        copy.type = 'button'; copy.className = 'market-address-copy'; copy.dataset.address = row.address;
        copy.setAttribute('aria-label', 'Copy sender address ' + row.address);
        copy.textContent = 'Copy'; sender.append(address, copy);
      } else sender.textContent = 'Unavailable';
      fragment.append(tr);
    }
    $('market-trade-rows').replaceChildren(fragment);
  }

  function chartState() {
    if (lastCandleCheck) return (liveCandles ? 'Checked ' : 'Saved ') + stamp(lastCandleCheck)
      + (candlesFailed ? ' · Refresh unavailable' : '');
    return candlesFailed ? 'The price feed is unavailable.' : 'Connecting to price feed…';
  }

  function chartQuote(bars) {
    const last = bars.at(-1), prior = bars.at(-2);
    setText('market-price', last ? money(last.close) : '—');
    const delta = $('market-change');
    if (prior?.close > 0 && last) {
      const change = (last.close / prior.close - 1) * 100;
      delta.dataset.side = change > 0 ? 'up' : change < 0 ? 'down' : 'flat';
      delta.textContent = (change > 0 ? '+' : '') + change.toFixed(2) + '% vs prior close';
    } else {
      delete delta.dataset.side;
      delta.textContent = last ? 'Last recorded price' : 'No price available.';
    }
  }

  function legend(bar) {
    setText('market-ohlc', bar && !Number.isFinite(bar.close) ? 'No recorded price for this interval' : bar ? 'O ' + usdPrice.format(bar.open) + '  H ' + usdPrice.format(bar.high)
      + '  L ' + usdPrice.format(bar.low) + '  C ' + usdPrice.format(bar.close) : 'OHLC in USD');
  }

  function fitView(anchor = null) {
    if (!chart || !visible.length) return;
    const last = anchor == null ? visible.length - 1 : visible.findLastIndex(bar => bar.time <= anchor);
    if (last < 0) return;
    const start = visible[last].time + step() - ranges[range];
    const first = visible.findIndex(bar => bar.time >= start);
    chart.timeScale().setVisibleLogicalRange({ from: first - .7, to: last + 2 });
    viewNeedsFit = false;
  }

  function drawPostActivity() {
    if (!postActivity || !inspector) return;
    const interval = step();
    postActivity.setData(visible.map(bar => {
      const count = inspector.count(bar.time, interval);
      return count > 0 ? { time: bar.time, value: count } : { time: bar.time };
    }));
  }

  function drawChart() {
    const target = linked ? Math.floor(linked.time / step()) * step() : null;
    // A Movement link can refer to a date far outside the recent feed.
    const timeline = postTimeline(candles, postTimes, step());
    const targetPresent = target != null && timeline.some(bar => bar.time === target);
    visible = target == null || targetPresent ? timeline : [];
    const latest = candles.at(-1);
    setText('market-chart-state', chartState());
    chartQuote(candles);
    legend(visible.find(bar => bar.time === inspectedTime) || latest);
    const label = minutes === 60 ? '1-hour' : minutes + '-minute';
    setText('market-period', label + ($('market-style').value === 'line' ? ' closes' : ' candles'));
    $('market-earlier').disabled = !visible.length || historyPending;
    const missing = $('market-chart-empty');
    missing.hidden = Boolean(chart && visible.length);
    missing.textContent = !chart ? 'The chart could not be displayed.' : historyPending ? 'Loading price history…'
      : target != null ? 'Price data is unavailable for the linked candle.'
      : lastCandleCheck || candlesFailed ? 'Price history is unavailable for this range.' : 'Loading price history…';
    setText('market-chart-hint', historyMessage || hint);
    inspector?.setWindow(target != null && !targetPresent ? [{ time: target }] : visible, step());
    if (linked && !linkedOpened) {
      inspectedTime = target;
      inspector?.show(target, step(), { pinned: true, postId: linked.postId });
      linkedOpened = true;
    }
    if (!chart || !plot) return;
    const isLine = $('market-style').value === 'line';
    plot.setData(isLine ? visible.map(b => Number.isFinite(b.close) ? { time: b.time, value: b.close } : { time: b.time }) : visible);
    if (volume) volume.setData(visible.filter(b => Number.isFinite(b.volume)).map(b => ({
      time: b.time, value: b.volume, color: b.close >= b.open ? '#94b9ac' : '#d2a5a6',
    })));
    if (rsi || macd) {
      const series = indicators(candles);
      rsi?.setData(series.rsi);
      macd?.setData(series.macd);
      signal?.setData(series.signal);
    }
    drawPostActivity();
    if (viewNeedsFit) fitView(target);
    drawing?.redraw();
  }

  function series() {
    if (!chart) return;
    const viewport = plot && chart.timeScale().getVisibleLogicalRange();
    for (const item of [signal, macd, rsi, volume, postActivity, plot]) if (item) chart.removeSeries(item);
    signal = macd = rsi = volume = postActivity = plot = null;
    const priceFormat = { type: 'custom', minMove: 0.000000001, formatter: n => usdPrice.format(n) };
    const isLine = $('market-style').value === 'line';
    plot = chart.addSeries(isLine ? lib.LineSeries : lib.CandlestickSeries, {
      priceFormat, ...(isLine ? { color: '#254f76', lineWidth: 2 }
        : { upColor: color('--candle-up'), downColor: color('--candle-down'),
          borderUpColor: color('--wick-up'), borderDownColor: color('--wick-down'),
          wickUpColor: color('--wick-up'), wickDownColor: color('--wick-down') }),
    });
    const checked = name => page.querySelector('input[name="' + name + '"]').checked;
    let pane = 0;
    if (checked('posts')) {
      postActivity = chart.addSeries(lib.HistogramSeries, {
        color: '#ab742d', priceFormat: { type: 'price', precision: 0, minMove: 1 },
        priceLineVisible: false, lastValueVisible: false,
      }, ++pane);
    }
    $('market-post-key').hidden = !postActivity;
    if (checked('volume')) {
      volume = chart.addSeries(lib.HistogramSeries, { title: 'Vol USD', priceFormat: { type: 'volume' },
        priceLineVisible: false, lastValueVisible: false }, ++pane);
    }
    if (checked('rsi')) rsi = chart.addSeries(lib.LineSeries, { title: 'RSI', color: '#73548a',
      lineWidth: 1, priceLineVisible: false }, ++pane);
    if (checked('macd')) {
      macd = chart.addSeries(lib.LineSeries, { title: 'MACD', color: '#315c83', lineWidth: 1,
        priceFormat, priceLineVisible: false }, ++pane);
      signal = chart.addSeries(lib.LineSeries, { title: 'Signal', color: '#98682c', lineWidth: 1,
        priceFormat, priceLineVisible: false }, pane);
    }
    chartElement.parentElement.dataset.extra = String(Math.max(0, pane - 1));
    chart.panes().forEach((p, i) => p.setStretchFactor(i === 0 ? 5 : 1.4));
    viewNeedsFit = !viewport;
    drawChart();
    if (viewport) chart.timeScale().setVisibleLogicalRange(viewport);
  }

  if (lib) {
    const ticks = new Map([
      [lib.TickMarkType.Year, new Intl.DateTimeFormat('en-US', { year: 'numeric' })],
      [lib.TickMarkType.Month, new Intl.DateTimeFormat('en-US', { month: 'short' })],
      [lib.TickMarkType.DayOfMonth, new Intl.DateTimeFormat('en-US', monthDay)],
      [lib.TickMarkType.Time, new Intl.DateTimeFormat('en-US', clock)],
      [lib.TickMarkType.TimeWithSeconds, new Intl.DateTimeFormat('en-US', { ...clock, second: '2-digit' })],
    ]);
    chart = lib.createChart(chartElement, {
      autoSize: true, layout: { background: { color: '#fff' }, textColor: '#51595e', fontSize: 11,
        panes: { separatorColor: '#e4e6e7', separatorHoverColor: '#d4d8db' } },
      grid: { horzLines: { color: '#eaf0f3' }, vertLines: { color: '#f2f5f7' } },
      rightPriceScale: { borderColor: '#e3e6e8' }, timeScale: { timeVisible: true,
        secondsVisible: false, borderColor: '#e3e6e8', minBarSpacing: .25,
        tickMarkFormatter: (seconds, type) => ticks.get(type).format(seconds * 1000) },
      handleScroll: { vertTouchDrag: false },
      crosshair: { mode: lib.CrosshairMode.Normal,
        vertLine: { width: 1, color: '#7d8eaa', labelBackgroundColor: '#364b69' },
        horzLine: { width: 1, color: '#7d8eaa', labelBackgroundColor: '#364b69' } },
      localization: { locale: 'en-US', timeFormatter: stamp },
    });
    series();
    drawing = window.DRBMarketDraw?.mount({ root: $('market-draw-tools'), chartElement, chart,
      getSeries: () => plot, getBars: () => visible });
    const isDrawing = () => chartElement.parentElement.dataset.drawing === 'true';
    chart.subscribeCrosshairMove(param => {
      const bar = visible.find(b => b.time === param?.time);
      legend(bar || visible.find(b => b.time === inspectedTime) || visible.at(-1));
      if (!bar || !param.point || isDrawing()) { inspector?.hideHover(); return; }
      inspector?.show(bar.time, step(), param.point);
    });
    chartElement.addEventListener('pointerleave', () => inspector?.hideHover());
    chart.subscribeClick(param => {
      if (!isDrawing() && visible.some(b => b.time === param?.time)) pinCandle(param.time);
    });
    chartElement.addEventListener('keydown', event => {
      if (event.key === 'Escape') { inspector?.clear(); return; }
      if (isDrawing() || !['ArrowLeft', 'ArrowRight', 'Enter', ' '].includes(event.key) || !visible.length) return;
      event.preventDefault();
      const bounds = chart.timeScale().getVisibleLogicalRange();
      const lastOnScreen = bounds ? Math.min(visible.length - 1, Math.max(0, Math.floor(bounds.to))) : visible.length - 1;
      let index = visible.findIndex(bar => bar.time === inspectedTime);
      if (index < 0) index = lastOnScreen;
      else if (event.key === 'ArrowLeft') index = Math.max(0, index - 1);
      else if (event.key === 'ArrowRight') index = Math.min(visible.length - 1, index + 1);
      const bar = visible[index];
      if (bounds && (index < bounds.from || index > bounds.to)) {
        const offset = index < bounds.from ? index - bounds.from : index - bounds.to;
        chart.timeScale().setVisibleLogicalRange({ from: bounds.from + offset, to: bounds.to + offset });
      }
      pinCandle(bar.time);
      if (Number.isFinite(bar.close)) chart.setCrosshairPosition(bar.close, bar.time, plot);
    });
  }

  function pinCandle(time) {
    if (linked && Math.floor(linked.time / step()) * step() !== time) clearSelection(false);
    inspectedTime = time;
    inspector?.show(time, step(), { pinned: true, postId: linked?.postId });
  }

  function saveInterval() {
    savedIntervals.set(minutes, { candles, asOf: lastCandleCheck, live: liveCandles });
  }

  function refreshCandles() {
    candlePoll?.pause();
    const limit = Math.min(1000, Math.ceil(ranges[range] / step()) + 40);
    candlePoll = feed.createPoller(60000, async abortSignal =>
      feed.normalizeCandles(await json(feed.candleUrl({ minutes, limit }), abortSignal)),
    bars => {
      candles = mergeCandles(candles, bars);
      lastCandleCheck = Math.floor(Date.now() / 1000);
      candlesFailed = false;
      liveCandles = true;
      saveInterval();
      drawChart();
    }, () => { candlesFailed = true; drawChart(); });
    if (pageActive && !document.hidden) candlePoll.resume();
  }

  function updateRecent(rows, asOf, isLive) {
    recentTrades = rows;
    lastTradeCheck = asOf;
    liveTrades = isLive;
    drawTrades();
  }

  async function history(time, earlier = false) {
    if (!feed || !Number.isFinite(time)) return;
    const target = Math.floor(time / step()) * step();
    if (!earlier && candles.some(bar => bar.time === target)) return;
    historicPrices?.abort();
    const controller = new AbortController();
    historicPrices = controller;
    const before = earlier ? time : target + step() * 3;
    historyPending = true;
    historyMessage = 'Loading earlier price history…';
    drawChart();
    try {
      const data = feed.normalizeCandles(await json(feed.candleUrl({ minutes, before, limit: Math.min(1000, Math.ceil(ranges[range] / step()) + 40) }), controller.signal));
      if (controller.signal.aborted) return;
      const loaded = new Set(candles.map(bar => bar.time));
      const added = data.some(row => !loaded.has(row.time));
      // The most recent feed owns any overlap with historical pages.
      candles = mergeCandles(data, candles);
      saveInterval();
      historyMessage = added ? '' : 'No additional price history in that window.';
      if (earlier && data.length && chart && added) {
        drawChart();
        fitView(data.at(-1).time);
      } else viewNeedsFit = true;
    } catch {
      if (!controller.signal.aborted) historyMessage = 'Earlier price history is unavailable.';
    } finally {
      if (!controller.signal.aborted) {
        historyPending = false;
        drawChart();
      }
    }
  }

  function changeView(nextRange, nextMinutes) {
    inspector?.clear();
    clearSelection();
    historicPrices?.abort();
    historyMessage = ''; historyPending = false;
    range = nextRange;
    minutes = nextMinutes;
    setPressed('range', range);
    $('market-candle-size').value = String(minutes);
    const cached = savedIntervals.get(minutes);
    candles = cached?.candles || [];
    lastCandleCheck = cached?.asOf || null;
    liveCandles = cached?.live || false;
    candlesFailed = false;
    viewNeedsFit = true;
    drawChart();
    if (feed) refreshCandles();
  }

  page.querySelectorAll('[data-range]').forEach(button => button.addEventListener('click', () => {
    const next = button.dataset.range;
    // GeckoTerminal serves up to 1,000 bars per page.
    const minimum = ranges[next] / (1000 * 60);
    changeView(next, minutes >= minimum ? minutes : intervals.find(size => size >= minimum));
  }));
  $('market-candle-size').addEventListener('change', event => {
    const next = Number(event.target.value);
    const longest = Object.keys(ranges).findLast(name => ranges[name] <= next * 60 * 1000);
    changeView(ranges[range] <= ranges[longest] ? range : longest, next);
  });
  $('market-style').addEventListener('change', series);
  page.querySelectorAll('.market-indicators input').forEach(input => input.addEventListener('change', series));
  const menu = page.querySelector('.market-indicators');
  document.addEventListener('click', event => { if (!menu.contains(event.target)) menu.open = false; });
  menu.addEventListener('keydown', event => {
    if (event.key === 'Escape') { menu.open = false; menu.querySelector('summary').focus(); }
  });
  $('market-earlier').addEventListener('click', () => {
    const bounds = chart?.timeScale().getVisibleLogicalRange();
    const first = bounds ? Math.max(0, Math.min(visible.length - 1, Math.round(bounds.from + .5))) : 0;
    if (first > 0) {
      fitView(visible[first - 1].time);
      historyMessage = '';
      setText('market-chart-hint', hint);
    } else history(visible[0]?.time, true);
  });
  page.querySelectorAll('button[data-side]').forEach(button => button.addEventListener('click', () => {
    tradeSide = button.dataset.side;
    rowLimit = 15;
    setPressed('side', tradeSide);
    drawTrades();
  }));
  $('market-more').addEventListener('click', () => { rowLimit += 15; drawTrades(); });
  $('market-trade-rows').addEventListener('click', async event => {
    const address = event.target.closest('button[data-address]')?.dataset.address;
    if (!address) return;
    try {
      await navigator.clipboard.writeText(address);
      setText('market-copy-status', 'Sender address copied.');
    } catch {
      setText('market-copy-status', 'Sender address: ' + address);
      const selection = window.getSelection();
      const textRange = document.createRange();
      textRange.selectNodeContents($('market-copy-status'));
      selection?.removeAllRanges(); selection?.addRange(textRange);
    }
  });

  if (!feed) {
    setText('market-chart-state', 'The price feed is unavailable.');
    setText('market-trade-state', 'The swap feed is unavailable.');
    setText('market-chart-empty', 'Market data could not be loaded.');
    setText('market-trade-empty', 'No swaps available.');
    return;
  }

  refreshCandles();
  tradePoll = feed.createPoller(30000, async abortSignal => feed.normalizeTrades(await json(feed.urls.trades, abortSignal)),
    rows => { tradesFailed = false; updateRecent(rows, Math.floor(Date.now() / 1000), true); },
    () => { tradesFailed = true; drawTrades(); });
  if (!document.hidden) tradePoll.resume();

  json('/assets/data/market-snapshot.json').then(saved => {
    const fallback = { asOf: saved.asOf, candles: saved.candles };
    const snapshots = { [saved.minutes]: fallback, ...saved.intervals };
    for (const [size, snapshot] of Object.entries(snapshots)) {
      const interval = Number(size), asOf = Date.parse(snapshot.asOf) / 1000;
      if (!intervals.includes(interval) || !Array.isArray(snapshot.candles) || !Number.isFinite(asOf)) continue;
      const current = savedIntervals.get(interval);
      const combined = mergeCandles(snapshot.candles, current?.candles || []);
      savedIntervals.set(interval, { candles: combined, asOf: current?.asOf || asOf, live: Boolean(current?.live) });
    }
    const current = savedIntervals.get(minutes);
    if (current) {
      candles = current.candles;
      lastCandleCheck = current.asOf;
      drawChart();
    }
    const tradeAsOf = Date.parse(saved.tradeAsOf || saved.asOf) / 1000;
    if (!liveTrades && Number.isFinite(tradeAsOf) && Array.isArray(saved.trades)) updateRecent(saved.trades, tradeAsOf, false);
  }).catch(() => {}).finally(() => { if (linked) history(linked.time); });

  const postsById = new Map();
  let hasArchive = false;
  let latestPostTime = 0;
  function postStatus() {
    const hours = Math.floor((Date.now() / 1000 - latestPostTime) / 3600);
    const stale = latestPostTime > 0 && hours >= 3;
    $('market-post-date').dataset.stale = String(stale);
    const label = stale ? 'No newer posts captured in ' + hours + 'h · Last post ' : 'Latest saved post · ';
    setText('market-post-date', latestPostTime ? label + stamp(latestPostTime)
      : hasArchive ? 'No saved posts.' : 'Post archive unavailable.');
  }
  function updatePosts(rows, { historical = false, complete = false } = {}) {
    if (Array.isArray(rows)) {
      if (complete) hasArchive = true;
      for (const post of rows) {
        if (!post?.id) continue;
        const previous = postsById.get(post.id);
        const combined = historical ? { ...post, ...previous } : { ...previous, ...post };
        combined.authorAvatar = combined.authorAvatar || previous?.authorAvatar || post.authorAvatar;
        postsById.set(post.id, combined);
      }
    }
    const posts = Array.from(postsById.values());
    postTimes = posts.map(post => Date.parse(post.createdAt) / 1000).filter(Number.isFinite);
    inspector?.setPosts(hasArchive || posts.length ? posts : null);
    latestPostTime = postTimes.reduce((latest, time) => Math.max(latest, time), 0);
    postStatus();
    drawChart();
  }
  const archivePath = '/assets/data/market-posts.json';
  const publishedArchive = new URL('https://drbtaskforce.com/assets/data/market-posts.json');
  if (publishedArchive.origin !== location.origin) {
    json(archivePath).then(rows => updatePosts(rows, { historical: true, complete: true })).catch(() => updatePosts());
  }
  archivePoll = feed.createPoller(30 * 60000, abortSignal => json(publishedArchive.href, abortSignal, 'no-cache'),
    rows => updatePosts(rows, { complete: true }), () => updatePosts());
  if (!document.hidden) archivePoll.resume();
  if (feed.urls.posts && feed.normalizePosts) {
    postPoll = feed.createPoller(300000, async abortSignal => feed.normalizePosts(await json(feed.urls.posts, abortSignal, 'no-cache')),
      rows => updatePosts(rows), postStatus);
    if (!document.hidden) postPoll.resume();
  }

  // A file preview can predate deployment of the full chart archive.
  // Check the public cache revision before downloading the multi-MB collector file.
  if (location.protocol === 'file:') {
    let revision = page.dataset.creatorCache;
    const repo = 'DRBTaskForce/drbtaskforce.github.io';
    const file = 'data/creator-post-cache.json';
    creatorPoll = feed.createPoller(5 * 60000, async signal => {
      const commits = await json('https://api.github.com/repos/' + repo + '/commits?path=' + file + '&per_page=1', signal, 'no-cache');
      const commit = commits[0]?.sha;
      if (!/^[0-9a-f]{40}$/.test(commit) || commit === revision) return null;
      const meta = await json('https://api.github.com/repos/' + repo + '/contents/' + file + '?ref=' + commit, signal);
      if (meta.sha === revision) return { revision: commit };
      const cache = await json('https://raw.githubusercontent.com/' + repo + '/' + commit + '/' + file, signal);
      return { revision: commit, posts: feed.normalizeCreatorPosts(cache) };
    }, result => {
      if (!result) return;
      revision = result.revision;
      if (result.posts) updatePosts(result.posts);
    }, () => {});
    if (!document.hidden) creatorPoll.resume();
  }

  function visibility() {
    const action = document.hidden || !pageActive ? 'pause' : 'resume';
    candlePoll[action]();
    tradePoll[action]();
    postPoll?.[action]();
    archivePoll[action]();
    creatorPoll?.[action]();
  }
  document.addEventListener('visibilitychange', visibility);
  window.addEventListener('pagehide', () => { pageActive = false; visibility(); });
  window.addEventListener('pageshow', () => { pageActive = true; visibility(); });
})();
