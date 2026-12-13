/* =========================================
   SERVICE WORKER «Слушатель» v5
   Служебные страницы (/tools/) никогда не кэшируются.
   При обновлении кэш пересобирается свежими файлами.
   ========================================= */
const CACHE_NAME = 'slushatel-v5';
const OFFLINE_URL = '/offline.html';

const SHELL = [
  '/', '/index.html', '/offline.html',
  '/css/wake.css', '/css/style.css',
  '/js/boot.js', '/js/pwa.js', '/js/app.js', '/js/auth.js',
  '/js/avatar.js', '/js/listener.js', '/js/chat.js',
  '/manifest.json', '/icons/icon.svg', '/icons/icon-maskable.svg'
];

// Эти адреса всегда идут в сеть напрямую
const BYPASS = /^\/(tools|api|socket\.io|peerjs)(\/|$)/;

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await Promise.allSettled(
      SHELL.map((u) => cache.add(new Request(u, { cache: 'reload' })))
    );
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)));
    await self.clients.claim();
    const clients = await self.clients.matchAll({ type: 'window' });
    clients.forEach((c) => c.postMessage({ type: 'SW_UPDATED', cache: CACHE_NAME }));
  })());
});

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'SKIP_WAITING') self.skipWaiting();
  if (data.type === 'CLEAR_ALL') {
    event.waitUntil((async () => {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    })());
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Служебные страницы и API — мимо кэша
  if (BYPASS.test(url.pathname)) return;

  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = (await cache.match('/index.html')) || (await cache.match('/'));
      const network = fetch(req)
        .then((res) => { if (res && res.ok) cache.put('/index.html', res.clone()); return res; })
        .catch(() => null);
      if (cached) return cached;
      return (await network) || (await cache.match(OFFLINE_URL)) || new Response('Оффлайн', { status: 503 });
    })());
    return;
  }

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(req);
    const network = fetch(req)
      .then((res) => { if (res && res.ok) cache.put(req, res.clone()); return res; })
      .catch(() => null);
    return cached || (await network) || new Response('', { status: 504 });
  })());
});
