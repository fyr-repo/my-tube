// How two copies of the library are combined when syncing between devices.
// Pure functions with no DOM or network: sync.js uses them in the browser and
// tests/merge.test.mjs runs them in Node.
//
// Every entry and mark carries `t`, the time (ms) of its last change. In general the
// later change wins. Your own playlists are merged instead: additions and removals
// from both sides are kept, compared with `base`, the last copy both sides agreed on.

export const MAX_CUSTOM = 1000;
export const MAX_LIST = 500;
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const TYPES = new Set(['video', 'playlist', 'channel', 'custom']);

export const docIdOf = (e) => `${e.type}_${e.ref}`;

/** 'custom_k3j9x2ab' -> ['custom', 'k3j9x2ab'] (refs may contain '_', types don't). */
export function splitDocId(docId) {
  const i = docId.indexOf('_');
  return [docId.slice(0, i), docId.slice(i + 1)];
}

/** The parts of an entry that sync, in a fixed shape (tombstones are just type, ref, deleted). */
export function content(e) {
  if (e.deleted) return { type: e.type, ref: e.ref, deleted: true };
  return {
    type: e.type,
    ref: e.ref,
    category: e.category || '',
    title: e.title || '',
    channel: e.channel || '',
    videos: e.videos || [],
    order: Number.isFinite(e.order) ? e.order : 0,
    deleted: false,
  };
}

/** FNV-1a over the JSON text: a deterministic tie-break when two changes have the same t. */
export function hash(value) {
  const s = JSON.stringify(value);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

const sameList = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

export function sameContent(a, b) {
  const x = content(a);
  const y = content(b);
  if (x.deleted || y.deleted) return x.deleted === y.deleted && x.type === y.type && x.ref === y.ref;
  return x.type === y.type && x.ref === y.ref && x.category === y.category && x.title === y.title &&
    x.channel === y.channel && x.order === y.order && sameList(x.videos, y.videos);
}

/** True when `a` should beat `b`: the later t, or on a tie the higher content hash. */
function wins(a, b) {
  if (a.t !== b.t) return a.t > b.t;
  return hash(content(a)) > hash(content(b));
}

/** What 3-way merges of your own playlists compare against. */
export function baseOf(e) {
  return { title: e.title || '', category: e.category || '', videos: [...(e.videos || [])], t: e.t };
}

// ---------------------------------------------------------------------------
// Firestore documents

/** The document stored at users/{uid}/entries/{type}_{ref}. `stamp` is serverTimestamp(). */
export function toDoc(e, stamp) {
  if (e.deleted) return { type: e.type, ref: e.ref, deleted: true, t: e.t, videos: [], updatedAt: stamp };
  return {
    type: e.type,
    ref: e.ref,
    category: e.category || '',
    title: e.title || '',
    channel: e.channel || '',
    videos: [...(e.videos || [])],
    order: Number.isFinite(e.order) ? e.order : 0,
    addedAt: Number.isFinite(e.addedAt) ? e.addedAt : e.t,
    t: e.t,
    deleted: false,
    updatedAt: stamp,
  };
}

const millis = (ts) => (ts && typeof ts.toMillis === 'function' ? ts.toMillis() : Number.isFinite(ts) ? ts : 0);

/** Reads a stored entry document. Returns null for anything malformed. */
export function fromDoc(docId, d) {
  if (!d || typeof d !== 'object' || !TYPES.has(d.type) || typeof d.ref !== 'string') return null;
  if (docId !== docIdOf(d) || !Number.isFinite(d.t)) return null;
  const base = { docId, type: d.type, ref: d.ref, t: d.t, updatedAt: millis(d.updatedAt) };
  if (d.deleted === true) return { ...base, deleted: true, videos: [] };
  const videos = Array.isArray(d.videos) ? d.videos.filter((id) => typeof id === 'string' && VIDEO_ID.test(id)) : [];
  return {
    ...base,
    deleted: false,
    category: typeof d.category === 'string' ? d.category : '',
    title: typeof d.title === 'string' ? d.title : '',
    channel: typeof d.channel === 'string' ? d.channel : '',
    videos: d.type === 'custom' ? [...new Set(videos)].slice(0, MAX_CUSTOM) : videos.slice(0, MAX_LIST),
    order: Number.isFinite(d.order) ? d.order : 0,
    addedAt: Number.isFinite(d.addedAt) ? d.addedAt : d.t,
  };
}

/** A mark as stored in a marks/{c} shard: {s, p, t}; s and p both '' means cleared. */
export function cleanMark(m) {
  if (!m || typeof m !== 'object' || !Number.isFinite(m.t)) return null;
  return {
    s: m.s === 'pending' || m.s === 'completed' ? m.s : '',
    p: m.p === 'high' || m.p === 'medium' || m.p === 'low' ? m.p : '',
    t: m.t,
  };
}

const markSet = (m) => Boolean(m && (m.s || m.p));
const sameMark = (a, b) => (a.s || '') === (b.s || '') && (a.p || '') === (b.p || '');
const markWins = (a, b) => (a.t !== b.t ? a.t > b.t : hash([a.s, a.p]) > hash([b.s, b.p]));

// ---------------------------------------------------------------------------
// Your own playlists: a 3-way merge of the video list

/**
 * Combines two edited copies of a playlist's videos that both started from `base`.
 * An ID removed on either side is removed; an ID added on either side is kept.
 * The order comes from the later side; the other side's additions go after their
 * nearest earlier neighbour (or first, if they have none).
 */
export function merge3(base, mine, theirs, mineLater) {
  const B = new Set(base);
  const M = new Set(mine);
  const T = new Set(theirs);
  const removed = new Set([...B].filter((id) => !M.has(id) || !T.has(id)));
  const [first, second] = mineLater ? [mine, theirs] : [theirs, mine];
  const out = [];
  const have = new Set();
  for (const id of first) if (!removed.has(id) && !have.has(id)) { out.push(id); have.add(id); }
  for (let i = 0; i < second.length; i++) {
    const id = second[i];
    if (have.has(id) || removed.has(id) || B.has(id)) continue;
    if (out.length >= MAX_CUSTOM) break; // full: drop the other side's newest additions, never a video both still have
    let pos = 0;
    for (let j = i - 1; j >= 0; j--) {
      const k = out.indexOf(second[j]);
      if (k >= 0) { pos = k + 1; break; }
    }
    out.splice(pos, 0, id);
    have.add(id);
  }
  return out.slice(0, MAX_CUSTOM);
}

/** Merges two live copies of one of your playlists, field by field, against `base` (or null). */
export function mergeCustom(base, mine, theirs) {
  const mineLater = wins(mine, theirs);
  const pick = (field) => {
    if (base) {
      const mineChanged = mine[field] !== base[field];
      const theirsChanged = theirs[field] !== base[field];
      if (mineChanged && !theirsChanged) return mine[field];
      if (theirsChanged && !mineChanged) return theirs[field];
    }
    return mineLater ? mine[field] : theirs[field];
  };
  return {
    type: mine.type,
    ref: mine.ref,
    title: pick('title'),
    category: pick('category'),
    channel: '',
    videos: merge3(base ? base.videos : [], mine.videos, theirs.videos, mineLater),
    order: mineLater ? mine.order : theirs.order,
    addedAt: Math.min(mine.addedAt ?? Infinity, theirs.addedAt ?? Infinity),
    deleted: false,
  };
}

// ---------------------------------------------------------------------------
// Uploading: decided inside a transaction, against what the server has now

/**
 * One entry with unsent changes. `local` is this device's entry (null if deleted here),
 * `rec` its journal record ({t, del}), `server` the stored document (null if none).
 * Returns:
 *   write  - what to store (an entry or a tombstone), or null to write nothing
 *   apply  - what to change on this device afterwards: {upsert}, {delete, t} or null
 *   base   - the new agreed copy of one of your playlists, null to drop it, undefined to keep it
 */
export function resolveEntry({ type, ref, server, local, base = null, rec }) {
  let mine;
  if (local) mine = { ...local, deleted: false };
  else if (rec && rec.del) mine = { type, ref, deleted: true, t: rec.t };
  else return { write: null, apply: null };

  const custom = type === 'custom';
  if (!server) {
    if (mine.deleted) return { write: null, apply: null, base: null }; // never uploaded, nothing to delete
    return { write: mine, apply: null, base: custom ? baseOf(mine) : undefined };
  }

  if (custom && !mine.deleted && !server.deleted) {
    const merged = mergeCustom(base, mine, server);
    if (sameContent(merged, server)) return { write: null, apply: { upsert: server }, base: baseOf(server) };
    if (sameContent(merged, mine) && mine.t > server.t) return { write: mine, apply: null, base: baseOf(mine) };
    const out = { ...merged, t: Math.max(mine.t, server.t) + 1 };
    return { write: out, apply: { upsert: out }, base: baseOf(out) };
  }

  if (sameContent(mine, server)) {
    // Nothing to write. Take the server's t, so this device doesn't look newer than the cloud.
    return {
      write: null,
      apply: server.deleted ? null : { upsert: server },
      base: custom ? (server.deleted ? null : baseOf(server)) : undefined,
    };
  }
  if (wins(mine, server)) {
    return { write: mine, apply: null, base: custom ? (mine.deleted ? null : baseOf(mine)) : undefined };
  }
  return {
    write: null,
    apply: server.deleted ? { delete: true, t: server.t } : { upsert: server },
    base: custom ? (server.deleted ? null : baseOf(server)) : undefined,
  };
}

/** One mark with unsent changes: mine is {s, p, t} ('' and '' for a cleared mark). */
export function resolveMark(server, mine) {
  if (!server) return { write: markSet(mine) ? mine : null, apply: null };
  if (sameMark(server, mine)) return { write: null, apply: server.t !== mine.t ? server : null };
  return markWins(mine, server) ? { write: mine, apply: null } : { write: null, apply: server };
}

// ---------------------------------------------------------------------------
// Downloading: for keys with no unsent change on this device

/**
 * remote: a stored entry or tombstone; local: this device's entry or null;
 * tombT: when this device last deleted it (or undefined).
 * Returns 'apply' (take the cloud copy), 'requeue' (this device is newer: upload it),
 * 'tomb' (just remember the deletion time) or 'none'.
 */
export function pullEntry(remote, local, tombT) {
  if (!local && !Number.isFinite(tombT)) return remote.deleted ? 'tomb' : 'apply';
  const mine = local ? { ...local, deleted: false } : { type: remote.type, ref: remote.ref, deleted: true, t: tombT };
  if (sameContent(mine, remote)) return remote.deleted && !local ? 'none' : remote.t === mine.t ? 'none' : 'apply';
  return wins(remote, mine) ? 'apply' : 'requeue';
}

/** The same for one mark: remote and local are {s, p, t} (local null when unmarked here). */
export function pullMark(remote, local, tombT) {
  if (!local && !Number.isFinite(tombT)) return markSet(remote) ? 'apply' : 'tomb';
  const mine = local || { s: '', p: '', t: tombT };
  if (sameMark(mine, remote)) return remote.t === mine.t || !local ? 'none' : 'apply';
  return markWins(remote, mine) ? 'apply' : 'requeue';
}

// ---------------------------------------------------------------------------
// First sign-in on a device that already has a library

const newest = (items) => items.reduce((max, x) => Math.max(max, Number.isFinite(x.t) ? x.t : 0), 0);

/**
 * What combining would do. local: {entries, marks: {id: {s, p, t}}};
 * cloud: {entries: Map(docId -> stored entry or tombstone), marks: {id: {s, p, t}}}.
 */
export function linkPlan(local, cloud) {
  const localOnly = [];
  const removedByCloud = [];
  let videosAdded = 0;
  let marksToAdd = 0;
  for (const e of local.entries) {
    const c = cloud.entries.get(docIdOf(e));
    if (!c || (c.deleted && c.t < e.t)) localOnly.push({ docId: docIdOf(e), type: e.type, title: e.title, videos: e.videos.length });
    else if (c.deleted) removedByCloud.push({ docId: docIdOf(e), type: e.type, title: e.title });
    else if (e.type === 'custom') {
      const have = new Set(c.videos);
      videosAdded += e.videos.filter((id) => !have.has(id)).length;
    }
  }
  for (const [id, m] of Object.entries(local.marks)) {
    const c = cloud.marks[id];
    if (!c || (!sameMark(c, m) && markWins(m, c))) marksToAdd++;
  }
  const liveCloud = [...cloud.entries.values()].filter((c) => !c.deleted);
  return {
    localEmpty: !local.entries.length && !Object.keys(local.marks).length,
    cloudEmpty: !cloud.entries.size && !Object.keys(cloud.marks).length,
    local: { entries: local.entries.length, marks: Object.keys(local.marks).length },
    cloud: { entries: liveCloud.length, marks: Object.values(cloud.marks).filter(markSet).length },
    localOnly,
    removedByCloud,
    videosAdded,
    marksToAdd,
    // This device looks older than the synced library: suggest using the synced copy.
    preferCloud: newest([...local.entries, ...Object.values(local.marks)]) <
      newest([...cloud.entries.values(), ...Object.values(cloud.marks)]),
  };
}

/**
 * The result of a choice in the first sign-in dialog.
 * choice: {mode: 'merge', keep: Set(docIds of this device's own entries to add), marks: bool}
 *      or {mode: 'cloud'} (this device takes the synced library; nothing is deleted in the cloud).
 * Returns what to change on this device (upserts, deletes, marks), what to upload
 * (dirtyE [{docId, t}], dirtyM [{id, t}]), and the starting base and tombstone times.
 */
export function linkResult(local, cloud, choice, now) {
  const upserts = [];
  const deletes = [];
  const marks = {};
  const dirtyE = [];
  const dirtyM = [];
  const base = {};
  const tomb = { e: {}, m: {} };
  const localIds = new Set(local.entries.map(docIdOf));
  let nextOrder = Math.max(-1, ...[...cloud.entries.values()].filter((c) => !c.deleted).map((c) => c.order || 0)) + 1;

  for (const e of local.entries) {
    const id = docIdOf(e);
    const c = cloud.entries.get(id);
    if (choice.mode === 'cloud') {
      if (!c || c.deleted) deletes.push(id);
      continue;
    }
    if (!c || (c.deleted && c.t < e.t)) {
      if (choice.keep && choice.keep.has(id)) {
        // Goes after everything already in the synced library.
        const t = Math.max(now, e.t + 1, c ? c.t + 1 : 0);
        upserts.push({ ...e, order: nextOrder++, t });
        dirtyE.push({ docId: id, t });
      } else {
        deletes.push(id);
      }
    } else if (c.deleted) {
      deletes.push(id);
      tomb.e[id] = c.t;
    } else if (e.type === 'custom') {
      dirtyE.push({ docId: id, t: e.t }); // merged with no base in the upload: a union
    } else if (sameContent(e, c)) {
      upserts.push(c);
    } else if (wins(e, c)) {
      dirtyE.push({ docId: id, t: e.t });
    } else {
      upserts.push(c);
    }
  }
  for (const [id, c] of cloud.entries) {
    const here = localIds.has(id);
    if (c.deleted) { if (!here || choice.mode === 'cloud') tomb.e[id] = c.t; continue; }
    if (!here || choice.mode === 'cloud') upserts.push(c);
    if (c.type === 'custom' && !(here && choice.mode === 'merge')) base[id] = baseOf(c);
  }

  const ids = new Set([...Object.keys(local.marks), ...Object.keys(cloud.marks)]);
  for (const id of ids) {
    const m = local.marks[id];
    const c = cloud.marks[id];
    if (choice.mode === 'merge' && choice.marks && m && (!c || (!sameMark(c, m) && markWins(m, c)))) {
      dirtyM.push({ id, t: m.t });
    } else if (c) {
      if (!m || !sameMark(c, m) || c.t !== m.t) marks[id] = c;
      if (!markSet(c)) tomb.m[id] = c.t;
    } else if (m) {
      marks[id] = { s: '', p: '', t: m.t }; // this device's mark, not added to the synced library
    }
  }
  return { upserts, deletes, marks, dirtyE, dirtyM, base, tomb };
}
