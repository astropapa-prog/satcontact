const CACHE_VERSION = 'satcontact-v37';
const RUNTIME_CACHE = 'satcontact-runtime';

const PRECACHE_URLS = [
  './',
  'style.css',
  'utils.js',
  'app.js',
  'tle.js',
  'freq-now.js',
  'tle-worker.js',
  'gps-service.js',
  'tile-store.js',
  'tile-sources.js',
  'map-geo.js',
  'map.js',
  'map-render.js',
  'ar.js',
  'ar-render.js',
  'news.js',
  'lib/satellite.min.js',
  'lib/d3.min.js',
  'lib/topojson.min.js',
  'lib/aws4fetch.min.js',
  'lib/leaflet.js',
  'lib/leaflet.css',
  'data/Frequencies.xml',
  'data/orbit-phases.json',
  'data/countries-50m.json',
  'data/map-sources.json',
  'data/tle.txt',
  'data/board.html',
  'data/board-media/SatContact_.docx',
  'data/board-media/SatContact_.txt',
  'manifest.json',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-180.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION).then((cache) => {
      return cache.addAll(
        PRECACHE_URLS.map(url => new Request(url, { cache: 'reload' }))
      );
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((names) => {
      return Promise.all(
        names
          .filter((name) => name !== CACHE_VERSION && name !== RUNTIME_CACHE)
          .map((name) => caches.delete(name))
      );
    })
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  if (url.origin !== self.location.origin) return;

  // Орбиты и список источников карты меняются без выпуска версии: сначала сеть, без сети — копия из кеша
  if (url.pathname.endsWith('/data/tle.txt') || url.pathname.endsWith('/data/map-sources.json')) {
    event.respondWith(networkFirst(event.request, RUNTIME_CACHE));
    return;
  }

  event.respondWith(cacheFirst(event.request));
});

async function networkFirst(request, cacheName) {
  try {
    const response = await fetch(request, { cache: 'no-store' });
    if (response.ok) {
      const cache = await caches.open(cacheName);
      cache.put(request, response.clone());
    }
    return response;
  } catch (e) {
    // Сначала своя копия из постоянного кеша (она свежее), и только потом — копия времён установки
    const cache = await caches.open(cacheName);
    const cached = (await cache.match(request)) || (await caches.match(request));
    return cached || new Response('Offline', { status: 503 });
  }
}

async function cacheFirst(request) {
  const cached = await caches.match(request);
  return cached || fetch(request);
}
