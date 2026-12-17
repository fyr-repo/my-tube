// The library lives in this browser's localStorage. Nothing is sent anywhere.

import { VIDEO_ID, CHANNEL_ID } from './youtube.js';

const LIB_KEY = 'mytube.library';
const TITLES_KEY = 'mytube.titles';
const API_KEY_KEY = 'mytube.apiKey';
const SCHEMA = 1;
const MAX_TITLES = 5000;
const TYPES = new Set(['video', 'playlist', 'channel']);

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
  return false;
}

const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const newUid = () => Math.random().toString(36).slice(2, 10);

/** Cleans one entry from storage or a backup file. Returns null if unusable. */
function cleanEntry(e) {
  if (!e || typeof e !== 'object' || !TYPES.has(e.type) || !validRef(e.type, e.ref)) return null;
  const videos = Array.isArray(e.videos) ? e.videos.filter((id) => VIDEO_ID.test(id)).slice(0, 500) : [];
  return {
    uid: typeof e.uid === 'string' && /^[a-z0-9]{4,16}$/.test(e.uid) ? e.uid : newUid(),
    type: e.type,
    ref: e.ref,
    category: str(e.category, 80).trim(),
    title: str(e.title, 300),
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

let lib = normalize(read(LIB_KEY, null));
let titles = read(TITLES_KEY, {}) || {};
const listeners = new Set();

function emit() { listeners.forEach((fn) => fn()); }
function save() { write(LIB_KEY, lib); emit(); }

// Keep several open tabs/windows in step.
window.addEventListener('storage', (e) => {
  if (e.key === LIB_KEY || e.key === null) { lib = normalize(read(LIB_KEY, null)); emit(); }
  if (e.key === TITLES_KEY || e.key === null) titles = read(TITLES_KEY, {}) || {};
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
      version: SCHEMA,
      exportedAt: new Date().toISOString(),
      entries: lib.entries.map(({ type, ref, category, title, channel, videos, fetchedAt, addedAt }) =>
        ({ type, ref, category, title, channel, videos, fetchedAt, addedAt })),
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
    return { exportedAt: typeof data.exportedAt === 'string' ? data.exportedAt : null, entries, skipped: data.entries.length - entries.length };
  },

  /** mode: 'merge' adds entries you don't have; 'replace' swaps the whole library. */
  importBackup(parsed, mode) {
    const incoming = parsed.entries.map((e) => ({ ...e, uid: newUid() }));
    if (mode === 'replace') lib.entries = [];
    let added = 0;
    for (const e of incoming) {
      if (this.has(e.type, e.ref)) continue;
      lib.entries.push(e);
      added++;
    }
    save();
    return { added, skipped: incoming.length - added };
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
