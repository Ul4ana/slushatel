/* =========================================
   SERVICE WORKER «Слушатель»
   Оболочка приложения отдаётся из кэша мгновенно,
   поэтому экран пробуждения всегда наш, а не Render.
   ========================================= */
const CACHE_NAME = 'slushatel-v3';
const OFFLINE_URL = '/offline.html';

const SHELL = [
  '/',
  '/index.html',
  '/offline.html',
  '/css/wake.css',
  '/css/style.css',
  '/js/boot.js',
  '/js/app.js',
  '/js/auth.js',
  '/js/avatar.js',
  '/js/listener.js',
  '/js/chat.js',
  '/manifest.json'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => Promise.allSettled(SHELL.map((u) => cache.add(u))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Никогда не кэшируем здоровье сервера и API
const NO_CACHE = /\/api\/|\/socket\.io\/|\/peerjs\//;

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // внешние шрифты/CDN — мимо

  if (NO_CACHE.test(url.pathname)) {
    event.respondWith(
      fetch(req).catch(() => new Response(
        JSON.stringify({ ok: false, error: 'Нет соединения с сервером' }),
        { status: 503, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }
      ))
    );
    return;
  }

  // Навигация: сначала оболочка из кэша, обновление в фоне
  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = (await cache.match('/index.html')) || (await cache.match('/'));
      const network = fetch(req)
        .then((res) => { if (res && res.ok) cache.put('/index.html', res.clone()); return res; })
        .catch(() => null);
      if (cached) { network.catch(() => {}); return cached; }
      return (await network) || (await cache.match(OFFLINE_URL)) || new Response('Оффлайн', { status: 503 });
    })());
    return;
  }

  // Статика: stale-while-revalidate
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(req);
    const network = fetch(req)
      .then((res) => { if (res && res.ok) cache.put(req, res.clone()); return res; })
      .catch(() => null);
    return cached || (await network) || new Response('', { status: 504 });
  })());
});
