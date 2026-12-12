(function (scope) {
  'use strict';

  const PAGE_SIZE = 12;
  const MAX_SECOND = 253402300799;
  const isSecond = value => Number.isSafeInteger(value) && value > 0 && value <= MAX_SECOND;
  const isId = value => typeof value === 'string' && /^\d{1,20}$/.test(value);
  const minuteOf = second => Math.floor(second / 60) * 60;
  const candleOf = second => Math.floor(second / 300) * 300;

  function lowerBound(rows, second) {
    let left = 0, right = rows.length;
    while (left < right) {
      const mid = Math.floor((left + right) / 2);
      if (rows[mid].time < second) left = mid + 1;
      else right = mid;
    }
    return left;
  }

  function createPriceIndex() {
    const valid = price => Number.isFinite(price) && price > 0;
    let candles = [], step = 0, usd = [], weth = [];
    const change = (open, close, unit) => ({
      side: close > open ? 'up' : close < open ? 'down' : 'flat', unit,
    });

    function endpoints(rows, start, end) {
      const first = lowerBound(rows, start), last = lowerBound(rows, end + 1) - 1;
      return first <= last ? [rows[first], rows[last]] : [];
    }

    return {
      setCandles(rows, seconds) {
        step = seconds;
        // The chart feed supplies candles in chronological order.
        candles = rows.filter(bar => isSecond(bar.time) && valid(bar.open) && valid(bar.close));
      },
      setTrades(rows) {
        // The trade tape is newest first, including executions in the same second.
        const ordered = rows.filter(row => isSecond(row.time)).reverse();
        usd = ordered.filter(row => valid(row.price));
        weth = ordered.filter(row => valid(row.priceWeth));
      },
      direction(start, end, cursor) {
        const until = Math.min(end, cursor);
        // A candle's close belongs to its final second and is known at the next boundary.
        const [opening, closing] = endpoints(candles, start, Math.min(end - step + 1, cursor - step));
        const [first, last] = endpoints(usd, start, until);
        if (opening) {
          const open = first && first.time < opening.time ? first.price : opening.open;
          const close = last && last.time >= closing.time + step ? last.price : closing.close;
          return change(open, close, 'USD');
        }
        if (first && first !== last) return change(first.price, last.price, 'USD');
        const [wethFirst, wethLast] = endpoints(weth, start, until);
        if (wethFirst && wethFirst !== wethLast) return change(wethFirst.priceWeth, wethLast.priceWeth, 'WETH');
        return { side: 'unknown' };
      },
    };
  }

  function createIndex(saved) {
    const byId = new Map();
    for (const raw of saved || []) {
      if (!raw || !isId(raw.id) || byId.has(raw.id)) continue;
      const time = isSecond(raw.time) ? raw.time : Math.ceil(Date.parse(raw.createdAt) / 1000);
      if (!isSecond(time)) continue;
      const reactions = raw.reactions ?? raw.engagement;
      byId.set(raw.id, {
        id: raw.id, time, text: String(raw.text || ''),
        author: String(raw.authorUsername || raw.author || '').replace(/^@/, ''),
        reactions: Number.isFinite(reactions) && reactions >= 0 ? reactions : null,
      });
    }
    const rows = Array.from(byId.values()).sort((a, b) =>
      a.time - b.time || a.id.length - b.id.length || a.id.localeCompare(b.id));
    const lower = second => lowerBound(rows, second);
    function frame(start, end, cursor, selectedId, selectedAt = 0) {
      const limit = Math.min(end, cursor);
      const from = lower(start), to = lower(limit + 1);
      const count = Math.max(0, to - from);
      if (!count) return { count: 0, minuteCount: 0, post: null };
      const selected = byId.get(selectedId);
      const latest = rows[to - 1];
      const keepSelection = selected && selected.time >= start && selected.time <= limit &&
        latest.time <= Math.max(selected.time, selectedAt);
      const post = keepSelection ? selected : latest;
      const minute = minuteOf(post.time);
      return {
        count, post,
        minuteCount: lower(Math.min(limit + 1, minute + 60)) - lower(Math.max(minute, start)),
      };
    }
    function page(start, end, order, requestedPage) {
      const from = lower(start), to = lower(end + 1);
      const total = Math.max(0, to - from);
      const pages = Math.ceil(total / PAGE_SIZE);
      const number = Math.max(0, Math.min(pages - 1, Math.trunc(requestedPage) || 0));
      const offset = number * PAGE_SIZE;
      let result;
      if (order === 'reactions') {
        const ranked = rows.slice(from, to).sort((a, b) => (b.reactions ?? -1) - (a.reactions ?? -1));
        result = ranked.slice(offset, offset + PAGE_SIZE);
      } else {
        result = rows.slice(from + offset, Math.min(to, from + offset + PAGE_SIZE));
      }
      return { rows: result, number, pages, total };
    }
    function density(start, end, cursor, slots = 12) {
      const span = end - start + 1;
      const length = Math.max(1, Math.min(24, slots, span));
      return Array.from({ length }, (_, i) => {
        const left = start + Math.floor(i * span / length);
        const right = start + Math.floor((i + 1) * span / length) - 1;
        const from = lower(left), to = lower(Math.min(right, cursor) + 1);
        const count = Math.max(0, to - from);
        return { start: left, end: right, count, first: count ? rows[from] : null };
      });
    }
    return { frame, page, density, get: id => byId.get(id), latest: rows.at(-1) || null };
  }

  function entryMoment(href, index) {
    const params = new URL(href).searchParams;
    const value = params.get('at');
    if (!/^\d{1,12}$/.test(value || '')) return null;
    const at = Number(value);
    if (!isSecond(at)) return null;
    const id = params.get('post');
    const lead = params.get('lead') === '30';
    const cursor = Math.max(1, at - (lead ? 30 : 0));
    const post = index.get(id);
    const earliest = post && post.time <= cursor ? post.time : cursor;
    const start = Math.max(1, Math.min(candleOf(cursor), earliest));
    return { start, end: Math.min(MAX_SECOND, candleOf(at) + 299), cursor, postId: isId(id) ? id : null, lead, at };
  }

  function momentUrl(href, cursor, postId) {
    const url = new URL(href);
    url.hash = '';
    url.searchParams.delete('lead');
    url.searchParams.set('at', String(cursor));
    if (isId(postId)) url.searchParams.set('post', postId);
    else url.searchParams.delete('post');
    return url.href;
  }

  function createClock(onCursor, onPlaying) {
    let start = 0, end = 0, cursor = 0, timer = null, speed = 1;
    let anchor = 0, started = 0;
    function anchorClock() { anchor = cursor; started = Date.now(); }
    function pause() {
      if (timer === null) return;
      clearInterval(timer);
      timer = null;
      onPlaying(false);
    }
    function seek(second) {
      cursor = Math.max(start, Math.min(end, Math.round(second)));
      anchorClock();
      onCursor(cursor);
    }
    function tick() {
      const next = Math.min(end, anchor + Math.max(0, Math.floor((Date.now() - started) * speed / 1000)));
      if (next !== cursor) { cursor = next; onCursor(cursor); }
      if (cursor >= end) pause();
    }
    return {
      get cursor() { return cursor; }, get playing() { return timer !== null; },
      select(first, last, second = first) { pause(); start = first; end = last; seek(second); },
      seek, pause,
      play() {
        if (timer !== null || start >= end) return;
        if (cursor >= end) seek(start);
        anchorClock();
        timer = setInterval(tick, 150);
        onPlaying(true);
      },
      setSpeed(value) {
        if (![1, 5, 10, 30].includes(value)) return;
        if (timer !== null) tick();
        speed = value;
        anchorClock();
      },
    };
  }

  function mount(options = {}) {
    const root = options.root || scope.document.querySelector('#market-replay');
    if (!root) return null;
    const doc = root.ownerDocument, win = doc.defaultView;
    const ui = Object.fromEntries(Array.from(root.querySelectorAll('[data-r]'), el => [el.dataset.r, el]));
    const events = new win.AbortController();
    const listen = (el, event, handler) => el.addEventListener(event, handler, { signal: events.signal });
    let index = createIndex(options.posts);
    let archiveAvailable = options.archiveAvailable !== false;
    let liveEnd = Math.floor(Date.now() / 1000), liveStart = liveEnd - 6 * 3600 + 1;
    let start = liveStart, end = liveEnd, cursor = end;
    let replaying = false, preferredId = null, minuteFilter = null, pageNumber = 0;
    let tradeTimes = [], coverage = null, densityKey, listKey, activePost;
    const prices = createPriceIndex();
    let lastCandles, lastStep;
    let selectedAt = 0, lastHistoryCandle = null;
    const number = new Intl.NumberFormat('en-US');
    const dateFormat = new Intl.DateTimeFormat('en-US', {
      timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit',
      minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    const stamp = time => dateFormat.format(time * 1000) + ' UTC';
    const short = time => new Date(time * 1000).toISOString().slice(11, 19);
    const quantity = (count, noun) => number.format(count) + ' ' + noun + (count === 1 ? '' : 's');
    const clock = createClock(t => {
      cursor = t;
      render();
      options.onSeek?.(t);
      const candle = candleOf(t);
      if (candle !== lastHistoryCandle) {
        lastHistoryCandle = candle;
        options.onRequestHistory?.(t);
      }
    }, playing => { ui.play.textContent = playing ? 'Pause' : 'Play'; });

    function renderDensity(frame) {
      const key = [start, end, cursor, frame.count].join('/');
      if (key === densityKey) return;
      densityKey = key;
      const bins = index.density(start, end, cursor);
      const max = Math.max(1, ...bins.map(bin => bin.count));
      for (let i = 0; i < bins.length; i++) {
        const bin = bins[i];
        let button = ui.bins.children[i];
        if (!button) {
          button = doc.createElement('button');
          button.type = 'button';
          button.className = 'replay-bin';
          ui.bins.append(button);
        }
        button.disabled = !bin.count;
        button.dataset.post = bin.first?.id || '';
        button.style.setProperty('--bar', bin.count ? (6 + Math.round(24 * Math.sqrt(bin.count / max))) + 'px' : '2px');
        const { side, unit } = prices.direction(bin.start, bin.end, cursor);
        button.dataset.direction = side;
        if (bin.start <= cursor && cursor <= bin.end) root.dataset.direction = side;
        const movement = unit ? unit + ' price ' + side : 'Price direction unavailable';
        const label = stamp(bin.start) + ' to ' + stamp(bin.end) + ' · ' + quantity(bin.count, 'saved post') + ' · ' + movement;
        button.setAttribute('aria-label', label);
        button.title = label;
      }
      while (ui.bins.children.length > bins.length) ui.bins.lastElementChild.remove();
      const sameDay = new Date(start * 1000).toISOString().slice(0, 10) === new Date(end * 1000).toISOString().slice(0, 10);
      const boundary = time => sameDay ? short(time) : new Date(time * 1000).toISOString().slice(5, 16).replace('T', ' ');
      ui.first.textContent = boundary(start);
      ui.last.textContent = boundary(end) + ' UTC';
    }
    function renderBrowse(frame) {
      if (!ui.browse.open) { listKey = null; return; }
      const key = [start, end, frame.count, minuteFilter, ui.order.value, pageNumber].join('/');
      if (key === listKey) return;
      listKey = key;
      const from = Math.max(start, minuteFilter ?? start);
      const to = Math.min(cursor, minuteFilter === null ? end : minuteFilter + 59);
      const page = index.page(from, to, ui.order.value, pageNumber);
      pageNumber = page.number;
      ui.scope.textContent = minuteFilter === null ? 'Selected window' : 'Minute starting ' + short(minuteFilter) + ' UTC';
      ui['show-all'].hidden = minuteFilter === null;
      const items = doc.createDocumentFragment();
      for (const post of page.rows) {
        const item = doc.createElement('li'), button = doc.createElement('button');
        const when = doc.createElement('span'), score = doc.createElement('span'), content = doc.createElement('strong');
        button.type = 'button';
        button.className = 'replay-row';
        button.dataset.post = post.id;
        when.textContent = stamp(post.time);
        score.textContent = post.reactions === null ? 'Reactions unavailable' : quantity(post.reactions, 'saved reaction');
        content.textContent = (post.author ? '@' + post.author + ' · ' : '') + post.text;
        button.append(when, score, content);
        item.append(button);
        items.append(item);
      }
      ui.list.replaceChildren(items);
      ui.paging.hidden = page.pages <= 1;
      ui.prev.disabled = page.number <= 0;
      ui.next.disabled = page.number + 1 >= page.pages;
      ui.page.textContent = (page.number + 1) + ' / ' + page.pages;
    }
    function renderCoverage() {
      ui.coverage.hidden = !replaying;
      if (!replaying) return;
      const from = Math.max(start, candleOf(cursor));
      const count = tradeTimes.filter(t => t >= from && t <= cursor).length;
      if (coverage && coverage.start <= from && coverage.end >= cursor) {
        ui.coverage.textContent = quantity(count, 'recorded swap') + ' from ' + short(from) + ' through the replay cursor.';
      } else {
        ui.coverage.textContent = count
          ? quantity(count, 'loaded swap') + ' in this candle through the cursor. Swap coverage is partial.'
          : 'No timestamped swaps are loaded at this cursor. Completed candles may still be visible.';
      }
    }
    function render() {
      const frame = index.frame(start, end, cursor, preferredId, selectedAt);
      const previousPost = activePost;
      activePost = replaying ? frame.post : null;
      ui.live.hidden = !replaying;
      ui.latest.hidden = replaying || !index.latest;
      ui.transport.hidden = !replaying;
      ui.range.textContent = (replaying ? 'Replay' : 'Chart window') + ' · ' + stamp(start) + ' – ' + stamp(end);
      ui.scrub.min = String(start);
      ui.scrub.max = String(end);
      ui.scrub.value = String(cursor);
      ui.scrub.setAttribute('aria-valuetext', stamp(cursor));
      ui.clock.textContent = stamp(cursor);
      ui.clock.dateTime = new Date(cursor * 1000).toISOString();
      ui.count.textContent = archiveAvailable ? number.format(frame.count) + (replaying ? ' reached' : ' in window') : 'Unavailable';
      ui['browse-count'].textContent = '(' + number.format(frame.count) + ')';
      ui.browse.hidden = !frame.count;
      ui.empty.hidden = !!frame.count;
      if (!archiveAvailable) ui.empty.textContent = 'The saved X post archive could not be loaded.';
      else if (replaying) ui.empty.textContent = 'No saved posts have been reached in this window.';
      else if (index.latest && start > index.latest.time) ui.empty.textContent = 'The latest archived post is from ' + stamp(index.latest.time) + ', before this chart window.';
      else ui.empty.textContent = 'No archived posts match this chart window.';
      ui.popup.hidden = !activePost;
      if (activePost && previousPost !== activePost) {
        ui.author.textContent = activePost.author ? '@' + activePost.author : 'X post';
        ui.posted.textContent = stamp(activePost.time);
        ui.posted.dateTime = new Date(activePost.time * 1000).toISOString();
        ui.text.textContent = activePost.text;
        ui.source.href = 'https://x.com/' + (/^\w{1,15}$/.test(activePost.author) ? activePost.author : 'i/web') + '/status/' + activePost.id;
      } else if (!activePost && previousPost) {
        ui.text.textContent = ''; ui.author.textContent = ''; ui.posted.textContent = '';
        ui.posted.removeAttribute('datetime'); ui.source.removeAttribute('href');
      }
      ui.burst.hidden = frame.minuteCount < 2;
      if (activePost && frame.minuteCount >= 2) {
        ui.burst.textContent = 'View ' + quantity(frame.minuteCount, 'post') + ' at ' + short(activePost.time).slice(0, 5) + ' UTC';
      }
      renderDensity(frame);
      renderBrowse(frame);
      renderCoverage();
    }
    function select(first, last, second = first, postId = null) {
      if (!isSecond(first) || !isSecond(last) || last < first) return;
      replaying = true;
      start = first; end = last; preferredId = postId; selectedAt = second;
      lastHistoryCandle = null;
      minuteFilter = null; pageNumber = 0; listKey = null;
      ui.notice.textContent = ''; ui.manual.hidden = true;
      options.onRange?.(start, end);
      clock.select(start, end, second);
    }
    function live() {
      clock.pause(); replaying = false; preferredId = null; lastHistoryCandle = null;
      start = liveStart; end = liveEnd; cursor = end;
      minuteFilter = null; pageNumber = 0;
      render();
      const url = new URL(win.location.href);
      for (const key of ['at', 'post', 'lead']) url.searchParams.delete(key);
      if (url.href !== win.location.href) win.history.replaceState(win.history.state, '', url);
      options.onLive?.();
    }
    function seekPost(id) {
      const post = index.get(id);
      if (!post) return;
      if (!replaying || post.time < start || post.time > end) {
        select(candleOf(post.time), candleOf(post.time) + 299, post.time, id);
      } else {
        clock.pause();
        preferredId = id; selectedAt = post.time;
        clock.seek(post.time);
      }
      ui.play.focus({ preventScroll:true });
    }
    function browseMinute() {
      if (!activePost) return;
      clock.pause();
      minuteFilter = minuteOf(activePost.time); pageNumber = 0; listKey = null;
      ui.browse.open = true;
      render();
      ui.list.focus();
    }
    function turnPage(delta) {
      pageNumber += delta; render();
      ui.list.focus();
    }
    listen(ui.play, 'click', () => clock.playing ? clock.pause() : clock.play());
    listen(ui.speed, 'change', () => clock.setSpeed(Number(ui.speed.value)));
    listen(ui.scrub, 'input', () => { clock.pause(); preferredId = null; clock.seek(Number(ui.scrub.value)); });
    listen(ui.live, 'click', () => { live(); (ui.latest.hidden ? doc.querySelector('#market-latest-replay') : ui.latest)?.focus(); });
    listen(ui.latest, 'click', () => { if (index.latest) seekPost(index.latest.id); });
    listen(ui.burst, 'click', browseMinute);
    listen(ui.browse, 'toggle', () => { if (ui.browse.open) clock.pause(); render(); });
    listen(ui.order, 'change', () => { pageNumber = 0; render(); });
    listen(ui['show-all'], 'click', () => { minuteFilter = null; pageNumber = 0; render(); ui.order.focus(); });
    listen(ui.prev, 'click', () => turnPage(-1));
    listen(ui.next, 'click', () => turnPage(1));
    for (const el of [ui.bins, ui.list]) listen(el, 'click', event => {
      const button = event.target.closest('button[data-post]');
      if (button && !button.disabled) seekPost(button.dataset.post);
    });
    listen(ui.share, 'click', async () => {
      clock.pause();
      const url = momentUrl(win.location.href, cursor, activePost?.id);
      win.history.replaceState(win.history.state, '', url);
      ui.manual.hidden = true;
      try {
        await win.navigator.clipboard.writeText(url);
        ui.notice.textContent = 'Moment link copied.';
      } catch {
        ui.notice.textContent = '';
        ui.manual.hidden = false;
        ui.url.value = url;
        ui.url.focus(); ui.url.select();
      }
    });
    listen(doc, 'visibilitychange', () => { if (doc.hidden) clock.pause(); });
    root.hidden = false;
    const entry = entryMoment(win.location.href, index);
    if (entry) {
      select(entry.start, entry.end, entry.cursor, entry.postId);
      if (entry.lead && !doc.hidden && !win.matchMedia('(prefers-reduced-motion: reduce)').matches) clock.play();
    } else render();
    return {
      select, live,
      setWindow(first, last) {
        if (!isSecond(first) || !isSecond(last) || last < first || replaying) return;
        liveStart = first; liveEnd = last;
        start = first; end = last; cursor = last;
        minuteFilter = null; pageNumber = 0; render();
      },
      setCandles(rows, step) {
        if (rows === lastCandles && step === lastStep) return;
        lastCandles = rows; lastStep = step;
        prices.setCandles(rows, step);
        densityKey = null;
        renderDensity(index.frame(start, end, cursor));
      },
      setTrades(rows, covered) {
        prices.setTrades(rows || []);
        densityKey = null;
        renderDensity(index.frame(start, end, cursor));
        tradeTimes = (rows || []).map(row => row.time).filter(isSecond);
        coverage = covered && isSecond(covered.start) && isSecond(covered.end) ? covered : null;
        renderCoverage();
      },
      setPosts(posts) { archiveAvailable = true; index = createIndex(posts); listKey = null; densityKey = null; render(); },
      dispose() { clock.pause(); events.abort(); },
    };
  }

  const api = { createPriceIndex, createIndex, entryMoment, momentUrl, createClock, mount };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else scope.DRBMarketReplay = api;
})(typeof window === 'object' ? window : globalThis);
