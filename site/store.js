// The library lives in this browser's localStorage. Nothing is sent anywhere.

import { VIDEO_ID, CHANNEL_ID } from './youtube.js';

const LIB_KEY = 'mytube.library';
const TITLES_KEY = 'mytube.titles';
const API_KEY_KEY = 'mytube.apiKey';
// Per-video marks live under their own key, so an older copy of the app in another
// tab (which rewrites the library without knowing about marks) can't drop them.
const MARKS_KEY = 'mytube.marks';
const SCHEMA = 2; // 2 added your own playlists ("custom" entries)
const MAX_TITLES = 5000;
const MAX_CUSTOM_VIDEOS = 1000;
const TYPES = new Set(['video', 'playlist', 'channel', 'custom']);
export const STATUSES = ['pending', 'completed'];
export const PRIORITIES = ['high', 'medium', 'low'];
const MAX_MARKS = 20000;

const blank = () => ({
  v: SCHEMA,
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

export function validRef(type, ref) {
  if (typeof ref !== 'string') return false;
  if (type === 'video') return VIDEO_ID.test(ref);
  if (type === 'channel') return CHANNEL_ID.test(ref);
  if (type === 'playlist') return /^[A-Za-z0-9_-]{10,64}$/.test(ref);
  if (type === 'custom') return /^[a-z0-9]{4,16}$/.test(ref);
  return false;
}

const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const newUid = () => Math.random().toString(36).slice(2, 10);

/** Cleans one entry from storage or a backup file. Returns null if unusable. */
function cleanEntry(e) {
  if (!e || typeof e !== 'object' || !TYPES.has(e.type) || !validRef(e.type, e.ref)) return null;
  let videos = Array.isArray(e.videos) ? e.videos.filter((id) => VIDEO_ID.test(id)) : [];
  videos = e.type === 'custom' ? [...new Set(videos)].slice(0, MAX_CUSTOM_VIDEOS) : videos.slice(0, 500);
  return {
    uid: typeof e.uid === 'string' && /^[a-z0-9]{4,16}$/.test(e.uid) ? e.uid : newUid(),
    type: e.type,
    ref: e.ref,
    category: str(e.category, 80).trim(),
    title: str(e.title, 300) || (e.type === 'custom' ? 'Untitled playlist' : ''),
    channel: str(e.channel, 200),
    videos: e.type === 'video' ? [e.ref] : videos,
    fetchedAt: Number.isFinite(e.fetchedAt) ? e.fetchedAt : 0,
    addedAt: Number.isFinite(e.addedAt) ? e.addedAt : Date.now(),
    ...(typeof e.error === 'string' && e.error ? { error: e.error.slice(0, 300) } : {}),
  };
}

function normalize(data) {
  const base = blank();
  if (!data || typeof data !== 'object') return base;
  return {
    ...base,
    lastBackupAt: typeof data.lastBackupAt === 'string' ? data.lastBackupAt : null,
    settings: { ...base.settings, ...(data.settings && typeof data.settings === 'object' ? data.settings : {}) },
    entries: (Array.isArray(data.entries) ? data.entries : []).map(cleanEntry).filter(Boolean),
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
    mark.t = Number.isFinite(m.t) ? m.t : 0;
    out[id] = mark;
  }
  return out;
}

let lib = normalize(read(LIB_KEY, null));
let titles = read(TITLES_KEY, {}) || {};
let marks = cleanMarks(read(MARKS_KEY, {}));
const listeners = new Set();

function emit() { listeners.forEach((fn) => fn()); }
function save() { write(LIB_KEY, lib); emit(); }

// Keep several open tabs/windows in step.
window.addEventListener('storage', (e) => {
  if (e.key === LIB_KEY || e.key === null) { lib = normalize(read(LIB_KEY, null)); emit(); }
  if (e.key === TITLES_KEY || e.key === null) titles = read(TITLES_KEY, {}) || {};
  if (e.key === MARKS_KEY || e.key === null) { marks = cleanMarks(read(MARKS_KEY, {})); emit(); }
});

export const store = {
  subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },

  get entries() { return lib.entries; },
  get(uid) { return lib.entries.find((e) => e.uid === uid); },
  has(type, ref) { return lib.entries.some((e) => e.type === type && e.ref === ref); },
  categories() { return [...new Set(lib.entries.map((e) => e.category).filter(Boolean))]; },

  /** Adds resolved items ({type, ref, title, channel, videos, category}) in order. */
  add(items) {
    const now = Date.now();
    for (const item of items) {
      const entry = cleanEntry({ ...item, uid: newUid(), fetchedAt: now, addedAt: now });
      if (entry && !this.has(entry.type, entry.ref)) lib.entries.push(entry);
    }
    save();
  },

  update(uid, patch) {
    const entry = this.get(uid);
    if (!entry) return;
    Object.assign(entry, patch);
    if (!patch.error) delete entry.error;
    save();
  },

  remove(uid) {
    const index = lib.entries.findIndex((e) => e.uid === uid);
    if (index < 0) return null;
    const [entry] = lib.entries.splice(index, 1);
    save();
    return { entry, index };
  },

  restore(removed) {
    if (!removed || this.has(removed.entry.type, removed.entry.ref)) return;
    lib.entries.splice(Math.min(removed.index, lib.entries.length), 0, removed.entry);
    save();
  },

  // -------------------------------------------------------------------------
  // Your own playlists (entries of type "custom": a name and an ordered list of video IDs)

  playlists() { return lib.entries.filter((e) => e.type === 'custom'); },

  createPlaylist(name, category = '') {
    const uid = newUid();
    const entry = cleanEntry({ type: 'custom', ref: uid, uid, title: name.trim(), category, videos: [], fetchedAt: Date.now(), addedAt: Date.now() });
    lib.entries.push(entry);
    save();
    return entry;
  },

  /** Appends videos that aren't in the playlist yet. Returns how many were added. */
  addToPlaylist(uid, ids) {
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
    if (added) save();
    return added;
  },

  /** Returns the position it was at (for undo), or -1. */
  removeFromPlaylist(uid, id) {
    const pl = this.get(uid);
    const index = pl && pl.type === 'custom' ? pl.videos.indexOf(id) : -1;
    if (index < 0) return -1;
    pl.videos.splice(index, 1);
    save();
    return index;
  },

  insertIntoPlaylist(uid, id, index) {
    const pl = this.get(uid);
    if (!pl || pl.type !== 'custom' || pl.videos.includes(id)) return;
    pl.videos.splice(Math.min(Math.max(index, 0), pl.videos.length), 0, id);
    save();
  },

  /** Moves a video up (-1) or down (+1). */
  moveInPlaylist(uid, id, delta) {
    const pl = this.get(uid);
    if (!pl || pl.type !== 'custom') return;
    const from = pl.videos.indexOf(id);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= pl.videos.length) return;
    pl.videos.splice(from, 1);
    pl.videos.splice(to, 0, id);
    save();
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
    const next = { ...(marks[id] || {}) };
    if ('status' in patch) { if (STATUSES.includes(patch.status)) next.s = patch.status; else delete next.s; }
    if ('priority' in patch) { if (PRIORITIES.includes(patch.priority)) next.p = patch.priority; else delete next.p; }
    const before = marks;
    marks = { ...marks };
    if (next.s || next.p) marks[id] = { ...next, t: Date.now() };
    else delete marks[id];
    try { write(MARKS_KEY, marks); } catch (err) { marks = before; throw err; }
    emit();
  },

  marksSnapshot() { return JSON.parse(JSON.stringify(marks)); },

  setting(key) { return lib.settings[key]; },
  setSetting(key, value) { lib.settings[key] = value; write(LIB_KEY, lib); },

  get lastBackupAt() { return lib.lastBackupAt; },
  markBackedUp() { lib.lastBackupAt = new Date().toISOString(); save(); },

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
   */
  importBackup(parsed, mode) {
    const incoming = parsed.entries.map((e) => ({ ...e, videos: [...e.videos], uid: newUid() }));
    const incomingMarks = parsed.marks || {};
    let marked = 0;
    if (mode === 'replace') {
      marks = { ...incomingMarks };
      marked = Object.keys(marks).length;
    } else {
      marks = { ...marks };
      for (const [id, m] of Object.entries(incomingMarks)) if (!marks[id]) { marks[id] = { ...m }; marked++; }
    }
    write(MARKS_KEY, marks);
    if (mode === 'replace') lib.entries = [];
    let added = 0;
    for (const e of incoming) {
      const existing = lib.entries.find((x) => x.type === e.type && x.ref === e.ref);
      if (!existing) { lib.entries.push(e); added++; continue; }
      if (e.type === 'custom') {
        for (const id of e.videos) if (!existing.videos.includes(id)) existing.videos.push(id);
      }
    }
    save();
    return { added, skipped: incoming.length - added, marked };
  },
};

/** Asks the browser not to evict our storage. Call after a user action (Firefox may prompt). */
export async function requestPersistentStorage() {
  try {
    if (navigator.storage && navigator.storage.persist && !(await navigator.storage.persisted())) {
      return await navigator.storage.persist();
    }
  } catch {}
  return false;
}
