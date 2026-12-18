// Service worker: lets My Tube open offline and be installed as an app.
//
// Each version's files are stored together when it installs and served from there,
// so a page never mixes files from two versions (a new app.js with an old store.js
// would fail to start). A new version arrives with a new sw.js: the browser checks
// for one on every launch, it installs in the background, and the page reloads into it.
// YouTube, thumbnails and the Firebase APIs are never cached; the pinned Firebase SDK
// files are, since a versioned URL never changes.

const VERSION = '3.0.0';
const CACHE = `mytube-${VERSION}`;
const SDK_VERSION = '13.5.1'; // keep in step with FIREBASE_VERSION in firebase-config.js
const SDK_CACHE = `firebase-sdk-${SDK_VERSION}`;
const SDK_PREFIX = `https://www.gstatic.com/firebasejs/${SDK_VERSION}/`;
const SHELL = [
  './', 'index.html', 'app.js', 'youtube.js', 'store.js', 'sync.js', 'merge.js', 'firebase-config.js',
  'styles.css', 'manifest.webmanifest',
  'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png', 'icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      // 'reload' skips the browser's HTTP cache, which could still hold the previous version.
      .then((cache) => cache.addAll(SHELL.map((url) => new Request(url, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys
        .filter((k) => (k.startsWith('mytube-') && k !== CACHE) || (k.startsWith('firebase-sdk-') && k !== SDK_CACHE))
        .map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  if (request.url.startsWith(SDK_PREFIX)) { event.respondWith(sdkFile(request)); return; }
  if (new URL(request.url).origin !== self.location.origin) return;
  event.respondWith(appFile(request));
});

async function appFile(request) {
  const cache = await caches.open(CACHE);
  const hit = (await cache.match(request, { ignoreSearch: true }))
    || (request.mode === 'navigate' ? await cache.match('./') : undefined);
  return hit || fetch(request);
}

async function sdkFile(request) {
  const cache = await caches.open(SDK_CACHE);
  const hit = await cache.match(request);
  if (hit) return hit;
  const response = await fetch(request);
  if (response.ok) cache.put(request, response.clone());
  return response;
}
