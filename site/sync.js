// Sync across devices, for the owner's one account. Keeps this device's library in step
// with a copy in Firestore under users/{uid}. The app still reads only localStorage
// (store.js): this file uploads the journal of local changes and pulls other devices'.
// app.js loads it after the first render, and only once this device has signed in,
// so a problem here can pause syncing but never stop the app from opening.

import { store, BUILD as STORE_BUILD, BUILD_KEY, SYNC_KEY, HOLD_MS, docIdOf, forgetFirebaseSession } from './store.js';
import * as M from './merge.js';
import * as C from './firebase-config.js';

export const BUILD = '3.0.0';
const DEBOUNCE_MS = 2000; // upload this long after the last change
const POLL_MS = 60000; // check for other devices' changes this often while the app is on screen
const KICK_GAP_MS = 10000; // and when it comes back on screen, at most this often
const FULL_EVERY_MS = 24 * 60 * 60 * 1000; // a full comparison once a day repairs anything missed
const OVERLAP_MS = 120000; // delta queries look back this far before the last change seen
const BACKOFF_MS = [30000, 120000, 600000];
const DEFAULT_CHUNK = 10; // documents per transaction (the rules allow 1,000 expressions per request)
const DAY = 86400000;
const MAX_OFFSET = DAY - 3600000; // the rules refuse a t more than a day ahead of the server
const SAMPLE_MS = 5000; // a commit that took longer than this says little about the clock
// Only one tab syncs (the one holding the 'mytube-sync' lock). Another tab that needs a sync,
// because it's on screen or its Sync now was tapped, asks that tab through this key.
const ASK_KEY = 'mytube.sync.ask';

let fb = null;
let fbLoading = null;
let hooks = { askLink: async () => ({ mode: 'cancel' }) };
let wired = false;
let leader = false;
let lockPromise = null;
let running = null;
let rerun = null;
let flushTimer = 0;
let heldTimer = 0;
let pollTimer = 0;
let retryTimer = 0;
let backoff = 0;
let retryAt = 0;
let lastKick = 0;
let lastAsked = 0;
let knownAccount;
// This device's entry writes ({a, b}: local time before and after, t: the t it wrote), to
// estimate how far this device's clock is from the server's when the next pull sees them.
const commits = new Map();
const listeners = new Set();
let status = { state: 'idle', message: '', email: '', linked: false, lastSyncAt: 0, waiting: 0, rejected: [] };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isRejected = (s, kind, key, r) => Boolean(s.rejected[`${kind}:${key}`] && s.rejected[`${kind}:${key}`].t >= r.t);

/** Changes waiting to upload. Refused ones aren't counted: they wait for Sync now, and are listed apart. */
function waitingIn(s) {
  if (!s) return 0;
  let n = 0;
  for (const kind of ['e', 'm']) for (const [key, r] of Object.entries(s.dirty[kind])) if (!isRejected(s, kind, key, r)) n++;
  return n;
}

function setStatus(patch = {}) {
  const s = store.syncState();
  status = {
    ...status,
    ...patch,
    email: s ? s.email || '' : '',
    linked: Boolean(s && s.linked),
    waiting: waitingIn(s),
    rejected: s ? Object.entries(s.rejected).map(([key, r]) => ({ key, message: r.message })) : [],
    lastSyncAt: s && s.lastPullAt ? s.lastPullAt : 0,
  };
  listeners.forEach((fn) => fn(status));
}

const codeOf = (e) => (e && typeof e.code === 'string' ? e.code.replace(/^firestore\//, '') : '');
const account = () => { const s = store.syncState(); return s && s.linked ? s.account : null; };

const versionParts = (v) => String(v).split(/[.-]/).slice(0, 3).map((x) => parseInt(x, 10) || 0);
function newerVersion(a, b) {
  const x = versionParts(a);
  const y = versionParts(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

/** Why this copy of the app mustn't sync at all, or ''. */
function blockedReason() {
  if (BUILD !== STORE_BUILD) return 'update'; // a half-updated app: reload first
  let running = null;
  try { running = localStorage.getItem(BUILD_KEY); } catch {}
  if (running && newerVersion(running, BUILD)) return 'update'; // a newer version is open in another tab
  if (!C.syncConfigured()) return C.SYNC_ENABLED ? 'unset' : 'off';
  return '';
}

function ready() {
  const uid = account();
  return Boolean(uid && fb && leader && navigator.onLine && fb.auth.currentUser && fb.auth.currentUser.uid === uid);
}

// ---------------------------------------------------------------------------
// Loading Firebase (only when needed, from the pinned version on Google's CDN)

const apiKey = () => (C.useEmulator() ? C.EMULATOR_CONFIG : C.FIREBASE_CONFIG).apiKey;

function loadFirebase() {
  if (fb) return Promise.resolve(fb);
  if (!fbLoading) {
    fbLoading = (async () => {
      const base = `https://www.gstatic.com/firebasejs/${C.FIREBASE_VERSION}/`;
      const [A0, A, F] = await Promise.all(
        ['firebase-app.js', 'firebase-auth.js', 'firebase-firestore-lite.js'].map((f) => import(base + f)),
      );
      const emulator = C.useEmulator();
      const app = A0.getApps().length ? A0.getApp() : A0.initializeApp(emulator ? C.EMULATOR_CONFIG : C.FIREBASE_CONFIG);
      // localStorage first: WebKit's IndexedDB has had bugs in Home Screen apps. No popup or
      // redirect resolver, so no firebaseapp.com iframe is loaded.
      const auth = A.initializeAuth(app, { persistence: [A.browserLocalPersistence, A.indexedDBLocalPersistence] });
      if (emulator) A.connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
      const db = F.getFirestore(app);
      if (emulator) F.connectFirestoreEmulator(db, '127.0.0.1', 8080);
      await auth.authStateReady();
      A.onAuthStateChanged(auth, (user) => {
        const s = store.syncState();
        if (!s || !s.linked) return;
        if (!user || user.uid !== s.account) setStatus({ state: 'reauth', message: '' });
        else if (IDLE_STATES.includes(status.state)) connect(); // signed in again, here or in another tab
      });
      fb = { auth, db, A, F };
      return fb;
    })().catch((e) => { fbLoading = null; throw e; });
  }
  return fbLoading;
}

const IDLE_STATES = ['idle', 'signed-out', 'reauth'];

/** Keeps the sign-in after the page closes. Until a device is linked, it lives only in memory. */
async function keepSignedIn() {
  try { await fb.A.setPersistence(fb.auth, fb.A.browserLocalPersistence); } catch {}
}

const entriesCol = (uid) => fb.F.collection(fb.db, 'users', uid, 'entries');
const marksCol = (uid) => fb.F.collection(fb.db, 'users', uid, 'marks');

// ---------------------------------------------------------------------------
// Starting, and when to sync

async function start(h = {}) {
  hooks = { ...hooks, ...h };
  const why = blockedReason();
  if (why) { setStatus({ state: why, message: '' }); return status; }
  wire();
  if (!account()) { setStatus({ state: 'signed-out', message: '' }); return status; }
  if (!fb || !fb.auth.currentUser) await connect();
  return status;
}

async function connect() {
  const why = blockedReason();
  if (why) { setStatus({ state: why }); return; }
  if (!account()) { setStatus({ state: 'signed-out' }); return; }
  if (!navigator.onLine) { setStatus({ state: 'offline' }); return; }
  setStatus({ state: 'connecting', message: '' });
  try {
    await loadFirebase();
  } catch {
    setStatus({ state: 'paused', message: 'The sync code couldn\u2019t be loaded. It will try again when you\u2019re back online.' });
    return;
  }
  const uid = account();
  if (!uid) { setStatus({ state: 'signed-out' }); return; }
  if (!fb.auth.currentUser || fb.auth.currentUser.uid !== uid) { setStatus({ state: 'reauth' }); return; }
  if (await claimLeader()) await cycle({ full: false });
  else setStatus({ state: 'other-tab' });
}

/** One tab syncs; the others keep journalling, see changes through storage events, and ask it to sync. */
function claimLeader() {
  if (leader) return Promise.resolve(true);
  if (!navigator.locks) { leader = true; return Promise.resolve(true); }
  if (!lockPromise) {
    lockPromise = new Promise((resolve) => {
      let waited = false;
      navigator.locks.request('mytube-sync', () => {
        leader = true;
        resolve(true);
        if (waited) kick(true); // another tab closed and handed over
        return new Promise(() => {}); // held until this tab closes
      }).catch(() => { leader = true; resolve(true); });
      setTimeout(() => { waited = true; resolve(leader); }, 300);
    });
  }
  return lockPromise;
}

/** From a tab that doesn't sync: ask the one that does. opts: {full, urgent, pull}. */
function askLeader(opts = {}) {
  try { localStorage.setItem(ASK_KEY, JSON.stringify({ ...opts, at: Date.now(), n: Math.random() })); } catch {}
}

/** Asks the syncing tab, then waits (up to `timeout`) until done() says it has happened. */
async function viaLeader(opts, done, timeout) {
  askLeader(opts);
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (done()) return true;
    await sleep(250);
  }
  return done();
}

function wire() {
  if (wired) return;
  wired = true;
  knownAccount = store.syncState()?.account || null;
  store.onJournal(() => {
    // A change this tab couldn't record: the syncing tab's next pass compares everything.
    if (!leader && account() && store.takeJournalFailed()) askLeader({ full: true });
    setStatus();
    scheduleFlush(DEBOUNCE_MS);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') { kick(); schedulePoll(); return; }
    clearTimeout(pollTimer);
    if (ready()) cycle({ pull: false }); // e.g. a mark set just before Open in YouTube
  });
  window.addEventListener('pagehide', () => { if (ready()) cycle({ pull: false }); });
  window.addEventListener('online', () => kick(true));
  window.addEventListener('offline', () => setStatus({ state: 'offline' }));
  window.addEventListener('focus', () => kick());
  window.addEventListener('storage', (e) => {
    if (e.key === ASK_KEY) {
      // Another tab is on screen (or its Sync now was tapped): sync for it, even if this one is hidden.
      if (!leader || !e.newValue || !account()) return;
      let ask;
      try { ask = JSON.parse(e.newValue); } catch { return; }
      const now = Date.now();
      if (!ask || (!ask.full && !ask.urgent && now - lastAsked < KICK_GAP_MS / 2)) return;
      lastAsked = now;
      if (!fb || !fb.auth.currentUser) { connect(); return; }
      cycle({ force: true, full: Boolean(ask.full), urgent: Boolean(ask.urgent), pull: ask.pull !== false });
      return;
    }
    if (e.key !== SYNC_KEY && e.key !== null) return;
    const s = store.syncState();
    const acct = s ? s.account : null;
    if (knownAccount && acct && acct !== knownAccount) { location.reload(); return; } // another account, in another tab
    knownAccount = acct || knownAccount;
    if (!s || !s.linked) { setStatus({ state: 'signed-out' }); return; }
    // Linked in another tab (or signed in again there): connect this one too. If its Firebase
    // hasn't seen the sign-in yet, onAuthStateChanged connects it when it does.
    if (!fb || (fb.auth.currentUser && fb.auth.currentUser.uid === s.account && IDLE_STATES.includes(status.state))) { connect(); return; }
    if (!fb.auth.currentUser || fb.auth.currentUser.uid !== s.account) { setStatus({ state: 'reauth' }); return; }
    setStatus();
    if (leader) scheduleFlush(DEBOUNCE_MS);
  });
  schedulePoll();
}

function kick(force = false) {
  const now = Date.now();
  if (!force && now - lastKick < KICK_GAP_MS) return;
  lastKick = now;
  if (!account()) return;
  if (!fb || !fb.auth.currentUser) { connect(); return; }
  if (!leader) { askLeader(); return; }
  cycle({ force });
}

function schedulePoll() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(() => {
    if (document.visibilityState !== 'visible') return;
    if (ready()) cycle();
    else if (fb && !leader && account() && navigator.onLine) askLeader();
    schedulePoll();
  }, POLL_MS);
}

function scheduleFlush(ms) {
  clearTimeout(flushTimer);
  flushTimer = setTimeout(() => { if (ready()) cycle({ pull: false }); }, ms);
}

/** Deletions wait HOLD_MS (so Undo can cancel them); upload them once that's over. */
function scheduleHeld() {
  const s = store.syncState();
  clearTimeout(heldTimer);
  if (!s) return;
  const now = Date.now();
  let next = Infinity;
  for (const kind of ['e', 'm']) {
    for (const [key, r] of Object.entries(s.dirty[kind])) {
      // Only holds still running: an expired one is sent by the next pass, a refused one by Sync now.
      if (r.hold && r.at + HOLD_MS > now && !isRejected(s, kind, key, r)) next = Math.min(next, r.at + HOLD_MS);
    }
  }
  if (next < Infinity) heldTimer = setTimeout(() => { if (ready()) cycle({ pull: false }); }, next - now + 50);
}

/**
 * One sync pass: upload, then (usually) pull. Passes never overlap: asked for while one runs,
 * another follows it, and the promise returned settles only after that one has run too.
 */
function cycle(opts = {}) {
  if (running) {
    rerun = {
      pull: Boolean(rerun && rerun.pull) || opts.pull !== false,
      full: Boolean((rerun && rerun.full) || opts.full),
      urgent: Boolean((rerun && rerun.urgent) || opts.urgent),
      force: Boolean((rerun && rerun.force) || opts.force),
    };
    return running;
  }
  running = (async () => {
    let next = opts;
    while (next) {
      rerun = null;
      await pass(next);
      next = rerun;
    }
  })().finally(() => { running = null; });
  return running;
}

async function pass(opts) {
  try {
    if (!ready()) return;
    const why = blockedReason();
    if (why) { setStatus({ state: why, message: '' }); return; }
    if (Date.now() < retryAt && !opts.force) return;
    if (store.takeJournalFailed()) store.updateSync((s) => (s ? { ...s, needFull: true } : s));
    const uid = account();
    await flush(uid, opts.urgent);
    if (opts.pull !== false) {
      const s = store.syncState();
      if (!s) return;
      const full = Boolean(opts.full || s.needFull || !s.lastFullAt || Date.now() - s.lastFullAt > FULL_EVERY_MS || s.build !== BUILD);
      await pull(uid, full);
      await flush(uid, opts.urgent); // anything the pull found newer here
    }
    backoff = 0;
    retryAt = 0;
    setStatus({ state: 'ok', message: '' });
  } catch (e) {
    fail(e);
  } finally {
    scheduleHeld();
  }
}

function fail(e) {
  if (!account()) return; // signed out meanwhile
  const code = codeOf(e);
  if (code === 'blocked' || code === 'permission-denied') {
    setStatus({ state: 'blocked', message: 'This account isn\u2019t allowed by the database rules. Check the owner UID in firestore.rules.' });
    return;
  }
  if (code === 'unauthenticated' || (code.startsWith('auth/') && code !== 'auth/network-request-failed')) {
    setStatus({ state: 'reauth', message: '' });
    return;
  }
  if (!navigator.onLine) { setStatus({ state: 'offline' }); return; }
  const wait = BACKOFF_MS[Math.min(backoff, BACKOFF_MS.length - 1)];
  backoff++;
  retryAt = Date.now() + wait;
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => cycle({ force: true }), wait);
  setStatus({ state: 'error', message: code === 'resource-exhausted' ? 'Today\u2019s free Firebase quota is used up. Changes wait and upload later.' : '' });
}

// ---------------------------------------------------------------------------
// Upload: each chunk is one transaction that reads the stored copies, merges, and writes

function dueUnits(s, urgent) {
  const now = Date.now();
  const due = (r) => urgent || !r.hold || now - r.at >= HOLD_MS;
  const units = [];
  for (const [docId, r] of Object.entries(s.dirty.e)) if (due(r) && !isRejected(s, 'e', docId, r)) units.push({ kind: 'e', key: docId });
  const shards = new Map();
  for (const [id, r] of Object.entries(s.dirty.m)) {
    if (!due(r) || isRejected(s, 'm', id, r)) continue;
    if (!shards.has(id[0])) shards.set(id[0], []);
    shards.get(id[0]).push(id);
  }
  for (const [shard, ids] of shards) units.push({ kind: 'm', key: shard, ids });
  return units;
}

async function flush(uid, urgent = false) {
  for (let round = 0; round < 10; round++) {
    const s = store.syncState();
    if (!s || !s.linked || s.account !== uid) return;
    const units = dueUnits(s, urgent);
    if (!units.length) return;
    const size = Math.max(1, Math.min(DEFAULT_CHUNK, s.chunk || DEFAULT_CHUNK));
    for (let i = 0; i < units.length; i += size) {
      const chunk = units.slice(i, i + size);
      try {
        await commitChunk(uid, chunk);
      } catch (e) {
        const code = codeOf(e);
        if (code !== 'permission-denied' && code !== 'invalid-argument') throw e;
        // A refusal: the account itself, the chunk being too costly for the rules, or one bad document.
        if (!(await canRead(uid))) throw Object.assign(new Error('blocked'), { code: 'blocked' });
        if (chunk.length > 1) {
          store.updateSync((x) => (x ? { ...x, chunk: Math.max(1, chunk.length >> 1) } : x));
          break; // try again in smaller chunks
        }
        reject(chunk[0]);
      }
    }
  }
}

async function canRead(uid) {
  try {
    await fb.F.getDocs(fb.F.query(entriesCol(uid), fb.F.limit(1)));
    return true;
  } catch (e) {
    if (codeOf(e) === 'permission-denied') return false;
    throw e;
  }
}

function reject(unit) {
  store.updateSync((s) => {
    if (!s) return s;
    const keys = unit.kind === 'e' ? [['e', unit.key]] : unit.ids.map((id) => ['m', id]);
    for (const [kind, key] of keys) {
      const rec = s.dirty[kind][key];
      if (!rec) continue;
      const entry = kind === 'e' ? store.entryByDoc(key) : null;
      const what = kind === 'e' ? `\u201c${(entry && entry.title) || key}\u201d` : `The mark on video ${key}`;
      s.rejected[`${kind}:${key}`] = { t: rec.t, message: `${what} was refused by the database, so it stays on this device only.` };
    }
    return s;
  });
  setStatus();
}

async function commitChunk(uid, units) {
  const { F, db } = fb;
  const refOf = (u) => F.doc(db, 'users', uid, u.kind === 'e' ? 'entries' : 'marks', u.key);
  const a = Date.now();
  const results = await F.runTransaction(db, async (tx) => {
    const snaps = await Promise.all(units.map((u) => tx.get(refOf(u))));
    const s = store.syncState(); // read again on every attempt
    if (!s) return []; // signed out meanwhile: write nothing
    const out = [];
    units.forEach((u, i) => {
      const snap = snaps[i];
      if (u.kind === 'e') {
        const rec = s.dirty.e[u.key];
        if (!rec) return;
        const [type, ref] = M.splitDocId(u.key);
        const server = snap.exists() ? M.fromDoc(u.key, snap.data()) : null;
        const local = store.entryByDoc(u.key);
        const r = M.resolveEntry({ type, ref, server, local, base: s.base[u.key] || null, rec });
        if (r.write) tx.set(refOf(u), M.toDoc(r.write, F.serverTimestamp()));
        out.push({ u, r, recT: rec.t, sent: local && type === 'custom' ? M.baseOf(local) : null });
        return;
      }
      const data = snap.exists() ? snap.data() : {};
      const stored = data.m && typeof data.m === 'object' ? data.m : {};
      const patch = {};
      const marks = [];
      for (const id of u.ids) {
        const rec = s.dirty.m[id];
        if (!rec) continue;
        const mine = store.rawMark(id) || { s: '', p: '', t: rec.t };
        const r = M.resolveMark(M.cleanMark(stored[id]), mine);
        if (r.write) patch[id] = { s: r.write.s, p: r.write.p, t: r.write.t };
        marks.push({ id, r, recT: rec.t });
      }
      if (Object.keys(patch).length) tx.set(refOf(u), { m: patch, updatedAt: F.serverTimestamp() }, { merge: true });
      out.push({ u, marks });
    });
    return out;
  });
  afterCommit(results, a, Date.now());
}

function afterCommit(results, a, b) {
  const upserts = [];
  const deletes = [];
  const marks = {};
  const s = store.updateSync((s) => {
    if (!s) return s;
    for (const x of results) {
      if (x.u.kind === 'e') {
        const { u, r, recT, sent } = x;
        if (r.write && b - a <= SAMPLE_MS) commits.set(u.key, { a, b, t: r.write.t });
        const cur = s.dirty.e[u.key];
        if (cur && cur.t === recT) {
          delete s.dirty.e[u.key];
          delete s.rejected[`e:${u.key}`];
          if (r.base === null) delete s.base[u.key];
          else if (r.base) s.base[u.key] = r.base;
          if (r.apply && r.apply.delete) { deletes.push(u.key); s.tomb.e[u.key] = r.apply.t; delete s.base[u.key]; }
          else if (r.apply && r.apply.upsert) upserts.push(r.apply.upsert);
        } else if (sent && (r.write || (r.apply && r.apply.upsert))) {
          // Edited again while this was uploading: the next upload merges that edit with
          // what was just stored, so other devices' additions merged in here are kept.
          s.base[u.key] = sent;
        }
        continue;
      }
      for (const { id, r, recT } of x.marks) {
        const cur = s.dirty.m[id];
        if (!cur || cur.t !== recT) continue;
        delete s.dirty.m[id];
        delete s.rejected[`m:${id}`];
        if (r.apply) {
          marks[id] = r.apply;
          if (!(r.apply.s || r.apply.p)) s.tomb.m[id] = r.apply.t;
        }
      }
    }
    return s;
  });
  if (s) store.applyRemote({ upserts, deletes, marks });
  setStatus();
}

// ---------------------------------------------------------------------------
// Download: everything changed since the last pull (or everything, for a full check)

async function pull(uid, full) {
  const { F } = fb;
  const s0 = store.syncState();
  const since = (col, wm) => (full || !wm
    ? col
    : F.query(col, F.where('updatedAt', '>', F.Timestamp.fromMillis(Math.max(0, wm - OVERLAP_MS)))));
  const [es, ms] = await Promise.all([F.getDocs(since(entriesCol(uid), s0.wm.e)), F.getDocs(since(marksCol(uid), s0.wm.m))]);
  applyPull(es.docs, ms.docs, full);
}

function applyPull(eDocs, mDocs, full) {
  const s = store.syncState();
  if (!s || !s.linked) return;
  const now = Date.now();
  const upserts = [];
  const deletes = [];
  const marks = {};
  const offsets = [];
  let wmE = s.wm.e || 0;
  let wmM = s.wm.m || 0;

  const seenE = new Set();
  for (const d of eDocs) {
    const remote = M.fromDoc(d.id, d.data());
    if (!remote) continue;
    seenE.add(d.id);
    wmE = Math.max(wmE, remote.updatedAt);
    // Only a document still holding this device's own write says when the server stored it.
    const c = commits.get(d.id);
    if (c && remote.updatedAt && remote.t === c.t) offsets.push(remote.updatedAt - (c.a + c.b) / 2);
    if (s.dirty.e[d.id]) continue; // has unsent changes: the next upload merges them
    const local = store.entryByDoc(d.id);
    const act = M.pullEntry(remote, local, s.tomb.e[d.id]);
    if (act === 'apply' && remote.deleted) {
      if (local) deletes.push(d.id);
      s.tomb.e[d.id] = remote.t;
      delete s.base[d.id];
    } else if (act === 'apply') {
      upserts.push(remote);
      delete s.tomb.e[d.id];
      if (remote.type === 'custom') s.base[d.id] = M.baseOf(remote);
    } else if (act === 'requeue') {
      s.dirty.e[d.id] = local ? { t: local.t, at: now } : { t: s.tomb.e[d.id], at: now, del: true };
    } else if (act === 'tomb') {
      s.tomb.e[d.id] = remote.t;
    } else if (remote.type === 'custom' && local && !remote.deleted) {
      s.base[d.id] = M.baseOf(remote);
    }
  }
  commits.clear(); // a later pull would compare them with other devices' writes
  if (full) {
    for (const e of store.entries) {
      const id = docIdOf(e);
      if (!seenE.has(id) && !s.dirty.e[id]) s.dirty.e[id] = { t: e.t, at: now }; // only here: upload it
    }
  }

  const seenM = new Set();
  for (const d of mDocs) {
    const data = d.data();
    const updated = data.updatedAt && data.updatedAt.toMillis ? data.updatedAt.toMillis() : 0;
    wmM = Math.max(wmM, updated);
    const stored = data.m && typeof data.m === 'object' ? data.m : {};
    for (const [id, raw] of Object.entries(stored)) {
      const remote = M.cleanMark(raw);
      if (!remote) continue;
      seenM.add(id);
      if (s.dirty.m[id]) continue;
      const local = store.rawMark(id);
      const act = M.pullMark(remote, local, s.tomb.m[id]);
      if (act === 'apply') {
        marks[id] = remote;
        if (remote.s || remote.p) delete s.tomb.m[id];
        else s.tomb.m[id] = remote.t;
      } else if (act === 'requeue') {
        s.dirty.m[id] = local ? { t: local.t, at: now } : { t: s.tomb.m[id], at: now, del: true };
      } else if (act === 'tomb') {
        s.tomb.m[id] = remote.t;
      }
    }
  }
  if (full) {
    for (const [id, m] of Object.entries(store.allMarks())) {
      if (!seenM.has(id) && !s.dirty.m[id]) s.dirty.m[id] = { t: m.t, at: now };
    }
  }

  if (offsets.length) {
    // How far this device's clock is from the server's, from the times of its own writes.
    offsets.sort((x, y) => x - y);
    const est = offsets[offsets.length >> 1];
    s.offset = Math.abs(est) < 3000 ? 0 : Math.round(Math.max(-MAX_OFFSET, Math.min(MAX_OFFSET, est)));
  }
  s.wm = { e: wmE, m: wmM };
  s.lastPullAt = now;
  if (full) { s.lastFullAt = now; s.needFull = false; s.build = BUILD; }
  store.updateSync(() => s);
  store.applyRemote({ upserts, deletes, marks });
}

// ---------------------------------------------------------------------------
// Signing in and out

function authMessage(e) {
  const code = codeOf(e);
  if (/invalid-credential|wrong-password|user-not-found|invalid-login/.test(code)) return 'Wrong email or password.';
  if (code === 'auth/invalid-email') return 'That email address doesn\u2019t look right.';
  if (code === 'auth/missing-password') return 'Enter your password.';
  if (code === 'auth/too-many-requests') return 'Too many tries. Wait a few minutes, then try again.';
  if (code === 'auth/network-request-failed') return 'You\u2019re offline, or Firebase couldn\u2019t be reached.';
  if (code === 'auth/user-disabled') return 'This account has been turned off in the Firebase console.';
  if (code === 'auth/operation-not-allowed') return 'Email and password sign-in isn\u2019t turned on in this Firebase project.';
  if (code === 'auth/api-key-not-valid' || code === 'auth/invalid-api-key') return 'The Firebase settings in firebase-config.js aren\u2019t right.';
  return `Sign-in didn\u2019t work${code ? ` (${code})` : ''}.`;
}

async function readCloud(uid) {
  const { F } = fb;
  const [es, ms] = await Promise.all([F.getDocs(entriesCol(uid)), F.getDocs(marksCol(uid))]);
  const entries = new Map();
  let wmE = 0;
  let wmM = 0;
  for (const d of es.docs) {
    const r = M.fromDoc(d.id, d.data());
    if (!r) continue;
    entries.set(d.id, r);
    wmE = Math.max(wmE, r.updatedAt);
  }
  const marks = {};
  for (const d of ms.docs) {
    const data = d.data();
    if (data.updatedAt && data.updatedAt.toMillis) wmM = Math.max(wmM, data.updatedAt.toMillis());
    for (const [id, raw] of Object.entries(data.m && typeof data.m === 'object' ? data.m : {})) {
      const m = M.cleanMark(raw);
      if (m) marks[id] = m;
    }
  }
  return { entries, marks, wmE, wmM };
}

async function signIn(email, password) {
  const why = blockedReason();
  if (why === 'update') throw new Error('This copy of My Tube is out of date. Reload it, then sign in.');
  if (why === 'off') throw new Error('Sync is turned off in this version of the app.');
  if (why) throw new Error('Sync isn\u2019t set up yet.');
  if (!navigator.onLine) throw new Error('You\u2019re offline. Connect to the internet and try again.');
  wire();
  try {
    await loadFirebase();
  } catch {
    throw new Error('The sign-in code couldn\u2019t be loaded. Check your connection and try again.');
  }
  const before = fb.auth.currentUser;
  let done = false;
  try {
    let cred;
    try {
      // Kept in memory until this device is linked, so a sign-in abandoned halfway (the page
      // closed while the combine question was open) leaves nothing behind.
      await fb.A.setPersistence(fb.auth, fb.A.inMemoryPersistence);
      cred = await fb.A.signInWithEmailAndPassword(fb.auth, email.trim(), password);
    } catch (e) {
      throw new Error(authMessage(e));
    }
    const res = await link(cred.user);
    done = Boolean(res && (res.linked || res.relinked));
    return res;
  } finally {
    if (!done) await abandonSignIn(before);
  }
}

/**
 * After a sign-in that didn't end with this device linked: drop a new sign-in it didn't keep,
 * and go back to saved sign-ins, so a sign-in this tab had is kept (it was moved into memory)
 * and this tab follows sign-ins and sign-outs in other tabs again.
 */
async function abandonSignIn(before) {
  try {
    const cur = fb.auth.currentUser;
    if (cur && (!before || cur.uid !== before.uid)) await fb.A.signOut(fb.auth);
    await fb.A.setPersistence(fb.auth, fb.A.browserLocalPersistence);
  } catch {}
}

/** First sign-in on this device: combine its library with the synced one. */
async function link(user) {
  const prev = store.syncState();
  if (prev && prev.account === user.uid) {
    // Signed in again after "Sign out, keep the library": changes made meanwhile were journalled.
    await keepSignedIn();
    store.updateSync((s) => ({ ...s, linked: true, email: user.email || s.email, needFull: true }));
    knownAccount = user.uid;
    if (await claimLeader()) await cycle({ full: true, force: true });
    else { setStatus({ state: 'other-tab' }); askLeader({ full: true }); }
    return { relinked: true };
  }

  setStatus({ state: 'connecting', message: '' });
  let cloud;
  try {
    cloud = await readCloud(user.uid);
  } catch (e) {
    await fb.A.signOut(fb.auth).catch(() => {});
    setStatus({ state: 'signed-out' });
    throw new Error(codeOf(e) === 'permission-denied'
      ? 'This account isn\u2019t allowed by the database rules. Check the owner UID in firestore.rules.'
      : 'Your synced library couldn\u2019t be read. Check your connection and try again.');
  }
  const snapshot = () => ({ entries: store.entries.map((e) => ({ ...e, videos: [...e.videos] })), marks: store.allMarks() });
  const plan = M.linkPlan(snapshot(), cloud);
  let choice;
  if (plan.cloudEmpty) choice = { mode: 'merge', keep: new Set(plan.localOnly.map((x) => x.docId)), marks: true };
  else if (plan.localEmpty) choice = { mode: 'cloud' };
  else choice = await hooks.askLink(plan);
  if (!choice || choice.mode === 'cancel') {
    await fb.A.signOut(fb.auth).catch(() => {});
    setStatus({ state: 'signed-out' });
    return { cancelled: true };
  }

  const local = snapshot(); // anything added while the question was open counts as kept
  if (choice.mode === 'merge') {
    const asked = new Set(plan.localOnly.map((x) => x.docId));
    choice = { ...choice, keep: new Set([...(choice.keep || []), ...local.entries.map(docIdOf).filter((id) => !asked.has(id))]) };
  }
  const now = Date.now();
  const res = M.linkResult(local, cloud, choice, now);
  const state = {
    v: 1,
    account: user.uid,
    email: user.email || '',
    linked: true,
    linkedAt: now,
    wm: { e: cloud.wmE, m: cloud.wmM },
    dirty: { e: {}, m: {} },
    tomb: res.tomb,
    base: res.base,
    offset: 0,
    rejected: {},
    chunk: DEFAULT_CHUNK,
    lastPullAt: now,
    lastFullAt: now,
    build: BUILD,
  };
  for (const { docId, t } of res.dirtyE) state.dirty.e[docId] = { t, at: now };
  for (const { id, t } of res.dirtyM) state.dirty.m[id] = { t, at: now };
  await keepSignedIn(); // before other tabs see the device linked, so they find the sign-in
  store.updateSync(() => state);
  knownAccount = user.uid;
  store.applyRemote({ upserts: res.upserts, deletes: res.deletes, marks: res.marks });
  setStatus({ state: 'connecting' });
  if (await claimLeader()) await cycle({ pull: false, force: true });
  else setStatus({ state: 'other-tab' });
  return { linked: true, plan, mode: choice.mode };
}

async function signOut({ keep = true } = {}) {
  // First try to send what's waiting, from this tab or through the one that syncs (which uses
  // its own sign-in, so this tab needn't have one).
  if (account() && navigator.onLine && !ready() && !leader && waitingIn(store.syncState())) {
    try { await connect(); } catch {} // no tab syncing: this one may take over
  }
  if (ready()) {
    try { await cycle({ pull: false, urgent: true, force: true }); } catch {}
  } else if (account() && !leader && navigator.onLine && waitingIn(store.syncState())) {
    await viaLeader({ urgent: true, pull: false }, () => !waitingIn(store.syncState()), 12000);
  }
  if (keep) {
    // Keep the account on record and keep journalling, so signing in again later uploads
    // just what changed instead of merging (which could bring back things you deleted).
    store.updateSync((s) => (s ? { ...s, linked: false } : s));
  } else {
    store.updateSync(() => null);
    store.clearLocal();
  }
  // Sign out of Firebase too, even if this page never loaded it (opened offline, say):
  // the service worker keeps the SDK, and signing out needs no network.
  try {
    await loadFirebase();
    await fb.A.signOut(fb.auth);
  } catch {}
  await forgetFirebaseSession(apiKey()); // also one another tab saved, if this tab's sign-in was in memory
  clearTimeout(flushTimer);
  clearTimeout(heldTimer);
  clearTimeout(retryTimer);
  setStatus({ state: 'signed-out', message: '' });
}

async function resetPassword(email) {
  const why = blockedReason();
  if (why) throw new Error(why === 'update' ? 'This copy of My Tube is out of date. Reload it and try again.' : 'Sync isn\u2019t set up yet.');
  try {
    await loadFirebase();
    await fb.A.sendPasswordResetEmail(fb.auth, email.trim());
  } catch (e) {
    throw new Error(codeOf(e) ? authMessage(e) : 'The reset email couldn\u2019t be sent. Check your connection.');
  }
}

async function syncNow() {
  const why = blockedReason();
  if (why) { setStatus({ state: why }); return status; }
  if (!account()) { setStatus({ state: 'signed-out' }); return status; }
  store.updateSync((s) => (s ? { ...s, rejected: {}, chunk: DEFAULT_CHUNK } : s));
  backoff = 0;
  retryAt = 0;
  if (!fb || !fb.auth.currentUser) await connect();
  if (!fb || !fb.auth.currentUser || !account()) return status;
  if (!leader) {
    const before = store.syncState()?.lastPullAt || 0;
    await viaLeader({ full: true }, () => (store.syncState()?.lastPullAt || 0) > before, 20000);
    setStatus();
    return status;
  }
  await cycle({ full: true, force: true });
  return status;
}

export const sync = {
  BUILD,
  start,
  status: () => status,
  subscribe(fn) { listeners.add(fn); fn(status); return () => listeners.delete(fn); },
  signIn,
  signOut,
  resetPassword,
  syncNow,
};
