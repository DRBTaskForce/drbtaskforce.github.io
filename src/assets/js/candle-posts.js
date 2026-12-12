(function (scope) {
  'use strict';

  const PAGE_SIZE = 5;
  const date = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  const time = new Intl.DateTimeFormat('en-US', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short' });
  const number = new Intl.NumberFormat('en-US');

  function createIndex(posts) {
    const seen = new Set(), rows = [];
    for (const row of posts || []) {
      const timestamp = Date.parse(row?.createdAt);
      if (!Number.isFinite(timestamp) || !/^\d{1,20}$/.test(row.id) || seen.has(row.id)) continue;
      seen.add(row.id);
      rows.push({ ...row, timestamp });
    }
    rows.sort((a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id));
    function lowerBound(second) {
      const timestamp = second * 1000;
      let left = 0, right = rows.length;
      while (left < right) {
        const middle = Math.floor((left + right) / 2);
        if (rows[middle].timestamp < timestamp) left = middle + 1;
        else right = middle;
      }
      return left;
    }
    return {
      latest: rows.at(-1)?.timestamp,
      count: (start, step) => lowerBound(start + step) - lowerBound(start),
      ranked(start, step) {
        return rows.slice(lowerBound(start), lowerBound(start + step))
          .sort((a, b) => (b.engagement ?? -1) - (a.engagement ?? -1));
      }
    };
  }

  function intervalLabel(start, step) {
    const first = start * 1000, end = (start + step) * 1000;
    const firstDay = date.format(first), lastDay = date.format(end);
    return firstDay + ' · ' + time.format(first) + '–' +
      (firstDay === lastDay ? '' : lastDay + ' ') + time.format(end);
  }

  function mount({ root, chartElement, onClear }) {
    if (!root || !chartElement) return null;
    const doc = root.ownerDocument;
    const events = new doc.defaultView.AbortController();
    const listen = (element, type, handler) => element.addEventListener(type, handler, { signal: events.signal });
    let index = createIndex([]), archive = 'loading', pinned = null, hovered = null, page = 0;
    function el(tag, className, label) {
      const element = doc.createElement(tag);
      if (className) element.className = className;
      if (label != null) element.textContent = label;
      return element;
    }
    function button(label, action) {
      const control = el('button', null, label);
      control.type = 'button';
      control.addEventListener('click', action);
      return control;
    }
    function avatar(post) {
      const name = post.authorUsername || '';
      const badge = el('span', 'candle-avatar', name.slice(0, 2).toUpperCase() || '?');
      badge.title = name ? '@' + name : 'Unknown author';
      badge.setAttribute('aria-hidden', 'true');
      if (typeof post.authorAvatar === 'string' && /^https:\/\/pbs\.twimg\.com\/profile_images\//.test(post.authorAvatar)) {
        const image = el('img');
        image.alt = '';
        image.decoding = 'async';
        image.referrerPolicy = 'no-referrer';
        image.addEventListener('error', () => image.remove(), { once: true });
        image.src = post.authorAvatar;
        badge.append(image);
      }
      return badge;
    }
    function covered(start) {
      return archive === 'ready' && start * 1000 <= index.latest;
    }
    function selection(start, step, options) {
      const posts = index.ranked(start, step);
      let label;
      if (archive === 'loading') label = 'Loading saved posts…';
      else if (archive === 'unavailable') label = 'Post archive unavailable';
      else if (!covered(start)) label = 'Awaiting newer posts';
      else label = number.format(posts.length) + ' archived ' + (posts.length === 1 ? 'post' : 'posts');
      return { ...options, start, step, posts, label };
    }

    const tip = el('div', 'candle-post-tip');
    tip.setAttribute('aria-hidden', 'true');
    tip.hidden = true;
    chartElement.parentElement.append(tip);
    function renderTip() {
      const faces = el('span', 'candle-faces');
      const authors = new Set();
      for (const post of hovered.posts) {
        const author = (post.authorUsername || '').toLowerCase();
        if (authors.has(author)) continue;
        faces.append(avatar(post));
        authors.add(author);
        if (authors.size === 3) break;
      }
      tip.replaceChildren();
      if (faces.childElementCount) tip.append(faces);
      tip.append(el('strong', null, hovered.label));
    }
    function positionTip() {
      tip.hidden = false;
      const width = chartElement.clientWidth, height = chartElement.clientHeight;
      const x = Number.isFinite(hovered.x) ? hovered.x : width / 2;
      const y = Number.isFinite(hovered.y) ? hovered.y : height / 2;
      const left = x + 14 + tip.offsetWidth <= width - 4 ? x + 14 : x - tip.offsetWidth - 14;
      const top = y - tip.offsetHeight - 12 >= 4 ? y - tip.offsetHeight - 12 : y + 12;
      tip.style.left = Math.max(4, Math.min(left, width - tip.offsetWidth - 4)) + 'px';
      tip.style.top = Math.max(4, Math.min(top, height - tip.offsetHeight - 4)) + 'px';
    }
    function rowElement(post) {
      const row = el('li', 'candle-post-row');
      row.dataset.postId = post.id;
      const head = el('div', 'candle-post-author');
      head.append(avatar(post), el('strong', null, '@' + post.authorUsername));
      const posted = el('time', null, time.format(post.timestamp));
      posted.dateTime = new Date(post.timestamp).toISOString();
      head.append(posted);
      if (post.id === pinned.postId) {
        row.classList.add('candle-linked-post');
        head.append(el('span', 'candle-linked-label', 'Linked post'));
      }
      const foot = el('div', 'candle-post-meta');
      const reactions = post.engagement;
      foot.append(el('span', null, Number.isSafeInteger(reactions) ?
        number.format(reactions) + (reactions === 1 ? ' reaction' : ' reactions') : 'Reactions unavailable'));
      if (/^[\w]{1,15}$/.test(post.authorUsername)) {
        const source = el('a', null, 'Read on X ↗');
        source.href = 'https://x.com/' + post.authorUsername + '/status/' + post.id;
        source.target = '_blank';
        source.rel = 'noopener noreferrer';
        foot.append(source);
      }
      row.append(head, el('p', 'candle-post-text', post.text), foot);
      return row;
    }
    function renderPanel() {
      const ranked = pinned.posts;
      root.hidden = false;
      const head = el('div', 'candle-post-heading');
      const title = el('div');
      title.append(el('h3', null, pinned.label), el('p', null, intervalLabel(pinned.start, pinned.step)));
      const close = button('Close', () => { clear(); chartElement.focus({ preventScroll: true }); });
      close.setAttribute('aria-label', 'Close candle posts');
      head.append(title, close);
      root.replaceChildren(head);
      if (!ranked.length) {
        if (covered(pinned.start)) root.append(el('p', 'candle-post-empty', 'No posts were captured for this interval. The archive covers a sample of public posts.'));
        return;
      }
      const list = el('ol', 'candle-post-list');
      list.start = page * PAGE_SIZE + 1;
      list.setAttribute('aria-label', 'Posts ranked by saved reactions');
      list.tabIndex = -1;
      for (const post of ranked.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)) list.append(rowElement(post));
      root.append(list);
      const pages = Math.ceil(ranked.length / PAGE_SIZE);
      if (pages <= 1) return;
      const footer = el('div', 'candle-post-paging');
      function changePage(next) {
        page = next;
        renderPanel();
        root.querySelector('ol').focus();
      }
      const prev = button('Previous', () => changePage(page - 1));
      const next = button('Next', () => changePage(page + 1));
      prev.disabled = page === 0;
      next.disabled = page === pages - 1;
      footer.append(prev, el('span', null, (page + 1) + ' / ' + pages), next);
      root.append(footer);
    }
    function show(start, step, options = {}) {
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(step) || step <= 0) return;
      if (options.pinned) {
        if (pinned?.start === start && pinned.step === step && pinned.postId === options.postId) return;
        pinned = selection(start, step, options);
        const linked = pinned.posts.findIndex(post => post.id === pinned.postId);
        page = Math.max(0, Math.floor(linked / PAGE_SIZE));
        renderPanel();
        return;
      }
      if (hovered?.start !== start || hovered.step !== step) {
        hovered = selection(start, step, options);
        renderTip();
      }
      hovered.x = options.x;
      hovered.y = options.y;
      positionTip();
    }
    function hideHover() {
      hovered = null;
      tip.hidden = true;
    }
    function clearPin() {
      if (!pinned) return;
      pinned = null;
      root.hidden = true;
      root.replaceChildren();
      onClear?.();
    }
    function clear() {
      hideHover();
      clearPin();
    }
    listen(doc, 'keydown', event => {
      if (event.key === 'Escape' && (pinned || hovered)) {
        const fromPanel = root.contains(doc.activeElement);
        clear();
        if (fromPanel) chartElement.focus({ preventScroll: true });
      }
    });
    listen(doc, 'pointerdown', event => {
      if (pinned && !root.contains(event.target) && !chartElement.parentElement.contains(event.target)) clear();
    });
    return {
      show, clear, hideHover,
      count: (start, step) => covered(start) ? index.count(start, step) : null,
      setPosts(rows) {
        archive = Array.isArray(rows) ? 'ready' : 'unavailable';
        index = createIndex(rows || []);
        if (hovered) {
          hovered = selection(hovered.start, hovered.step, hovered);
          renderTip();
          positionTip();
        }
        if (!pinned) return;
        const previous = pinned;
        pinned = selection(previous.start, previous.step, previous);
        const ranked = pinned.posts;
        // An unrelated archive refresh should leave the reader's DOM and focus intact.
        if (pinned.label === previous.label && ranked.length === previous.posts.length && ranked.every((post, i) =>
          ['id', 'timestamp', 'authorUsername', 'authorAvatar', 'engagement', 'text'].every(key => post[key] === previous.posts[i][key]))) return;
        const focus = root.contains(doc.activeElement) ? doc.activeElement : null;
        const focusId = focus?.closest('[data-post-id]')?.dataset.postId;
        const visible = previous.posts.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
        const linked = visible.find(post => post.id === pinned.postId);
        const anchor = focusId || linked?.id || visible[0]?.id || pinned.postId;
        const position = ranked.findIndex(post => post.id === anchor);
        page = position >= 0 ? Math.floor(position / PAGE_SIZE) : Math.max(0, Math.min(page, Math.ceil(ranked.length / PAGE_SIZE) - 1));
        renderPanel();
        if (focus) {
          const sameLink = focusId && root.querySelector('[data-post-id="' + focusId + '"] a');
          const sameButton = focus.tagName === 'BUTTON' && Array.from(root.querySelectorAll('button:enabled'))
            .find(control => control.textContent === focus.textContent);
          (sameLink || sameButton || root.querySelector('ol') || root.querySelector('button')).focus({ preventScroll: true });
        }
      },
      setWindow(bars, step) {
        const outside = selection => selection && (selection.step !== step || !bars.some(bar => bar.time === selection.start));
        if (outside(hovered)) hideHover();
        if (outside(pinned)) clearPin();
      },
      destroy() {
        events.abort();
        pinned = hovered = null;
        root.hidden = true;
        root.replaceChildren();
        tip.remove();
      }
    };
  }

  const api = { createIndex, mount };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else scope.DRBCandlePosts = api;
})(typeof window === 'object' ? window : globalThis);
