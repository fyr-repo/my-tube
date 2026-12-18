import {
  parseInput, resolveItem, refreshVideos, videoMeta, loadYT, thumbUrl, watchUrl, sourceUrl,
  youtubeLink, uploadsList,
} from './youtube.js';
import { store, requestPersistentStorage, forgetFirebaseSession, PRIORITIES, BUILD, BUILD_KEY, SYNC_KEY } from './store.js';
// sync.js is not imported here: it loads after the first render, once this device has
// signed in to sync, so a problem in it can never stop the app from opening.

const $ = (id) => document.getElementById(id);
const STALE_MS = 6 * 60 * 60 * 1000; // re-read playlist/channel lists older than this when opened
const UP_NEXT_COUNT = 25;
const TYPE_LABEL = { video: 'Video', playlist: 'Playlist', channel: 'Channel', custom: 'My playlist' };
const isYouTubeList = (e) => e.type === 'playlist' || e.type === 'channel';
const STATUS_LABEL = { pending: 'Pending', completed: 'Completed' };
const PRIORITY_LABEL = { high: 'High', medium: 'Medium', low: 'Low' };
// The filter bar above the library, and the lists it opens (also used in watch links).
const FILTERS = [['all', 'All'], ['pending', 'Pending'], ['completed', 'Completed'], ['priority', 'Priority']];
const LIST_LABEL = { pending: 'Pending videos', completed: 'Completed videos', priority: 'Priority videos' };
const LIST_EMPTY = {
  pending: 'Nothing pending. Tap \u22ef next to any video to mark it Pending.',
  completed: 'Nothing completed yet. Tap \u22ef next to a video, or Mark on the watch page, to mark it Completed.',
  priority: 'No priorities yet. Tap \u22ef next to any video to give it High, Medium or Low priority.',
};
const SVG_NS = 'http://www.w3.org/2000/svg';
const ICON_PATHS = {
  chevron: 'M9 6l6 6-6 6',
  refresh: 'M20 12a8 8 0 1 1-2.34-5.66M20 4v5h-5',
  trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
  save: 'M4 6h11M4 12h11M4 18h7M18 15v6M15 18h6',
  plus: 'M12 5v14M5 12h14',
  play: 'M8 5v14l11-7z',
  up: 'M12 19V5M6 11l6-6 6 6',
  down: 'M12 5v14M6 13l6 6 6-6',
  close: 'M6 6l12 12M18 6L6 18',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  flag: 'M5 21V4h12l-2.5 4 2.5 4H5',
  check: 'M5 12.5l4.5 4.5L19 7',
};

const state = {
  open: new Set(), // accordion items that are open
  refreshing: new Set(),
  editing: new Set(), // your own playlists in edit mode
  addTarget: null, // uid of your playlist the Add popup adds to (null = the library)
  saveVideo: null, // video the Save dialog is for (null = just creating a playlist)
  markVideo: null, // video the Mark dialog is for
  filter: 'all', // library filter: all | pending | completed | priority
  list: null, // the filtered list being watched (null = the whole library)
  listItems: [], // that list as it was when you started watching it
  watching: false,
  fromLibrary: false,
  loadedLibrary: false,
  libraryScroll: 0,
  currentId: null,
  currentUid: null,
  player: null,
  playerReady: null,
  playerVideo: null,
};

// ---------------------------------------------------------------------------
// Small helpers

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

function icon(name) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', `icon icon-${name}`);
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', ICON_PATHS[name]);
  svg.append(path);
  return svg;
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function timeAgo(iso) {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 90) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return plural(Math.round(s / 3600), 'hour') + ' ago';
  return plural(Math.round(s / 86400), 'day') + ' ago';
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }));
  return results;
}

// ---------------------------------------------------------------------------
// Toast

let toastTimer;
function toast(message, { action, timeout = 3500, error = false } = {}) {
  const t = $('toast');
  clearTimeout(toastTimer);
  t.replaceChildren(el('span', { class: 'toast-text' }, message));
  if (action) t.append(el('button', { type: 'button', class: 'toast-action', onclick: () => { hideToast(); action.run(); } }, action.label));
  t.classList.toggle('error', error);
  t.hidden = false;
  requestAnimationFrame(() => t.classList.add('show'));
  toastTimer = setTimeout(hideToast, timeout);
}
function hideToast() {
  const t = $('toast');
  t.classList.remove('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 250);
}

// ---------------------------------------------------------------------------
// Video titles: fetched through oEmbed only when a row scrolls into view

const titleQueue = [];
const titlePending = new Set();
const titleFailed = new Set();
let titleActive = 0;

function makeObserver() {
  return new IntersectionObserver((records, obs) => {
    for (const r of records) {
      if (!r.isIntersecting) continue;
      obs.unobserve(r.target);
      queueTitle(r.target.dataset.vid);
    }
  }, { rootMargin: '300px 0px' });
}
let libraryObserver = makeObserver();
let upNextObserver = makeObserver();

function queueTitle(id) {
  if (store.title(id) || titlePending.has(id) || titleFailed.has(id)) return;
  titlePending.add(id);
  titleQueue.push(id);
  pumpTitles();
}

function pumpTitles() {
  while (titleActive < 4 && titleQueue.length) {
    const id = titleQueue.shift();
    titleActive++;
    videoMeta(id)
      .then((meta) => { store.setTitles({ [id]: meta }); paintTitle(id, meta); })
      .catch(() => { titleFailed.add(id); paintTitle(id, null); })
      .finally(() => { titleActive--; titlePending.delete(id); pumpTitles(); });
  }
}

function paintTitle(id, meta) {
  document.querySelectorAll(`[data-vid="${id}"]`).forEach((row) => {
    row.classList.remove('loading');
    row.classList.toggle('unavailable', !meta);
    row.querySelector('.row-title').textContent = meta ? meta.title : 'Unavailable video';
    row.querySelector('.row-meta').textContent = meta ? meta.channel : 'Private, removed or not allowed on other sites';
  });
  if (state.watching && id === state.currentId && meta) {
    $('watch-title').textContent = meta.title;
    document.title = `${meta.title} \u00b7 My Tube`;
  }
}

function videoRow(id, uid, { cls = 'row', observer = libraryObserver, onclick, actions, list = null } = {}) {
  const row = videoLink(id, uid, { cls, observer, onclick, list });
  if (!actions) return row;
  return el('div', { class: 'row-wrap', 'data-row': id }, row, el('div', { class: 'row-actions' }, actions));
}

/** The ⋯ button on a video row: status, priority and Save to playlist. */
function optionsButton(id) {
  return el('button', {
    type: 'button', class: 'btn btn-icon btn-ghost', title: 'Mark or save',
    'aria-label': 'Mark or save this video', 'aria-haspopup': 'dialog', 'data-act': 'options',
    onclick: () => openVideo(id),
  }, icon('more'));
}

/** Small tags for a video's priority and status, or null when it has neither. */
function markTags(mark, cls = 'row-tags') {
  if (!mark.status && !mark.priority) return null;
  return el('span', { class: cls },
    mark.priority
      ? el('span', { class: `tag tag-${mark.priority}`, title: `${PRIORITY_LABEL[mark.priority]} priority` }, icon('flag'), PRIORITY_LABEL[mark.priority])
      : null,
    mark.status === 'completed' ? el('span', { class: 'tag tag-completed' }, icon('check'), 'Completed') : null,
    mark.status === 'pending' ? el('span', { class: 'tag tag-pending' }, 'Pending') : null,
  );
}

function watchHash(id, uid, list = null) {
  return `#/watch/${id}${uid ? `/${uid}` : ''}${uid && list ? `/${list}` : ''}`;
}

function videoLink(id, uid, { cls, observer, onclick, list }) {
  const cached = store.title(id);
  const mark = store.mark(id);
  const row = el('a', { class: `${cls}${mark.status === 'completed' ? ' done' : ''}`, href: watchHash(id, uid, list), 'data-vid': id, onclick },
    el('span', { class: 'thumb' }, el('img', { src: thumbUrl(id), alt: '', loading: 'lazy', decoding: 'async' })),
    el('span', { class: 'row-text' },
      el('span', { class: 'row-title' }, cached ? cached.title : '\u00a0'),
      el('span', { class: 'row-meta' }, cached ? cached.channel : ''),
      markTags(mark),
    ),
  );
  if (!cached) {
    if (titleFailed.has(id)) paintLater(row);
    else { row.classList.add('loading'); observer.observe(row); }
  }
  return row;
}

function paintLater(row) {
  row.classList.add('unavailable');
  row.querySelector('.row-title').textContent = 'Unavailable video';
}

// ---------------------------------------------------------------------------
// Library: the accordion

function renderLibrary() {
  libraryObserver.disconnect();
  libraryObserver = makeObserver();
  const entries = store.entries;
  const root = $('library');

  const videos = libraryVideos();
  renderFilters(videos);
  if (entries.length && state.filter !== 'all') {
    renderList(root, videos, state.filter);
    renderBackupStatus();
    return;
  }

  if (!entries.length) {
    root.replaceChildren(
      el('div', { class: 'empty' },
        el('img', { src: 'icons/icon.svg', alt: '', width: 72, height: 72 }),
        el('h2', {}, 'Your library is empty'),
        el('p', {}, store.syncLinked()
          ? 'Add YouTube videos, playlists and channels. They sync to your other signed-in devices.'
          : 'Add YouTube videos, playlists and channels. They are saved on this device: export a backup to keep them safe, or sign in to sync under \u22ef \u2192 Settings.'),
        el('div', { class: 'empty-actions' },
          el('button', { type: 'button', class: 'btn btn-primary', onclick: () => openAdd() }, '+ Add videos'),
          el('button', { type: 'button', class: 'btn', onclick: () => openSave(null) }, 'New playlist'),
          el('button', { type: 'button', class: 'btn', onclick: () => $('import-file').click() }, 'Restore from backup'),
        ),
      ),
    );
    renderBackupStatus();
    return;
  }

  // Group by category, in the order categories first appear.
  const groups = new Map();
  for (const e of entries) {
    const key = e.category || '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }
  const showLabels = groups.size > 1;

  root.replaceChildren(
    ...[...groups].map(([cat, list]) =>
      el('section', { class: 'group' },
        showLabels ? el('h2', { class: 'group-label' }, cat || 'Other') : null,
        el('div', { class: 'accordion' }, list.map(entryItem)),
      )),
  );
  renderBackupStatus();
}

/** Every video in the library once, in library order, with the first entry it's in. */
function libraryVideos() {
  const seen = new Map();
  for (const e of store.entries) for (const id of e.videos) if (!seen.has(id)) seen.set(id, e.uid);
  return [...seen].map(([id, uid]) => ({ id, uid }));
}

/** The videos in a filtered list. Priority goes High, Medium, Low, each in library order. */
function filterVideos(videos, list) {
  if (list === 'priority') {
    const rank = (q) => PRIORITIES.indexOf(store.mark(q.id).priority);
    return videos.filter((q) => store.mark(q.id).priority).sort((a, b) => rank(a) - rank(b));
  }
  return videos.filter((q) => store.mark(q.id).status === list);
}

// The chips are built once and updated in place, so keyboard focus stays on them.
function renderFilters(videos) {
  const bar = $('filters');
  bar.hidden = !store.entries.length;
  if (bar.hidden) return;
  const counts = { pending: 0, completed: 0, priority: 0 };
  for (const { id } of videos) {
    const m = store.mark(id);
    if (m.status) counts[m.status]++;
    if (m.priority) counts.priority++;
  }
  if (!bar.children.length) {
    bar.append(...FILTERS.map(([key, label]) => el('button', {
      type: 'button', class: 'chip', 'data-filter': key,
      onclick: () => {
        if (state.filter === key) return;
        state.filter = key;
        renderLibrary();
        window.scrollTo(0, 0);
      },
    }, label, key === 'all' ? null : el('span', { class: 'chip-count' }))));
  }
  for (const chip of bar.children) {
    const key = chip.dataset.filter;
    chip.setAttribute('aria-pressed', String(state.filter === key));
    const count = chip.querySelector('.chip-count');
    if (count) count.textContent = counts[key];
  }
}

function renderList(root, videos, list) {
  const items = filterVideos(videos, list);
  const head = el('div', { class: 'list-head' },
    el('h2', {}, LIST_LABEL[list], el('span', { class: 'muted' }, ` \u00b7 ${items.length}`)),
    items.length ? el('a', { class: 'btn btn-sm', href: watchHash(items[0].id, items[0].uid, list) }, icon('play'), 'Play all') : null,
  );
  if (!items.length) {
    root.replaceChildren(head, el('p', { class: 'list-empty' }, LIST_EMPTY[list]));
    return;
  }
  const rows = (group) => el('div', { class: 'list-box' },
    group.map((q) => videoRow(q.id, q.uid, { list, actions: [optionsButton(q.id)] })));
  if (list !== 'priority') { root.replaceChildren(head, rows(items)); return; }
  root.replaceChildren(head, ...PRIORITIES.flatMap((level) => {
    const group = items.filter((q) => store.mark(q.id).priority === level);
    return group.length
      ? [el('section', { class: 'group' }, el('h2', { class: 'group-label' }, `${PRIORITY_LABEL[level]} priority`), rows(group))]
      : [];
  }));
}

function countLabel(entry) {
  const n = entry.videos.length;
  if (entry.type === 'video') return '';
  if (entry.type === 'custom') return n ? plural(n, 'video') : 'Empty playlist';
  if (!n) return entry.fetchedAt ? 'No videos' : 'Open to load videos';
  return entry.type === 'channel' ? `${n} latest videos` : plural(n, 'video');
}

function entryItem(entry) {
  const { uid } = entry;
  const first = entry.videos[0];
  const refreshing = state.refreshing.has(uid);
  const sub = [entry.type === 'channel' ? '' : entry.channel, countLabel(entry)].filter(Boolean).join(' \u00b7 ');

  const panel = el('div', { class: 'panel' });
  const details = el('details', { class: 'item-details' },
    el('summary', {},
      el('span', { class: 'item-thumb' }, first ? el('img', { src: thumbUrl(first), alt: '', loading: 'lazy', decoding: 'async' }) : null),
      el('span', { class: 'item-text' },
        el('span', { class: `badge badge-${entry.type}` }, TYPE_LABEL[entry.type]),
        el('span', { class: 'item-title' }, entry.title || TYPE_LABEL[entry.type]),
        sub ? el('span', { class: 'item-sub' }, sub) : null,
        entry.type === 'video' ? markTags(store.mark(entry.ref), 'item-tags') : null,
        entry.error ? el('span', { class: 'item-error' }, `Couldn\u2019t update: ${entry.error}`) : null,
      ),
      el('span', { class: 'chevron' }, icon('chevron')),
    ),
    panel,
  );

  const fill = () => {
    if (panel.dataset.filled) return;
    panel.dataset.filled = '1';
    const current = store.get(uid);
    if (!current) return;
    if (current.type === 'custom') { fillCustom(panel, current); return; }
    if (!current.videos.length) {
      panel.append(el('p', { class: 'panel-note' }, state.refreshing.has(uid) ? 'Loading videos\u2026' : 'No videos to show.'));
    } else {
      panel.append(...current.videos.map((id) => videoRow(id, uid, { actions: [optionsButton(id)] })));
    }
    panel.append(el('a', { class: 'panel-link', href: sourceUrl(current), target: '_blank', rel: 'noopener' }, `Open ${TYPE_LABEL[current.type].toLowerCase()} on YouTube`));
  };

  if (state.open.has(uid)) { details.open = true; fill(); }
  details.addEventListener('toggle', () => {
    if (details.open) {
      state.open.add(uid);
      fill();
      maybeRefresh(uid);
    } else {
      state.open.delete(uid);
    }
  });

  const actions = el('div', { class: 'item-actions' },
    isYouTubeList(entry)
      ? el('button', {
        type: 'button', class: `btn btn-icon btn-ghost${refreshing ? ' spinning' : ''}`,
        'aria-label': `Refresh ${entry.title}`, title: 'Refresh', disabled: refreshing,
        onclick: () => refresh(uid, true),
      }, icon('refresh'))
      : null,
    el('button', {
      type: 'button', class: 'btn btn-icon btn-ghost',
      'aria-label': `${entry.type === 'custom' ? 'Delete' : 'Remove'} ${entry.title}`,
      title: entry.type === 'custom' ? 'Delete playlist' : 'Remove',
      onclick: () => removeEntry(uid),
    }, icon('trash')),
  );

  return el('div', { class: `item item-${entry.type}`, 'data-uid': uid }, details, actions);
}

function maybeRefresh(uid) {
  const entry = store.get(uid);
  if (!entry || !isYouTubeList(entry)) return;
  if (Date.now() - entry.fetchedAt > STALE_MS) refresh(uid, false);
}

async function refresh(uid, manual) {
  const entry = store.get(uid);
  if (!entry || !isYouTubeList(entry) || state.refreshing.has(uid)) return;
  state.refreshing.add(uid);
  renderLibrary();
  try {
    const videos = await refreshVideos(entry);
    state.refreshing.delete(uid);
    store.update(uid, { videos, fetchedAt: Date.now() });
    if (manual) toast(`Updated \u201c${entry.title}\u201d: ${plural(videos.length, 'video')}`);
  } catch (e) {
    state.refreshing.delete(uid);
    store.update(uid, { error: e.message, fetchedAt: Date.now() });
    if (manual) toast(e.message, { error: true, timeout: 5000 });
  }
}

function removeEntry(uid) {
  const removed = store.remove(uid);
  if (!removed) return;
  state.open.delete(uid);
  toast(`${removed.entry.type === 'custom' ? 'Deleted' : 'Removed'} \u201c${removed.entry.title}\u201d`, {
    action: { label: 'Undo', run: () => store.restore(removed) },
    timeout: 6000,
  });
}

function renderBackupStatus() {
  const p = $('backup-status');
  const n = store.entries.length;
  const linked = store.syncLinked();
  p.hidden = !n && !linked;
  if (p.hidden) return;
  if (linked) {
    p.classList.toggle('warn', ['error', 'blocked', 'reauth', 'paused', 'update'].includes(syncStatus && syncStatus.state));
    p.replaceChildren(
      `${plural(n, 'entry', 'entries')} \u00b7 ${syncLine()} \u00b7 `,
      el('button', { type: 'button', class: 'linklike', onclick: () => openSettings() }, 'Sync settings'),
    );
    return;
  }
  const last = store.lastBackupAt;
  p.classList.toggle('warn', !last);
  p.replaceChildren(
    `${plural(n, 'entry', 'entries')} on this device \u00b7 ${last ? `last backup ${timeAgo(last)}` : 'not backed up yet'} \u00b7 `,
    el('button', { type: 'button', class: 'linklike', onclick: exportBackup }, 'Export now'),
  );
}

// ---------------------------------------------------------------------------
// Dialogs (shared close behaviour)

document.querySelectorAll('dialog').forEach((dialog) => {
  dialog.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => dialog.close()));
  // Tapping the dimmed backdrop closes it, except while adding.
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog && !(dialog.id === 'add-dialog' && adding)) dialog.close();
  });
});

// ---------------------------------------------------------------------------
// + Add popup

const addDialog = $('add-dialog');
let adding = false;

function refreshCategoryList() {
  $('category-list').replaceChildren(...store.categories().map((c) => el('option', { value: c })));
}

/** Opens the Add popup for the library, or with {playlistUid} to add videos to one of your playlists. */
function openAdd({ playlistUid = null } = {}) {
  closeMenu();
  if (adding) { addDialog.showModal(); return; }
  const pl = playlistUid ? store.get(playlistUid) : null;
  const target = pl && pl.type === 'custom' ? pl.uid : null;
  if (target !== state.addTarget) $('add-text').value = '';
  state.addTarget = target;
  $('add-title').textContent = pl && target ? `Add to \u201c${pl.title}\u201d` : 'Add to library';
  $('add-category-wrap').hidden = Boolean(target);
  $('add-hint-library').hidden = Boolean(target);
  $('add-hint-playlist').hidden = !target;
  refreshCategoryList();
  $('handle-hint').hidden = Boolean(store.apiKey);
  $('add-status').replaceChildren();
  addDialog.showModal();
  $('add-text').focus();
}

addDialog.addEventListener('cancel', (e) => { if (adding) e.preventDefault(); });
$('add-form').addEventListener('submit', (e) => { e.preventDefault(); submitAdd(); });
$('add-text').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submitAdd(); }
});

function setAdding(on) {
  adding = on;
  $('add-submit').disabled = on;
  $('add-text').readOnly = on;
  $('add-submit').textContent = on ? 'Adding\u2026' : 'Add';
}

async function submitAdd() {
  if (adding) return;
  const status = $('add-status');
  const target = state.addTarget;
  const fieldCategory = target ? '' : $('add-category').value.trim();
  let items = parseInput($('add-text').value, fieldCategory);
  if (target) {
    items = items.map((it) => (it.kind === 'channel'
      ? { ...it, kind: 'invalid', reason: 'Channels can\u2019t go into your own playlists. Add videos or a YouTube playlist instead.' }
      : it));
  }
  if (!items.length) {
    status.replaceChildren(el('p', { class: 'status-error' }, 'Paste at least one YouTube link.'));
    return;
  }

  setAdding(true);
  let done = 0;
  const progress = () => status.replaceChildren(
    el('p', { class: 'status-progress' }, el('span', { class: 'spinner', 'aria-hidden': 'true' }),
      `Looking up ${Math.min(done + 1, items.length)} of ${items.length}\u2026`),
  );
  progress();

  const apiKey = store.apiKey;
  const results = await mapLimit(items, 3, async (item) => {
    try {
      return { item, entry: await resolveItem(item, { apiKey }) };
    } catch (e) {
      return { item, error: e.message || 'Lookup failed' };
    } finally {
      done++;
      if (done < items.length) progress();
    }
  });

  if (target) {
    setAdding(false);
    finishAddToPlaylist(target, results, fieldCategory);
    return;
  }

  const toAdd = [];
  const failures = [];
  const seen = new Set();
  const titles = {};
  for (const r of results) {
    if (r.error) { failures.push(r); continue; }
    const key = `${r.entry.type}:${r.entry.ref}`;
    if (seen.has(key) || store.has(r.entry.type, r.entry.ref)) {
      failures.push({ item: r.item, error: `Already in your library as \u201c${r.entry.title}\u201d` });
      continue;
    }
    seen.add(key);
    Object.assign(titles, r.entry.titles);
    toAdd.push({ ...r.entry, category: r.item.category });
  }

  try {
    if (toAdd.length) {
      store.setTitles(titles);
      store.add(toAdd);
      requestPersistentStorage();
    }
  } catch (e) {
    setAdding(false);
    status.replaceChildren(el('p', { class: 'status-error' }, e.message));
    return;
  }
  setAdding(false);

  if (!failures.length) {
    addDialog.close();
    $('add-text').value = '';
    status.replaceChildren();
    toast(`Added ${plural(toAdd.length, 'entry', 'entries')}`);
    return;
  }

  showFailures(failures, fieldCategory, toAdd.length ? `Added ${plural(toAdd.length, 'entry', 'entries')}.` : '');
}

/** Leaves only the lines that failed in the box (keeping their categories as headings) and lists why. */
function showFailures(failures, fieldCategory, okText) {
  const lines = [];
  const seenLines = new Set();
  let lastCategory = fieldCategory;
  for (const f of failures) {
    if (seenLines.has(f.item.text)) continue;
    seenLines.add(f.item.text);
    if (f.item.category !== lastCategory && f.item.category) lines.push(`## ${f.item.category}`);
    lastCategory = f.item.category;
    lines.push(f.item.text);
  }
  $('add-text').value = lines.join('\n');
  $('add-status').replaceChildren(
    ...(okText ? [el('p', { class: 'status-ok' }, okText)] : []),
    el('p', { class: 'status-error' }, `${failures.length === 1 ? 'This line' : `These ${failures.length} lines`} couldn\u2019t be added:`),
    el('ul', { class: 'status-list' }, failures.map((f) => el('li', {}, el('code', {}, f.item.text), el('span', {}, f.error)))),
  );
}

function finishAddToPlaylist(uid, results, fieldCategory) {
  const pl = store.get(uid);
  if (!pl) {
    $('add-status').replaceChildren(el('p', { class: 'status-error' }, 'That playlist no longer exists.'));
    return;
  }
  const ids = [];
  const failures = [];
  const titles = {};
  for (const r of results) {
    if (r.error) { failures.push(r); continue; }
    Object.assign(titles, r.entry.titles);
    ids.push(...r.entry.videos);
  }
  let added = 0;
  try {
    store.setTitles(titles);
    state.open.add(uid);
    added = store.addToPlaylist(uid, ids);
    requestPersistentStorage();
  } catch (e) {
    $('add-status').replaceChildren(el('p', { class: 'status-error' }, e.message));
    return;
  }
  const already = new Set(ids).size - added;
  const summary = `Added ${plural(added, 'video')} to \u201c${pl.title}\u201d${already ? ` (${already} already there)` : ''}`;
  if (!failures.length) {
    addDialog.close();
    $('add-text').value = '';
    $('add-status').replaceChildren();
    toast(summary);
    return;
  }
  showFailures(failures, fieldCategory, ids.length ? `${summary}.` : '');
}

// ---------------------------------------------------------------------------
// Your own playlists

function fillCustom(panel, pl) {
  const editing = state.editing.has(pl.uid);
  panel.classList.toggle('editing', editing);
  panel.append(el('div', { class: 'panel-tools' },
    el('button', { type: 'button', class: 'btn btn-sm', onclick: () => openAdd({ playlistUid: pl.uid }) }, icon('plus'), 'Add videos'),
    pl.videos.length
      ? el('a', { class: 'btn btn-sm', href: `#/watch/${pl.videos[0]}/${pl.uid}` }, icon('play'), 'Play')
      : null,
    pl.videos.length || editing
      ? el('button', {
        type: 'button', class: `btn btn-sm${editing ? ' btn-primary' : ''}`, 'aria-pressed': String(editing),
        onclick: () => { if (editing) state.editing.delete(pl.uid); else state.editing.add(pl.uid); renderLibrary(); },
      }, editing ? 'Done' : 'Edit')
      : null,
  ));

  if (editing) {
    refreshCategoryList();
    const nameId = `pl-name-${pl.uid}`;
    const catId = `pl-cat-${pl.uid}`;
    panel.append(el('div', { class: 'panel-edit' },
      el('label', { class: 'field-label', for: nameId }, 'Name'),
      el('input', {
        id: nameId, type: 'text', maxlength: '100', value: pl.title, autocomplete: 'off',
        onchange: (e) => { const name = e.target.value.trim(); if (name && name !== pl.title) store.update(pl.uid, { title: name }); },
      }),
      el('label', { class: 'field-label', for: catId }, 'Category ', el('span', { class: 'muted' }, '(optional)')),
      el('input', {
        id: catId, type: 'text', maxlength: '80', value: pl.category, list: 'category-list', autocomplete: 'off',
        onchange: (e) => store.update(pl.uid, { category: e.target.value.trim() }),
      }),
    ));
  }

  if (!pl.videos.length) {
    panel.append(el('p', { class: 'panel-note' },
      'This playlist is empty. Use Add videos, or ', icon('more'), ' \u2192 Save to playlist next to any video in your library.'));
    return;
  }
  const last = pl.videos.length - 1;
  panel.append(...pl.videos.map((id, i) => videoRow(id, pl.uid, {
    actions: editing
      ? [
        el('button', { type: 'button', class: 'btn btn-icon btn-ghost', title: 'Move up', 'aria-label': 'Move up', 'data-act': 'up', disabled: i === 0, onclick: () => movePlaylistVideo(pl.uid, id, -1, 'up') }, icon('up')),
        el('button', { type: 'button', class: 'btn btn-icon btn-ghost', title: 'Move down', 'aria-label': 'Move down', 'data-act': 'down', disabled: i === last, onclick: () => movePlaylistVideo(pl.uid, id, 1, 'down') }, icon('down')),
        el('button', { type: 'button', class: 'btn btn-icon btn-ghost', title: 'Remove from playlist', 'aria-label': 'Remove from playlist', onclick: () => removeFromPlaylist(pl.uid, id) }, icon('close')),
      ]
      : [optionsButton(id)],
  })));
}

function movePlaylistVideo(uid, id, delta, act) {
  store.moveInPlaylist(uid, id, delta);
  // Keep keyboard focus on the same button after the list is redrawn.
  const btn = document.querySelector(`.item[data-uid="${uid}"] .row-wrap[data-row="${id}"] [data-act="${act}"]`);
  if (btn && !btn.disabled) btn.focus();
}

function removeFromPlaylist(uid, id) {
  const index = store.removeFromPlaylist(uid, id);
  if (index < 0) return;
  const pl = store.get(uid);
  toast(`Removed from \u201c${pl.title}\u201d`, {
    action: {
      label: 'Undo',
      run: () => {
        if (!store.insertIntoPlaylist(uid, id, index)) toast(`\u201c${pl.title}\u201d is full now (1,000 videos), so the video couldn\u2019t go back.`, { error: true, timeout: 6000 });
      },
    },
    timeout: 6000,
  });
}

// Mark dialog: one video's status and priority, plus a way into the Save dialog.
const videoDialog = $('video-dialog');

function videoPreview(id) {
  const meta = store.title(id);
  return [
    el('span', { class: 'thumb' }, el('img', { src: thumbUrl(id), alt: '' })),
    el('span', { class: 'row-text' },
      el('span', { class: 'row-title' }, meta ? meta.title : 'This video'),
      el('span', { class: 'row-meta' }, meta ? meta.channel : '')),
  ];
}

function openVideo(id) {
  closeMenu();
  state.markVideo = id;
  renderVideoDialog();
  videoDialog.showModal();
}

function renderVideoDialog() {
  const id = state.markVideo;
  if (!id) return;
  $('video-preview').replaceChildren(...videoPreview(id));
  const m = store.mark(id);
  for (const r of videoDialog.querySelectorAll('input[type=radio]')) {
    r.checked = r.value === (r.name === 'mark-status' ? m.status : m.priority);
  }
}

videoDialog.addEventListener('change', (e) => {
  const r = e.target;
  if (!state.markVideo || r.type !== 'radio') return;
  try {
    store.setMark(state.markVideo, r.name === 'mark-status' ? { status: r.value } : { priority: r.value });
    requestPersistentStorage();
  } catch (err) {
    toast(err.message, { error: true });
    renderVideoDialog();
  }
});
$('video-save').addEventListener('click', () => {
  const id = state.markVideo;
  videoDialog.close();
  openSave(id);
});

// Save dialog: with a video it ticks/unticks playlists; without one it just creates a playlist.
const saveDialog = $('save-dialog');

function openSave(videoId) {
  closeMenu();
  state.saveVideo = videoId || null;
  $('save-title').textContent = videoId ? 'Save to playlist' : 'New playlist';
  $('new-playlist-name').value = '';
  $('new-playlist-category').value = '';
  $('new-playlist-category-wrap').hidden = Boolean(videoId);
  $('save-foot').hidden = !videoId;
  refreshCategoryList();
  renderSaveDialog();
  saveDialog.showModal();
  if (!videoId || !store.playlists().length) $('new-playlist-name').focus();
}

function renderSaveDialog() {
  const id = state.saveVideo;
  const preview = $('save-video');
  const list = $('save-list');
  preview.hidden = !id;
  list.hidden = !id;
  if (!id) return;
  preview.replaceChildren(...videoPreview(id));
  const playlists = store.playlists();
  list.replaceChildren(...(playlists.length
    ? playlists.map((pl) => {
      const boxId = `save-${pl.uid}`;
      return el('label', { class: 'save-option', for: boxId },
        el('input', {
          id: boxId, type: 'checkbox', checked: pl.videos.includes(id),
          onchange: (e) => {
            if (e.target.checked) {
              store.addToPlaylist(pl.uid, [id]);
              toast(`Saved to \u201c${pl.title}\u201d`);
            } else {
              store.removeFromPlaylist(pl.uid, id);
              toast(`Removed from \u201c${pl.title}\u201d`);
            }
            const now = store.get(pl.uid);
            e.target.parentElement.querySelector('.save-count').textContent = plural(now ? now.videos.length : 0, 'video');
          },
        }),
        el('span', { class: 'save-name' }, pl.title),
        el('span', { class: 'save-count' }, plural(pl.videos.length, 'video')),
      );
    })
    : [el('p', { class: 'panel-note' }, 'You have no playlists yet. Create one below.')]));
}

$('new-playlist-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const name = $('new-playlist-name').value.trim();
  if (!name) { $('new-playlist-name').focus(); return; }
  const id = state.saveVideo;
  let pl;
  try {
    pl = store.createPlaylist(name, id ? '' : $('new-playlist-category').value.trim());
    if (id) store.addToPlaylist(pl.uid, [id]);
    requestPersistentStorage();
  } catch (err) {
    toast(err.message, { error: true });
    return;
  }
  $('new-playlist-name').value = '';
  if (id) {
    renderSaveDialog();
    toast(`Saved to \u201c${pl.title}\u201d`);
    return;
  }
  saveDialog.close();
  state.open.add(pl.uid);
  renderLibrary();
  if (state.watching) backToLibrary();
  requestAnimationFrame(() => document.querySelector(`.item[data-uid="${pl.uid}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }));
  toast(`Created \u201c${pl.title}\u201d`);
});

// ---------------------------------------------------------------------------
// Backups

async function exportBackup() {
  closeMenu();
  const data = store.backupData();
  if (!data.entries.length) { toast('Nothing to back up yet.'); return; }
  const name = `my-tube-backup-${new Date().toISOString().slice(0, 10)}.json`;
  const file = new File([JSON.stringify(data, null, 2)], name, { type: 'application/json' });

  // Phones: the share sheet (Save to Files, Drive, AirDrop…). Elsewhere: a normal download.
  if (matchMedia('(pointer: coarse)').matches && navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: 'My Tube backup' });
      store.markBackedUp();
      toast('Backup shared');
      return;
    } catch (e) {
      if (e.name === 'AbortError') return;
    }
  }
  const url = URL.createObjectURL(file);
  const a = el('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  store.markBackedUp();
  toast(`Saved ${name}`);
}

let pendingImport = null;

$('import-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    if (file.size > 5_000_000) throw new Error('That file is too big to be a My Tube backup.');
    pendingImport = store.parseBackup(await file.text());
  } catch (err) {
    toast(err.message, { error: true, timeout: 6000 });
    return;
  }
  const when = pendingImport.exportedAt ? ` from ${new Date(pendingImport.exportedAt).toLocaleString()}` : '';
  $('import-summary').textContent =
    `This backup${when} has ${plural(pendingImport.entries.length, 'entry', 'entries')}. ` +
    `Your library has ${plural(store.entries.length, 'entry', 'entries')} now.`;
  const sync = store.syncState(); // signed out but "kept": the change still reaches every device later
  $('import-replace-note').textContent = !sync
    ? 'deletes your current library and uses the backup instead.'
    : sync.linked
      ? 'deletes your current library on all your signed-in devices and uses the backup instead.'
      : 'deletes your current library and uses the backup instead, here now and on your other devices when you sign in to sync again.';
  $('import-sync-note-text').textContent = sync && sync.linked
    ? 'You\u2019re signed in to sync, so the import reaches all your signed-in devices.'
    : 'This device was signed in to sync, so the import reaches your other devices when you sign in again.';
  $('import-sync-note').hidden = !sync;
  $('import-dialog').showModal();
});

function applyImport(mode) {
  if (!pendingImport) return;
  const hadEntries = store.entries.length > 0;
  let result;
  try {
    result = store.importBackup(pendingImport, mode);
  } catch (err) {
    pendingImport = null;
    $('import-dialog').close();
    toast(`Nothing was imported. ${err.message}`, { error: true, timeout: 7000 });
    return;
  }
  const { added, skipped, marked, undo } = result;
  pendingImport = null;
  $('import-dialog').close();
  state.open.clear();
  requestPersistentStorage();
  const text = `Imported ${plural(added, 'entry', 'entries')}${skipped ? ` (${skipped} already there)` : ''}` +
    (marked ? ` and ${plural(marked, 'marked video')}` : '');
  if (mode === 'replace' && hadEntries) {
    toast(text, { action: { label: 'Undo', run: () => store.undoImport(undo) }, timeout: 8000 });
  } else {
    toast(text);
  }
}
$('import-merge').addEventListener('click', () => applyImport('merge'));
$('import-replace').addEventListener('click', () => applyImport('replace'));
$('import-export-first').addEventListener('click', () => exportBackup());

// ---------------------------------------------------------------------------
// Settings

async function openSettings() {
  closeMenu();
  $('api-key').value = store.apiKey;
  if (!$('settings-dialog').open) $('settings-dialog').showModal();
  renderSyncBox();
  await renderStorageStatus();
}

// Persistent storage is the browser's call: we ask after adds, imports and exports,
// and here on request. Firefox may show a prompt; Chrome and Safari decide silently.
async function renderStorageStatus(asked = false) {
  let persisted = null;
  try {
    if (navigator.storage && navigator.storage.persisted) persisted = await navigator.storage.persisted();
  } catch {}
  const status = $('storage-status');
  status.textContent = persisted === null ? 'unknown in this browser' : persisted ? 'On \u2713' : 'Not yet';
  status.classList.toggle('storage-on', persisted === true);
  $('storage-ask').hidden = persisted !== false;

  const notes = [`${plural(store.entries.length, 'entry', 'entries')} stored in this ${isStandalone() ? 'app' : 'browser'}.`];
  if (persisted === true) notes.push('The browser has agreed not to clear it, even if space runs low.');
  else if (asked) notes.push('The browser declined for now. It decides by itself, often saying yes once the app is installed or used regularly.');
  else if (persisted === false) notes.push('The browser may clear it if space runs low. The app asks automatically when you add or back up; you can ask again here.');
  if (isIOS) {
    notes.push(isStandalone()
      ? 'This home-screen app keeps its own storage and isn\u2019t cleared after 7 days like Safari.'
      : 'Safari can clear a site\u2019s data after 7 days without a visit; the home-screen app keeps its own storage and isn\u2019t affected.');
  }
  notes.push('Still, export a backup now and then.');
  $('storage-info').textContent = notes.join(' ');
}

$('storage-ask').addEventListener('click', async () => {
  await requestPersistentStorage();
  await renderStorageStatus(true);
});

$('settings-form').addEventListener('submit', (e) => {
  e.preventDefault();
  store.apiKey = $('api-key').value.trim();
  $('settings-dialog').close();
  toast(store.apiKey ? 'API key saved on this device' : 'Settings saved');
});
$('api-key-clear').addEventListener('click', () => {
  store.apiKey = '';
  $('api-key').value = '';
  toast('API key removed');
});

// ---------------------------------------------------------------------------
// Sync across devices (sync.js loads only after the first render, and only when needed)

let syncApi = null;
let syncLoading = null;
let syncStarted = false;
let syncStatus = null; // the latest status from sync.js

function loadSync() {
  if (!syncLoading) {
    syncLoading = import('./sync.js').then((mod) => {
      syncApi = mod.sync;
      syncApi.subscribe((st) => { syncStatus = st; onSyncStatus(); });
      return syncApi;
    }).catch((err) => {
      syncLoading = null;
      syncStatus = { state: 'paused', message: 'The sync code couldn\u2019t be loaded. Reload the app to try again.', waiting: 0, rejected: [] };
      onSyncStatus();
      throw err;
    });
  }
  return syncLoading;
}

async function startSync() {
  syncStarted = true;
  try { await (await loadSync()).start({ askLink }); } catch { syncStarted = false; }
}

// Signed in from another tab: this tab starts syncing too (sync.js takes it from there),
// even if it loaded sync.js already (say, when its Sign in dialog was opened).
window.addEventListener('storage', (e) => {
  if ((e.key === SYNC_KEY || e.key === null) && !syncStarted && store.syncLinked()) startSync();
});

/** Changes not uploaded yet, from the journal itself (this tab may not be the one syncing). */
function waitingChanges() {
  const s = store.syncState();
  if (!s) return 0;
  let n = 0;
  for (const kind of ['e', 'm']) {
    for (const [key, r] of Object.entries(s.dirty[kind])) {
      const refused = s.rejected[`${kind}:${key}`];
      if (!(refused && refused.t >= r.t)) n++;
    }
  }
  return n;
}

function onSyncStatus() {
  renderBackupStatus();
  if ($('settings-dialog').open) renderSyncBox();
}

const capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1);

function syncLine(st = syncStatus) {
  if (!st) return 'syncing\u2026';
  const waiting = st.waiting ? plural(st.waiting, 'change') : '';
  switch (st.state) {
    case 'ok': return waiting ? `${waiting} waiting to sync` : st.lastSyncAt ? `synced ${timeAgo(st.lastSyncAt)}` : 'synced';
    case 'connecting': case 'idle': return 'syncing\u2026';
    case 'offline': return waiting ? `offline, ${waiting} waiting` : 'offline';
    case 'other-tab': return waiting ? `${waiting} waiting to sync` : st.lastSyncAt ? `synced ${timeAgo(st.lastSyncAt)}` : 'syncing in another open My Tube tab';
    case 'reauth': return 'sign in again to keep syncing';
    case 'blocked': return 'sync is blocked by the database rules';
    case 'paused': return 'sync is paused';
    case 'error': return waiting ? `sync problem, ${waiting} waiting; retrying` : 'sync problem; retrying';
    case 'update': return 'reload the app to keep syncing';
    case 'signed-out': return 'signed out of sync';
    default: return 'sync is off';
  }
}

async function renderSyncBox() {
  let config = null;
  try { config = await import('./firebase-config.js'); } catch {}
  const s = store.syncState();
  const linked = Boolean(s && s.linked);
  const st = syncStatus;
  const info = [];
  let canSignIn = false;
  if (!config) info.push('The sync code couldn\u2019t be loaded. Reload the app to try again.');
  else if (!config.SYNC_ENABLED) info.push('Sync is turned off in this version of the app.');
  else if (!config.syncConfigured()) info.push('Sync isn\u2019t set up yet: add your Firebase project\u2019s details to firebase-config.js (see the README).');
  else if (linked) {
    info.push(`Signed in as ${s.email || 'your sync account'}. ${capitalize(syncLine(st))}.`);
    if (st && st.message) info.push(st.message);
    canSignIn = Boolean(st && st.state === 'reauth');
  } else {
    info.push('Keep your library, playlists and marks the same on all your devices by signing in with your My Tube sync account.');
    if (s && s.email) info.push(`Last signed in as ${s.email}. Changes made since then upload when you sign in again.`);
    canSignIn = true;
  }
  $('sync-info').textContent = info.join(' ');
  $('sync-signin').hidden = !canSignIn;
  $('sync-signin').textContent = linked ? 'Sign in again' : 'Sign in';
  $('sync-now').hidden = !linked || !config || !config.syncConfigured() || Boolean(st && st.state === 'update');
  $('sync-signout').hidden = !linked;
  const rejected = linked && st ? st.rejected : [];
  $('sync-rejected').hidden = !rejected.length;
  $('sync-rejected').replaceChildren(...rejected.map((r) => el('li', {}, el('span', {}, r.message))));
}

// Sign in
const signinDialog = $('signin-dialog');
let signingIn = false;

function openSignIn() {
  const s = store.syncState();
  if (s && s.email && !$('signin-email').value) $('signin-email').value = s.email;
  $('signin-password').value = '';
  $('signin-password').type = 'password';
  $('signin-show').textContent = 'Show';
  $('signin-show').setAttribute('aria-pressed', 'false');
  $('signin-status').replaceChildren();
  signinDialog.showModal();
  ($('signin-email').value ? $('signin-password') : $('signin-email')).focus();
  loadSync().catch(() => {}); // start fetching it while you type
}

function signinMessage(text, ok = false) {
  $('signin-status').replaceChildren(el('p', { class: ok ? 'status-ok' : 'status-error' }, text));
}

function setSigningIn(on) {
  signingIn = on;
  $('signin-submit').disabled = on;
  $('signin-submit').textContent = on ? 'Signing in\u2026' : 'Sign in';
}

$('sync-signin').addEventListener('click', openSignIn);
signinDialog.addEventListener('cancel', (e) => { if (signingIn) e.preventDefault(); });
$('signin-show').addEventListener('click', () => {
  const input = $('signin-password');
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  $('signin-show').textContent = show ? 'Hide' : 'Show';
  $('signin-show').setAttribute('aria-pressed', String(show));
});

$('signin-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (signingIn) return;
  const email = $('signin-email').value.trim();
  const password = $('signin-password').value;
  if (!email || !password) { signinMessage('Enter your email and password.'); return; }
  setSigningIn(true);
  $('signin-status').replaceChildren(el('p', { class: 'status-progress' }, el('span', { class: 'spinner', 'aria-hidden': 'true' }), 'Signing in\u2026'));
  try {
    const api = await loadSync();
    await api.start({ askLink });
    const result = await api.signIn(email, password);
    if (signinDialog.open) signinDialog.close();
    $('signin-password').value = '';
    if (result.cancelled) toast('Not signed in. Nothing changed on this device.');
    else toast(result.relinked ? 'Signed in again. Syncing\u2026' : 'Signed in. This device now stays in sync.');
    requestPersistentStorage();
  } catch (err) {
    if (!signinDialog.open) signinDialog.showModal();
    signinMessage(err.message || 'Sign-in didn\u2019t work.');
  } finally {
    setSigningIn(false);
    if ($('settings-dialog').open) renderSyncBox();
    renderLibrary();
  }
});

$('signin-forgot').addEventListener('click', async () => {
  const email = $('signin-email').value.trim();
  if (!email) { signinMessage('Enter your email first, then tap Forgot password.'); $('signin-email').focus(); return; }
  try {
    const api = await loadSync();
    await api.start({ askLink });
    await api.resetPassword(email);
    signinMessage(`If ${email} is your sync account, a reset link is on its way. It opens in your browser; come back here afterwards to sign in.`, true);
  } catch (err) {
    signinMessage(err.message || 'The reset email couldn\u2019t be sent.');
  }
});

/** First sign-in on a device that has its own library: how to combine it with the synced one. */
function askLink(plan) {
  return new Promise((resolve) => {
    const d = $('link-dialog');
    if (signinDialog.open) signinDialog.close();
    const entries = (n) => plural(n, 'entry', 'entries');
    $('link-summary').textContent =
      `This device has ${entries(plan.local.entries)} and ${plural(plan.local.marks, 'marked video')}. ` +
      `Your synced library has ${entries(plan.cloud.entries)} and ${plural(plan.cloud.marks, 'marked video')}.`;
    const preferred = plan.preferCloud ? 'cloud' : 'merge';
    d.querySelectorAll('input[name=link-mode]').forEach((r) => { r.checked = r.value === preferred; });
    $('link-list').replaceChildren(...(plan.localOnly.length
      ? plan.localOnly.map((x) => el('label', { class: 'save-option' },
        el('input', { type: 'checkbox', checked: true, 'data-doc': x.docId }),
        el('span', { class: `badge badge-${x.type}` }, TYPE_LABEL[x.type]),
        el('span', { class: 'save-name' }, x.title || TYPE_LABEL[x.type])))
      : [el('p', { class: 'panel-note' }, 'No new entries: the synced library already has everything on this device.')]));
    $('link-extra').textContent = plan.videosAdded ? `It also adds ${plural(plan.videosAdded, 'video')} to playlists you have on both.` : '';
    $('link-marks-row').hidden = !plan.marksToAdd;
    $('link-marks').checked = true;
    $('link-marks-label').textContent = `Also add this device\u2019s marks (${plan.marksToAdd})`;
    $('link-removed').textContent = plan.removedByCloud.length
      ? `${plural(plan.removedByCloud.length, 'entry', 'entries')} you deleted on another device will be removed here.`
      : '';
    const showMerge = () => {
      $('link-merge').hidden = d.querySelector('input[name=link-mode]:checked').value !== 'merge';
      // Unticked items can't stay here unsynced (the daily check would upload them), so say so.
      const dropped = $('link-list').querySelectorAll('input[type=checkbox]:not(:checked)').length;
      $('link-untick-note').textContent = dropped
        ? `${plural(dropped, 'unticked entry is', 'unticked entries are')} removed from this device.`
        : '';
      $('link-untick-note').hidden = !dropped;
      $('link-marks-note').hidden = !plan.marksToAdd || $('link-marks').checked;
    };
    showMerge();
    let done = false;
    const finish = (choice) => {
      if (done) return;
      done = true;
      d.removeEventListener('change', showMerge);
      d.removeEventListener('close', onClose);
      $('link-continue').onclick = null;
      $('link-cancel').onclick = null;
      if (d.open) d.close();
      resolve(choice);
    };
    const onClose = () => finish({ mode: 'cancel' });
    d.addEventListener('change', showMerge);
    d.addEventListener('close', onClose);
    $('link-cancel').onclick = () => finish({ mode: 'cancel' });
    $('link-continue').onclick = () => {
      if (d.querySelector('input[name=link-mode]:checked').value === 'cloud') { finish({ mode: 'cloud' }); return; }
      const keep = new Set([...$('link-list').querySelectorAll('input[type=checkbox]:checked')].map((b) => b.dataset.doc));
      finish({ mode: 'merge', keep, marks: $('link-marks').checked });
    };
    d.showModal();
  });
}
$('link-export').addEventListener('click', () => exportBackup());

$('sync-now').addEventListener('click', async () => {
  const btn = $('sync-now');
  btn.disabled = true;
  btn.textContent = 'Syncing\u2026';
  try {
    const api = await loadSync();
    await api.start({ askLink });
    await api.syncNow();
  } catch {}
  btn.disabled = false;
  btn.textContent = 'Sync now';
  renderSyncBox();
});

$('sync-signout').addEventListener('click', () => {
  const n = waitingChanges();
  $('signout-waiting').hidden = !n;
  $('signout-waiting').textContent = n
    ? `${plural(n, 'change')} ${n === 1 ? 'hasn\u2019t' : 'haven\u2019t'} reached your other devices yet. Signing out tries to send ${n === 1 ? 'it' : 'them'} first.`
    : '';
  $('signout-dialog').querySelector('input[value=keep]').checked = true;
  $('signout-dialog').showModal();
});

$('signout-confirm').addEventListener('click', async () => {
  const keep = $('signout-dialog').querySelector('input[name=signout-keep]:checked').value === 'keep';
  const btn = $('signout-confirm');
  btn.disabled = true;
  try {
    const api = await loadSync();
    await api.signOut({ keep });
  } catch {
    // The sync code didn't load: sign out on this device only, and forget the Firebase sign-in.
    store.updateSync((s) => (keep && s ? { ...s, linked: false } : null));
    if (!keep) store.clearLocal();
    try {
      const c = await import('./firebase-config.js');
      await forgetFirebaseSession((c.useEmulator() ? c.EMULATOR_CONFIG : c.FIREBASE_CONFIG).apiKey);
    } catch {}
  }
  btn.disabled = false;
  $('signout-dialog').close();
  toast(keep ? 'Signed out. Your library stays on this device.' : 'Signed out, and removed the library from this device.');
  renderSyncBox();
  renderLibrary();
});

// ---------------------------------------------------------------------------
// Install as an app

let installPrompt = null;
const ua = navigator.userAgent;
const isIOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isAndroid = /Android/.test(ua);
const isMacSafari = /Macintosh/.test(ua) && /Safari/.test(ua) && !/Chrome|Chromium|Edg|Firefox/.test(ua) && !isIOS;
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

function updateInstallItem() { $('install-item').hidden = isStandalone(); }

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  updateInstallItem();
});
window.addEventListener('appinstalled', () => {
  installPrompt = null;
  updateInstallItem();
  toast('Installed. Open My Tube from your home screen or app list.');
});

async function install() {
  closeMenu();
  if (installPrompt) {
    const prompt = installPrompt;
    installPrompt = null;
    prompt.prompt();
    await prompt.userChoice.catch(() => {});
    return;
  }
  const step = (...parts) => el('li', {}, ...parts);
  let steps;
  if (isIOS) {
    steps = [
      el('ol', { class: 'steps' },
        step('Open this page in ', el('strong', {}, 'Safari'), '.'),
        step('Tap the ', el('strong', {}, 'Share'), ' button (the square with an arrow).'),
        step('Choose ', el('strong', {}, 'Add to Home Screen'), ', then ', el('strong', {}, 'Add'), '.'),
      ),
      el('p', { class: 'callout' },
        el('strong', {}, 'Your library doesn\u2019t carry over by itself. '),
        'The home-screen app keeps its own storage, separate from Safari. Open the app and sign in to sync (\u22ef \u2192 Settings), or export a backup here first (\u22ef \u2192 Export backup) and import it in the app.'),
    ];
  } else if (isAndroid) {
    steps = [el('ol', { class: 'steps' },
      step('Open the browser menu (', el('strong', {}, '\u22ee'), ').'),
      step('Tap ', el('strong', {}, 'Install app'), ' or ', el('strong', {}, 'Add to Home screen'), '.'),
    )];
  } else if (isMacSafari) {
    steps = [el('ol', { class: 'steps' }, step('In the menu bar choose ', el('strong', {}, 'File \u2192 Add to Dock'), '.'))];
  } else {
    steps = [
      el('ol', { class: 'steps' },
        step('In Chrome or Edge, click the ', el('strong', {}, 'install icon'), ' at the right end of the address bar,'),
        step('or open the browser menu and choose ', el('strong', {}, 'Install My Tube\u2026'), ' (Chrome: Cast, save and share \u2192 Install page as app).'),
      ),
      el('p', { class: 'hint' }, 'Firefox on desktop can\u2019t install web apps; use Chrome or Edge, or just bookmark the page.'),
    ];
  }
  $('install-steps').replaceChildren(...steps);
  $('install-dialog').showModal();
}

// ---------------------------------------------------------------------------
// ⋯ menu

const menu = $('menu');
const menuBtn = $('menu-btn');

function openMenu() {
  menu.hidden = false;
  menuBtn.setAttribute('aria-expanded', 'true');
  menu.querySelector('button:not([hidden])').focus();
}
function closeMenu() {
  if (menu.hidden) return;
  menu.hidden = true;
  menuBtn.setAttribute('aria-expanded', 'false');
}

menuBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  if (menu.hidden) openMenu(); else closeMenu();
});
document.addEventListener('click', (e) => { if (!menu.contains(e.target)) closeMenu(); });
menu.addEventListener('click', (e) => {
  const action = e.target.closest('[data-action]')?.dataset.action;
  if (action === 'new-playlist') openSave(null);
  else if (action === 'export') exportBackup();
  else if (action === 'import') { closeMenu(); $('import-file').click(); }
  else if (action === 'install') install();
  else if (action === 'settings') openSettings();
});
menu.addEventListener('keydown', (e) => {
  const items = [...menu.querySelectorAll('button:not([hidden])')];
  const i = items.indexOf(document.activeElement);
  if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length].focus(); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
  else if (e.key === 'Escape') { closeMenu(); menuBtn.focus(); }
});

$('add-btn').addEventListener('click', () => openAdd());
$('save-btn').addEventListener('click', () => openSave(state.currentId));
$('mark-btn').addEventListener('click', () => openVideo(state.currentId));

// ---------------------------------------------------------------------------
// Watch page

function buildQueue() {
  return store.entries.flatMap((e) => e.videos.map((id) => ({ id, uid: e.uid })));
}

/** What Up next and Autoplay follow: the filtered list you started from, or the whole library. */
function currentQueue() {
  return state.list ? state.listItems : buildQueue();
}

function queueIndex(queue, id, uid) {
  const exact = queue.findIndex((q) => q.id === id && q.uid === uid);
  return exact >= 0 ? exact : queue.findIndex((q) => q.id === id);
}

function route() {
  const m = location.hash.match(/^#\/watch\/([A-Za-z0-9_-]{11})(?:\/([a-z0-9]{4,16})(?:\/(pending|completed|priority))?)?/);
  if (m) showWatch(m[1], m[2] || null, m[3] || null);
  else showLibrary();
}

function showLibrary() {
  const wasWatching = state.watching;
  state.watching = false;
  document.body.classList.remove('watching');
  $('player-view').hidden = true;
  $('library-view').hidden = false;
  document.title = 'My Tube';
  if (wasWatching) window.scrollTo(0, state.libraryScroll);
  syncPlayer();
}

function showWatch(id, uid, list = null) {
  const entering = !state.watching;
  if (entering) {
    state.libraryScroll = window.scrollY;
    state.fromLibrary = state.loadedLibrary;
  }
  state.watching = true;
  document.body.classList.add('watching');

  // A filtered list is fixed when you start watching it, so marking the current
  // video (say, Completed while watching Pending) doesn't reshuffle Up next.
  if (list && (entering || state.list !== list || !state.listItems.some((q) => q.id === id))) {
    state.listItems = filterVideos(libraryVideos(), list);
    if (!state.listItems.some((q) => q.id === id)) state.listItems.unshift({ id, uid });
  }
  state.list = list;
  if (!list) state.listItems = [];

  const queue = currentQueue();
  const idx = queueIndex(queue, id, uid);
  state.currentId = id;
  state.currentUid = idx >= 0 ? queue[idx].uid : uid;
  const entry = state.currentUid ? store.get(state.currentUid) : null;
  const meta = store.title(id) || (entry && entry.type === 'video' ? { title: entry.title, channel: entry.channel } : null);

  $('library-view').hidden = true;
  $('player-view').hidden = false;
  $('player-error').hidden = true;
  $('watch-title').textContent = meta ? meta.title : 'Loading\u2026';
  document.title = meta ? `${meta.title} \u00b7 My Tube` : 'My Tube';
  if (!meta) queueTitle(id);

  const from = list ? LIST_LABEL[list]
    : entry && (entry.type === 'playlist' || entry.type === 'custom') ? `${TYPE_LABEL[entry.type]}: ${entry.title}` : '';
  $('watch-meta').replaceChildren(
    ...[meta && meta.channel, from].filter(Boolean).flatMap((t) => [t, ' \u00b7 ']),
    el('a', { href: watchUrl(id), target: '_blank', rel: 'noopener' }, 'Open on YouTube'),
  );

  setHandoff($('yt-btn'), handoffUrl(0));
  renderMarkButton();

  window.scrollTo(0, 0);
  renderUpNext(queue, idx);
  renderAdTip();
  syncPlayer();
}

function renderMarkButton() {
  const m = store.mark(state.currentId);
  const parts = [STATUS_LABEL[m.status], m.priority && `${PRIORITY_LABEL[m.priority]} priority`].filter(Boolean);
  const btn = $('mark-btn');
  btn.replaceChildren(icon(m.status === 'completed' ? 'check' : 'flag'), parts.length ? parts.join(' \u00b7 ') : 'Mark');
  btn.title = 'Status and priority';
  btn.classList.toggle('is-marked', parts.length > 0);
}

function renderUpNext(queue = currentQueue(), idx = queueIndex(queue, state.currentId, state.currentUid)) {
  upNextObserver.disconnect();
  upNextObserver = makeObserver();
  const next = idx >= 0 ? queue.slice(idx + 1, idx + 1 + UP_NEXT_COUNT) : [];
  $('up-next-list').replaceChildren(
    ...(next.length
      ? next.map((q) => el('li', {}, videoRow(q.id, q.uid, {
        cls: 'row mini',
        list: state.list,
        observer: upNextObserver,
        onclick: (e) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
          e.preventDefault();
          goTo(q.id, q.uid);
        },
      })))
      : [el('li', { class: 'panel-note' }, state.list ? 'That\u2019s the end of this list.' : 'That\u2019s the end of your library.')]),
  );
}

function renderAdTip() {
  const box = $('ad-tip');
  if (store.setting('adTipDismissed')) { box.replaceChildren(); return; }
  box.replaceChildren(
    el('div', { class: 'callout tip' },
      el('div', {},
        el('strong', {}, 'Seeing ads? '),
        'Ad-free playback comes from your YouTube Premium account: be signed in to YouTube in this browser and don\u2019t block youtube.com cookies (ad blockers and private windows can). ',
        isIOS
          ? 'On iPhone and iPad, Apple\u2019s browser engine usually blocks this, so ads may still show; turning off Settings \u2192 Safari \u2192 Prevent Cross-Site Tracking can help in Safari.'
          : 'In Safari and Firefox, cross-site tracking protection can block it too.',
      ),
      el('button', {
        type: 'button', class: 'btn btn-icon btn-ghost', 'aria-label': 'Dismiss tip',
        onclick: () => { store.setSetting('adTipDismissed', true); box.replaceChildren(); },
      }, '\u00d7'),
    ),
  );
}

// Moves between videos without stacking history, so Back returns to the library.
function goTo(id, uid) {
  history.replaceState(null, '', watchHash(id, uid, state.list));
  route();
}

function backToLibrary() {
  if (state.fromLibrary) history.back();
  else location.hash = '#/';
}

async function syncPlayer() {
  if (!state.player && !state.watching) return;
  let YT;
  try {
    YT = await loadYT();
  } catch (e) {
    const box = $('player-error');
    box.textContent = e.message;
    box.hidden = false;
    return;
  }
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
  const queue = currentQueue();
  const next = queue[queueIndex(queue, state.currentId, state.currentUid) + 1];
  if (next) goTo(next.id, next.uid);
}

function onError(e) {
  const reasons = {
    2: 'The video ID looks invalid.',
    5: 'The browser could not play this video.',
    100: 'This video was removed or made private.',
    101: 'The owner does not allow this video to be played on other websites.',
    150: 'The owner does not allow this video to be played on other websites.',
    153: 'YouTube blocked the embed because no referrer was sent.',
  };
  const box = $('player-error');
  box.replaceChildren(
    `${reasons[e.data] || `The player reported error ${e.data}.`} `,
    handoffLink(el('a', { rel: 'noopener' }, 'Watch it on YouTube instead')),
  );
  box.hidden = false;
}

// ---------------------------------------------------------------------------
// Hand-off to YouTube: Premium's background play only works in the YouTube app

/** The youtube.com link for what is playing now, from `t` seconds. */
function handoffUrl(t) {
  const id = state.currentId;
  const entry = state.currentUid ? store.get(state.currentUid) : null;
  if (state.list) {
    const i = state.listItems.findIndex((q) => q.id === id);
    return youtubeLink({ id, t, ids: i >= 0 ? state.listItems.slice(i, i + 50).map((q) => q.id) : [id] });
  }
  if (entry && entry.type === 'custom') {
    const i = entry.videos.indexOf(id);
    return youtubeLink({ id, t, ids: i >= 0 ? entry.videos.slice(i, i + 50) : [id] });
  }
  return youtubeLink({ id, t, list: entry ? uploadsList(entry) : '' });
}

/** Points a link at the YouTube app where we can: youtube:// on iOS, an intent on Android. */
function setHandoff(a, url) {
  const path = url.replace(/^https:\/\//, '');
  if (isIOS) a.href = `youtube://${path}`;
  else if (isAndroid) {
    a.href = `intent://${path}#Intent;scheme=https;package=com.google.android.youtube;S.browser_fallback_url=${encodeURIComponent(url)};end`;
  } else a.href = url;
  if (isIOS || isAndroid) a.removeAttribute('target'); else a.target = '_blank';
}

/** On tap: pause here, then follow a link that resumes at the same moment in YouTube. */
function handoffLink(a) {
  a.addEventListener('click', () => {
    let t = 0;
    const p = state.player;
    try {
      if (p && p.getCurrentTime && state.playerVideo === state.currentId) t = p.getCurrentTime() || 0;
      if (p && p.pauseVideo) p.pauseVideo();
    } catch {}
    setHandoff(a, handoffUrl(t));
  });
  if (state.currentId) setHandoff(a, handoffUrl(0));
  return a;
}

// ---------------------------------------------------------------------------
// Wiring

const autoplay = $('autoplay');
autoplay.checked = store.setting('autoplay') !== false;
autoplay.addEventListener('change', () => store.setSetting('autoplay', autoplay.checked));

$('back').addEventListener('click', backToLibrary);
handoffLink($('yt-btn'));
$('brand').addEventListener('click', (e) => {
  e.preventDefault();
  if (state.watching) backToLibrary();
  else window.scrollTo({ top: 0, behavior: 'smooth' });
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !state.watching || document.querySelector('dialog[open]')) return;
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) return;
  backToLibrary();
});

window.addEventListener('hashchange', () => {
  state.loadedLibrary = true; // any in-app navigation means the library is in history
  route();
});

// While you're typing a playlist's name or category, a change synced from another
// device waits until you leave the field, so the box isn't rebuilt under your fingers.
let libraryRenderWaiting = false;
const typingInLibrary = () => Boolean(document.activeElement && document.activeElement.matches('#library input'));

store.subscribe((info = {}) => {
  if (typingInLibrary()) libraryRenderWaiting = true;
  else renderLibrary();
  if (state.watching) { renderUpNext(); renderMarkButton(); }
  if (videoDialog.open) renderVideoDialog();
  if (info.remote && saveDialog.open) renderSaveDialog();
});
$('library').addEventListener('focusout', () => {
  if (!libraryRenderWaiting) return;
  setTimeout(() => {
    if (!libraryRenderWaiting || typingInLibrary()) return;
    libraryRenderWaiting = false;
    renderLibrary();
  }, 0);
});

if (!/^#\/watch\//.test(location.hash)) state.loadedLibrary = true;
updateInstallItem();
renderLibrary();
route();

// Sync starts after the first render, and only on a device that has signed in.
if (store.syncLinked()) setTimeout(startSync, 0);

// Another tab loaded a newer version of the app.
const versionParts = (v) => String(v).split(/[.-]/).slice(0, 3).map((x) => parseInt(x, 10) || 0);
const newerBuild = (a, b) => {
  const x = versionParts(a);
  const y = versionParts(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};
let updatedElsewhere = false;
const showUpdatedElsewhere = () => {
  // Not over an Undo that's on offer: wait until it's gone.
  if (document.querySelector('#toast:not([hidden]) .toast-action')) { setTimeout(showUpdatedElsewhere, 1000); return; }
  toast('My Tube was updated in another tab.', { action: { label: 'Reload', run: () => location.reload() }, timeout: 20000 });
};
window.addEventListener('storage', (e) => {
  if (e.key === BUILD_KEY && e.newValue && newerBuild(e.newValue, BUILD) && !updatedElsewhere) {
    updatedElsewhere = true;
    showUpdatedElsewhere();
  }
});

// The service worker keeps each version's files together. When a new version takes over,
// reload into it, unless something is playing or a dialog is open: then offer a button.
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  let controlled = Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => {});
  let reloading = false;
  const reloadIntoUpdate = () => {
    // Not while an Undo is on offer, or while you're typing a name: wait until that's over.
    if (document.querySelector('#toast:not([hidden]) .toast-action') || typingInLibrary()) {
      setTimeout(reloadIntoUpdate, 1000);
      return;
    }
    let playing = false;
    try { playing = Boolean(state.player && state.player.getPlayerState && state.player.getPlayerState() === 1); } catch {}
    if (playing || document.querySelector('dialog[open]')) {
      toast('My Tube was updated.', { action: { label: 'Reload', run: () => location.reload() }, timeout: 20000 });
      return;
    }
    reloading = true;
    location.reload();
  };
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!controlled) { controlled = true; return; } // the first install taking over, not an update
    if (reloading) return;
    reloadIntoUpdate();
  });
}
