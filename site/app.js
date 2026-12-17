(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const thumbUrl = (id) => `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;
  const watchUrl = (id) => `https://www.youtube.com/watch?v=${id}`;
  const STORE = { tip: 'mytube.adTipDismissed', autoplay: 'mytube.autoplay' };
  const UP_NEXT_COUNT = 25;

  // Load the YouTube IFrame API callback before the API script runs.
  let resolveYT;
  const ytReady = new Promise((resolve) => { resolveYT = resolve; });
  window.onYouTubeIframeAPIReady = () => resolveYT(window.YT);

  const state = {
    data: null,
    byId: new Map(),
    category: 'All',
    query: '',
    queue: [], // videos in the order they're shown; drives Up next and autoplay
    currentId: null,
    watching: false,
    fromLibrary: false,
    libraryScroll: 0,
    loadedLibrary: false,
    player: null,
    playerReady: null,
    playerVideo: null,
  };

  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (value == null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? '' : value);
    }
    for (const child of children.flat()) if (child != null && child !== false) node.append(child);
    return node;
  }

  const store = {
    get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch {} },
  };

  // -------------------------------------------------------------------------
  // Data

  async function load() {
    try {
      const res = await fetch('videos.json', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      state.data = await res.json();
    } catch (e) {
      $('library').replaceChildren(
        el('p', { class: 'empty' }, `Couldn't load videos.json (${e.message}). Build the site first with: node scripts/build.mjs`),
      );
      return;
    }
    const d = state.data;
    for (const v of d.videos) state.byId.set(v.id, v);
    $('site-title').textContent = d.title;
    document.title = d.title;
    $('updated').textContent = `Library updated ${new Date(d.generatedAt).toLocaleString()}`;

    renderNotices();
    renderChips();
    renderLibrary();
    route();
  }

  const sourceLabel = (v) =>
    v.source && v.source.type === 'playlist' && v.source.title ? `Playlist: ${v.source.title}` : '';
  const metaText = (v) => [v.channel, sourceLabel(v)].filter(Boolean).join(' · ');
  const haystack = (v) =>
    `${v.title} ${v.channel} ${v.source ? v.source.title : ''} ${v.category}`.toLowerCase();

  // -------------------------------------------------------------------------
  // Library view

  function renderNotices() {
    const box = $('notices');
    box.replaceChildren();
    const { errors = [] } = state.data;

    if (errors.length) {
      box.append(
        el('div', { class: 'notice warn', role: 'status' },
          el('div', { class: 'notice-body' },
            el('strong', {}, `${errors.length} ${errors.length === 1 ? 'entry' : 'entries'} in videos.md couldn't be loaded.`),
            el('details', {},
              el('summary', {}, 'Show details'),
              el('ul', {}, errors.map((e) =>
                el('li', {}, `Line ${e.line}: `, el('code', {}, e.text), ` (${e.reason})`))),
            ),
          ),
        ),
      );
    }

    if (!store.get(STORE.tip)) {
      const tip = el('div', { class: 'notice', role: 'note' },
        el('div', { class: 'notice-body' },
          el('strong', {}, 'Seeing ads? '),
          'Ad-free playback comes from your YouTube Premium account. Make sure you are signed in at youtube.com in this ' +
            'browser, and that this site is not blocking youtube.com cookies (Safari\u2019s cross-site tracking protection, ' +
            'Firefox\u2019s shield icon, ad blockers, private windows).',
        ),
        el('button', {
          class: 'notice-close', type: 'button', 'aria-label': 'Dismiss',
          onclick: () => { store.set(STORE.tip, '1'); tip.remove(); },
        }, '\u00d7'),
      );
      box.append(tip);
    }
  }

  function renderChips() {
    const cats = state.data.categories;
    const nav = $('chips');
    nav.hidden = cats.length < 2;
    nav.replaceChildren(
      ...['All', ...cats].map((cat) =>
        el('button', {
          class: 'chip', type: 'button', 'aria-pressed': String(cat === state.category),
          onclick: () => { state.category = cat; renderChips(); renderLibrary(); },
        }, cat),
      ),
    );
  }

  function card(v) {
    return el('a', { class: 'card', href: `#/watch/${v.id}` },
      el('div', { class: 'thumb' }, el('img', { src: thumbUrl(v.id), alt: '', loading: 'lazy', decoding: 'async' })),
      el('div', {},
        el('h3', { class: 'card-title', title: v.title }, v.title),
        el('p', { class: 'card-meta' }, metaText(v)),
      ),
    );
  }

  function renderLibrary() {
    const { videos, categories } = state.data;
    const terms = state.query.toLowerCase().split(/\s+/).filter(Boolean);
    const visible = videos.filter(
      (v) => (state.category === 'All' || v.category === state.category) && terms.every((t) => haystack(v).includes(t)),
    );
    const lib = $('library');

    if (!videos.length) {
      state.queue = [];
      lib.replaceChildren(el('p', { class: 'empty' }, 'Your library is empty. Add YouTube links to videos.md and push.'));
      return;
    }
    if (!visible.length) {
      state.queue = [];
      lib.replaceChildren(el('p', { class: 'empty' }, `No videos match \u201c${state.query}\u201d.`));
      return;
    }

    if (state.category === 'All' && !terms.length && categories.length > 1) {
      // Grouped by the headings in videos.md.
      state.queue = categories.flatMap((cat) => visible.filter((v) => v.category === cat));
      lib.replaceChildren(
        ...categories.map((cat) => {
          const items = visible.filter((v) => v.category === cat);
          return el('section', {},
            el('h2', { class: 'section-title' }, cat, el('small', {}, `${items.length}`)),
            el('div', { class: 'grid' }, items.map(card)),
          );
        }),
      );
    } else {
      state.queue = visible;
      const heading = terms.length
        ? `${visible.length} result${visible.length === 1 ? '' : 's'}`
        : state.category === 'All' ? state.data.categories[0] || 'Videos' : state.category;
      lib.replaceChildren(
        el('h2', { class: 'section-title' }, heading, terms.length ? null : el('small', {}, `${visible.length}`)),
        el('div', { class: 'grid' }, visible.map(card)),
      );
    }
  }

  // -------------------------------------------------------------------------
  // Routing

  function route() {
    if (!state.data) return;
    const m = location.hash.match(/^#\/watch\/([A-Za-z0-9_-]{11})/);
    if (m) showWatch(m[1]);
    else showLibrary();
  }

  function showLibrary() {
    const wasWatching = state.watching;
    state.watching = false;
    document.body.classList.remove('watching');
    $('player-view').hidden = true;
    $('library-view').hidden = false;
    document.title = state.data.title;
    if (wasWatching) window.scrollTo(0, state.libraryScroll);
    syncPlayer();
  }

  function showWatch(id) {
    if (!state.watching) {
      state.libraryScroll = window.scrollY;
      state.fromLibrary = state.loadedLibrary === true;
    }
    state.watching = true;
    document.body.classList.add('watching');
    state.currentId = id;
    if (!state.queue.some((v) => v.id === id)) state.queue = state.data.videos;

    const v = state.byId.get(id) || { id, title: 'Video', channel: '' };
    $('library-view').hidden = true;
    $('player-view').hidden = false;
    $('player-error').hidden = true;
    $('watch-title').textContent = v.title;
    $('watch-meta').replaceChildren(
      ...[v.channel, sourceLabel(v)].filter(Boolean).flatMap((t) => [t, ' \u00b7 ']),
      el('a', { href: watchUrl(id), target: '_blank', rel: 'noopener' }, 'Open on YouTube'),
    );
    document.title = `${v.title} \u00b7 ${state.data.title}`;
    window.scrollTo(0, 0);
    renderUpNext();
    syncPlayer();
  }

  function renderUpNext() {
    const idx = state.queue.findIndex((v) => v.id === state.currentId);
    const next = state.queue.slice(idx + 1, idx + 1 + UP_NEXT_COUNT);
    $('up-next-list').replaceChildren(
      ...(next.length
        ? next.map((v) =>
          el('li', {},
            el('a', {
              class: 'mini', href: `#/watch/${v.id}`,
              onclick: (e) => {
                if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                e.preventDefault();
                goTo(v.id);
              },
            },
            el('div', { class: 'thumb' }, el('img', { src: thumbUrl(v.id), alt: '', loading: 'lazy', decoding: 'async' })),
            el('div', {},
              el('p', { class: 'mini-title', title: v.title }, v.title),
              el('p', { class: 'mini-meta' }, metaText(v)),
            ))))
        : [el('li', { class: 'mini-meta' }, 'End of this list.')]),
    );
  }

  // Moves between videos without stacking history, so Back returns to the library.
  function goTo(id) {
    history.replaceState(null, '', `#/watch/${id}`);
    route();
  }

  function backToLibrary() {
    if (state.fromLibrary) history.back();
    else location.hash = '#/';
  }

  // -------------------------------------------------------------------------
  // Player

  async function syncPlayer() {
    if (!state.player && !state.watching) return;
    const YT = await ytReady;
    if (!state.player) {
      if (!state.watching) return;
      const firstId = state.currentId;
      state.playerVideo = firstId;
      state.playerReady = new Promise((resolve) => {
        state.player = new YT.Player('player', {
          videoId: firstId,
          playerVars: { autoplay: 1, playsinline: 1, rel: 0, origin: location.origin },
          events: { onReady: () => resolve(), onStateChange, onError },
        });
      });
    }
    await state.playerReady;
    const p = state.player;
    if (state.watching) {
      if (state.playerVideo !== state.currentId) {
        state.playerVideo = state.currentId;
        p.loadVideoById(state.currentId);
      } else if (p.getPlayerState && p.getPlayerState() === YT.PlayerState.PAUSED) {
        p.playVideo();
      }
    } else if (p.pauseVideo) {
      p.pauseVideo();
    }
  }

  function onStateChange(e) {
    if (e.data !== window.YT.PlayerState.ENDED || !$('autoplay').checked || !state.watching) return;
    const idx = state.queue.findIndex((v) => v.id === state.currentId);
    const next = state.queue[idx + 1];
    if (next) goTo(next.id);
  }

  function onError(e) {
    const reasons = {
      2: 'The video ID looks invalid.',
      5: 'The browser could not play this video.',
      100: 'This video was removed or made private.',
      101: 'The owner does not allow this video to be played on other websites.',
      150: 'The owner does not allow this video to be played on other websites.',
      153: 'YouTube blocked the embed because no referrer was sent. Open the site over http(s), not as a file.',
    };
    const box = $('player-error');
    box.replaceChildren(
      `${reasons[e.data] || `The player reported error ${e.data}.`} `,
      el('a', { href: watchUrl(state.currentId), target: '_blank', rel: 'noopener' }, 'Watch it on YouTube instead'),
    );
    box.hidden = false;
  }

  // Warn if the IFrame API never arrives (blocked by an extension or offline).
  setTimeout(() => {
    if (window.YT && window.YT.Player) return;
    const box = $('player-error');
    box.textContent =
      'YouTube\u2019s player did not load. An ad or script blocker may be blocking youtube.com, or you are offline.';
    box.hidden = false;
  }, 12000);

  // -------------------------------------------------------------------------
  // Wiring

  const autoplay = $('autoplay');
  autoplay.checked = store.get(STORE.autoplay) !== '0';
  autoplay.addEventListener('change', () => store.set(STORE.autoplay, autoplay.checked ? '1' : '0'));

  $('back').addEventListener('click', backToLibrary);
  $('brand').addEventListener('click', (e) => {
    e.preventDefault();
    state.category = 'All';
    state.query = '';
    $('search').value = '';
    if (state.data) { renderChips(); renderLibrary(); }
    if (state.watching) backToLibrary();
    else window.scrollTo(0, 0);
  });

  $('search').addEventListener('input', (e) => {
    state.query = e.target.value.trim();
    if (!state.data) return;
    renderLibrary();
    if (state.watching) backToLibrary();
  });

  document.addEventListener('keydown', (e) => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName);
    if (e.key === '/' && !typing) { e.preventDefault(); $('search').focus(); }
    else if (e.key === 'Escape' && state.watching && !typing) backToLibrary();
  });

  window.addEventListener('hashchange', () => {
    state.loadedLibrary = true; // any in-app navigation means the library is in history
    route();
  });

  if (!/^#\/watch\//.test(location.hash)) state.loadedLibrary = true;
  load();
})();
