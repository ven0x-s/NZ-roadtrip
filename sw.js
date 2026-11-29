/* Service worker: de app werkt offline (alleen lezen) met de laatst geladen route en notities.
   - HTML en data: eerst netwerk, bij geen verbinding de bewaarde versie.
   - App bestanden: uit de cache, op de achtergrond ververst. Verhoog VERSION bij elke release.
   - Kaarttegels: bewaard zodra je ze een keer hebt bekeken (begrensd). */
const VERSION = 'v10';
const STATIC = 'nzr-static-' + VERSION;
const DATA = 'nzr-data';
const TILES = 'nzr-tiles';
const RUNTIME = 'nzr-runtime';
const PHOTOS = 'nzr-photos';
const MAX_PHOTOS = 120; // foto's van places.json (Wikimedia e.d.), begrensd
const MAX_TILES = 1500;
const NET_TIMEOUT = 5000;

const PRECACHE = [
  './',
  'index.html',
  'assets/app.js?v=10',
  'assets/style.css?v=10',
  'assets/vendor/leaflet/leaflet.js',
  'assets/vendor/leaflet/leaflet.css',
  'manifest.webmanifest',
  'icons/icon-192.png',
  'icons/icon.svg',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const c = await caches.open(STATIC);
    await Promise.all(PRECACHE.map((u) => c.add(new Request(u, { cache: 'reload' })).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keep = new Set([STATIC, DATA, TILES, RUNTIME, PHOTOS]);
    for (const k of await caches.keys()) if (!keep.has(k)) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('message', (e) => { if (e.data === 'skipWaiting') self.skipWaiting(); });

function timeout(ms) { return new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms)); }

/* Netwerk eerst; lukt dat niet (op tijd), dan de bewaarde kopie met een kenmerk zodat de app "offline" kan tonen. */
async function networkFirst(req, cacheName, { key } = {}) {
  const cache = await caches.open(cacheName);
  try {
    const res = await Promise.race([fetch(req), timeout(NET_TIMEOUT)]);
    if (res.ok) { cache.put(key || req, res.clone()); return res; }
    if (key && res.status === 404) throw new Error('404'); // bv. /share op een statische host
    return res;
  } catch (err) {
    const hit = (await cache.match(key || req)) || (key && (await cache.match('./')));
    if (!hit) throw err;
    const headers = new Headers(hit.headers);
    headers.set('X-NZR-Offline', '1');
    return new Response(await hit.blob(), { status: hit.status, statusText: hit.statusText, headers });
  }
}

async function staleWhileRevalidate(req, cacheName, limit) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req);
  const net = fetch(req).then(async (res) => {
    if (res.ok || res.type === 'opaque') {
      await cache.put(req, res.clone());
      if (limit) trim(cache, limit);
    }
    return res;
  }).catch(() => null);
  return hit || (await net) || Response.error();
}

async function trim(cache, limit) {
  const keys = await cache.keys();
  for (let i = 0; i < keys.length - limit; i++) await cache.delete(keys[i]);
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return; // opslaan gaat altijd rechtstreeks naar de server
  const url = new URL(req.url);
  const scope = new URL(self.registration.scope);

  if (url.origin === scope.origin) {
    const rel = url.pathname.slice(scope.pathname.length);
    if (req.mode === 'navigate') {
      event.respondWith(networkFirst(req, STATIC, { key: 'index.html' }));
      return;
    }
    if (rel === 'api/notes' || rel === 'api/route' || rel === 'api/suggestions' || rel === 'api/places' || rel.startsWith('data/')) {
      event.respondWith(networkFirst(req, DATA));
      return;
    }
    if (rel.startsWith('api/')) return; // health, resolve: niet cachen
    event.respondWith(staleWhileRevalidate(req, STATIC));
    return;
  }

  if (/(^|\.)tile\.openstreetmap\.org$/.test(url.hostname)) {
    event.respondWith(staleWhileRevalidate(req, TILES, MAX_TILES));
    return;
  }
  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com' || url.hostname === 'i.ytimg.com') {
    event.respondWith(staleWhileRevalidate(req, RUNTIME, 200));
    return;
  }
  // Foto's bij de plekken: bewaren zodat ze offline te zien zijn (Instagram/YouTube embeds niet).
  if (req.destination === 'image' && !/(^|\.)(instagram|cdninstagram|fbcdn|tiktok)/.test(url.hostname)) {
    event.respondWith(staleWhileRevalidate(req, PHOTOS, MAX_PHOTOS));
  }
});
