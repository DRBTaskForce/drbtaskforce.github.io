(() => {
  'use strict';
  window.__disposeXPosts?.();
  const posts = [...document.querySelectorAll('.x-post[data-x-url]')];
  const previews = [...document.querySelectorAll('.feed-preview[data-x-url]')];
  if (!posts.length && !previews.length) return;
  let disposed = false, observer, library;
  const events = new AbortController();
  window.__disposeXPosts = () => {
    disposed = true;
    observer?.disconnect();
    events.abort();
  };
  const loadLibrary = () => library ||= new Promise((resolve, reject) => {
    if (window.twttr?.widgets?.createTweet) { resolve(window.twttr); return; }
    const script = document.createElement('script');
    script.src = 'https://platform.twitter.com/widgets.js';
    script.async = true;
    const timer = setTimeout(() => reject(new Error('X preview unavailable')), 12000);
    script.onload = () => { clearTimeout(timer); window.twttr?.widgets ? resolve(window.twttr) : reject(new Error('X preview unavailable')); };
    script.onerror = () => { clearTimeout(timer); reject(new Error('X preview unavailable')); };
    document.head.append(script);
  });
  async function render(post) {
    if (post.dataset.xRequested) return;
    post.dataset.xRequested = 'true';
    const match = post.dataset.xUrl.match(/^https:\/\/(?:x|twitter)\.com\/[\w]+\/status\/(\d+)/);
    const status = post.querySelector('.feed-preview-status');
    if (status) status.textContent = 'Loading X preview…';
    try {
      if (!match) throw new Error('Invalid post link');
      const x = await loadLibrary();
      if (disposed) return;
      const mount = post.querySelector('.x-post-mount');
      const embedded = await x.widgets.createTweet(match[1], mount, {
        theme: 'light', dnt: true, conversation: 'none', align: 'center', width: 550,
      });
      if (disposed) return;
      if (!embedded) throw new Error('X preview unavailable');
      if (status) {
        status.textContent = '';
        document.dispatchEvent(new Event('drb:layout'));
        return;
      }
      const fallback = post.querySelector('.x-post-fallback');
      const showEmbed = () => {
        fallback.hidden = true;
        mount.hidden = false;
        post.dataset.xRendered = 'true';
        document.dispatchEvent(new Event('drb:layout'));
      };
      // A slow embed must not remove the keyboard user's focused source link.
      if (fallback.contains(document.activeElement)) {
        mount.hidden = true;
        const afterFocus = () => queueMicrotask(() => {
          if (disposed || fallback.contains(document.activeElement)) return;
          fallback.removeEventListener('focusout', afterFocus);
          showEmbed();
        });
        fallback.addEventListener('focusout', afterFocus);
      } else showEmbed();
    } catch {
      if (status && !disposed) status.textContent = 'Preview unavailable. The original post opens on X.';
    }
  }
  for (const preview of previews) {
    preview.hidden = false;
    preview.addEventListener('toggle', () => {
      if (preview.open) render(preview);
    }, { signal: events.signal });
  }
  if ('IntersectionObserver' in window) {
    observer = new IntersectionObserver(entries => entries.forEach(entry => {
      if (entry.isIntersecting) { observer.unobserve(entry.target); render(entry.target); }
    }), { rootMargin: '600px 0px' });
    posts.forEach(post => observer.observe(post));
  } else posts.forEach(render);
})();
