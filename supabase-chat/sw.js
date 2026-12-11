/* Muse Chat service worker: halaman = jaringan dulu (cadangan cache saat offline),
   aset statis = cache dulu. Permintaan ke origin lain (Supabase REST/Realtime) TIDAK PERNAH disentuh. */
const CACHE = 'musechat-v2';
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

// ---------- Notifikasi push (Web Push dari Edge Function `push`) ----------
// Payload JSON: {title, body, room?, id?, tag?, mention?, quiet?}. URL tujuan dibentuk dari scope SW
// (mis. https://4ever.ai.id/supabase-chat/) supaya benar di subfolder GitHub Pages.
const ICON = new URL('./icons/icon-192.png', self.registration.scope).href;
const roomUrl = room => new URL(room ? './#/r/' + encodeURIComponent(room) : './', self.registration.scope).href;
// Safari/WebKit (iOS & macOS) mencabut langganan jika push tidak menampilkan notifikasi -> selalu tampilkan di sana.
const MUST_SHOW = /iPhone|iPad|iPod|Macintosh/.test(self.navigator.userAgent) && !/Chrome|Chromium|Firefox|Edg\//.test(self.navigator.userAgent);
// Hash yang sedang dibuka tiap jendela (dikirim app.js saat pindah ruang). Hilang saat SW dihentikan -> notifikasi tetap tampil.
const views = new Map();
self.addEventListener('message', e => {
  if (e.data && e.data.type === 'musechat-view' && e.source && e.source.id) views.set(e.source.id, String(e.data.hash || ''));
});
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { body: e.data ? e.data.text() : '' }; }
  const room = typeof d.room === 'string' && /^[a-z0-9-]{1,41}$/.test(d.room) ? d.room : '';
  const url = roomUrl(room);
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    // Sedang membuka ruang itu di layar (fokus): tidak perlu notifikasi (kecuali WebKit).
    // Client.url tidak ikut berubah saat pindah hash (#/r/...) -> pakai hash yang dilaporkan halaman.
    const viewing = room && list.some(c => c.focused && c.visibilityState === 'visible' && views.get(c.id) === '#/r/' + room);
    list.forEach(c => c.postMessage({ type: 'musechat-push', room, id: d.id || null }));
    if (viewing && !MUST_SHOW) return;
    return self.registration.showNotification(String(d.title || 'Muse Chat').slice(0, 120), {
      body: String(d.body || '').slice(0, 300),
      icon: ICON, badge: ICON,
      tag: String(d.tag || (room ? 'room-' + room : 'musechat')),
      renotify: !d.quiet,
      silent: !!d.quiet,
      requireInteraction: false,
      timestamp: Date.now(),
      data: { url, room },
    });
  }));
});
// Klik notifikasi: fokuskan jendela app yang sudah terbuka lalu pindah ke ruang (hash route, tanpa muat ulang);
// kalau belum ada jendela, buka app langsung di #/r/<ruang>.
function openFromNotification(data) {
  const url = (data && data.url && data.url.startsWith(self.registration.scope)) ? data.url : roomUrl('');
  const hash = new URL(url).hash || '#/';
  return self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    const c = list.find(x => x.url.startsWith(self.registration.scope));
    if (!c) return self.clients.openWindow(url);
    c.postMessage({ type: 'musechat-open', hash });
    return c.focus().catch(() => c);
  });
}
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(openFromNotification(e.notification.data));
});
// Browser memutar langganan: minta halaman yang terbuka menyimpan ulang (butuh token anggota di halaman).
self.addEventListener('pushsubscriptionchange', e => {
  const opts = e.oldSubscription && e.oldSubscription.options;
  e.waitUntil((e.newSubscription || !opts ? Promise.resolve() : self.registration.pushManager.subscribe(opts).catch(() => {}))
    .then(() => self.clients.matchAll({ type: 'window', includeUncontrolled: true }))
    .then(list => list.forEach(c => c.postMessage({ type: 'musechat-resubscribe' }))));
});
