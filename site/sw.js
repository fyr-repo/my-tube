// Service worker: lets My Tube open offline and be installed as an app.
// The app's own files are network-first (updates show up as soon as you're online)
// with the cache as a fallback. YouTube, thumbnails and APIs are never cached.

const VERSION = '2.3.0';
const CACHE = `mytube-${VERSION}`;
const SHELL = [
  './', 'index.html', 'app.js', 'youtube.js', 'store.js', 'styles.css', 'manifest.webmanifest',
  'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png', 'icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('mytube-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  if (new URL(request.url).origin !== self.location.origin) return;
  event.respondWith(networkFirst(event));
});

async function networkFirst(event) {
  const { request } = event;
  const cache = await caches.open(CACHE);
  const network = fetch(request).then((response) => {
    if (response.ok && response.type === 'basic') cache.put(request, response.clone());
    return response;
  });
  event.waitUntil(network.then(() => {}, () => {}));

  // On a slow connection, fall back to the cached copy instead of waiting.
  const timeout = new Promise((_, reject) => setTimeout(reject, request.mode === 'navigate' ? 4000 : 6000));
  try {
    return await Promise.race([network, timeout]);
  } catch {
    const cached = (await cache.match(request, { ignoreSearch: true }))
      || (request.mode === 'navigate' ? await cache.match('index.html') : undefined);
    return cached || network;
  }
}
