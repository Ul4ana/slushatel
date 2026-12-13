/* Регистрация service worker и мягкое автообновление приложения */
(function () {
  if (!('serviceWorker' in navigator)) return;
  if (window.__slushatelPWA) return;
  window.__slushatelPWA = true;

  var reloading = false;

  function reloadOnce() {
    if (reloading) return;
    if (sessionStorage.getItem('sw-reloaded') === '1') return;
    reloading = true;
    sessionStorage.setItem('sw-reloaded', '1');
    location.reload();
  }

  navigator.serviceWorker.addEventListener('message', function (e) {
    if (e.data && e.data.type === 'SW_UPDATED') reloadOnce();
  });

  navigator.serviceWorker.addEventListener('controllerchange', reloadOnce);

  navigator.serviceWorker.register('/service-worker.js').then(function (reg) {
    if (reg.waiting) reg.waiting.postMessage({ type: 'SKIP_WAITING' });
    reg.addEventListener('updatefound', function () {
      var sw = reg.installing;
      if (!sw) return;
      sw.addEventListener('statechange', function () {
        if (sw.state === 'installed' && navigator.serviceWorker.controller) {
          sw.postMessage({ type: 'SKIP_WAITING' });
        }
      });
    });
  }).catch(function () { /* приложение работает и без SW */ });

  window.SlushatelPWA = {
    reset: async function () {
      try {
        var regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map(function (r) { return r.unregister(); }));
        var keys = await caches.keys();
        await Promise.all(keys.map(function (k) { return caches.delete(k); }));
      } catch (e) { /* игнорируем */ }
      sessionStorage.removeItem('sw-reloaded');
      location.replace('/?fresh=' + Date.now());
    }
  };
})();
