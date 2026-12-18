/* HELEN Mobile service worker: the app and its libraries stay on the phone, so it opens in airplane mode.
   App files: from the phone first, refreshed in the background when online.
   Libraries from the CDN (WebLLM, transformers.js, their chunks): cached the first time they load.
   Model weights are not handled here: WebLLM and transformers.js keep their own caches. GitHub calls are never cached. */
const CACHE = 'helen-mobile-v1';
const SHELL = ['./', './index.html', './app.css', './app.js', './llm.js', './vault.js', './sync.js', './ui.js',
  './manifest.webmanifest', './icons/helen-192.png', './icons/helen-512.png'];
const CDN = ['https://esm.run/', 'https://cdn.jsdelivr.net/', 'https://unpkg.com/'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => Promise.all(SHELL.map((u) => c.add(u).catch(() => null)))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const own = url.origin === location.origin;
  const cdn = CDN.some((p) => req.url.startsWith(p));
  if (!own && !cdn) return;                               // GitHub, Hugging Face: straight through
  if (own && req.mode === 'navigate') {                   // the page: network within 3 s, else the phone's copy
    e.respondWith((async () => {
      const cache = await caches.open(CACHE);
      try {
        const r = await Promise.race([fetch(req), new Promise((_, no) => setTimeout(() => no(new Error('slow')), 3000))]);
        if (r.ok) cache.put('./index.html', r.clone());
        return r;
      } catch { return (await cache.match('./index.html')) || Response.error(); }
    })());
    return;
  }
  e.respondWith((async () => {                            // files: phone first, refresh behind
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req, { ignoreSearch: own });
    const net = fetch(req).then((r) => { if (r.ok && (r.type === 'basic' || r.type === 'cors')) cache.put(req, r.clone()); return r; }).catch(() => null);
    return hit || (await net) || Response.error();
  })());
});
