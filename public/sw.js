// Service worker: caches only the app shell (code, styles, icons) so the app opens without internet.
// Financial data is NEVER cached here: it is kept by the app itself, encrypted with the local PIN.
const VERSION = 'shell-v3';
const SHELL = ['/', '/index.html', '/styles.css', '/manifest.webmanifest', '/icon.svg', '/icon-192.png',
  '/js/app.js', '/js/api.js', '/js/ui.js', '/js/store.js', '/js/views.js', '/js/texts.js', '/js/xlsx.js', '/js/xlsx-read.js', '/js/import-view.js',
  '/shared/money.js', '/shared/dates.js', '/shared/accounting.js', '/shared/import.js'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return; // API: network only
  // network first (always the latest code when online), cache as fallback offline
  e.respondWith(fetch(e.request).then((res) => {
    if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(e.request, copy)); }
    return res;
  }).catch(() => caches.match(e.request).then((r) => r ?? caches.match('/index.html'))));
});
