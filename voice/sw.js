/* SafeLift Voice — offline shell.
 *
 * Cache-first for the app's own files so it launches without a network, but
 * never for anything else: the speech recogniser's traffic must go straight
 * to the network, and recordings live in IndexedDB rather than here.
 */
const CACHE = 'safelift-voice-v1';
const ASSETS = [
  './', './index.html', './style.css', './dsp.js', './diarizer.js',
  './recorder.js', './transcriber.js', './store.js', './app.js',
  './manifest.json', './icon.svg',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).catch(() => {}));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(
      keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))
    ))
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== location.origin) return;
  event.respondWith(
    caches.match(event.request).then((cached) => cached || fetch(event.request))
  );
});
