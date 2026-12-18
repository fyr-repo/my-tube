// Tests for firestore.rules in the Firestore emulator (needs Java 25+ and Node 24.12+).
// Run from the repo root:
//   npx --prefix tests firebase emulators:exec --only firestore --project demo-mytube 'node --test tests/rules.test.mjs'
import { test, before, after, beforeEach } from 'node:test';
import { readFileSync } from 'node:fs';
import { initializeTestEnvironment, assertSucceeds, assertFails } from '@firebase/rules-unit-testing';
import {
  doc, setDoc, getDoc, getDocs, deleteDoc, collection, query, where, serverTimestamp, Timestamp, runTransaction,
} from 'firebase/firestore';

const OWNER = 'owner-test';
const rules = readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8').replace(/uid == '[^']*'; \/\/ the owner/, `uid == '${OWNER}'; // the owner`);
let env;

before(async () => {
  env = await initializeTestEnvironment({ projectId: 'demo-mytube', firestore: { rules, host: '127.0.0.1', port: 8080 } });
});
after(async () => { await env.cleanup(); });
beforeEach(async () => { await env.clearFirestore(); });

const owner = () => env.authenticatedContext(OWNER).firestore();
const other = () => env.authenticatedContext('someone-else').firestore();
const anon = () => env.unauthenticatedContext().firestore();

const ID = (ch) => ch.repeat(11);
const ids = (n, first = 'v') => Array.from({ length: n }, (_, i) => first + i.toString(36).padStart(10, '0'));
const now = () => Date.now();
const video = (over = {}) => ({
  type: 'video', ref: ID('a'), category: '', title: 'A video', channel: 'Someone', videos: [ID('a')],
  order: 1, addedAt: 1, t: now(), deleted: false, updatedAt: serverTimestamp(), ...over,
});
const playlist = (over = {}) => ({ ...video(), type: 'playlist', ref: 'PLabcdefghijklmnop', videos: ids(200), ...over });
const channel = (over = {}) => ({ ...video(), type: 'channel', ref: `UC${'x'.repeat(22)}`, videos: ids(200), ...over });
const custom = (over = {}) => ({ ...video(), type: 'custom', ref: 'k3j9x2ab', channel: '', videos: ids(1000), ...over });
const tomb = (over = {}) => ({ type: 'video', ref: ID('a'), deleted: true, t: now(), videos: [], updatedAt: serverTimestamp(), ...over });
const entryRef = (db, data, uid = OWNER, docId = `${data.type}_${data.ref}`) => doc(db, 'users', uid, 'entries', docId);
const put = (db, data, uid, docId) => setDoc(entryRef(db, data, uid, docId), data);

test('the owner can write every kind of entry, and read them back', async () => {
  const db = owner();
  for (const e of [video(), playlist(), channel(), custom(), tomb({ ref: ID('b') })]) await assertSucceeds(put(db, e));
  await assertSucceeds(getDoc(entryRef(db, video())));
  await assertSucceeds(put(db, playlist({ videos: ids(500) })));
  await assertSucceeds(put(db, custom({ videos: [] })));
});

test('the delta query on updatedAt is allowed for the owner only', async () => {
  await assertSucceeds(put(owner(), video()));
  const q = (db, uid = OWNER) => getDocs(query(collection(db, 'users', uid, 'entries'), where('updatedAt', '>', Timestamp.fromMillis(0))));
  await assertSucceeds(q(owner()));
  await assertFails(q(other()));
  await assertFails(q(anon()));
  await assertFails(q(other(), 'someone-else')); // even their own path: only the owner's UID is allowed
});

test('nobody else can write, even to their own path', async () => {
  await assertFails(put(anon(), video()));
  await assertFails(put(other(), video()));
  await assertFails(put(other(), video(), 'someone-else'));
  await assertFails(setDoc(doc(owner(), 'users', OWNER), { hello: 1 }));
  await assertFails(getDoc(doc(owner(), 'users', OWNER)));
  await assertFails(setDoc(doc(owner(), 'other', 'x'), { a: 1 }));
});

test('malformed entries are refused', async () => {
  const db = owner();
  const bad = [
    ['docId isn\u2019t type_ref', () => put(db, video(), OWNER, `video_${ID('z')}`)],
    ['unknown type', () => put(db, video({ type: 'movie' }), OWNER, `movie_${ID('a')}`)],
    ['bad video ref', () => put(db, video({ ref: 'short', videos: ['short'] }))],
    ['bad channel ref', () => put(db, channel({ ref: 'UCshort' }))],
    ['bad custom ref', () => put(db, custom({ ref: 'Has-Caps' }))],
    ['a video entry whose list isn\u2019t [ref]', () => put(db, video({ videos: [ID('b')] }))],
    ['501 videos in a YouTube list', () => put(db, playlist({ videos: ids(501) }))],
    ['1001 videos in your own playlist', () => put(db, custom({ videos: ids(1001) }))],
    ['duplicate videos in your own playlist', () => put(db, custom({ videos: [ID('a'), ID('a')] }))],
    ['a malformed video ID', () => put(db, playlist({ videos: [ID('a'), 'bad id!!!!!'] }))],
    ['an extra field', () => put(db, video({ secret: 1 }))],
    ['a missing field', () => { const d = video(); delete d.deleted; return put(db, d); }],
    ['a 301-character title', () => put(db, video({ title: 'x'.repeat(301) }))],
    ['an 81-character category', () => put(db, video({ category: 'x'.repeat(81) }))],
    ['a client-set updatedAt', () => put(db, video({ updatedAt: Timestamp.now() }))],
    ['t more than a day ahead', () => put(db, video({ t: now() + 2 * 86400000 }))],
    ['a fractional t', () => put(db, video({ t: now() + 0.5 }))],
    ['a tombstone with videos', () => put(db, tomb({ videos: [ID('a')] }))],
    ['deleted that isn\u2019t a bool', () => put(db, video({ deleted: 'no' }))],
  ];
  for (const [name, write] of bad) {
    try { await assertFails(write()); } catch (e) { throw new Error(`should be refused: ${name} (${e.message})`); }
  }
});

test('t never goes backwards', async () => {
  const db = owner();
  const t = now();
  await assertSucceeds(put(db, video({ t })));
  await assertFails(put(db, video({ t: t - 1, title: 'older' })));
  await assertSucceeds(put(db, video({ t, title: 'same t (a tie-break)' })));
  await assertSucceeds(put(db, video({ t: t + 1, title: 'newer' })));
});

test('nothing can be deleted', async () => {
  const db = owner();
  await assertSucceeds(put(db, video()));
  await assertFails(deleteDoc(entryRef(db, video())));
  await assertSucceeds(setDoc(doc(db, 'users', OWNER, 'marks', 'a'), { m: { [ID('a')]: { s: 'pending', p: '', t: 1 } }, updatedAt: serverTimestamp() }));
  await assertFails(deleteDoc(doc(db, 'users', OWNER, 'marks', 'a')));
});

test('mark shards: merge writes of one mark, 5,000 marks, and keys must match the shard', async () => {
  const db = owner();
  const shard = (c) => doc(db, 'users', OWNER, 'marks', c);
  const mark = { s: 'completed', p: 'high', t: 5 };
  await assertSucceeds(setDoc(shard('a'), { m: { [ID('a')]: mark }, updatedAt: serverTimestamp() }, { merge: true }));
  await assertSucceeds(setDoc(shard('a'), { m: { [`a${'b'.repeat(10)}`]: mark }, updatedAt: serverTimestamp() }, { merge: true }));
  const snap = await getDoc(shard('a'));
  if (Object.keys(snap.data().m).length !== 2) throw new Error('merge write replaced the shard');
  await assertSucceeds(setDoc(shard('-'), { m: { [`-${'x'.repeat(10)}`]: mark }, updatedAt: serverTimestamp() }));
  const full = Object.fromEntries(ids(5000, 'q').map((id) => [id, mark]));
  await assertSucceeds(setDoc(shard('q'), { m: full, updatedAt: serverTimestamp() }));
  await assertFails(setDoc(shard('r'), { m: Object.fromEntries(ids(5001, 'r').map((id) => [id, mark])), updatedAt: serverTimestamp() }));
  await assertFails(setDoc(shard('b'), { m: { [ID('a')]: mark }, updatedAt: serverTimestamp() })); // key in the wrong shard
  await assertFails(setDoc(shard('ab'), { m: {}, updatedAt: serverTimestamp() })); // shard name too long
  await assertFails(setDoc(shard('c'), { m: { [ID('c')]: mark }, updatedAt: Timestamp.now() }));
  await assertFails(setDoc(shard('c'), { m: { [ID('c')]: mark }, updatedAt: serverTimestamp(), extra: 1 }));
  await assertFails(setDoc(doc(other(), 'users', OWNER, 'marks', 'c'), { m: { [ID('c')]: mark }, updatedAt: serverTimestamp() }));
});

test('a 10-document transaction of maximum-size entries fits the rules budget', async () => {
  const db = owner();
  const docs = Array.from({ length: 10 }, (_, i) => custom({
    ref: `max${String(i).padStart(5, '0')}`, title: 'x'.repeat(300), category: 'y'.repeat(80), videos: ids(1000, String.fromCharCode(97 + i)),
  }));
  await assertSucceeds(runTransaction(db, async (tx) => {
    const refs = docs.map((d) => entryRef(db, d));
    for (const r of refs) await tx.get(r);
    docs.forEach((d, i) => tx.set(refs[i], d));
  }));
});
