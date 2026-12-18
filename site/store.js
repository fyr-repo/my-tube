// The library lives in this browser's localStorage, and the app only ever reads it
// from here. When sync is on (sync.js), each change is also written to a small
// journal under mytube.sync so it can be uploaded later, even after a restart offline.
// A device that has never signed in to sync writes no journal and sends nothing anywhere.

import { VIDEO_ID, CHANNEL_ID } from './youtube.js';

export const BUILD = '3.0.0';
const LIB_KEY = 'mytube.library';
const TITLES_KEY = 'mytube.titles';
const API_KEY_KEY = 'mytube.apiKey';
// Per-video marks live under their own key, so an older copy of the app in another
// tab (which rewrites the library without knowing about marks) can't drop them.
const MARKS_KEY = 'mytube.marks';
export const SYNC_KEY = 'mytube.sync';
const REV_KEY = 'mytube.rev'; // changes on every save, so a tab can tell its copy is stale
export const BUILD_KEY = 'mytube.build';
// What this version last saved (each entry's t, order and a hash of its content, and each
// mark's t), kept only on a device signed in to sync. A version from before sync (2.x) drops
// t and order and journals nothing; comparing with this tells which of its edits to upload.
const KNOWN_KEY = 'mytube.known';
export const HOLD_MS = 10000; // deletions wait this long before uploading, so Undo can cancel them
const SCHEMA = 2; // 2 added your own playlists ("custom" entries)
const MAX_TITLES = 5000;
const MAX_CUSTOM_VIDEOS = 1000;
const MAX_LIST_VIDEOS = 500;
const MAX_TOMBS = 5000;
const TYPES = new Set(['video', 'playlist', 'channel', 'custom']);
export const STATUSES = ['pending', 'completed'];
export const PRIORITIES = ['high', 'medium', 'low'];
const MAX_MARKS = 20000;
// Written into the library and marks by this version. 2.x keeps only the fields it knows when
// it saves, so a stored value without the tag was written by a 2.x tab.
const GEN = 3;
const MARKS_TAG = '~gen'; // not a video ID, so 2.x drops it and cleanMarks skips it

const blank = () => ({
  v: SCHEMA,
  gen: GEN,
  entries: [],
  settings: { autoplay: true, adTipDismissed: false },
  lastBackupAt: null,
});

function read(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function write(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    throw new Error('This browser\u2019s storage is full or blocked, so the change could not be saved.');
  }
}

const writeMarks = (m) => write(MARKS_KEY, { ...m, [MARKS_TAG]: GEN });
const isObj = (x) => Boolean(x && typeof x === 'object' && !Array.isArray(x));
const oldLib = (raw) => isObj(raw) && !(raw.gen >= GEN);
const oldMarks = (raw) => isObj(raw) && !(raw[MARKS_TAG] >= GEN);

export function validRef(type, ref) {
  if (typeof ref !== 'string') return false;
  if (type === 'video') return VIDEO_ID.test(ref);
  if (type === 'channel') return CHANNEL_ID.test(ref);
  if (type === 'playlist') return /^[A-Za-z0-9_-]{10,64}$/.test(ref);
  if (type === 'custom') return /^[a-z0-9]{4,16}$/.test(ref);
  return false;
}

const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const newRef = () => Math.random().toString(36).slice(2, 10).padEnd(8, '0');

/** The Firestore document ID for an entry: its type and ref, the same on every device. */
export const docIdOf = (e) => `${e.type}_${e.ref}`;

// A 53-bit string hash (cyrb53), so an entry's uid is the same on every device.
function cyrb53(text) {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/** An entry's local id: your own playlists use their ref; everything else a hash of type and ref. */
export const uidFor = (type, ref) => (type === 'custom' ? ref : cyrb53(`${type}:${ref}`).toString(36).padStart(11, '0'));

/** Cleans one entry from storage, a backup file or the cloud. Returns null if unusable. */
function cleanEntry(e) {
  if (!e || typeof e !== 'object' || !TYPES.has(e.type) || !validRef(e.type, e.ref)) return null;
  let videos = Array.isArray(e.videos) ? e.videos.filter((id) => VIDEO_ID.test(id)) : [];
  videos = e.type === 'custom' ? [...new Set(videos)].slice(0, MAX_CUSTOM_VIDEOS) : videos.slice(0, MAX_LIST_VIDEOS);
  const addedAt = Number.isFinite(e.addedAt) ? e.addedAt : Date.now();
  return {
    uid: uidFor(e.type, e.ref),
    type: e.type,
    ref: e.ref,
    category: str(e.category, 80).trim(),
    title: str(e.title, 300) || (e.type === 'custom' ? 'Untitled playlist' : ''),
    channel: str(e.channel, 200),
    videos: e.type === 'video' ? [e.ref] : videos,
    fetchedAt: Number.isFinite(e.fetchedAt) ? e.fetchedAt : 0,
    addedAt,
    t: Number.isFinite(e.t) ? Math.round(e.t) : addedAt, // when the synced parts last changed
    order: Number.isFinite(e.order) ? e.order : null, // place in the library; filled in when missing
    ...(typeof e.error === 'string' && e.error ? { error: e.error.slice(0, 300) } : {}),
  };
}

function sortEntries(list) {
  list.sort((a, b) => a.order - b.order || (docIdOf(a) < docIdOf(b) ? -1 : docIdOf(a) > docIdOf(b) ? 1 : 0));
  return list;
}

function normalize(data) {
  const base = blank();
  if (!data || typeof data !== 'object') return base;
  const seen = new Set();
  const entries = [];
  for (const raw of Array.isArray(data.entries) ? data.entries : []) {
    const e = cleanEntry(raw);
    if (!e || seen.has(docIdOf(e))) continue;
    seen.add(docIdOf(e));
    entries.push(e);
  }
  entries.forEach((e, i) => { if (e.order === null) e.order = i; }); // libraries saved before 3.0 keep their order
  return {
    ...base,
    lastBackupAt: typeof data.lastBackupAt === 'string' ? data.lastBackupAt : null,
    settings: { ...base.settings, ...(data.settings && typeof data.settings === 'object' ? data.settings : {}) },
    entries: sortEntries(entries),
  };
}

/** Marks: { videoId: { s: status, p: priority, t: when last changed } }. */
function cleanMarks(data) {
  const out = {};
  if (!data || typeof data !== 'object' || Array.isArray(data)) return out;
  for (const [id, m] of Object.entries(data).slice(0, MAX_MARKS)) {
    if (!VIDEO_ID.test(id) || !m || typeof m !== 'object') continue;
    const mark = {};
    if (STATUSES.includes(m.s)) mark.s = m.s;
    if (PRIORITIES.includes(m.p)) mark.p = m.p;
    if (!mark.s && !mark.p) continue;
    mark.t = Number.isFinite(m.t) ? Math.round(m.t) : 0;
    out[id] = mark;
  }
  return out;
}

/** The synced parts of an entry, to tell real edits from fetch-time and error updates. */
const syncedOf = (e) => ({ category: e.category, title: e.title, channel: e.channel, videos: [...e.videos], order: e.order });
const sameList = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const sameSynced = (a, b) => a.category === b.category && a.title === b.title && a.channel === b.channel &&
  a.order === b.order && sameList(a.videos, b.videos);

let lib = normalize(read(LIB_KEY, null));
let titles = read(TITLES_KEY, {}) || {};
let marks = cleanMarks(read(MARKS_KEY, {}));
let rev = (() => { try { return localStorage.getItem(REV_KEY); } catch { return null; } })();
try { localStorage.setItem(BUILD_KEY, BUILD); } catch {}
const listeners = new Set();
const journalListeners = new Set();
let journalFailed = false;

function emit(info = {}) { listeners.forEach((fn) => fn(info)); }

function bumpRev() {
  rev = Math.random().toString(36).slice(2, 12);
  try { localStorage.setItem(REV_KEY, rev); } catch {}
  rememberKnown();
}

const hasAccount = () => { const x = read(SYNC_KEY, null); return Boolean(x && typeof x.account === 'string' && x.account); };
const contentHash = (e) => cyrb53([e.title, e.category, e.channel, e.videos.join(',')].join('\u0001')).toString(36);
/** A YouTube list's synced parts other than its videos (which re-reading it changes), or null. */
const listSig = (e) => (e.type === 'playlist' || e.type === 'channel'
  ? cyrb53([e.title, e.category, e.channel, e.order].join('\u0001')).toString(36) : null);

function rememberKnown() {
  try {
    if (!hasAccount()) { localStorage.removeItem(KNOWN_KEY); return; }
    const e = {};
    for (const x of lib.entries) e[docIdOf(x)] = [x.t, x.order, contentHash(x)];
    const m = {};
    for (const [id, x] of Object.entries(marks)) m[id] = x.t;
    localStorage.setItem(KNOWN_KEY, JSON.stringify({ e, m }));
  } catch {}
}

function readKnown() {
  const k = read(KNOWN_KEY, null);
  return k && typeof k === 'object' && k.e && typeof k.e === 'object' && k.m && typeof k.m === 'object' ? k : null;
}

function save() { write(LIB_KEY, lib); bumpRev(); emit(); }

/** Before changing anything, re-read the library if another tab saved since we last looked. */
function fresh() {
  let stored = null;
  try { stored = localStorage.getItem(REV_KEY); } catch {}
  if (stored === rev) return;
  rev = stored;
  lib = normalize(read(LIB_KEY, null));
  marks = cleanMarks(read(MARKS_KEY, {}));
}

const nextOrder = () => Math.max(Date.now(), ...lib.entries.map((e) => e.order + 1));

// ---------------------------------------------------------------------------
// The sync journal (mytube.sync). It exists only on a device that has signed in to sync.

function readSync() {
  const s = read(SYNC_KEY, null);
  if (!s || typeof s !== 'object' || typeof s.account !== 'string' || !s.account) return null;
  const pair = (x) => ({ e: { ...(x && x.e) }, m: { ...(x && x.m) } });
  return {
    ...s,
    dirty: pair(s.dirty),
    tomb: pair(s.tomb),
    base: { ...s.base },
    wm: { ...s.wm },
    rejected: { ...s.rejected },
  };
}

function writeSync(s) {
  if (s) localStorage.setItem(SYNC_KEY, JSON.stringify(s));
  else localStorage.removeItem(SYNC_KEY);
}

/** A change's time: now (corrected by the server-clock offset), and always after the version it replaces. */
function stamp(s, kind, key, prevT) {
  const offset = s && Number.isFinite(s.offset) ? s.offset : 0;
  const tomb = s ? s.tomb[kind][key] : undefined;
  return Math.max(
    Math.round(Date.now() + offset),
    (Number.isFinite(prevT) ? prevT : 0) + 1,
    (Number.isFinite(tomb) ? tomb : 0) + 1,
  );
}

function trimTombs(s) {
  for (const kind of ['e', 'm']) {
    const keys = Object.keys(s.tomb[kind]);
    if (keys.length <= MAX_TOMBS) continue;
    keys.sort((a, b) => s.tomb[kind][a] - s.tomb[kind][b]);
    for (const k of keys.slice(0, keys.length - MAX_TOMBS)) delete s.tomb[kind][k];
  }
}

/** Records changes to upload: [{kind: 'e'|'m', key, t, del?, hold?}]. A no-op when not signed in to sync. */
function journal(changes) {
  if (!changes.length) return;
  const s = readSync();
  if (!s) return;
  const at = Date.now();
  for (const c of changes) {
    const prev = s.dirty[c.kind][c.key];
    const hold = c.hold || (prev && prev.hold && at - prev.at < HOLD_MS);
    s.dirty[c.kind][c.key] = { t: c.t, at, ...(c.del ? { del: true } : {}), ...(hold ? { hold: true } : {}) };
    if (c.del) s.tomb[c.kind][c.key] = c.t;
    else delete s.tomb[c.kind][c.key];
  }
  trimTombs(s);
  try { writeSync(s); } catch { journalFailed = true; } // the next sync does a full check instead
  journalListeners.forEach((fn) => fn());
}

/** Restamps a changed entry and records it. hold: wait before uploading (for Undo). */
function touch(entry, hold = false) {
  entry.t = stamp(readSync(), 'e', docIdOf(entry), entry.t);
  save();
  journal([{ kind: 'e', key: docIdOf(entry), t: entry.t, ...(hold ? { hold: true } : {}) }]);
}

// Undo. A deletion or Replace import waits HOLD_MS before uploading, so an Undo within that
// time puts each key back exactly as it was: its old t, and its old journal record (or none).
// Nothing is uploaded, and changes from other devices that arrived meanwhile are kept.
const recordOf = (s, kind, key) => ({ dirty: s.dirty[kind][key] ? { ...s.dirty[kind][key] } : null, tomb: s.tomb[kind][key] });

function putBack(s, items, wm) {
  for (const [kind, key, before] of items) {
    if (before && before.dirty) s.dirty[kind][key] = before.dirty;
    else delete s.dirty[kind][key];
    if (before && Number.isFinite(before.tomb)) s.tomb[kind][key] = before.tomb;
    else delete s.tomb[kind][key];
  }
  // A pull while the change waited skipped these keys but moved past them: look again from there.
  if (wm) s.wm = { ...s.wm, e: Math.min(s.wm.e || 0, wm.e || 0), m: Math.min(s.wm.m || 0, wm.m || 0) };
  try { writeSync(s); } catch { journalFailed = true; }
  journalListeners.forEach((fn) => fn());
}

// Edits made by a version from before sync (2.x), in another tab or while no tab of this
// version was open. It drops t and order and journals nothing, so compare its library with
// what this version last saved (`known`): unchanged entries get their t and order back, and
// changed, added and deleted ones are stamped and recorded. (A 2.x tab re-reads the library
// whenever another tab saves, so an entry missing from its copy was deleted there.)
function adoptOldBuildEdits(known) {
  const s = readSync();
  const before = new Map(Object.entries(known.e));
  let order = Math.max(Date.now(), ...[...before.values()].map((k) => k[1] + 1));
  const changes = [];
  const seen = new Set();
  for (const e of lib.entries) {
    const id = docIdOf(e);
    seen.add(id);
    const old = before.get(id);
    e.order = old ? old[1] : order++;
    e.t = old ? old[0] : e.t;
    if (old && old[2] === contentHash(e)) continue;
    e.t = stamp(s, 'e', id, e.t);
    changes.push({ kind: 'e', key: id, t: e.t });
  }
  for (const [id, old] of before) {
    if (!seen.has(id)) changes.push({ kind: 'e', key: id, t: stamp(s, 'e', id, old[0]), del: true });
  }
  sortEntries(lib.entries);
  try { write(LIB_KEY, lib); bumpRev(); } catch {}
  journal(changes);
  return true;
}

/** The same for marks (2.x stamps a mark with its own clock and doesn't journal a cleared one). */
function adoptOldBuildMarks(knownMarks) {
  const s = readSync();
  if (!s) return false;
  const changes = [];
  for (const [id, m] of Object.entries(marks)) {
    if (knownMarks[id] === m.t) continue;
    m.t = stamp(s, 'm', id, Math.max(m.t, knownMarks[id] || 0));
    changes.push({ kind: 'm', key: id, t: m.t });
  }
  for (const [id, t] of Object.entries(knownMarks)) {
    if (!marks[id]) changes.push({ kind: 'm', key: id, t: stamp(s, 'm', id, t), del: true });
  }
  try { writeMarks(marks); bumpRev(); } catch {} // tagged now, so it isn't adopted twice
  journal(changes);
  return true;
}

/** Compares what's stored with what this version last saved (mytube.known) and adopts 2.x edits. */
function adoptStored() {
  if (!hasAccount()) return false;
  const known = readKnown();
  if (!known) return false;
  const rawLib = read(LIB_KEY, null);
  const rawMarks = read(MARKS_KEY, null);
  if (!oldLib(rawLib) && !oldMarks(rawMarks)) return false; // another tab has adopted them already
  lib = normalize(rawLib);
  marks = cleanMarks(rawMarks || {});
  try { rev = localStorage.getItem(REV_KEY); } catch {}
  if (oldLib(rawLib)) adoptOldBuildEdits(known);
  if (oldMarks(rawMarks)) adoptOldBuildMarks(known.m);
  return true;
}

let adoptTimer = 0;
function scheduleAdoption() {
  if (!hasAccount()) return; // nothing to record them for: the re-read library is all this tab needs
  clearTimeout(adoptTimer);
  // In a later task, once the 2.x tab's writes have all arrived, and one tab at a time.
  adoptTimer = setTimeout(() => {
    const run = () => { if (adoptStored()) emit({ remote: true }); };
    if (navigator.locks) navigator.locks.request('mytube-adopt', run).catch(() => {});
    else run();
  }, 50);
}

// Keep several open tabs/windows in step.
window.addEventListener('storage', (e) => {
  let older = false;
  if (e.key === LIB_KEY || e.key === null) {
    const raw = read(LIB_KEY, null);
    lib = normalize(raw);
    older = older || (e.key !== null && oldLib(raw));
    emit({ remote: true });
  }
  if (e.key === TITLES_KEY || e.key === null) titles = read(TITLES_KEY, {}) || {};
  if (e.key === MARKS_KEY || e.key === null) {
    const raw = read(MARKS_KEY, {});
    marks = cleanMarks(raw);
    older = older || (e.key !== null && oldMarks(raw));
    emit({ remote: true });
  }
  if (e.key === REV_KEY || e.key === null) { try { rev = localStorage.getItem(REV_KEY); } catch {} }
  if (older) scheduleAdoption();
});

// At startup: did a 2.x copy of the app change things while no tab of this version was open?
adoptStored();

export const store = {
  /** fn(info): info.remote is true for changes from sync or another tab. */
  subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },

  get entries() { return lib.entries; },
  get(uid) { return lib.entries.find((e) => e.uid === uid); },
  has(type, ref) { return lib.entries.some((e) => e.type === type && e.ref === ref); },
  entryByDoc(docId) { return lib.entries.find((e) => docIdOf(e) === docId) || null; },
  categories() { return [...new Set(lib.entries.map((e) => e.category).filter(Boolean))]; },

  /** Adds resolved items ({type, ref, title, channel, videos, category}) in order. */
  add(items) {
    fresh();
    const s = readSync();
    const now = Date.now();
    let order = nextOrder();
    const changes = [];
    for (const item of items) {
      const entry = cleanEntry({ ...item, fetchedAt: now, addedAt: now, order });
      if (!entry || this.has(entry.type, entry.ref)) continue;
      entry.t = stamp(s, 'e', docIdOf(entry), 0);
      order++;
      lib.entries.push(entry);
      changes.push({ kind: 'e', key: docIdOf(entry), t: entry.t });
    }
    save();
    journal(changes);
  },

  update(uid, patch) {
    fresh();
    const entry = this.get(uid);
    if (!entry) return;
    const before = syncedOf(entry);
    Object.assign(entry, patch);
    if (!patch.error) delete entry.error;
    // Only real edits sync; a refresh that found the same list, or failed, stays on this device.
    if (sameSynced(before, syncedOf(entry))) { save(); return; }
    touch(entry);
  },

  /** Returns what restore() needs to undo it, or null. */
  remove(uid) {
    fresh();
    const index = lib.entries.findIndex((e) => e.uid === uid);
    if (index < 0) return null;
    const [entry] = lib.entries.splice(index, 1);
    const id = docIdOf(entry);
    const s = readSync();
    const before = s ? { ...recordOf(s, 'e', id), wm: { ...s.wm } } : null;
    const t = stamp(s, 'e', id, entry.t);
    save();
    journal([{ kind: 'e', key: id, t, del: true, hold: true }]);
    return { entry, index, t, before };
  },

  restore(removed) {
    fresh();
    if (!removed || this.has(removed.entry.type, removed.entry.ref)) return;
    const entry = { ...removed.entry, videos: [...removed.entry.videos] };
    const id = docIdOf(entry);
    const s = readSync();
    const rec = s && s.dirty.e[id];
    lib.entries.push(entry);
    sortEntries(lib.entries); // back in its old place
    if (!s || (removed.before && rec && rec.del && rec.t === removed.t)) {
      save(); // the deletion never left this device: nothing to send
      if (s) putBack(s, [['e', id, removed.before]], removed.before.wm);
      return;
    }
    touch(entry); // it was already uploaded: bringing it back is a new change
  },

  // -------------------------------------------------------------------------
  // Your own playlists (entries of type "custom": a name and an ordered list of video IDs)

  playlists() { return lib.entries.filter((e) => e.type === 'custom'); },

  createPlaylist(name, category = '') {
    fresh();
    let ref = newRef();
    while (this.has('custom', ref)) ref = newRef();
    const now = Date.now();
    const entry = cleanEntry({ type: 'custom', ref, title: name.trim(), category, videos: [], fetchedAt: now, addedAt: now, order: nextOrder() });
    lib.entries.push(entry);
    touch(entry);
    return entry;
  },

  /** Appends videos that aren't in the playlist yet. Returns how many were added. */
  addToPlaylist(uid, ids) {
    fresh();
    const pl = this.get(uid);
    if (!pl || pl.type !== 'custom') return 0;
    const have = new Set(pl.videos);
    let added = 0;
    for (const id of ids) {
      if (!VIDEO_ID.test(id) || have.has(id) || pl.videos.length >= MAX_CUSTOM_VIDEOS) continue;
      pl.videos.push(id);
      have.add(id);
      added++;
    }
    if (added) touch(pl);
    return added;
  },

  /** Returns the position it was at (for undo), or -1. */
  removeFromPlaylist(uid, id) {
    fresh();
    const pl = this.get(uid);
    const index = pl && pl.type === 'custom' ? pl.videos.indexOf(id) : -1;
    if (index < 0) return -1;
    pl.videos.splice(index, 1);
    touch(pl, true);
    return index;
  },

  /** Puts a video back (Undo). False if the playlist is full by now. */
  insertIntoPlaylist(uid, id, index) {
    fresh();
    const pl = this.get(uid);
    if (!pl || pl.type !== 'custom' || pl.videos.includes(id)) return true;
    if (pl.videos.length >= MAX_CUSTOM_VIDEOS) return false;
    pl.videos.splice(Math.min(Math.max(index, 0), pl.videos.length), 0, id);
    touch(pl);
    return true;
  },

  /** Moves a video up (-1) or down (+1). */
  moveInPlaylist(uid, id, delta) {
    fresh();
    const pl = this.get(uid);
    if (!pl || pl.type !== 'custom') return;
    const from = pl.videos.indexOf(id);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= pl.videos.length) return;
    pl.videos.splice(from, 1);
    pl.videos.splice(to, 0, id);
    touch(pl);
  },

  // -------------------------------------------------------------------------
  // Marks on single videos: a status (pending / completed) and a priority (high / medium / low).
  // They belong to the video, so they show wherever that video appears.

  /** { status, priority }, each '' when unset. */
  mark(id) {
    const m = marks[id];
    return { status: (m && m.s) || '', priority: (m && m.p) || '' };
  },

  /** patch: { status } and/or { priority }; '' or null clears it. */
  setMark(id, patch) {
    if (!VIDEO_ID.test(id)) return;
    fresh();
    const cur = marks[id];
    const next = { ...(cur && cur.s ? { s: cur.s } : {}), ...(cur && cur.p ? { p: cur.p } : {}) };
    if ('status' in patch) { if (STATUSES.includes(patch.status)) next.s = patch.status; else delete next.s; }
    if ('priority' in patch) { if (PRIORITIES.includes(patch.priority)) next.p = patch.priority; else delete next.p; }
    if ((cur ? cur.s : undefined) === next.s && (cur ? cur.p : undefined) === next.p) return;
    const t = stamp(readSync(), 'm', id, cur ? cur.t : 0);
    const before = marks;
    const live = Boolean(next.s || next.p);
    marks = { ...marks };
    if (live) marks[id] = { ...next, t };
    else delete marks[id];
    try { writeMarks(marks); } catch (err) { marks = before; throw err; }
    bumpRev();
    emit();
    journal([{ kind: 'm', key: id, t, ...(live ? {} : { del: true }) }]);
  },

  marksSnapshot() { return JSON.parse(JSON.stringify(marks)); },
  /** {s, p, t} for a marked video ('' when unset), or null. */
  rawMark(id) {
    const m = marks[id];
    return m ? { s: m.s || '', p: m.p || '', t: m.t } : null;
  },
  allMarks() {
    const out = {};
    for (const id of Object.keys(marks)) out[id] = this.rawMark(id);
    return out;
  },

  setting(key) { return lib.settings[key]; },
  setSetting(key, value) { fresh(); lib.settings[key] = value; write(LIB_KEY, lib); bumpRev(); },

  get lastBackupAt() { return lib.lastBackupAt; },
  markBackedUp() { fresh(); lib.lastBackupAt = new Date().toISOString(); save(); },

  get apiKey() { try { return localStorage.getItem(API_KEY_KEY) || ''; } catch { return ''; } },
  set apiKey(value) {
    try {
      if (value) localStorage.setItem(API_KEY_KEY, value);
      else localStorage.removeItem(API_KEY_KEY);
    } catch {}
  },

  /** Cached {title, channel} for a video, or undefined. */
  title(id) {
    const t = titles[id];
    return t ? { title: t[0], channel: t[1] } : undefined;
  },
  setTitles(map) {
    for (const [id, meta] of Object.entries(map)) {
      delete titles[id]; // re-insert so the newest are kept when trimming
      titles[id] = [meta.title || '', meta.channel || ''];
    }
    const keys = Object.keys(titles);
    for (let i = 0; i < keys.length - MAX_TITLES; i++) delete titles[keys[i]];
    try { localStorage.setItem(TITLES_KEY, JSON.stringify(titles)); } catch { /* cache only */ }
  },

  // -------------------------------------------------------------------------
  // Backups

  backupData() {
    return {
      app: 'my-tube',
      // Backups without your own playlists stay readable by older versions of the app.
      version: lib.entries.some((e) => e.type === 'custom') ? SCHEMA : 1,
      exportedAt: new Date().toISOString(),
      entries: lib.entries.map(({ type, ref, category, title, channel, videos, fetchedAt, addedAt }) =>
        ({ type, ref, category, title, channel, videos, fetchedAt, addedAt })),
      // Older versions of the app ignore this field, so it needs no new version number.
      ...(Object.keys(marks).length ? { marks: this.marksSnapshot() } : {}),
    };
  },

  /** Parses and checks a backup file's text. Throws Error with a readable message. */
  parseBackup(text) {
    let data;
    try { data = JSON.parse(text); } catch { throw new Error('That file isn\u2019t a My Tube backup (not valid JSON).'); }
    if (!data || data.app !== 'my-tube' || !Array.isArray(data.entries)) {
      throw new Error('That file isn\u2019t a My Tube backup.');
    }
    if (data.version > SCHEMA) throw new Error('That backup comes from a newer version of My Tube. Reload the app and try again.');
    const entries = data.entries.map(cleanEntry).filter(Boolean);
    if (!entries.length) throw new Error('That backup has no entries in it.');
    return {
      exportedAt: typeof data.exportedAt === 'string' ? data.exportedAt : null,
      entries,
      skipped: data.entries.length - entries.length,
      marks: cleanMarks(data.marks),
    };
  },

  /**
   * mode: 'merge' adds entries you don't have (and, for your own playlists that
   * are already here, the videos they're missing) and marks for videos you haven't
   * marked; 'replace' swaps the whole library, marks included.
   * An import counts as a new change, so with sync on it wins on every device.
   */
  importBackup(parsed, mode) {
    fresh();
    const s = readSync();
    const replace = mode === 'replace';
    const hold = replace; // Replace can be undone, so it waits before uploading
    const changes = [];
    // For undoImport(): each key Replace changes, what it was, and the t Replace gave it.
    const undo = replace ? { e: [], m: [], wm: s ? { ...s.wm } : null } : null;
    const remember = (kind, key, prev, t, gone = false, now = null) => {
      if (undo) undo[kind].push({ key, prev, t, gone, before: s ? recordOf(s, kind, key) : null, sig: now ? listSig(now) : null });
    };
    const snapshot = JSON.stringify(lib.entries); // to put back if the import can't be saved

    const incomingMarks = parsed.marks || {};
    const nextMarks = replace ? {} : { ...marks };
    let marked = 0;
    for (const [id, m] of Object.entries(incomingMarks)) {
      if (!replace && marks[id]) continue;
      const t = stamp(s, 'm', id, marks[id] ? marks[id].t : 0);
      nextMarks[id] = { ...(m.s ? { s: m.s } : {}), ...(m.p ? { p: m.p } : {}), t };
      changes.push({ kind: 'm', key: id, t, hold });
      remember('m', id, marks[id] ? { ...marks[id] } : null, t);
      marked++;
    }
    if (replace) {
      for (const [id, cur] of Object.entries(marks)) {
        if (nextMarks[id]) continue;
        const t = stamp(s, 'm', id, cur.t);
        changes.push({ kind: 'm', key: id, t, del: true, hold });
        remember('m', id, { ...cur }, t, true);
      }
    }

    const incoming = parsed.entries.map((e) => ({ ...e, videos: [...e.videos] }));
    const before = new Map(lib.entries.map((e) => [docIdOf(e), e]));
    if (replace) {
      const keep = new Set(incoming.map(docIdOf));
      for (const [id, e] of before) {
        if (keep.has(id)) continue;
        const t = stamp(s, 'e', id, e.t);
        changes.push({ kind: 'e', key: id, t, del: true, hold });
        remember('e', id, { ...e, videos: [...e.videos] }, t, true);
      }
      lib.entries = [];
    }
    let order = nextOrder();
    let added = 0;
    for (const raw of incoming) {
      const id = docIdOf(raw);
      const existing = lib.entries.find((x) => docIdOf(x) === id);
      if (!existing) {
        const entry = cleanEntry({ ...raw, order: Number.isFinite(raw.order) ? raw.order : order++ });
        if (!entry) continue;
        const prev = before.get(id);
        entry.t = stamp(s, 'e', id, Math.max(entry.t, prev ? prev.t : 0));
        lib.entries.push(entry);
        changes.push({ kind: 'e', key: id, t: entry.t, hold });
        remember('e', id, prev ? { ...prev, videos: [...prev.videos] } : null, entry.t, false, entry);
        added++;
        continue;
      }
      if (existing.type === 'custom') {
        let grew = false;
        for (const v of raw.videos) {
          if (!existing.videos.includes(v) && existing.videos.length < MAX_CUSTOM_VIDEOS) { existing.videos.push(v); grew = true; }
        }
        if (grew) {
          existing.t = stamp(s, 'e', id, existing.t);
          changes.push({ kind: 'e', key: id, t: existing.t, hold });
          const u = undo && undo.e.find((x) => x.key === id); // the same playlist twice in one backup
          if (u) u.t = existing.t;
        }
      }
    }
    sortEntries(lib.entries);
    // All or nothing: if storage is full, neither the library nor the marks change.
    try {
      write(LIB_KEY, lib);
    } catch (err) {
      lib.entries = JSON.parse(snapshot);
      throw err;
    }
    try {
      writeMarks(nextMarks);
    } catch (err) {
      lib.entries = JSON.parse(snapshot);
      try { write(LIB_KEY, lib); } catch {}
      throw err;
    }
    marks = nextMarks;
    bumpRev();
    emit();
    journal(changes);
    return { added, skipped: incoming.length - added, marked, undo };
  },

  /**
   * Undoes a Replace import (importBackup's `undo`). Keys changed since, here or by a pull,
   * are left alone. While the import's changes are still waiting to upload, each key goes back
   * exactly as it was and nothing is sent; if they were sent already, the old copy is a new change.
   */
  undoImport(undo) {
    if (!undo) return;
    fresh();
    const s = readSync();
    const changes = [];
    const restored = [];
    // A YouTube list re-read while the Undo was on screen still counts as untouched: only its
    // videos changed, and its journal record is still the import's, held back.
    const refreshed = (u, cur) => Boolean(u.sig && cur && listSig(cur) === u.sig);
    const unsent = (kind, u, cur) => {
      if (!s) return true;
      const r = s.dirty[kind][u.key];
      return Boolean(r && (r.t === u.t || (r.hold && r.t > u.t && refreshed(u, cur))));
    };
    for (const u of undo.e) {
      const i = lib.entries.findIndex((x) => docIdOf(x) === u.key);
      const cur = i >= 0 ? lib.entries[i] : null;
      if (u.gone ? cur : !(cur && (cur.t === u.t || refreshed(u, cur)))) continue;
      if (cur) lib.entries.splice(i, 1);
      if (unsent('e', u, cur)) {
        if (u.prev) lib.entries.push({ ...u.prev, videos: [...u.prev.videos] });
        if (s) restored.push(['e', u.key, u.before]);
      } else if (u.prev) {
        const back = { ...u.prev, videos: [...u.prev.videos], t: stamp(s, 'e', u.key, Math.max(u.prev.t, cur ? cur.t : u.t)) };
        lib.entries.push(back);
        changes.push({ kind: 'e', key: u.key, t: back.t });
      } else {
        changes.push({ kind: 'e', key: u.key, t: stamp(s, 'e', u.key, cur ? cur.t : u.t), del: true });
      }
    }
    const nextMarks = { ...marks };
    for (const u of undo.m) {
      const cur = marks[u.key];
      if (u.gone ? cur : !(cur && cur.t === u.t)) continue;
      delete nextMarks[u.key];
      if (unsent('m', u)) {
        if (u.prev) nextMarks[u.key] = { ...u.prev };
        if (s) restored.push(['m', u.key, u.before]);
      } else if (u.prev) {
        const t = stamp(s, 'm', u.key, Math.max(u.prev.t, u.t));
        nextMarks[u.key] = { ...u.prev, t };
        changes.push({ kind: 'm', key: u.key, t });
      } else {
        changes.push({ kind: 'm', key: u.key, t: stamp(s, 'm', u.key, u.t), del: true });
      }
    }
    sortEntries(lib.entries);
    marks = nextMarks;
    writeMarks(marks);
    save();
    if (s && restored.length) putBack(s, restored, undo.wm);
    journal(changes);
  },

  // -------------------------------------------------------------------------
  // For sync.js

  /** Applies changes from the cloud: no journal, one write, and a re-render only if something changed. */
  applyRemote({ upserts = [], deletes = [], marks: markChanges = {} } = {}) {
    fresh();
    let libChanged = false;
    for (const r of upserts) {
      const id = docIdOf(r);
      const i = lib.entries.findIndex((e) => docIdOf(e) === id);
      const cur = i >= 0 ? lib.entries[i] : null;
      const isList = r.type === 'playlist' || r.type === 'channel';
      const videosChanged = !cur || !sameList(cur.videos, r.videos || []);
      const next = cleanEntry({
        ...r,
        // A list that came from the cloud counts as freshly read, so it isn't re-read straight away.
        fetchedAt: cur ? (isList && videosChanged ? Math.max(cur.fetchedAt, r.t) : cur.fetchedAt) : (isList ? r.t : 0),
        error: cur && !videosChanged ? cur.error : undefined,
      });
      if (!next) continue;
      if (cur && sameSynced(syncedOf(cur), syncedOf(next)) && cur.t === next.t && cur.addedAt === next.addedAt &&
        cur.fetchedAt === next.fetchedAt) continue;
      if (cur) lib.entries[i] = next;
      else lib.entries.push(next);
      libChanged = true;
    }
    for (const id of deletes) {
      const i = lib.entries.findIndex((e) => docIdOf(e) === id);
      if (i >= 0) { lib.entries.splice(i, 1); libChanged = true; }
    }
    if (libChanged) sortEntries(lib.entries);

    let marksChanged = false;
    const nextMarks = { ...marks };
    for (const [id, m] of Object.entries(markChanges)) {
      if (!VIDEO_ID.test(id) || !m) continue;
      const cur = marks[id];
      const s = STATUSES.includes(m.s) ? m.s : '';
      const p = PRIORITIES.includes(m.p) ? m.p : '';
      if (s || p) {
        const mark = { ...(s ? { s } : {}), ...(p ? { p } : {}), t: m.t };
        if (!cur || cur.s !== mark.s || cur.p !== mark.p || cur.t !== mark.t) { nextMarks[id] = mark; marksChanged = true; }
      } else if (cur) {
        delete nextMarks[id];
        marksChanged = true;
      }
    }
    if (marksChanged) { writeMarks(nextMarks); marks = nextMarks; }
    if (libChanged) write(LIB_KEY, lib);
    if (!libChanged && !marksChanged) return false;
    bumpRev();
    emit({ remote: true });
    return true;
  },

  /** Signing out with "also remove it from this device". The synced copy isn't touched. */
  clearLocal() {
    lib.entries = [];
    marks = {};
    write(LIB_KEY, lib);
    writeMarks(marks);
    bumpRev();
    emit({ remote: true });
  },

  syncState() { return readSync(); },
  /** fn(state or null) returns the new state (null removes it). */
  updateSync(fn) {
    const prev = readSync();
    const next = fn(prev);
    writeSync(next);
    if (Boolean(prev) !== Boolean(next)) rememberKnown(); // signed in for the first time, or removed
    return next;
  },
  syncLinked() { const s = readSync(); return Boolean(s && s.linked); },
  onJournal(fn) { journalListeners.add(fn); return () => journalListeners.delete(fn); },
  takeJournalFailed() { const f = journalFailed; journalFailed = false; return f; },
};

/**
 * Removes this app's Firebase sign-in from the browser, for when the Firebase code can't be
 * loaded to sign out properly. Only this project's key: other sites on the same origin may use Firebase.
 */
export async function forgetFirebaseSession(apiKey) {
  if (!apiKey) return;
  const key = `firebase:authUser:${apiKey}:[DEFAULT]`;
  try { localStorage.removeItem(key); } catch {}
  try {
    await new Promise((resolve) => {
      const req = indexedDB.open('firebaseLocalStorageDb');
      req.onupgradeneeded = () => { req.transaction.abort(); resolve(); }; // it didn't exist: nothing to remove
      req.onerror = () => resolve();
      req.onsuccess = () => {
        const db = req.result;
        try {
          const tx = db.transaction('firebaseLocalStorage', 'readwrite');
          tx.objectStore('firebaseLocalStorage').delete(key);
          tx.oncomplete = tx.onerror = tx.onabort = () => { db.close(); resolve(); };
        } catch { db.close(); resolve(); }
      };
    });
  } catch {}
}

/** Asks the browser not to evict our storage. Call after a user action (Firefox may prompt). */
export async function requestPersistentStorage() {
  try {
    if (navigator.storage && navigator.storage.persist && !(await navigator.storage.persisted())) {
      return await navigator.storage.persist();
    }
  } catch {}
  return false;
}
