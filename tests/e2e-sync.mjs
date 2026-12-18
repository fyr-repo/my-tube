// Two devices, end to end. Two headless Chrome profiles run the real app, served from a
// throwaway copy of site/, against the Firebase Auth and Firestore emulators, and the test
// checks that the two libraries meet. Run from the repo root (needs Java 25+, Node 24.12+,
// python3 and Google Chrome):
//
//   tests/node_modules/.bin/firebase emulators:exec --only auth,firestore --project demo-mytube 'node tests/e2e-sync.mjs'
//
// E2E_SHOTS=<dir> also saves phone-size screenshots of the sync screens there.

import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, cpSync, readFileSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { merge3 } from '../site/merge.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TMP = mkdtempSync(join(tmpdir(), 'mytube-e2e-sync-'));
const SITE = join(TMP, 'site');
cpSync(join(ROOT, 'site'), SITE, { recursive: true });
const SHOTS = process.env.E2E_SHOTS || '';
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const PORT = Number(process.env.E2E_PORT || 8790);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const APP = `${ORIGIN}/?emulator=1`;
const PROJECT = 'demo-mytube';
const FS = 'http://127.0.0.1:8080';
const AUTH = 'http://127.0.0.1:9099';
const OWNER = 'owner-test';
const EMAIL = 'owner@example.com';
const PASSWORD = 'correct horse battery staple';
const CHROME = process.env.CHROME || 'google-chrome';
const CDP = { A: 9360, B: 9361 };

// Video IDs (11 characters, like YouTube's)
const V1 = 'AlphaVid001';
const V2 = 'BetaVid0002';
const V3 = 'GammaVid003';
const [a, b, c, d, e, f, g] = ['A001', 'B002', 'C003', 'D004', 'E005', 'F006', 'G007'].map((x) => `PlayVid${x}`);
const X = 'ImportVid06';
const W = 'WideVid0007';
const Y = 'YoungVid008';
const Z = 'ZetaVid0009';
const Q = 'QuietVid010';
const hasSession = `Object.keys(localStorage).some((k) => k.startsWith('firebase:authUser:'))`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
let step = '';
function check(name, ok, detail = '') {
  results.push({ name: `${step} ${name}`, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${step} ${name}${detail && !ok ? `\n      ${detail}` : ''}`);
}
const section = (s) => { step = s; console.log(`\n## ${s}`); };

// ---------------------------------------------------------------------------
// Emulators (REST, as the admin "owner" token, which skips the rules)

const RULES = readFileSync(join(ROOT, 'firestore.rules'), 'utf8');
async function loadRules(owner = OWNER, edit = (r) => r) {
  return putRules(edit(RULES.replace(/uid == '[^']*'; \/\/ the owner/, `uid == '${owner}'; // the owner`)));
}
async function putRules(content) {
  const r = await fetch(`${FS}/emulator/v1/projects/${PROJECT}:securityRules`, {
    method: 'PUT', headers: { Authorization: 'Bearer owner' },
    body: JSON.stringify({ rules: { files: [{ name: 'firestore.rules', content }] } }),
  });
  if (!r.ok) throw new Error(`loading rules: ${r.status} ${await r.text()}`);
}
async function resetEmulators() {
  await fetch(`${FS}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`, { method: 'DELETE' });
  await fetch(`${AUTH}/emulator/v1/projects/${PROJECT}/accounts`, { method: 'DELETE' });
  const r = await fetch(`${AUTH}/identitytoolkit.googleapis.com/v1/projects/${PROJECT}/accounts`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer owner' },
    body: JSON.stringify({ localId: OWNER, email: EMAIL, password: PASSWORD }),
  });
  if (!r.ok) throw new Error(`creating the owner: ${r.status} ${await r.text()}`);
}
function decode(v) {
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('nullValue' in v) return null;
  if ('timestampValue' in v) return Date.parse(v.timestampValue);
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(decode);
  if ('mapValue' in v) return fieldsOf(v.mapValue.fields || {});
  return undefined;
}
const fieldsOf = (f) => Object.fromEntries(Object.entries(f).map(([k, v]) => [k, decode(v)]));
async function cloud() {
  const list = async (col) => {
    const r = await fetch(`${FS}/v1/projects/${PROJECT}/databases/(default)/documents/users/${OWNER}/${col}?pageSize=1000`, { headers: { Authorization: 'Bearer owner' } });
    if (!r.ok) throw new Error(`reading ${col}: ${r.status}`);
    const j = await r.json();
    return (j.documents || []).map((x) => ({ id: x.name.split('/').pop(), updateTime: x.updateTime, ...fieldsOf(x.fields || {}) }));
  };
  const entries = Object.fromEntries((await list('entries')).map((x) => [x.id, x]));
  const marks = {};
  for (const x of await list('marks')) Object.assign(marks, x.m || {});
  return { entries, marks };
}
async function waitCloud(pred, label, timeout = 30000) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    last = await cloud();
    if (pred(last)) return last;
    await sleep(500);
  }
  throw new Error(`timed out waiting for the cloud: ${label}`);
}
const live = (cl) => Object.keys(cl.entries).filter((id) => !cl.entries[id].deleted).sort();

// ---------------------------------------------------------------------------
// Chrome, through the DevTools protocol

const procs = [];
const allProblems = [];

class Tab {
  constructor(name, port, target) {
    this.name = name;
    this.port = port;
    this.targetId = target.id;
    this.wsUrl = target.webSocketDebuggerUrl;
    this.msg = 0;
    this.pending = new Map();
    this.waiters = [];
    this.handlers = new Map();
    this.requests = [];
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = rej; });
    this.ws.onmessage = (ev) => this.onMessage(JSON.parse(ev.data));
    await this.send('Page.enable');
    await this.send('Runtime.enable');
    await this.send('Network.enable');
    return this;
  }

  onMessage(m) {
    if (m.id && this.pending.has(m.id)) { this.pending.get(m.id)(m); this.pending.delete(m.id); return; }
    if (m.method === 'Runtime.exceptionThrown') {
      allProblems.push({ tab: this.name, step, kind: 'exception', text: m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text });
    }
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      allProblems.push({ tab: this.name, step, kind: 'console.error', text: m.params.args.map((x) => x.value ?? x.description).join(' ') });
    }
    if (m.method === 'Network.requestWillBeSent') this.requests.push({ url: m.params.request.url, method: m.params.request.method, at: Date.now() });
    for (const w of [...this.waiters]) if (w.method === m.method) { this.waiters.splice(this.waiters.indexOf(w), 1); w.resolve(m.params); }
    const h = this.handlers.get(m.method);
    if (h) h(m.params);
  }

  on(method, fn) { this.handlers.set(method, fn); }
  off(method) { this.handlers.delete(method); }
  once(method) { return new Promise((resolve) => this.waiters.push({ method, resolve })); }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.msg;
      this.pending.set(id, (m) => (m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result)));
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`${this.name}: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}\n${expression.slice(0, 300)}`);
    return r.result.value;
  }

  async waitFor(expression, timeout = 30000, label = expression) {
    const start = Date.now();
    let lastErr = '';
    while (Date.now() - start < timeout) {
      try { const v = await this.evaluate(expression); if (v) return v; } catch (err) { lastErr = err.message; }
      await sleep(250);
    }
    throw new Error(`${this.name}: timed out waiting for ${label}${lastErr ? ` (${lastErr.split('\n')[0]})` : ''}`);
  }

  async nav(url) { const loaded = this.once('Page.loadEventFired'); await this.send('Page.navigate', { url }); await loaded; await this.booted(); }
  async reload() { const loaded = this.once('Page.loadEventFired'); await this.send('Page.reload', {}); await loaded; await this.booted(); }
  booted() { return this.waitFor(`document.getElementById('library') && document.getElementById('library').children.length > 0`, 15000, 'the library to render'); }

  click(sel) {
    return this.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) throw new Error('no ${sel.replace(/'/g, '')}'); el.click(); return true; })()`);
  }

  /** Runs code in the page with the app's own store (the same module instance app.js uses). */
  st(code) { return this.evaluate(`(async () => { const { store } = await import('./store.js'); ${code} })()`); }
  syncState() { return this.evaluate(`JSON.parse(localStorage.getItem('mytube.sync') || 'null')`); }
  statusLine() { return this.evaluate(`document.getElementById('backup-status') ? document.getElementById('backup-status').textContent : ''`); }

  async snapshot() {
    return this.st(`return {
      entries: store.entries.map((x) => ({ id: x.type + '_' + x.ref, title: x.title, category: x.category, videos: x.videos })),
      marks: Object.fromEntries(Object.entries(store.allMarks()).sort().map(([id, m]) => [id, (m.s || '') + '/' + (m.p || '')])),
    };`);
  }
  docIds() { return this.st(`return store.entries.map((x) => x.type + '_' + x.ref).sort();`); }
  playlist() { return this.st(`const p = store.entries.find((x) => x.type === 'custom'); return p ? { uid: p.uid, ref: p.ref, title: p.title, videos: p.videos } : null;`); }
  uidOf(ref) { return this.st(`const x = store.entries.find((x) => x.ref === ${JSON.stringify(ref)}); return x ? x.uid : null;`); }

  /** Waits until nothing is waiting to upload (keys the database refused don't count). */
  idle(timeout = 30000) {
    return this.waitFor(`(() => {
      const s = JSON.parse(localStorage.getItem('mytube.sync') || 'null');
      if (!s) return false;
      const left = [...Object.keys(s.dirty.e).map((k) => 'e:' + k), ...Object.keys(s.dirty.m).map((k) => 'm:' + k)];
      return left.every((k) => s.rejected[k]);
    })()`, timeout, 'uploads to finish');
  }

  /** Asks for a sync pass now (as coming back online does) and waits for its pull. */
  async pull(timeout = 30000) {
    const before = (await this.syncState())?.lastPullAt || 0;
    await this.evaluate(`window.dispatchEvent(new Event('online')); true`);
    await this.waitFor(`(JSON.parse(localStorage.getItem('mytube.sync') || 'null')?.lastPullAt || 0) > ${before}`, timeout, 'a pull');
    await this.idle(timeout);
  }

  async offline(on) {
    await this.send('Network.emulateNetworkConditions', { offline: on, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await this.waitFor(`navigator.onLine === ${!on}`, 5000, `navigator.onLine to be ${!on}`);
  }

  async closeDialogs() { await this.evaluate(`document.querySelectorAll('dialog[open]').forEach((x) => x.close()); true`); }
  async openSettings() {
    await this.closeDialogs();
    await this.click('#menu-btn');
    await this.click('#menu [data-action=settings]');
    await this.waitFor(`document.getElementById('settings-dialog').open`, 5000, 'Settings to open');
    await this.waitFor(`document.getElementById('sync-info').textContent.length > 0`, 5000, 'the sync box');
  }
  async signIn(password = PASSWORD) {
    await this.openSettings();
    await this.waitFor(`!document.getElementById('sync-signin').hidden`, 5000, 'the Sign in button');
    await this.click('#sync-signin');
    await this.waitFor(`document.getElementById('signin-dialog').open`, 5000, 'the sign-in dialog');
    await this.evaluate(`document.getElementById('signin-email').value = ${JSON.stringify(EMAIL)}; document.getElementById('signin-password').value = ${JSON.stringify(password)}; true`);
    if (password === PASSWORD) await this.shot('signin-dialog');
    await this.click('#signin-submit');
  }
  watchDialogs() {
    return this.evaluate(`(() => {
      window.__opened = [];
      const show = HTMLDialogElement.prototype.showModal;
      HTMLDialogElement.prototype.showModal = function () { window.__opened.push(this.id); return show.call(this); };
      return true;
    })()`);
  }
  toast() { return this.evaluate(`document.getElementById('toast').hidden ? '' : document.getElementById('toast').textContent`); }
  fsRequests(since = 0) { return this.requests.filter((r) => r.at >= since && r.method !== 'OPTIONS' && r.url.startsWith(`${FS}/`)); }

  async setFile(selector, path) {
    const { root } = await this.send('DOM.getDocument', { depth: 1 });
    const { nodeId } = await this.send('DOM.querySelector', { nodeId: root.nodeId, selector });
    await this.send('DOM.setFileInputFiles', { nodeId, files: [path] });
  }
  async shot(name) {
    if (!SHOTS) return;
    await sleep(450); // let the sheet finish sliding in
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(SHOTS, `sync-${name}.png`), Buffer.from(data, 'base64'));
  }
}

function startChrome(name, port) {
  const p = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    `--user-data-dir=${join(TMP, `profile-${name}`)}`, `--remote-debugging-port=${port}`,
    '--window-size=390,844', 'about:blank',
  ], { stdio: 'ignore' });
  procs.push(p);
}
async function firstTab(name, port) {
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const page = list.find((t) => t.type === 'page');
      if (page) return new Tab(name, port, page).connect();
    } catch {}
    await sleep(250);
  }
  throw new Error(`Chrome for ${name} didn't start`);
}
async function newTab(name, port) {
  const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
  return new Tab(name, port, target).connect();
}

// ---------------------------------------------------------------------------

const server = spawn('python3', ['-m', 'http.server', String(PORT), '-d', SITE, '--bind', '127.0.0.1'], { stdio: 'ignore' });
procs.push(server);
startChrome('A', CDP.A);
startChrome('B', CDP.B);

let A;
let B;
try {
  await loadRules();
  await resetEmulators();
  for (let i = 0; i < 40; i++) { try { if ((await fetch(`${ORIGIN}/index.html`)).ok) break; } catch {} await sleep(250); }
  A = await firstTab('A', CDP.A);
  B = await firstTab('B', CDP.B);

  // -------------------------------------------------------------------------
  section('1. Signed out');
  await A.nav(APP);
  await A.st(`
    store.add([
      { type: 'video', ref: '${V1}', title: 'Alpha video', channel: 'Alpha channel', videos: ['${V1}'] },
      { type: 'video', ref: '${V3}', title: 'Gamma video', channel: 'Gamma channel', videos: ['${V3}'] },
    ]);
    const p = store.createPlaylist('Road trip');
    store.addToPlaylist(p.uid, ['${a}', '${b}', '${c}', '${d}']);
    store.setMark('${V1}', { status: 'pending', priority: 'high' });
    return true;`);
  await A.openSettings();
  await A.shot('settings-signed-out');
  check('Settings offers Sign in', await A.evaluate(`!document.getElementById('sync-signin').hidden && document.getElementById('sync-now').hidden`));
  await A.closeDialogs();
  await A.reload();
  const outside = A.requests.filter((r) => /gstatic\.com|googleapis\.com|127\.0\.0\.1:(8080|9099)/.test(r.url));
  check('no requests to Google or Firebase', outside.length === 0, outside.map((r) => r.url).join('\n      '));
  check('nothing is journalled', (await A.evaluate(`localStorage.getItem('mytube.sync')`)) === null);
  check('the library shows its 3 entries', (await A.evaluate(`document.querySelectorAll('#library .item').length`)) === 3);

  // A device that has signed in, but sync.js can't be loaded: the app still opens.
  await B.nav(APP);
  await B.send('Network.setBypassServiceWorker', { bypass: true });
  await B.send('Fetch.enable', { patterns: [{ urlPattern: '*/sync.js*' }] });
  B.on('Fetch.requestPaused', (p) => B.send('Fetch.fulfillRequest', {
    requestId: p.requestId, responseCode: 404, responseHeaders: [{ name: 'Content-Type', value: 'text/plain' }], body: Buffer.from('gone').toString('base64'),
  }).catch(() => {}));
  await B.evaluate(`localStorage.setItem('mytube.sync', JSON.stringify({ v: 1, account: 'nobody', email: 'nobody@example.com', linked: true,
    wm: { e: 0, m: 0 }, dirty: { e: {}, m: {} }, tomb: { e: {}, m: {} }, base: {}, offset: 0, rejected: {}, chunk: 10 })); true`);
  await B.reload();
  await B.waitFor(`/sync is paused/.test(document.getElementById('backup-status').textContent)`, 10000, 'the paused line');
  check('a broken sync.js still renders the app, with "sync is paused"', /sync is paused/.test(await B.statusLine()), await B.statusLine());
  await B.send('Fetch.disable');
  B.off('Fetch.requestPaused');
  await B.send('Network.setBypassServiceWorker', { bypass: false });
  await B.evaluate(`localStorage.clear(); true`);
  await B.reload();

  // -------------------------------------------------------------------------
  section('2. Linking two devices');
  await A.watchDialogs();
  await A.signIn();
  await A.waitFor(`/Signed in/.test(document.getElementById('toast').textContent)`, 30000, 'the signed-in toast');
  await A.idle();
  check('the first device links without asking', !(await A.evaluate(`window.__opened.includes('link-dialog')`)));
  let cl = await cloud();
  check('its library is uploaded', live(cl).length === 3 && cl.marks[V1]?.s === 'pending' && cl.marks[V1]?.p === 'high', JSON.stringify(live(cl)));
  await A.waitFor(`/synced/i.test(document.getElementById('sync-info').textContent)`, 10000, 'Settings to say synced');
  check('Settings shows the account and Sync now / Sign out', await A.evaluate(`document.getElementById('sync-info').textContent.includes('${EMAIL}') && !document.getElementById('sync-now').hidden && !document.getElementById('sync-signout').hidden`));
  await A.shot('settings-signed-in');
  await A.closeDialogs();
  check('the library line shows the sync status', /synced/.test(await A.statusLine()), await A.statusLine());

  await B.st(`
    store.add([
      { type: 'video', ref: '${V1}', title: 'Alpha video', channel: 'Alpha channel', videos: ['${V1}'], category: 'Music' },
      { type: 'video', ref: '${V2}', title: 'Beta video', channel: 'Beta channel', videos: ['${V2}'] },
    ]);
    store.setMark('${V2}', { status: 'completed' });
    return true;`);
  const B2 = await newTab('B2', CDP.B); // open before B signs in
  await B2.nav(APP);
  await B2.signIn('not the password'); // a failed attempt in this tab first
  await B2.waitFor(`/Wrong email or password/.test(document.getElementById('signin-status').textContent)`, 20000, 'the wrong-password message');
  check('a wrong password says so', true);
  await B2.closeDialogs();
  await B.signIn();
  await B.waitFor(`document.getElementById('link-dialog').open`, 30000, 'the link dialog');
  check('the second device asks how to combine', true);
  check('until the device is linked, the sign-in isn\u2019t stored', !(await B.evaluate(hasSession)));
  const linkInfo = await B.evaluate(`({
    summary: document.getElementById('link-summary').textContent,
    items: [...document.querySelectorAll('#link-list .save-name')].map((x) => x.textContent),
    marksRow: !document.getElementById('link-marks-row').hidden,
    marksLabel: document.getElementById('link-marks-label').textContent,
  })`);
  check('it lists only the entry the synced library lacks', JSON.stringify(linkInfo.items) === JSON.stringify(['Beta video']), JSON.stringify(linkInfo));
  check('it offers this device\u2019s 1 mark', linkInfo.marksRow && /\(1\)/.test(linkInfo.marksLabel), linkInfo.marksLabel);
  check('it summarises both sides', /This device has 2 entries/.test(linkInfo.summary) && /synced library has 3 entries/.test(linkInfo.summary), linkInfo.summary);
  await B.shot('link-dialog');
  await B.click('input[name=link-mode][value=merge]');
  await B.click('#link-continue');
  await B.waitFor(`/Signed in/.test(document.getElementById('toast').textContent)`, 30000, 'the signed-in toast');
  await B.idle();
  check('once linked, it is', await B.evaluate(hasSession));
  await B2.waitFor(`/synced/.test(document.getElementById('backup-status').textContent)`, 20000, 'the other tab to start syncing');
  check('a tab opened before signing in starts syncing too, even after a failed sign-in there', /synced/.test(await B2.statusLine()), await B2.statusLine());
  await fetch(`http://127.0.0.1:${CDP.B}/json/close/${B2.targetId}`);
  B2.ws.close();
  await A.pull();
  let sa = await A.snapshot();
  let sb = await B.snapshot();
  check('both devices have the same library', JSON.stringify(sa) === JSON.stringify(sb), `${JSON.stringify(sa)}\n      ${JSON.stringify(sb)}`);
  check('it has all 4 entries and both marks', sa.entries.length === 4 && Object.keys(sa.marks).length === 2, JSON.stringify(sa));

  // -------------------------------------------------------------------------
  section('3. Offline reorder vs. remove + add');
  const P = await A.playlist();
  check('the playlist starts as a, b, c, d on both', JSON.stringify(P.videos) === JSON.stringify([a, b, c, d]) && JSON.stringify((await B.playlist()).videos) === JSON.stringify([a, b, c, d]));
  await A.offline(true);
  await B.st(`store.removeFromPlaylist('${P.uid}', '${b}'); store.addToPlaylist('${P.uid}', ['${e}']); return true;`);
  await B.idle(25000);
  await A.st(`for (let i = 0; i < 3; i++) store.moveInPlaylist('${P.uid}', '${d}', -1); return true;`);
  const expected3 = merge3([a, b, c, d], [d, a, b, c], [a, c, d, e], true);
  await A.offline(false);
  await A.idle();
  await A.pull();
  await B.pull();
  const pa3 = (await A.playlist()).videos;
  const pb3 = (await B.playlist()).videos;
  check(`both get ${expected3.map((x) => x[7]).join(', ')} (the removal, the addition and the later reorder)`, JSON.stringify(pa3) === JSON.stringify(expected3) && JSON.stringify(pb3) === JSON.stringify(expected3), `${pa3} / ${pb3}`);

  // -------------------------------------------------------------------------
  section('4. Additions to one playlist on both devices at once');
  await Promise.all([
    A.st(`store.addToPlaylist('${P.uid}', ['${f}']); return true;`),
    B.st(`store.addToPlaylist('${P.uid}', ['${g}']); return true;`),
  ]);
  await Promise.all([A.idle(), B.idle()]);
  await A.pull();
  await B.pull();
  const pa4 = (await A.playlist()).videos;
  const pb4 = (await B.playlist()).videos;
  check('both additions are kept, in the same order on both', pa4.includes(f) && pa4.includes(g) && JSON.stringify(pa4) === JSON.stringify(pb4), `${pa4} / ${pb4}`);

  // -------------------------------------------------------------------------
  section('5. Deleting vs. editing');
  const v1uid = await B.uidOf(V1);
  await B.st(`store.update('${v1uid}', { category: 'Edited on B' }); return true;`);
  await B.idle();
  await A.st(`store.remove('${v1uid}'); return true;`);
  await A.idle(25000);
  await B.pull();
  cl = await cloud();
  check('a delete after an edit wins', !(await B.docIds()).includes(`video_${V1}`) && cl.entries[`video_${V1}`]?.deleted === true);

  const v2uid = await A.uidOf(V2);
  await A.st(`store.remove('${v2uid}'); return true;`);
  await sleep(1000);
  await B.st(`store.update('${v2uid}', { category: 'Kept by B' }); return true;`);
  await B.idle();
  await A.idle(25000);
  const v2a = await A.st(`const x = store.entries.find((x) => x.ref === '${V2}'); return x ? x.category : null;`);
  cl = await cloud();
  check('an edit after a delete wins, and the entry comes back', v2a === 'Kept by B' && cl.entries[`video_${V2}`]?.deleted === false, `A has ${v2a}`);

  const v3uid = await A.uidOf(V3);
  const v3before = (await cloud()).entries[`video_${V3}`].updateTime;
  await A.click(`.item[data-uid="${v3uid}"] .item-actions button[title="Remove"]`);
  await A.waitFor(`document.querySelector('#toast .toast-action')`, 3000, 'the Undo button');
  await sleep(800);
  await A.click('#toast .toast-action');
  await sleep(12500);
  await A.idle();
  cl = await cloud();
  check('delete + Undo within 10 s writes nothing', cl.entries[`video_${V3}`].updateTime === v3before && cl.entries[`video_${V3}`].deleted === false);
  check('and the entry is still here', (await A.docIds()).includes(`video_${V3}`));

  // -------------------------------------------------------------------------
  section('6. Replace imports');
  const backupOf = async (tab, entries, marks = {}) => {
    const data = await tab.st(`return store.backupData();`);
    const pl = data.entries.find((x) => x.type === 'custom');
    return { app: 'my-tube', version: 2, exportedAt: new Date().toISOString(), entries: [...entries, pl], marks };
  };
  const video = (ref, title) => ({ type: 'video', ref, category: '', title, channel: 'Someone', videos: [ref], fetchedAt: Date.now(), addedAt: Date.now() });
  const before6 = await A.snapshot();
  writeFileSync(join(TMP, 'backup-x.json'), JSON.stringify(await backupOf(A, [video(X, 'Imported video')])));
  // Just before, B deletes Gamma and changes Beta's mark. A hasn't seen either when it imports.
  const v3onB = await B.uidOf(V3);
  await B.st(`store.remove('${v3onB}'); store.setMark('${V2}', { status: 'pending' }); return true;`);
  await A.setFile('#import-file', join(TMP, 'backup-x.json'));
  await A.waitFor(`document.getElementById('import-dialog').open`, 5000, 'the import dialog');
  check('Replace warns that it applies to every signed-in device', await A.evaluate(`!document.getElementById('import-sync-note').hidden && /all your signed-in devices/.test(document.getElementById('import-replace-note').textContent)`));
  await A.shot('import-replace');
  await A.click('#import-replace');
  const importedAt = Date.now();
  check('the import replaced the library here', JSON.stringify(await A.docIds()) === JSON.stringify([`custom_${P.ref}`, `video_${X}`].sort()));
  await B.st(`store.add([{ type: 'video', ref: '${W}', title: 'Added on B', channel: 'Someone', videos: ['${W}'] }]); return true;`);
  await sleep(2500); // B uploads its addition and mark
  check('(the Undo is still on screen)', Date.now() - importedAt < 7500 && /Undo/.test(await A.toast()));
  await A.click('#toast .toast-action');
  await B.idle(25000); // and, after its 10 s hold, the deletion
  await A.idle(25000);
  await A.pull(); // what opening the app, or the next minute, does
  await B.pull();
  sa = await A.snapshot();
  sb = await B.snapshot();
  const want6 = [...before6.entries.map((x) => x.id).filter((x) => x !== `video_${V3}`), `video_${W}`].sort();
  const wantMarks6 = Object.fromEntries(Object.entries({ ...before6.marks, [V2]: 'pending/' }).sort());
  check('after Undo, both devices agree', JSON.stringify(sa) === JSON.stringify(sb), `${JSON.stringify(sa)}\n      ${JSON.stringify(sb)}`);
  check('Undo restores the library', JSON.stringify(sa.entries.map((x) => x.id).sort()) === JSON.stringify(want6), JSON.stringify(sa.entries.map((x) => x.id)));
  check('the entry added on B during the Undo window survives', sa.entries.some((x) => x.id === `video_${W}`));
  check('the deletion B made just before isn\u2019t undone', !sa.entries.some((x) => x.id === `video_${V3}`));
  check('the marks come back, with B\u2019s newer change kept', JSON.stringify(sa.marks) === JSON.stringify(wantMarks6), JSON.stringify(sa.marks));
  cl = await cloud();
  check('the imported entry never reached the cloud as live', !cl.entries[`video_${X}`] || cl.entries[`video_${X}`].deleted === true);

  writeFileSync(join(TMP, 'backup-y.json'), JSON.stringify(await backupOf(A, [video(Y, 'Fresh start')], { [Y]: { s: 'pending' } })));
  await A.setFile('#import-file', join(TMP, 'backup-y.json'));
  await A.waitFor(`document.getElementById('import-dialog').open`, 5000, 'the import dialog');
  await A.click('#import-replace');
  await sleep(10500);
  await A.idle(25000);
  await B.pull();
  sb = await B.snapshot();
  check('a Replace import reaches the other device', JSON.stringify(sb.entries.map((x) => x.id).sort()) === JSON.stringify([`custom_${P.ref}`, `video_${Y}`].sort()) && JSON.stringify(sb.marks) === JSON.stringify({ [Y]: 'pending/' }), JSON.stringify(sb));
  check('and both devices agree', JSON.stringify(await A.snapshot()) === JSON.stringify(sb));

  // -------------------------------------------------------------------------
  section('7. Offline');
  await A.offline(true);
  await A.reload();
  check('the app opens offline with its library', (await A.evaluate(`document.querySelectorAll('#library .item').length`)) === 2);
  await A.waitFor(`/offline/.test(document.getElementById('backup-status').textContent)`, 10000, 'the offline line');
  await A.st(`store.setMark('${Y}', { priority: 'high' }); return true;`);
  await A.waitFor(`/offline, 1 change waiting/.test(document.getElementById('backup-status').textContent)`, 5000, 'the waiting count');
  check('the status line counts the change waiting', /offline, 1 change waiting/.test(await A.statusLine()), await A.statusLine());
  await A.offline(false);
  await A.idle();
  cl = await waitCloud((x) => x.marks[Y]?.p === 'high', 'the mark set offline');
  check('the change uploads once back online', cl.marks[Y].s === 'pending' && cl.marks[Y].p === 'high');

  // -------------------------------------------------------------------------
  section('8. Sign out, keep the library, delete, sign in again');
  await B.openSettings();
  await B.click('#sync-signout');
  await B.waitFor(`document.getElementById('signout-dialog').open`, 5000, 'the sign-out dialog');
  check('"Keep the library on this device" is the default', await B.evaluate(`document.querySelector('#signout-dialog input[name=signout-keep]:checked').value === 'keep'`));
  await B.shot('signout-dialog');
  await B.click('#signout-confirm');
  await B.waitFor(`!document.getElementById('signout-dialog').open`, 15000, 'sign-out to finish');
  check('signing out also forgets the Firebase sign-in', !(await B.evaluate(hasSession)));
  let sbs = await B.syncState();
  check('signed out, the library stays and the account is remembered', sbs && sbs.linked === false && sbs.account === OWNER && (await B.docIds()).length === 2);
  await B.closeDialogs();
  const yuid = await B.uidOf(Y);
  await B.st(`store.remove('${yuid}'); return true;`);
  sbs = await B.syncState();
  check('a delete while signed out is still recorded', sbs.dirty.e[`video_${Y}`]?.del === true);
  await sleep(1500);
  check('and isn\u2019t uploaded while signed out', (await cloud()).entries[`video_${Y}`].deleted === false);
  await B.watchDialogs();
  await B.signIn();
  await B.waitFor(`/Signed in again/.test(document.getElementById('toast').textContent)`, 30000, 'the signed-in-again toast');
  check('signing in again doesn\u2019t ask how to combine', !(await B.evaluate(`window.__opened.includes('link-dialog')`)));
  check('the deleted entry doesn\u2019t come back', !(await B.docIds()).includes(`video_${Y}`));
  await B.idle(25000);
  await A.pull();
  check('and the delete reaches the other device', !(await A.docIds()).includes(`video_${Y}`) && (await cloud()).entries[`video_${Y}`].deleted === true);
  await B.closeDialogs();

  // -------------------------------------------------------------------------
  section('9. The rules name another owner');
  await loadRules('someone-else');
  await A.st(`store.setMark('${a}', { status: 'pending' }); return true;`);
  await A.waitFor(`/blocked by the database rules/.test(document.getElementById('backup-status').textContent)`, 20000, 'the blocked line');
  let sas = await A.syncState();
  check('sync says the account isn\u2019t allowed', /blocked by the database rules/.test(await A.statusLine()), await A.statusLine());
  check('nothing is marked as refused, and the change still waits', Object.keys(sas.rejected).length === 0 && sas.dirty.m[a]);
  await loadRules();
  await A.openSettings();
  await A.click('#sync-now');
  await A.waitFor(`!document.getElementById('sync-now').disabled && /synced/i.test(document.getElementById('sync-info').textContent)`, 20000, 'Sync now to finish');
  await A.idle();
  cl = await cloud();
  check('with the rules fixed, Sync now uploads it', cl.marks[a]?.s === 'pending');
  await A.closeDialogs();

  // The emergency pause (firestore.pause.rules): changes wait, then go up by themselves.
  await putRules(readFileSync(join(ROOT, 'firestore.pause.rules'), 'utf8'));
  await A.st(`store.setMark('${b}', { status: 'completed' }); return true;`);
  await A.waitFor(`/blocked by the database rules/.test(document.getElementById('backup-status').textContent)`, 20000, 'the blocked line (pause)');
  sas = await A.syncState();
  check('the pause rules hold every change on the device', Object.keys(sas.rejected).length === 0 && sas.dirty.m[b] && !(await cloud()).marks[b]);
  await loadRules();
  await A.pull(); // what the 60-second check does
  cl = await cloud();
  check('with the normal rules back, it uploads without Sync now', cl.marks[b]?.s === 'completed' && /synced/.test(await A.statusLine()), await A.statusLine());

  // -------------------------------------------------------------------------
  section('10. One change the database refuses');
  await loadRules(OWNER, (r) => r.replace("optString(d, 'title', 300)", "optString(d, 'title', 40)"));
  const longName = 'A playlist name longer than the stricter test rules allow';
  await A.st(`
    store.update('${P.uid}', { title: ${JSON.stringify(longName)} });
    store.add([{ type: 'video', ref: '${Z}', title: 'Zeta video', channel: 'Someone', videos: ['${Z}'], category: 'Still syncs' }]);
    store.setMark('${c}', { priority: 'low' });
    return true;`);
  await A.waitFor(`(JSON.parse(localStorage.getItem('mytube.sync')).rejected['e:custom_${P.ref}'])`, 30000, 'the refusal');
  await A.idle();
  sas = await A.syncState();
  cl = await cloud();
  check('only the refused entry is kept back', Object.keys(sas.rejected).join() === `e:custom_${P.ref}`, Object.keys(sas.rejected).join());
  check('everything else still syncs', cl.entries[`video_${Z}`]?.category === 'Still syncs' && cl.marks[c]?.p === 'low' && cl.entries[`custom_${P.ref}`].title === 'Road trip',
    JSON.stringify({ z: cl.entries[`video_${Z}`], mark: cl.marks[c], title: cl.entries[`custom_${P.ref}`].title }));
  await A.openSettings();
  check('Settings lists it', await A.evaluate(`!document.getElementById('sync-rejected').hidden && /refused by the database/.test(document.getElementById('sync-rejected').textContent)`));
  await A.shot('settings-rejected');
  await loadRules();
  await A.click('#sync-now');
  await A.waitFor(`!document.getElementById('sync-now').disabled`, 20000, 'Sync now to finish');
  await A.idle();
  sas = await A.syncState();
  cl = await cloud();
  check('Sync now retries it once the rules allow it', Object.keys(sas.rejected).length === 0 && cl.entries[`custom_${P.ref}`].title === longName);
  await A.closeDialogs();

  // -------------------------------------------------------------------------
  section('11. Two tabs on one device');
  const A2 = await newTab('A2', CDP.A);
  await A2.nav(APP);
  await A2.waitFor(`import('./sync.js').then((m) => m.sync.status().state === 'other-tab')`, 15000, 'the second tab to leave syncing to the first');
  check('the second tab leaves syncing to the first, and says when it last synced', /synced/.test(await A2.statusLine()), await A2.statusLine());
  const markT = await A2.st(`store.setMark('${e}', { status: 'completed' }); return store.rawMark('${e}').t;`);
  await waitCloud((x) => x.marks[e]?.s === 'completed', 'the mark set in the second tab');
  check('a change in the second tab is uploaded by the first', true);
  await sleep(1500);
  check('and the first tab doesn\u2019t take it for an old version\u2019s change (no re-stamp)', (await cloud()).marks[e]?.t === markT &&
    (await A2.evaluate(`JSON.parse(localStorage.getItem('mytube.marks'))['${e}'].t`)) === markT);
  // The syncing tab goes into the background while you use the other one.
  await A.evaluate(`Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); true`);
  await B.st(`store.add([{ type: 'video', ref: '${Q}', title: 'Added while hidden', channel: 'Someone', videos: ['${Q}'] }]); return true;`);
  await B.idle();
  await A2.evaluate(`window.dispatchEvent(new Event('online')); true`); // as coming back on screen does
  await A2.waitFor(`(async () => { const { store } = await import('./store.js'); return store.has('video', '${Q}'); })()`, 20000, 'the change, through the hidden tab');
  check('with the syncing tab hidden, the tab on screen still gets other devices\u2019 changes', true);
  const pulledAt = (await A2.syncState()).lastPullAt;
  await A2.openSettings();
  await A2.click('#sync-now');
  await A2.waitFor(`!document.getElementById('sync-now').disabled`, 30000, 'Sync now in the second tab');
  check('Sync now in the second tab runs a full sync, through the first', (await A2.syncState()).lastPullAt > pulledAt);
  await A2.closeDialogs();
  check('the second tab never talks to Firestore', A2.fsRequests().length === 0, A2.fsRequests().map((r) => r.url).join('\n      '));
  await A.evaluate(`delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange')); true`);
  await fetch(`http://127.0.0.1:${CDP.A}/json/close/${A.targetId}`);
  A.ws.close();
  A = A2;
  await A.waitFor(`import('./sync.js').then((m) => m.sync.status().state === 'ok')`, 15000, 'the second tab to take over');
  for (let i = 0; i < 40 && !A.fsRequests().length; i++) await sleep(250);
  check('when the first tab closes, the second takes over', A.fsRequests().length > 0, (await A.evaluate(`import('./sync.js').then((m) => JSON.stringify(m.sync.status()))`)));

  // -------------------------------------------------------------------------
  section('12. An idle pull');
  await B.pull();
  await sleep(500);
  await B.evaluate(`window.__firstItem = document.querySelector('#library .item'); true`);
  const since = Date.now();
  await B.pull();
  await sleep(300);
  const reqs = B.fsRequests(since).map((r) => (r.url.match(/:(runQuery|commit|beginTransaction|batchGet|rollback)/) || [, 'other'])[1]);
  check('it makes 2 queries and no writes', reqs.filter((x) => x === 'runQuery').length === 2 && reqs.length === 2, reqs.join(', '));
  check('and doesn\u2019t re-render the library', await B.evaluate(`window.__firstItem === document.querySelector('#library .item')`));

  // -------------------------------------------------------------------------
  section('13. A new version while the app is open');
  check('the page is run by the service worker', await B.evaluate(`Boolean(navigator.serviceWorker.controller)`));
  const swFile = join(SITE, 'sw.js');
  writeFileSync(swFile, readFileSync(swFile, 'utf8').replace("const VERSION = '3.0.0';", "const VERSION = '3.0.1-e2e';"));
  appendFileSync(join(SITE, 'app.js'), "\nwindow.__e2eBuild = 'next';\n");
  appendFileSync(join(SITE, 'store.js'), "\nexport const E2E_BUILD = 'next';\n");
  check('until it updates, the old version\u2019s files are served together', !(await B.evaluate(`fetch('store.js').then((r) => r.text()).then((t) => t.includes('E2E_BUILD'))`)));
  await B.evaluate(`window.__oldPage = true; true`);
  const qOnB = await B.uidOf(Q);
  await B.click(`.item[data-uid="${qOnB}"] .item-actions button[title="Remove"]`); // an Undo is on screen
  B.evaluate(`navigator.serviceWorker.getRegistration().then((r) => r.update()).then(() => true)`).catch(() => {});
  await B.waitFor(`caches.keys().then((k) => k.includes('mytube-3.0.1-e2e') && !k.includes('mytube-3.0.0'))`, 20000, 'the new version to take over');
  await sleep(1500);
  check('it doesn\u2019t reload while an Undo is on screen', await B.evaluate(`window.__oldPage === true && /Undo/.test(document.getElementById('toast').textContent)`));
  await B.click('#toast .toast-action');
  await B.waitFor(`!window.__oldPage && window.__e2eBuild === 'next'`, 30000, 'the reload into the new version');
  check('once the Undo is gone, it reloads into the new version by itself', await B.st(`return store.has('video', '${Q}');`));
  check('and every file is the new one', await B.evaluate(`import('./store.js').then((m) => m.E2E_BUILD === 'next')`));
  const keys = await B.evaluate(`caches.keys()`);
  check('the old version\u2019s cache is gone', keys.includes('mytube-3.0.1-e2e') && !keys.includes('mytube-3.0.0'), keys.join(', '));
  await B.waitFor(`/synced/.test(document.getElementById('backup-status').textContent)`, 20000, 'sync after the update');
  check('sync carries on after the update', true);

  // -------------------------------------------------------------------------
  section('14. Signing out from a tab that doesn\u2019t sync');
  const A3 = await newTab('A3', CDP.A);
  await A3.nav(APP);
  await A3.waitFor(`import('./sync.js').then((m) => m.sync.status().state === 'other-tab')`, 15000, 'the third tab to defer');
  const zOnA = await A3.uidOf(Z);
  await A3.st(`store.remove('${zOnA}'); return true;`); // held for 10 s
  await A3.openSettings();
  await A3.click('#sync-signout');
  await A3.waitFor(`document.getElementById('signout-dialog').open`, 5000, 'the sign-out dialog');
  check('it warns about the change still waiting', await A3.evaluate(`!document.getElementById('signout-waiting').hidden`));
  await A3.click('#signout-dialog input[value=remove]');
  await A3.click('#signout-confirm');
  await A3.waitFor(`!document.getElementById('signout-dialog').open`, 20000, 'sign-out to finish');
  cl = await cloud();
  check('"Also remove" first sends what was waiting, through the syncing tab', cl.entries[`video_${Z}`]?.deleted === true);
  check('then empties this device and forgets the sign-in', (await A3.docIds()).length === 0 && !(await A3.evaluate(hasSession)) && !(await A3.syncState()));
} catch (err) {
  check(`stopped: ${err.message}`, false);
} finally {
  section('Page errors');
  const exceptions = allProblems.filter((p) => p.kind === 'exception');
  check('no uncaught exceptions on any page', exceptions.length === 0, exceptions.map((p) => `[${p.tab} ${p.step}] ${p.text}`).join('\n      '));
  for (const p of allProblems.filter((x) => x.kind !== 'exception')) console.log(`  note: [${p.tab}, ${p.step}] ${p.kind}: ${p.text.slice(0, 200)}`);
  for (const p of procs) { try { p.kill('SIGKILL'); } catch {} }
  await sleep(300);
  try { rmSync(TMP, { recursive: true, force: true }); } catch {}
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length} of ${results.length} checks passed`);
  process.exitCode = failed.length ? 1 : 0;
}
