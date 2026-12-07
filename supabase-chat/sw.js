/* Muse Chat service worker: halaman = jaringan dulu (cadangan cache saat offline),
   aset statis = cache dulu. Permintaan ke origin lain (Supabase REST/Realtime) TIDAK PERNAH disentuh. */
const CACHE = 'musechat-v1';
const SHELL = ['./', './index.html', './app.js', './supabase-config.js', './vendor/supabase-2.117.3.min.js',
  './manifest.webmanifest', './icons/icon-192.png', './icons/icon-512.png', './icons/apple-touch-icon.png', './favicon.svg'];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => Promise.all(SHELL.map(u =>
    fetch(new Request(u, { cache: 'reload' })).then(r => { if (r.ok) return c.put(u, r); }).catch(() => {}))))
    .then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  const fresh = /\/(?:index\.html|app\.js|supabase-config\.js)?$/.test(u.pathname) || e.request.mode === 'navigate';
  if (fresh) {
    e.respondWith(fetch(e.request, { cache: 'no-cache' }).then(r => {
      if (r.ok && e.request.mode !== 'navigate') { const c = r.clone(); caches.open(CACHE).then(x => x.put(e.request, c)); }
      return r;
    }).catch(() => caches.match(e.request).then(r => r || caches.match('./index.html') || caches.match('./'))));
    return;
  }
  e.respondWith(caches.match(e.request).then(r => r || fetch(e.request)));
});
