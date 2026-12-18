// Tests for the sync merge rules (site/merge.js) and the parts of site/store.js that sync
// relies on. Run: node --test tests/merge.test.mjs   (any Node 22+; no emulator needed)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as M from '../site/merge.js';

const ID = (c) => c.repeat(11); // a valid 11-character video ID
const [a, b, c, d, e, f] = ['a', 'b', 'c', 'd', 'e', 'f'].map(ID);
const custom = (videos, t, extra = {}) => ({ type: 'custom', ref: 'k3j9x2ab', title: 'Mix', category: '', channel: '', videos, order: 1, addedAt: 1, t, ...extra });

test('merge3: a removal on one side and an addition on the other are both kept', () => {
  assert.deepEqual(M.merge3([a, b, c], [a, c], [a, b, c, d], false), [a, c, d]);
});

test('merge3: the worked example, offline reorder vs online remove + add', () => {
  const base = [a, b, c, d];
  const iphone = [d, a, b, c]; // moved d to the top at 10:05
  const desktop = [a, c, d, e]; // removed b, added e at 10:07
  assert.deepEqual(M.merge3(base, iphone, desktop, false), [a, c, d, e]); // desktop later: its order
  assert.deepEqual(M.merge3(base, iphone, desktop, true), [d, e, a, c]); // iPhone later: its order
});

test('merge3: the same video added on both sides appears once', () => {
  assert.deepEqual(M.merge3([a], [a, b], [a, b], true), [a, b]);
});

test('merge3: no base (first sign-in) is a union', () => {
  // c comes before a on the other side, so it goes before a here too.
  assert.deepEqual(M.merge3([], [a, b], [c, a], true), [c, a, b]);
  assert.deepEqual(M.merge3([], [a, b], [a, c], false), [a, b, c]); // b goes right after its neighbour a
});

test('merge3: an addition with no earlier neighbour goes first; the list is capped at 1000', () => {
  assert.deepEqual(M.merge3([a], [a], [b, a], true), [b, a]);
  const many = Array.from({ length: 1200 }, (_, i) => `v${String(i).padStart(10, '0')}`);
  assert.equal(M.merge3([], many, [], true).length, 1000);
});

test('merge3: when the merged list is full, the other side\u2019s additions are dropped, never a video both still have', () => {
  const base = Array.from({ length: 999 }, (_, i) => `a${String(i).padStart(10, '0')}`);
  const last = base.at(-1);
  const [x, y] = ['x0000000001', 'y0000000001'];
  const mine = [...base.slice(0, -1), x, last]; // added x, then moved it up one
  const theirs = [...base.slice(0, -1), y, last]; // added y, then moved it up one
  const out = M.merge3(base, mine, theirs, true);
  assert.equal(out.length, 1000);
  assert.ok(out.includes(last), 'a video neither side removed is kept');
  assert.ok(out.includes(x) && !out.includes(y), 'the later side\u2019s addition fits; the other one doesn\u2019t');
});

test('resolveEntry: a new entry is written; a deletion that never reached the cloud is not', () => {
  const local = { type: 'video', ref: a, title: 'A', category: '', channel: '', videos: [a], order: 1, addedAt: 1, t: 10 };
  const w = M.resolveEntry({ type: 'video', ref: a, server: null, local, rec: { t: 10 } }).write;
  assert.ok(M.sameContent(w, local) && w.t === 10);
  assert.equal(M.resolveEntry({ type: 'video', ref: a, server: null, local: null, rec: { t: 10, del: true } }).write, null);
});

test('resolveEntry: last change wins for YouTube entries; same content writes nothing and adopts the server t', () => {
  const server = { type: 'playlist', ref: 'PLxxxxxxxxxx', title: 'Old', category: '', channel: '', videos: [a], order: 1, addedAt: 1, t: 20, deleted: false };
  const newer = { ...server, title: 'New', t: 30 };
  const older = { ...server, title: 'New', t: 10 };
  assert.deepEqual(M.resolveEntry({ type: 'playlist', ref: server.ref, server, local: newer, rec: { t: 30 } }).write, newer);
  const lost = M.resolveEntry({ type: 'playlist', ref: server.ref, server, local: older, rec: { t: 10 } });
  assert.equal(lost.write, null);
  assert.equal(lost.apply.upsert, server);
  const same = M.resolveEntry({ type: 'playlist', ref: server.ref, server, local: { ...server, t: 99 }, rec: { t: 99 } });
  assert.equal(same.write, null);
  assert.equal(same.apply.upsert.t, 20);
});

test('resolveEntry: deletion vs edits, by time', () => {
  const tomb = { type: 'video', ref: a, deleted: true, t: 100, videos: [] };
  const editBefore = { type: 'video', ref: a, title: 'A', category: 'x', channel: '', videos: [a], order: 1, addedAt: 1, t: 95 };
  const editAfter = { ...editBefore, t: 102 };
  assert.deepEqual(M.resolveEntry({ type: 'video', ref: a, server: tomb, local: editBefore, rec: { t: 95 } }).apply, { delete: true, t: 100 });
  assert.deepEqual(M.resolveEntry({ type: 'video', ref: a, server: tomb, local: editAfter, rec: { t: 102 } }).write, { ...editAfter, deleted: false });
  // Deleted here after the server's edit: the tombstone goes up.
  const live = { ...editBefore, deleted: false, t: 90 };
  const r = M.resolveEntry({ type: 'video', ref: a, server: live, local: null, rec: { t: 120, del: true } });
  assert.equal(r.write.deleted, true);
  assert.equal(r.write.t, 120);
});

test('resolveEntry: equal t and different content is decided the same way on both devices', () => {
  const x = { type: 'video', ref: a, title: 'X', category: '', channel: '', videos: [a], order: 1, addedAt: 1, t: 50, deleted: false };
  const y = { ...x, title: 'Y' };
  const xWins = Boolean(M.resolveEntry({ type: 'video', ref: a, server: y, local: x, rec: { t: 50 } }).write);
  const yWins = Boolean(M.resolveEntry({ type: 'video', ref: a, server: x, local: y, rec: { t: 50 } }).write);
  assert.notEqual(xWins, yWins);
});

test('resolveEntry: your own playlists merge (both additions survive) and get a newer t', () => {
  const base = M.baseOf(custom([a, b], 10));
  const server = { ...custom([a, b, c], 20), deleted: false }; // another device added c
  const local = custom([a, b, d], 15); // this device added d
  const r = M.resolveEntry({ type: 'custom', ref: 'k3j9x2ab', server, local, base, rec: { t: 15 } });
  assert.deepEqual(r.write.videos, [a, b, d, c]); // d after its neighbour b; nothing lost
  assert.equal(r.write.t, 21);
  assert.deepEqual(r.apply.upsert.videos, [a, b, d, c]);
  assert.deepEqual(r.base.videos, [a, b, d, c]);
});

test('resolveEntry: own playlist renamed here, reordered there: both kept', () => {
  const base = M.baseOf(custom([a, b, c], 10));
  const server = { ...custom([c, a, b], 20), deleted: false };
  const local = custom([a, b, c], 15, { title: 'Renamed' });
  const r = M.resolveEntry({ type: 'custom', ref: 'k3j9x2ab', server, local, base, rec: { t: 15 } });
  assert.equal(r.write.title, 'Renamed');
  assert.deepEqual(r.write.videos, [c, a, b]);
});

test('resolveMark: last change wins; clearing is a change; nothing to clear in an empty cloud', () => {
  assert.deepEqual(M.resolveMark(null, { s: 'pending', p: '', t: 5 }).write, { s: 'pending', p: '', t: 5 });
  assert.equal(M.resolveMark(null, { s: '', p: '', t: 5 }).write, null);
  assert.deepEqual(M.resolveMark({ s: 'pending', p: '', t: 5 }, { s: '', p: '', t: 9 }).write, { s: '', p: '', t: 9 });
  assert.deepEqual(M.resolveMark({ s: 'completed', p: 'high', t: 12 }, { s: 'pending', p: '', t: 9 }).apply, { s: 'completed', p: 'high', t: 12 });
  const same = M.resolveMark({ s: 'pending', p: '', t: 5 }, { s: 'pending', p: '', t: 9 });
  assert.equal(same.write, null);
  assert.equal(same.apply.t, 5);
});

test('pullEntry and pullMark', () => {
  const remote = { type: 'video', ref: a, title: 'A', category: '', channel: '', videos: [a], order: 1, addedAt: 1, t: 30, deleted: false };
  assert.equal(M.pullEntry(remote, null, undefined), 'apply');
  assert.equal(M.pullEntry({ ...remote, deleted: true, videos: [] }, null, undefined), 'tomb');
  assert.equal(M.pullEntry(remote, { ...remote, title: 'B', t: 40 }, undefined), 'requeue');
  assert.equal(M.pullEntry(remote, { ...remote, title: 'B', t: 20 }, undefined), 'apply');
  assert.equal(M.pullEntry(remote, { ...remote }, undefined), 'none'); // this device's own write echoed back
  assert.equal(M.pullEntry(remote, null, 50), 'requeue'); // deleted here later: send the deletion again
  assert.equal(M.pullEntry(remote, null, 10), 'apply'); // deleted here earlier, edited elsewhere later
  assert.equal(M.pullMark({ s: 'pending', p: '', t: 5 }, null, undefined), 'apply');
  assert.equal(M.pullMark({ s: '', p: '', t: 5 }, null, undefined), 'tomb');
  assert.equal(M.pullMark({ s: 'pending', p: '', t: 5 }, { s: 'completed', p: '', t: 9 }, undefined), 'requeue');
  assert.equal(M.pullMark({ s: 'pending', p: '', t: 5 }, null, 9), 'requeue');
  assert.equal(M.pullMark({ s: '', p: '', t: 5 }, null, 9), 'none');
});

test('toDoc / fromDoc round-trip, and malformed documents are ignored', () => {
  const e = { type: 'custom', ref: 'k3j9x2ab', title: 'Mix', category: 'Music', channel: '', videos: [a, b], order: 3, addedAt: 2, t: 9 };
  const doc = M.toDoc(e, { toMillis: () => 1234 });
  const back = M.fromDoc('custom_k3j9x2ab', doc);
  assert.equal(back.updatedAt, 1234);
  assert.ok(M.sameContent(back, e));
  assert.deepEqual(Object.keys(M.toDoc({ ...e, deleted: true }, 0)).sort(), ['deleted', 'ref', 't', 'type', 'updatedAt', 'videos']);
  assert.equal(M.fromDoc('custom_other', doc), null);
  assert.equal(M.fromDoc('video_x', { type: 'video' }), null);
  assert.deepEqual(M.splitDocId('playlist_PL_abc-def'), ['playlist', 'PL_abc-def']);
});

const cloudOf = (entries, marks = {}) => ({ entries: new Map(entries.map((x) => [M.docIdOf(x), { ...x, docId: M.docIdOf(x), deleted: Boolean(x.deleted) }])), marks });
const vid = (ref, t, extra = {}) => ({ type: 'video', ref, title: `T${ref[0]}`, category: '', channel: '', videos: [ref], order: 0, addedAt: t, t, ...extra });

test('linkPlan: what Merge would add, and which side looks newer', () => {
  const local = { entries: [vid(a, 10), vid(b, 11), custom([a, d], 12)], marks: { [a]: { s: 'pending', p: '', t: 13 } } };
  const cloud = cloudOf([vid(a, 20), vid(c, 30), custom([a], 25), { ...vid(b, 0), deleted: true, t: 40, videos: [] }]);
  const plan = M.linkPlan(local, cloud);
  assert.deepEqual(plan.localOnly.map((x) => x.docId), []);
  assert.deepEqual(plan.removedByCloud.map((x) => x.docId), [`video_${b}`]);
  assert.equal(plan.videosAdded, 1);
  assert.equal(plan.marksToAdd, 1);
  assert.equal(plan.preferCloud, true);
  assert.equal(plan.cloudEmpty, false);
  assert.equal(M.linkPlan(local, cloudOf([])).cloudEmpty, true);
  // A cloud holding only a tombstone isn't empty.
  assert.equal(M.linkPlan(local, cloudOf([{ ...vid(e, 0), deleted: true, t: 1, videos: [] }])).cloudEmpty, false);
});

test('linkResult: merge keeps ticked entries (placed after the cloud), drops unticked ones, unions playlists', () => {
  const local = { entries: [vid(a, 10), vid(d, 11), vid(e, 12), custom([a, d], 12)], marks: { [f]: { s: 'pending', p: '', t: 13 } } };
  const cloud = cloudOf([{ ...vid(a, 20), order: 5 }, custom([a, b], 25)], { [c]: { s: 'completed', p: '', t: 3 } });
  const r = M.linkResult(local, cloud, { mode: 'merge', keep: new Set([`video_${d}`]), marks: true }, 1000);
  assert.deepEqual(r.dirtyE.map((x) => x.docId).sort(), ['custom_k3j9x2ab', `video_${d}`].sort());
  const added = r.upserts.find((x) => x.ref === d);
  assert.equal(added.order, 6);
  assert.equal(added.t, 1000);
  assert.ok(r.deletes.includes(`video_${e}`)); // unticked: removed here, never uploaded
  assert.ok(r.upserts.some((x) => x.ref === a && x.t === 20)); // the cloud copy is newer
  assert.deepEqual(r.dirtyM.map((x) => x.id), [f]);
  assert.deepEqual(r.marks[c], { s: 'completed', p: '', t: 3 });
  assert.equal(r.base.custom_k3j9x2ab, undefined); // merged with no base: a union
});

test('linkResult: use the synced library only', () => {
  const local = { entries: [vid(a, 10), vid(d, 11)], marks: { [f]: { s: 'pending', p: '', t: 13 } } };
  const cloud = cloudOf([{ ...vid(a, 20), title: 'Cloud A' }, custom([a, b], 25)], { [c]: { s: 'completed', p: '', t: 3 } });
  const r = M.linkResult(local, cloud, { mode: 'cloud' }, 1000);
  assert.deepEqual(r.dirtyE, []);
  assert.deepEqual(r.dirtyM, []);
  assert.deepEqual(r.deletes, [`video_${d}`]);
  assert.ok(r.upserts.some((x) => x.ref === a && x.title === 'Cloud A'));
  assert.deepEqual(r.marks[f], { s: '', p: '', t: 13 });
  assert.ok(r.base.custom_k3j9x2ab);
});

// ---------------------------------------------------------------------------
// store.js, with a tiny localStorage stand-in

const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
};
const storageListeners = []; // one per loaded copy of store.js, in load order
globalThis.window = { addEventListener(type, fn) { if (type === 'storage') storageListeners.push(fn); } };
mem.set('mytube.library', JSON.stringify({
  v: 2,
  entries: [
    { uid: 'oldid1', type: 'video', ref: b, title: 'B', videos: [b], addedAt: 100 },
    { uid: 'oldid2', type: 'custom', ref: 'k3j9x2ab', title: 'Mine', videos: [a], addedAt: 50 },
    { uid: 'oldid3', type: 'video', ref: a, title: 'A', videos: [a], addedAt: 200 },
    { uid: 'oldid4', type: 'video', ref: a, title: 'dupe', videos: [a], addedAt: 300 },
  ],
}));
const S = await import('../site/store.js');

test('store: libraries saved before 3.0 keep their order, get t and stable uids; duplicates dropped', () => {
  const list = S.store.entries;
  assert.deepEqual(list.map((x) => x.ref), [b, 'k3j9x2ab', a]);
  assert.deepEqual(list.map((x) => x.order), [0, 1, 2]);
  assert.deepEqual(list.map((x) => x.t), [100, 50, 200]);
  assert.equal(list[1].uid, 'k3j9x2ab');
  for (const x of list) assert.match(x.uid, /^[a-z0-9]{4,16}$/);
  assert.equal(S.uidFor('video', a), S.uidFor('video', a));
  assert.notEqual(S.uidFor('video', a), S.uidFor('video', b));
  assert.equal(S.uidFor('playlist', 'PLabcdefghijkl').length, 11);
});

test('store: no journal until signed in; then every change is journalled with a newer t', () => {
  S.store.add([{ type: 'video', ref: c, title: 'C', videos: [c] }]);
  assert.equal(mem.get('mytube.sync'), undefined);
  S.store.updateSync(() => ({ account: 'owner', email: 'me@example.com', linked: true }));
  S.store.add([{ type: 'video', ref: d, title: 'D', videos: [d] }]);
  const added = S.store.entryByDoc(`video_${d}`);
  assert.equal(S.store.entries.at(-1).ref, d); // new entries go last
  let s = S.store.syncState();
  assert.equal(s.dirty.e[`video_${d}`].t, added.t);
  // Refreshing to the same list is local-only; a real change is journalled.
  S.store.update(added.uid, { fetchedAt: 5 });
  assert.equal(S.store.syncState().dirty.e[`video_${d}`].t, added.t);
  const addedRec = S.store.syncState().dirty.e[`video_${d}`];
  const removed = S.store.remove(added.uid);
  s = S.store.syncState();
  assert.equal(s.dirty.e[`video_${d}`].del, true);
  assert.equal(s.dirty.e[`video_${d}`].hold, true);
  assert.equal(s.tomb.e[`video_${d}`], removed.t);
  // Undo while the deletion is still held: everything goes back as it was, and nothing is sent.
  S.store.restore(removed);
  s = S.store.syncState();
  assert.equal(S.store.entryByDoc(`video_${d}`).t, added.t);
  assert.deepEqual(s.dirty.e[`video_${d}`], addedRec);
  assert.equal(s.tomb.e[`video_${d}`], undefined);
  // Undo after the deletion was uploaded: bringing it back is a newer change.
  const removed2 = S.store.remove(added.uid);
  S.store.updateSync((x) => { delete x.dirty.e[`video_${d}`]; return x; });
  S.store.restore(removed2);
  s = S.store.syncState();
  assert.ok(S.store.entryByDoc(`video_${d}`).t > removed2.t);
  assert.equal(s.dirty.e[`video_${d}`].del, undefined);
  assert.equal(s.tomb.e[`video_${d}`], undefined);
  S.store.setMark(a, { status: 'pending' });
  S.store.setMark(a, { status: '' });
  s = S.store.syncState();
  assert.equal(s.dirty.m[a].del, true);
  assert.ok(s.tomb.m[a] > 0);
});

test('store: applyRemote changes nothing in the journal and reports whether anything changed', () => {
  const before = JSON.stringify(S.store.syncState().dirty);
  const remote = { type: 'video', ref: e, title: 'E', category: '', channel: '', videos: [e], order: 9e12, addedAt: 1, t: 77 };
  assert.equal(S.store.applyRemote({ upserts: [remote], marks: { [b]: { s: 'completed', p: 'low', t: 3 } } }), true);
  assert.equal(S.store.applyRemote({ upserts: [remote] }), false);
  assert.equal(S.store.entryByDoc(`video_${e}`).t, 77);
  assert.deepEqual(S.store.mark(b), { status: 'completed', priority: 'low' });
  assert.equal(JSON.stringify(S.store.syncState().dirty), before);
  assert.equal(S.store.applyRemote({ deletes: [`video_${e}`], marks: { [b]: { s: '', p: '', t: 4 } } }), true);
  assert.equal(S.store.entryByDoc(`video_${e}`), null);
  assert.deepEqual(S.store.mark(b), { status: '', priority: '' });
});

test('store: Undo of a Replace import puts every key back as it was, keeps what arrived meanwhile, sends nothing', () => {
  const g = ID('g');
  S.store.setMark(c, { status: 'pending' });
  S.store.updateSync((x) => ({ ...x, wm: { e: 5000, m: 6000 } }));
  const beforeEntries = S.store.entries.map((x) => ({ id: `${x.type}_${x.ref}`, t: x.t, order: x.order }));
  const beforeMarks = S.store.marksSnapshot();
  const beforeDirty = JSON.stringify(S.store.syncState().dirty);
  const parsed = S.store.parseBackup(JSON.stringify({ app: 'my-tube', version: 1, entries: [{ type: 'video', ref: f, title: 'F', videos: [f], addedAt: 1 }] }));

  const res = S.store.importBackup(parsed, 'replace');
  let s = S.store.syncState();
  assert.equal(S.store.entries.length, 1);
  assert.equal(s.dirty.e[`video_${b}`].del, true);
  assert.equal(s.dirty.e[`video_${b}`].hold, true);
  assert.equal(s.dirty.m[c].del, true);
  // Meanwhile a pull moves the watermark on and brings an entry another device added.
  S.store.updateSync((x) => ({ ...x, wm: { e: 9000, m: 9000 } }));
  S.store.applyRemote({ upserts: [{ type: 'video', ref: g, title: 'G', category: '', channel: '', videos: [g], order: 9e12, addedAt: 1, t: 5 }] });

  S.store.undoImport(res.undo);
  s = S.store.syncState();
  const now = S.store.entries.map((x) => ({ id: `${x.type}_${x.ref}`, t: x.t, order: x.order }));
  assert.deepEqual(now.filter((x) => x.id !== `video_${g}`), beforeEntries, 'same entries, same t, same order');
  assert.ok(now.some((x) => x.id === `video_${g}`), 'what another device added meanwhile is kept');
  assert.deepEqual(S.store.marksSnapshot(), beforeMarks);
  assert.equal(JSON.stringify(s.dirty), beforeDirty, 'nothing new to upload');
  assert.equal(s.tomb.e[`video_${f}`], undefined);
  assert.deepEqual(s.wm, { e: 5000, m: 6000 }, 'the next pull looks again at what the window skipped');

  // An entry edited after the import is left as it is by the Undo.
  const res2 = S.store.importBackup(parsed, 'replace');
  S.store.update(S.store.entryByDoc(`video_${f}`).uid, { category: 'Kept' });
  S.store.undoImport(res2.undo);
  assert.equal(S.store.entryByDoc(`video_${f}`).category, 'Kept');
  assert.ok(S.store.entryByDoc(`video_${b}`));
  S.store.remove(S.store.entryByDoc(`video_${f}`).uid);

  // Undo after the import was uploaded: the old library comes back as a newer change.
  const before3 = new Map(S.store.entries.map((x) => [`${x.type}_${x.ref}`, x.t]));
  const res3 = S.store.importBackup(parsed, 'replace');
  S.store.updateSync((x) => ({ ...x, dirty: { e: {}, m: {} } }));
  S.store.undoImport(res3.undo);
  s = S.store.syncState();
  for (const [id, t] of before3) {
    assert.ok(S.store.entryByDoc(id).t > t, `${id} is restamped`);
    assert.equal(s.dirty.e[id].del, undefined);
  }
  assert.equal(s.dirty.e[`video_${f}`].del, true);
  assert.deepEqual(S.store.mark(c), { status: 'pending', priority: '' });
  assert.equal(s.dirty.m[c].del, undefined);
});

// A tab still running 2.x (before sync) rewrites the library without t, order or this version's
// tag, and journals nothing.
const strip = ({ gen, ...lib }) => ({ ...lib, entries: lib.entries.map(({ t, order, ...rest }) => rest) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ADOPTED = 150; // adoption waits a moment (for the 2.x tab's other writes), then runs

test('store: edits made by a 2.x copy while no current tab was open are found at startup', async () => {
  const lib = JSON.parse(mem.get('mytube.library'));
  const marks = JSON.parse(mem.get('mytube.marks'));
  const [keepE, editE, dropE] = lib.entries;
  const known = new Map(lib.entries.map((x) => [`${x.type}_${x.ref}`, x]));
  mem.set('mytube.library', JSON.stringify(strip({
    ...lib,
    entries: [keepE, { ...editE, title: 'Renamed in 2.x' }, { uid: 'x', type: 'video', ref: ID('h'), title: 'H', videos: [ID('h')], addedAt: 1 }],
  })));
  assert.ok(dropE, 'the test library has at least three entries');
  mem.set('mytube.marks', JSON.stringify({ [ID('i')]: { s: 'completed', t: Date.now() } })); // c's mark cleared, i's added
  const S2 = await import('../site/store.js?2x-at-startup');
  const id = (x) => `${x.type}_${x.ref}`;
  const s = S2.store.syncState();
  const got = S2.store.entryByDoc(id(keepE));
  assert.equal(got.t, known.get(id(keepE)).t, 'unchanged: t is back');
  assert.equal(got.order, known.get(id(keepE)).order, 'unchanged: order is back');
  assert.ok(S2.store.entryByDoc(id(editE)).t > known.get(id(editE)).t);
  assert.equal(s.dirty.e[id(editE)].t, S2.store.entryByDoc(id(editE)).t);
  assert.ok(s.dirty.e[`video_${ID('h')}`], 'added in 2.x: recorded');
  assert.equal(s.dirty.e[id(dropE)].del, true, 'deleted in 2.x: recorded');
  assert.equal(s.dirty.m[c].del, true, 'mark cleared in 2.x: recorded');
  assert.ok(s.dirty.m[ID('i')], 'mark set in 2.x: recorded');
  assert.ok(marks[c]);
});

test('store: an edit from a 2.x tab open alongside is adopted as it happens', async () => {
  S.store.setSetting('autoplay', true); // this copy catches up with the storage the other copy changed
  const lib = JSON.parse(mem.get('mytube.library'));
  const gone = lib.entries[0];
  mem.set('mytube.library', JSON.stringify(strip({ ...lib, entries: lib.entries.slice(1) })));
  storageListeners[0]({ key: 'mytube.library' });
  await sleep(ADOPTED);
  const s = S.store.syncState();
  assert.equal(s.dirty.e[`${gone.type}_${gone.ref}`].del, true);
  for (const x of lib.entries.slice(1)) assert.equal(S.store.entryByDoc(`${x.type}_${x.ref}`).t, x.t);
  assert.equal(JSON.parse(mem.get('mytube.library')).gen, 3, 'tagged once adopted, so it isn\u2019t adopted twice');
});

test('store: another current tab\u2019s writes are never taken for 2.x ones, even when they arrive before its new rev', async () => {
  const before = JSON.stringify(S.store.syncState().dirty);
  const stored = JSON.parse(mem.get('mytube.marks'));
  assert.equal(stored['~gen'], 3);
  mem.set('mytube.marks', JSON.stringify({ ...stored, [ID('j')]: { s: 'pending', t: Date.now() } }));
  storageListeners[0]({ key: 'mytube.marks' });
  const lib = JSON.parse(mem.get('mytube.library'));
  mem.set('mytube.library', JSON.stringify({ ...lib, entries: lib.entries.slice(1) }));
  storageListeners[0]({ key: 'mytube.library' });
  await sleep(ADOPTED);
  assert.equal(JSON.stringify(S.store.syncState().dirty), before, 'nothing journalled here: the tab that made the changes does that');
  assert.deepEqual(S.store.mark(ID('j')), { status: 'pending', priority: '' });
  assert.equal(S.store.entries.length, lib.entries.length - 1);
});

test('store: Undo of a Replace import still restores a YouTube list that was re-read while the Undo showed', () => {
  S.store.add([{ type: 'playlist', ref: 'PLundo0000001', title: 'My renamed list', category: 'Music', videos: [a, b] }]);
  const id = 'playlist_PLundo0000001';
  const mine = S.store.entryByDoc(id);
  const rec = S.store.syncState().dirty.e[id];
  const parsed = S.store.parseBackup(JSON.stringify({ app: 'my-tube', version: 1, entries: [{ type: 'playlist', ref: 'PLundo0000001', title: 'Old name', videos: [a], addedAt: 1, fetchedAt: 1 }] }));
  const { undo } = S.store.importBackup(parsed, 'replace');
  const imported = { ...S.store.entryByDoc(id) };
  assert.equal(imported.title, 'Old name');
  S.store.update(imported.uid, { videos: [a, c], fetchedAt: Date.now() }); // opening it re-read the list
  assert.ok(S.store.entryByDoc(id).t > imported.t);
  S.store.undoImport(undo);
  const back = S.store.entryByDoc(id);
  assert.equal(back.title, 'My renamed list');
  assert.equal(back.category, 'Music');
  assert.equal(back.t, mine.t);
  assert.deepEqual(S.store.syncState().dirty.e[id], rec, 'nothing of the import is left to upload');
});

test('store: a Replace import that can\u2019t be saved changes nothing', () => {
  const entriesBefore = JSON.stringify(S.store.entries);
  const storedBefore = JSON.stringify(JSON.parse(mem.get('mytube.library')).entries);
  const marksBefore = mem.get('mytube.marks');
  const dirtyBefore = JSON.stringify(S.store.syncState().dirty);
  const parsed = S.store.parseBackup(JSON.stringify({ app: 'my-tube', version: 1, entries: [{ type: 'video', ref: ID('m'), title: 'M', videos: [ID('m')], addedAt: 1 }], marks: { [ID('m')]: { s: 'pending' } } }));
  const realSet = localStorage.setItem;
  localStorage.setItem = (k, v) => { if (k === 'mytube.marks') throw new Error('QuotaExceededError'); return realSet(k, v); };
  try {
    assert.throws(() => S.store.importBackup(parsed, 'replace'), /storage is full/);
  } finally {
    localStorage.setItem = realSet;
  }
  assert.equal(JSON.stringify(S.store.entries), entriesBefore);
  assert.equal(JSON.stringify(JSON.parse(mem.get('mytube.library')).entries), storedBefore);
  assert.equal(mem.get('mytube.marks'), marksBefore);
  assert.equal(JSON.stringify(S.store.syncState().dirty), dirtyBefore);
});

test('store: putting a video back never takes a playlist past 1000 videos', () => {
  const pl = S.store.createPlaylist('Full');
  const ids = Array.from({ length: 1000 }, (_, i) => `f${String(i).padStart(10, '0')}`);
  assert.equal(S.store.addToPlaylist(pl.uid, ids), 1000);
  const index = S.store.removeFromPlaylist(pl.uid, ids[5]);
  S.store.addToPlaylist(pl.uid, [ID('n')]); // another tab filled the gap
  assert.equal(S.store.insertIntoPlaylist(pl.uid, ids[5], index), false);
  assert.equal(S.store.get(pl.uid).videos.length, 1000);
  assert.ok(S.store.get(pl.uid).videos.includes(ID('n')));
});

test('store: a 2.x tab deleting the last entries is adopted too', async () => {
  const lib = JSON.parse(mem.get('mytube.library'));
  assert.ok(lib.entries.length > 0);
  mem.set('mytube.library', JSON.stringify(strip({ ...lib, entries: [] })));
  storageListeners[0]({ key: 'mytube.library' });
  await sleep(ADOPTED);
  const s = S.store.syncState();
  for (const x of lib.entries) assert.equal(s.dirty.e[`${x.type}_${x.ref}`].del, true, `${x.type}_${x.ref}`);
  assert.equal(S.store.entries.length, 0);
});

test('store: without a sync account, a 2.x write is only re-read, never written back', async () => {
  const sync = mem.get('mytube.sync');
  mem.delete('mytube.sync');
  try {
    const raw = JSON.stringify(strip({ ...JSON.parse(mem.get('mytube.library')), entries: [{ type: 'video', ref: ID('k'), title: 'K', videos: [ID('k')], addedAt: 1 }] }));
    mem.set('mytube.library', raw);
    storageListeners[0]({ key: 'mytube.library' });
    await sleep(ADOPTED);
    assert.equal(mem.get('mytube.library'), raw);
    assert.ok(S.store.entryByDoc(`video_${ID('k')}`));
  } finally {
    mem.set('mytube.sync', sync);
  }
});

test('versions: sw.js, store.js, sync.js and firebase-config.js agree', () => {
  const src = (f) => readFileSync(new URL(`../site/${f}`, import.meta.url), 'utf8');
  const grab = (text, re) => text.match(re)[1];
  const sw = src('sw.js');
  assert.equal(grab(sw, /SDK_VERSION = '([^']+)'/), grab(src('firebase-config.js'), /FIREBASE_VERSION = '([^']+)'/));
  assert.equal(grab(sw, /const VERSION = '([^']+)'/), S.BUILD);
  assert.equal(grab(src('sync.js'), /BUILD = '([^']+)'/), S.BUILD);
  for (const f of ['sync.js', 'merge.js', 'firebase-config.js', 'store.js', 'app.js']) assert.ok(sw.includes(`'${f}'`), `${f} is in the SHELL`);
});
