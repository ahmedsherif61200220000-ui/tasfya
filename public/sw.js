// Service worker: caches only the app shell (code, styles, icons) so the app opens without internet.
// Financial data is NEVER cached here: it is kept by the app itself, encrypted with the local PIN.
const VERSION = 'shell-dev'; // the build writes a fingerprint of all the files here
const SHELL = ['./', 'index.html', 'styles.css', 'manifest.webmanifest', 'icon-180.png', 'icon-192.png',
  ...['boot', 'app', 'api', 'config', 'ui', 'store', 'vault', 'setup', 'views', 'texts', 'xlsx', 'xlsx-read', 'import-view'].map((f) => `js/${f}.js`),
  ...['money', 'dates', 'accounting', 'import', 'codes'].map((f) => `shared/${f}.js`)];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return; // API: network only
  // network first (always the latest code when online), cache as fallback offline
  e.respondWith(fetch(e.request, { cache: 'no-cache' }).then((res) => {
    if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(e.request, copy)); }
    // the host answers but is in trouble: the copy kept on the phone is better than a broken page
    return res.status >= 500 ? caches.match(e.request).then((r) => r ?? res) : res;
  }).catch(() => caches.match(e.request).then((r) => r ?? caches.match('index.html'))));
});
