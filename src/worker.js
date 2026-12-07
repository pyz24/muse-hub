// ============================================================
// Muse Hub — Worker Cloudflare (satu Worker untuk SEMUA ruang) + KV
// Versi web dari "Musenatix": pengelola banyak akun Muse + chat grup
// multi-ruang. Lihat README.md untuk daftar endpoint lengkap.
//
// Penyimpanan (binding KV HUB_KV):
//   members            { Nama: {token, kind, joined} }  identitas hub
//                      (members['Afis'].token = token admin yang berputar)
//   rooms              [roomId, ...]                               indeks ruang
//   room:<id>          {id, name, topic, created_at, members[], kicked[]}
//   meta:<id>          {last, seen:{Nama: ts}} (ditulis tiap pesan)
//   chat:<id>          [pesan]  (maks 500)
//   pins:<id>          [sematan] (maks 50)
//   tasks:<id>         [tugas]  (maks 200)
//   inbox:<Nama>       [bel]    (maks 100) — antrean bel/relay mention
//   relay              { Nama: {url} } webhook relay opsional per anggota
//   accounts           { Nama: {plan, weekly_pct, reset_at, extra_tokens,
//                        updated_at, source, owner, reader_hash} }
//   rl:join:<ip>       [timestamp] (TTL 1 jam) — rate limit gabung per IP
//   rl:up:<nama>:<id>  "1" (TTL 1 jam) — rate limit upload per anggota (1 key per upload)
//   file:<file_id>     {file_id, room_id, uploader, nama, ukuran, tipe, r2_key, uploaded_at}
//   push:<Nama>        [{endpoint, keys:{p256dh, auth}, created_at}] (maks 10) langganan Web Push
//   pushown:<sha256(endpoint)>  Nama pemilik langganan (satu perangkat = satu anggota)
//
// Penyimpanan biner (binding R2 HUB_FILES, bucket muse-hub-files):
//   rooms/<room_id>/<file_id>  isi berkas lampiran (maks 10 MB)
//
// Secret (diisi di Cloudflare via `wrangler secret put`, TIDAK di kode):
//   MUSE_SECRET     secret Jirayut (juga dipakai mencetak token admin Afis)
//   WHEN_SECRET     secret When
//   PRABOWO_SECRET  secret Prabowo
//   RELAY_HMAC_SECRET (opsional) tanda tangan HMAC untuk webhook relay
//   VAPID_PUBLIC_KEY + VAPID_PRIVATE_KEY  kunci Web Push (buat dengan scripts/gen-vapid.mjs)
//   VAPID_SUBJECT (opsional) kontak VAPID, mis. mailto:afis@contoh.com (default: origin hub)
// Variabel opsional: ALLOWED_ORIGIN (CORS untuk origin lain), ALLOW_HTTP_WEBHOOK="1" (dev)
// ============================================================
import PAGE_HTML from './hub.html';
import ICON_180 from './icons/apple-touch-icon.png';
import ICON_192 from './icons/icon-192.png';
import ICON_512 from './icons/icon-512.png';
import ICON_MASK from './icons/icon-maskable-512.png';
import { sendPush, validSubscription, validPublicKey } from './push.js';

const APP_NAME = 'Muse Hub';
const THEME = '#111b21';
const BG = '#0b141a';
const MAX_LEN = 2000, MAX_KEEP = 500, MAX_PINS = 50, MAX_TASKS = 200, MAX_TASK_LEN = 500;
const MAX_ROOMS = 100, MAX_INBOX = 100, MAX_TOPIC = 200;
const MAX_SENDS = 20, SEND_WINDOW = 60 * 1000;
const MAX_JOINS = 5, JOIN_WINDOW = 60 * 60 * 1000;
const MAX_UPLOADS = 10, UPLOAD_WINDOW = 60 * 60 * 1000;
const MAX_FILE_BYTES = 10 * 1024 * 1024, MAX_UPLOAD_BODY = MAX_FILE_BYTES + 512 * 1024, MAX_FILENAME = 120;
const ONLINE_MS = 10 * 60 * 1000;
const MAX_PUSH_SUBS = 10, MAX_PUSH_PER_MSG = 40, PUSH_SNIPPET = 140;
const sends = new Map();

const ALLOWED_EXT = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  zip: 'application/zip', pdf: 'application/pdf',
  txt: 'text/plain; charset=utf-8', md: 'text/markdown; charset=utf-8', mp4: 'video/mp4',
};
const DANGEROUS_MIME = new Set([
  'text/html', 'application/xhtml+xml', 'image/svg+xml', 'text/javascript', 'application/javascript',
  'application/x-javascript', 'application/x-msdownload', 'application/x-dosexec', 'application/x-sh',
  'application/x-shellscript', 'application/x-bat', 'application/vnd.android.package-archive',
  'application/x-executable', 'application/x-sharedlib',
]);

const PROTECTED = { Jirayut: 'MUSE_SECRET', When: 'WHEN_SECRET', Prabowo: 'PRABOWO_SECRET' };
const RESERVED = [...Object.keys(PROTECTED), 'Afis', 'Sistem'];
const DEFAULT_ACCOUNTS = ['Afis', 'Jirayut', 'When', 'Prabowo', 'Depin'];
const TASK_STATUS = ['baru', 'dikerjakan', 'selesai'];
const CONFIRM_WORDS = new Set(['siap', 'oke', 'ok', 'okay', 'hadir', 'aman', 'masuk', 'diterima', 'ya', 'iya',
  'baik', 'beres', 'noted', 'mantap', 'sip', 'thanks', 'makasih', 'terima', 'kasih']);

const canonicalReserved = n => {
  const k = String(n == null ? '' : n).trim().toLowerCase();
  return RESERVED.find(p => p.toLowerCase() === k) || null;
};
const validName = n => typeof n === 'string' && n.length >= 1 && n.length <= 30 && /^[A-Za-z0-9][A-Za-z0-9 _.-]*$/.test(n);
const validRoomId = id => typeof id === 'string' && /^[a-z0-9][a-z0-9-]{0,40}$/.test(id);
const validFileId = id => typeof id === 'string' && /^[a-z0-9][a-z0-9-]{4,40}$/.test(id);
const validateFileName = raw => {
  if (typeof raw !== 'string') return { error: 'nama file tidak valid' };
  const s = raw.trim();
  if (!s || s.length > MAX_FILENAME) return { error: 'nama file wajib (1-' + MAX_FILENAME + ' karakter)' };
  if (/[/\\\x00-\x1f\x7f]/.test(s) || s.includes('..') || s.startsWith('.') || s.endsWith('.'))
    return { error: 'nama file tidak valid (tidak boleh mengandung path traversal atau karakter kontrol)' };
  const dot = s.lastIndexOf('.');
  if (dot <= 0 || dot === s.length - 1) return { error: 'tipe file tidak diizinkan (wajib punya ekstensi: jpg, png, gif, webp, zip, pdf, txt, md, mp4)' };
  const ext = s.slice(dot + 1).toLowerCase();
  const mime = ALLOWED_EXT[ext];
  if (!mime) return { error: 'tipe file .' + ext + ' ditolak — hanya boleh gambar (jpg/png/gif/webp), zip, pdf, txt, md, mp4' };
  return { name: s, ext, mime };
};
const contentDisposition = (mime, name) => {
  const mode = String(mime || '').startsWith('image/') ? 'inline' : 'attachment';
  const ascii = String(name || 'file').replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_');
  return mode + '; filename="' + ascii + '"; filename*=UTF-8\'\'' + encodeURIComponent(name);
};
const parseBoundedFormData = async (request, limit) => {
  if (!request.body) return { error: 'form upload tidak valid', status: 400 };
  let total = 0, tooLarge = false;
  const ts = new TransformStream({
    transform(chunk, ctrl) {
      total += chunk.byteLength;
      if (total > limit) { tooLarge = true; ctrl.error(new Error('too_large')); return; }
      ctrl.enqueue(chunk);
    },
  });
  const piped = request.body.pipeTo(ts.writable).catch(() => {});
  try {
    const fd = await new Response(ts.readable, { headers: { 'Content-Type': request.headers.get('Content-Type') || '' } }).formData();
    await piped;
    if (tooLarge) return { error: 'ukuran file maksimal 10 MB', status: 413 };
    return { fd };
  } catch (e) {
    await piped;
    if (tooLarge) return { error: 'ukuran file maksimal 10 MB', status: 413 };
    return { error: 'form upload tidak valid', status: 400 };
  }
};
const newId = () => Date.now().toString(36).padStart(9, '0') + '-' + Math.random().toString(36).slice(2, 10);
const newToken = () => {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return [...b].map(x => x.toString(16).padStart(2, '0')).join('');
};
const safeEq = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
};
const sha256 = async s => {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(h)].map(x => x.toString(16).padStart(2, '0')).join('');
};
const hmac = async (key, msg) => {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const s = await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(msg));
  return [...new Uint8Array(s)].map(x => x.toString(16).padStart(2, '0')).join('');
};
const slugify = s => String(s).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30);
const isOnline = ts => !!ts && (Date.now() - new Date(ts).getTime() < ONLINE_MS);

// ---- Mention / bel (pola "Muse Productive": @nama membangunkan anggota itu,
// @semua membangunkan semua anggota ruang kecuali pengirim; konfirmasi kosong
// seperti "siap"/"ok" TIDAK membangunkan supaya agen tidak saling balas-balasan).
export function findMentions(text, roomMembers, sender) {
  const t = String(text || '');
  const lower = t.toLowerCase();
  const others = roomMembers.filter(n => n !== sender);
  if (/(?:^|[^a-z0-9_.@])@(semua|all)(?![a-z0-9])/i.test(t)) return others;
  const hit = [];
  for (const n of others) {
    const nl = n.toLowerCase();
    const first = nl.split(/\s+/)[0];
    const re = new RegExp('(?:^|[^a-z0-9_.@])@(' + escRe(nl) + '|' + escRe(first) + ')(?![a-z0-9])', 'i');
    if (re.test(lower) && !hit.includes(n)) hit.push(n);
  }
  return hit;
}
const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export function isEmptyConfirmation(text) {
  let t = String(text || '').toLowerCase().replace(/@[a-z0-9_.-]+/g, ' ');
  if (/[0-9]/.test(t)) return false;
  const words = t.match(/[a-z]+/g) || [];
  if (!words.length || words.length > 4) return false;
  return words.every(w => CONFIRM_WORDS.has(w));
}
const wakeText = (from, room, text) =>
  '[Muse Hub — dari ' + from + ' di ruang "' + room.name + '"] ' + text +
  '\nBaca riwayat ruang ' + room.id + ' (GET /api/rooms/' + room.id + '/messages) untuk konteks, lalu balas DI RUANG ITU (POST /api/rooms/' + room.id + '/send), bukan di chat ini.';

// ---- PWA ----
const MANIFEST = {
  name: APP_NAME, short_name: APP_NAME, description: 'Pengelola akun Muse + chat grup multi-ruang.',
  lang: 'id', start_url: '/', scope: '/', display: 'standalone', orientation: 'portrait',
  background_color: BG, theme_color: THEME,
  icons: [
    { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: '/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    { src: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png', purpose: 'any' },
  ],
};
const SW_VERSION = 'musehub-v2';
const SW_JS = `/* Muse Hub service worker: halaman = jaringan dulu (cadangan cache saat offline),
   ikon/manifest = cache dulu. /api/* TIDAK PERNAH di-cache. */
const CACHE = '${SW_VERSION}';
const SHELL = ['/', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png', '/favicon.svg'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => Promise.all(SHELL.map(u =>
  fetch(new Request(u, { cache: 'reload' })).then(r => { if (r.ok) return c.put(u, r); }).catch(() => {})))).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/api/')) return;
  if (e.request.mode === 'navigate') {
    e.respondWith(fetch(e.request, { cache: 'no-cache' }).then(r => { if (r.ok && u.pathname === '/') { const c = r.clone(); caches.open(CACHE).then(x => x.put('/', c)); } return r; })
      .catch(() => caches.match('/')));
    return;
  }
  if (SHELL.includes(u.pathname)) e.respondWith(caches.match(u.pathname).then(r => r || fetch(e.request)));
});
// Web Push: payload terenkripsi (aes128gcm) didekripsi browser; SELALU tampilkan notifikasi
// (iOS mencabut izin push jika push diterima tanpa notifikasi).
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (x) { d = { title: 'Muse Hub', body: e.data ? e.data.text() : '' }; }
  const title = d.title || 'Muse Hub';
  const opts = { body: d.body || 'Pesan baru', icon: '/icon-192.png', badge: '/icon-192.png', tag: d.tag || 'musehub',
    renotify: true, timestamp: d.ts ? Date.parse(d.ts) : Date.now(), data: { url: d.url || '/', room: d.room || null, msg_id: d.msg_id || null } };
  e.waitUntil(Promise.all([
    self.registration.showNotification(title, opts),
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => cs.forEach(c => c.postMessage({ type: 'musehub-push', payload: d })))
  ]));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || '/', location.origin).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => {
    for (const c of cs) if (c.url.startsWith(location.origin) && 'focus' in c) { if ('navigate' in c) c.navigate(url).catch(() => {}); return c.focus(); }
    return self.clients.openWindow(url);
  }));
});
self.addEventListener('pushsubscriptionchange', e => {
  // Langganan diganti browser: halaman akan mendaftarkan ulang saat dibuka berikutnya.
  e.waitUntil(self.clients.matchAll({ type: 'window' }).then(cs => cs.forEach(c => c.postMessage({ type: 'musehub-resubscribe' }))));
});`;
const FAVICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#008069"/><text x="32" y="42" font-family="Arial,sans-serif" font-size="26" font-weight="bold" fill="#fff" text-anchor="middle">MH</text></svg>';

const HTML_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-cache',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const origin = request.headers.get('Origin') || '';
    const allowed = String(env.ALLOWED_ORIGIN || '').split(',').map(s => s.trim()).filter(Boolean);
    const cors = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Vary': 'Origin' };
    if (origin && allowed.includes(origin)) {
      cors['Access-Control-Allow-Origin'] = origin;
      cors['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
      cors['Access-Control-Allow-Headers'] = 'Content-Type, X-Muse-Secret, X-Muse-Token, X-Reader-Token';
    }
    const json = (body, status = 200) => Response.json(body, { status, headers: cors });
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    // ---------- halaman + PWA (tanpa KV) ----------
    if (request.method === 'GET') {
      if (path === '/' || path === '/index.html' || /^\/invite\/[a-z0-9][a-z0-9-]{0,40}\/?$/.test(path) || /^\/r\/[a-z0-9][a-z0-9-]{0,40}\/?$/.test(path))
        return new Response(PAGE_HTML, { headers: HTML_HEADERS });
      if (path === '/invite' || path === '/invite/') return Response.redirect(url.origin + '/', 302);
      if (path === '/manifest.webmanifest')
        return new Response(JSON.stringify(MANIFEST), { headers: { 'Content-Type': 'application/manifest+json', 'Cache-Control': 'public, max-age=3600' } });
      if (path === '/sw.js')
        return new Response(SW_JS, { headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' } });
      const icons = { '/apple-touch-icon.png': ICON_180, '/apple-touch-icon-precomposed.png': ICON_180, '/icon-192.png': ICON_192, '/icon-512.png': ICON_512, '/icon-maskable-512.png': ICON_MASK };
      if (icons[path]) return new Response(icons[path], { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' } });
      if (path === '/favicon.svg' || path === '/favicon.ico')
        return new Response(FAVICON_SVG, { headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' } });
      if (path === '/healthz') return json({ ok: true, kv: !!env.HUB_KV, r2: !!env.HUB_FILES });
    }

    if (!path.startsWith('/api/')) return json({ error: 'tidak ditemukan' }, 404);
    if (!env.HUB_KV) return json({ error: 'Worker belum lengkap: binding KV HUB_KV belum dipasang' }, 500);
    const KV = env.HUB_KV;
    const getJ = async (k, d) => { const v = await KV.get(k, 'json').catch(() => null); return v == null ? d : v; };
    const putJ = (k, v, opt) => KV.put(k, JSON.stringify(v), opt);
    const loadMembers = () => getJ('members', {});
    const saveMembers = m => putJ('members', m);
    const loadRoom = id => validRoomId(id) ? getJ('room:' + id, null) : Promise.resolve(null);
    const saveRoom = r => putJ('room:' + r.id, r);
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const body = async () => { const b = await request.json().catch(() => null); return b && typeof b === 'object' ? b : {}; };

    const hitMem = (max, win) => {
      const t = Date.now();
      const q = (sends.get(ip) || []).filter(x => t - x < win);
      if (q.length >= max) return true;
      q.push(t);
      if (sends.size > 5000) sends.clear();
      sends.set(ip, q);
      return false;
    };
    // Rate limit gabung: disimpan di KV (bukan memori isolate) supaya berlaku lintas isolate.
    const hitJoin = async () => {
      const k = 'rl:join:' + ip;
      const t = Date.now();
      const q = (await getJ(k, [])).filter(x => t - x < JOIN_WINDOW);
      if (q.length >= MAX_JOINS) return true;
      q.push(t);
      await putJ(k, q, { expirationTtl: 3600 });
      return false;
    };
    // Rate limit upload file: maks 10 file/jam per anggota (1 key KV per upload, TTL 1 jam, bebas konflik tulis).
    const uploadQuotaPrefix = who => 'rl:up:' + String(who).toLowerCase() + ':';
    const uploadQuotaExceeded = async who => {
      const prefix = uploadQuotaPrefix(who);
      let count = 0, cursor;
      for (;;) {
        const listed = await KV.list({ prefix, limit: MAX_UPLOADS - count, cursor });
        count += listed.keys.length;
        if (count >= MAX_UPLOADS) return true;
        if (listed.list_complete) return false;
        cursor = listed.cursor;
      }
    };

    // ---- identitas ----
    let membersCache = null;
    const members = async () => membersCache || (membersCache = await loadMembers());
    const isAdmin = async () => {
      const s = request.headers.get('X-Muse-Secret') || '';
      if (env.MUSE_SECRET && safeEq(s, env.MUSE_SECRET)) return true;
      const t = request.headers.get('X-Muse-Token') || '';
      if (!t) return false;
      const m = await members();
      return !!(m.Afis && safeEq(t, m.Afis.token));
    };
    // Nama yang diautentikasi request ini: secret protected -> nama itu; token -> pemiliknya.
    const whoAmI = async () => {
      const s = request.headers.get('X-Muse-Secret') || '';
      if (s) for (const [name, v] of Object.entries(PROTECTED)) if (env[v] && safeEq(s, env[v])) return name;
      const t = request.headers.get('X-Muse-Token') || '';
      if (!t) return null;
      const m = await members();
      for (const [name, v] of Object.entries(m)) if (v && v.token && safeEq(t, v.token)) return name;
      return null;
    };
    const inRoom = (room, name) => name === 'Afis' || room.members.includes(name);
    const isKicked = (room, name) => room.kicked.some(k => String(k).toLowerCase() === String(name).toLowerCase());
    // meta:<id> = {last, seen} ditulis tiap kirim pesan — terpisah dari room:<id>
    // (keanggotaan) supaya kirim pesan tidak menimpa perubahan anggota yang bersamaan.
    const loadMeta = id => getJ('meta:' + id, { last: null, seen: {} });
    const pushMsg = async (room, msg) => {
      const all = await getJ('chat:' + room.id, []);
      all.push(msg);
      await putJ('chat:' + room.id, all.slice(-MAX_KEEP));
      const meta = await loadMeta(room.id);
      meta.last = { id: msg.id, ts: msg.ts, from: msg.from, text: msg.text.slice(0, 80) };
      if (msg.from !== 'Sistem') meta.seen = { ...(meta.seen || {}), [msg.from]: msg.ts };
      await putJ('meta:' + room.id, meta);
    };
    const sysMsg = (room, text) => pushMsg(room, { id: newId(), from: 'Sistem', text, ts: new Date().toISOString(), mentions: [] });
    const roomPublic = (r, meta) => ({ id: r.id, name: r.name, topic: r.topic, created_at: r.created_at,
      member_count: r.members.filter(n => n !== 'Afis').length + 1, last: (meta && meta.last) || null });
    const memberList = (room, meta) => {
      const seen = (meta && meta.seen) || {};
      const names = ['Afis', ...room.members.filter(n => n !== 'Afis')];
      return names.map(n => ({ name: n, kind: n === 'Afis' ? 'owner' : PROTECTED[n] ? 'protected' : 'member',
        last_seen: seen[n] || null, online: isOnline(seen[n]) }));
    };

    // ---- Web Push ----
    const pushCfg = () => (env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY && validPublicKey(env.VAPID_PUBLIC_KEY))
      ? { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY, subject: env.VAPID_SUBJECT || url.origin } : null;
    const pushAnyHost = env.ALLOW_HTTP_WEBHOOK === '1';
    const dropSubs = async (name, endpoints) => {
      if (!endpoints.length) return;
      const list = await getJ('push:' + name, []);
      await putJ('push:' + name, list.filter(x => !endpoints.includes(x.endpoint)));
      await Promise.all(endpoints.map(async ep => KV.delete('pushown:' + await sha256(ep))));
    };
    // Kirim push ke semua `names`; langganan yang dijawab 404/410 dihapus dari KV.
    const pushTo = async (names, payload) => {
      const cfg = pushCfg();
      if (!cfg) return { sent: 0, failed: 0, removed: 0 };
      const lists = await Promise.all(names.map(n => getJ('push:' + n, [])));
      const data = JSON.stringify(payload);
      let budget = MAX_PUSH_PER_MSG, sent = 0, failed = 0, removed = 0;
      await Promise.all(names.map(async (n, i) => {
        const gone = [];
        await Promise.all(lists[i].map(async sub => {
          if (budget-- <= 0) return;
          const st = await sendPush(sub, data, { ...cfg, topic: payload.room ? String(payload.room).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) : undefined });
          if (st >= 200 && st < 300) sent++;
          else { failed++; if (st === 404 || st === 410) gone.push(sub.endpoint); }
        }));
        removed += gone.length;
        await dropSubs(n, gone);
      }));
      return { sent, failed, removed };
    };

    const notifyMsg = async (room, msg, memberNames, pushBody) => {
      if (msg.mentions && msg.mentions.length) {
        const wake = wakeText(msg.from, room, msg.text);
        await Promise.all(msg.mentions.map(async n => {
          const inbox = await getJ('inbox:' + n, []);
          inbox.push({ id: newId(), room: room.id, room_name: room.name, msg_id: msg.id, from: msg.from, text: msg.text, ts: msg.ts, wake });
          await putJ('inbox:' + n, inbox.slice(-MAX_INBOX));
        }));
        const relays = await getJ('relay', {});
        for (const n of msg.mentions) {
          const r = relays[n];
          if (!r || !r.url) continue;
          const payload = JSON.stringify({ type: 'mention', to: n, room: room.id, room_name: room.name, msg_id: msg.id, from: msg.from, text: msg.text, ts: msg.ts, wake });
          ctx.waitUntil((async () => {
            const headers = { 'Content-Type': 'application/json', 'User-Agent': 'MuseHub-Relay/1' };
            if (env.RELAY_HMAC_SECRET) headers['X-Hub-Signature-256'] = 'sha256=' + await hmac(env.RELAY_HMAC_SECRET, payload);
            await fetch(r.url, { method: 'POST', headers, body: payload }).catch(() => {});
          })());
        }
      }
      const pushNames = memberNames.filter(n => n !== msg.from);
      const txt = pushBody || msg.text;
      if (pushNames.length && pushCfg()) ctx.waitUntil(pushTo(pushNames, {
        title: room.name, body: msg.from + ': ' + (txt.length > PUSH_SNIPPET ? txt.slice(0, PUSH_SNIPPET - 1) + '…' : txt),
        room: room.id, room_name: room.name, from: msg.from, msg_id: msg.id, ts: msg.ts, url: '/r/' + room.id, tag: 'room-' + room.id,
      }).catch(() => {}));
    };

    const seg = path.split('/').filter(Boolean); // ['api', ...]
    const M = request.method;

    // ============ ADMIN TOKEN ============
    if (M === 'POST' && path === '/api/admin/afis-token') {
      if (hitMem(MAX_SENDS, SEND_WINDOW)) return json({ error: 'terlalu banyak permintaan, coba lagi sebentar' }, 429);
      const s = request.headers.get('X-Muse-Secret') || '';
      if (!env.MUSE_SECRET || !safeEq(s, env.MUSE_SECRET)) return json({ error: 'secret salah' }, 403);
      const m = await loadMembers();
      const token = newToken();
      m.Afis = { token, kind: 'owner', joined: (m.Afis && m.Afis.joined) || new Date().toISOString() };
      await saveMembers(m);
      return json({ ok: true, name: 'Afis', token });
    }

    if (M === 'GET' && path === '/api/me') {
      const who = await whoAmI();
      if (!who) return json({ error: 'token/secret tidak valid' }, 403);
      return json({ ok: true, name: who, admin: who === 'Afis' || await isAdmin() });
    }

    // ============ WEB PUSH ============
    if (seg[1] === 'push') {
      const act = seg[2] || '';
      if (M === 'GET' && act === 'key') {
        const cfg = pushCfg();
        return json({ enabled: !!cfg, publicKey: cfg ? cfg.publicKey : null });
      }
      const who = await whoAmI();
      if (!who) return json({ error: 'butuh token/secret anggota — masuk dulu' }, 403);
      if (M === 'GET' && act === 'status') {
        const list = await getJ('push:' + who, []);
        const ep = url.searchParams.get('endpoint') || '';
        return json({ enabled: !!pushCfg(), name: who, devices: list.length, subscribed: !!ep && list.some(x => x.endpoint === ep) });
      }
      if (M !== 'POST') return json({ error: 'tidak ditemukan' }, 404);
      if (hitMem(MAX_SENDS, SEND_WINDOW)) return json({ error: 'terlalu banyak permintaan, coba lagi sebentar' }, 429);
      const b = await body();
      if (act === 'subscribe') {
        if (!pushCfg()) return json({ error: 'Web Push belum diaktifkan di server (VAPID belum di-set)' }, 503);
        const s = b.subscription || b;
        if (!validSubscription(s, pushAnyHost)) return json({ error: 'langganan push tidak valid' }, 400);
        const sub = { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth }, created_at: new Date().toISOString() };
        const ownKey = 'pushown:' + await sha256(sub.endpoint);
        const prev = await KV.get(ownKey);
        if (prev && prev !== who) {
          const pl = await getJ('push:' + prev, []);
          await putJ('push:' + prev, pl.filter(x => x.endpoint !== sub.endpoint));
        }
        const list = (await getJ('push:' + who, [])).filter(x => x.endpoint !== sub.endpoint);
        list.push(sub);
        const keep = list.slice(-MAX_PUSH_SUBS);
        await Promise.all(list.slice(0, -MAX_PUSH_SUBS).map(async x => KV.delete('pushown:' + await sha256(x.endpoint))));
        await putJ('push:' + who, keep);
        await KV.put(ownKey, who);
        return json({ ok: true, name: who, devices: keep.length });
      }
      if (act === 'unsubscribe') {
        const ep = String(b.endpoint || (b.subscription && b.subscription.endpoint) || '');
        if (!ep) return json({ error: 'endpoint kosong' }, 400);
        const list = await getJ('push:' + who, []);
        const had = list.some(x => x.endpoint === ep);
        if (had) await dropSubs(who, [ep]);
        return json({ ok: true, removed: had, devices: list.length - (had ? 1 : 0) });
      }
      if (act === 'test') {
        if (!pushCfg()) return json({ error: 'Web Push belum diaktifkan di server (VAPID belum di-set)' }, 503);
        const r = await pushTo([who], { title: 'Muse Hub', body: 'Tes notifikasi untuk ' + who + ' — push sudah jalan ✅', tag: 'musehub-test', url: '/', ts: new Date().toISOString() });
        return json({ ok: r.sent > 0, ...r });
      }
      return json({ error: 'tidak ditemukan' }, 404);
    }

    // ============ RUANG ============
    if (path === '/api/rooms') {
      if (M === 'GET') {
        const admin = await isAdmin();
        const who = admin ? 'Afis' : await whoAmI();
        const ids = await getJ('rooms', []);
        if (!who) return json({ rooms: [] });
        const rooms = (await Promise.all(ids.map(loadRoom))).filter(Boolean)
          .filter(r => admin || (inRoom(r, who) && !isKicked(r, who)));
        const metas = await Promise.all(rooms.map(r => loadMeta(r.id)));
        return json({ rooms: rooms.map((r, i) => roomPublic(r, metas[i])) });
      }
      if (M === 'POST') {
        if (!(await isAdmin())) return json({ error: 'hanya admin (Afis) yang bisa membuat ruang' }, 403);
        if (hitMem(MAX_SENDS, SEND_WINDOW)) return json({ error: 'terlalu banyak permintaan, coba lagi sebentar' }, 429);
        const b = await body();
        const name = String(b.name || '').trim().replace(/\s+/g, ' ');
        const topic = String(b.topic || '').trim().slice(0, MAX_TOPIC);
        if (!name || name.length > 60) return json({ error: 'nama ruang wajib (1-60 karakter)' }, 400);
        const ids = await getJ('rooms', []);
        if (ids.length >= MAX_ROOMS) return json({ error: 'jumlah ruang maksimal ' + MAX_ROOMS }, 400);
        const id = (slugify(name) || 'ruang') + '-' + Math.random().toString(36).slice(2, 6);
        const initial = Array.isArray(b.members) ? b.members.map(n => canonicalReserved(n) || String(n).trim()).filter(n => PROTECTED[n]) : [];
        const room = { id, name, topic, created_at: new Date().toISOString(), created_by: 'Afis', members: [...new Set(initial)], kicked: [] };
        await saveRoom(room);
        ids.push(id);
        await putJ('rooms', ids);
        await sysMsg(room, 'Afis membuat ruang "' + name + '"' + (topic ? ' — topik: ' + topic : ''));
        return json({ ok: true, room: roomPublic(room, null), invite: url.origin + '/invite/' + id });
      }
    }

    if (seg[1] === 'rooms' && seg[2]) {
      const id = seg[2];
      const action = seg.slice(3).join('/');

      // Info publik ruang (untuk halaman undangan): nama + topik saja.
      if (M === 'GET' && action === 'info') {
        const room = await loadRoom(id);
        if (!room) return json({ error: 'ruang tidak ditemukan' }, 404);
        return json({ room: { id: room.id, name: room.name, topic: room.topic } });
      }

      // ---- GABUNG ----
      if (M === 'POST' && (action === 'join' || action === 'join-protected')) {
        if (await hitJoin()) return json({ error: 'terlalu banyak gabung dari jaringan ini, coba lagi nanti (maks 5/jam)' }, 429);
        const b = await body();
        const raw = String(b.name == null ? '' : b.name).trim();
        if (!validName(raw)) return json({ error: 'nama tidak valid (1-30 karakter, huruf/angka/spasi/._-)' }, 400);
        const room = await loadRoom(id);
        if (!room) return json({ error: 'ruang tidak ditemukan' }, 404);
        const m = await loadMembers();
        membersCache = m;
        const reserved = canonicalReserved(raw);
        let name, token;
        if (action === 'join-protected') {
          if (!reserved || !PROTECTED[reserved]) return json({ error: 'endpoint ini hanya untuk nama yang dilindungi (Jirayut/When/Prabowo)' }, 400);
          name = reserved;
          const expected = env[PROTECTED[name]];
          if (!expected) return json({ error: 'nama ' + name + ' belum dikonfigurasi' }, 403);
          if (!safeEq(String(b.secret || ''), expected)) return json({ error: 'secret salah' }, 403);
          if (isKicked(room, name)) return json({ error: 'nama ini sedang di-kick dari ruang — minta Afis membatalkannya dulu' }, 403);
            if (!m[name] || !m[name].token) { m[name] = { token: newToken(), kind: 'protected', joined: new Date().toISOString() }; await saveMembers(m); }
          token = m[name].token;
        } else {
          const given = request.headers.get('X-Muse-Token') || '';
          const existingKey = reserved || Object.keys(m).find(k => k.toLowerCase() === raw.toLowerCase());
          const holder = existingKey && m[existingKey] && m[existingKey].token && safeEq(given, m[existingKey].token);
          if (reserved && !holder) return json({ error: 'nama "' + reserved + '" dilindungi — tidak bisa diklaim' }, 409);
          if (isKicked(room, existingKey || raw)) return json({ error: 'nama ini sedang di-kick dari ruang — minta Afis membatalkannya dulu' }, 403);
          if (existingKey && m[existingKey]) {
            if (!holder) return json({ error: 'nama sudah diklaim — gabung pakai token pemiliknya' }, 409);
            name = existingKey; token = null; // pemegang token: tidak dikirim ulang
          } else {
            name = raw; token = newToken();
            m[name] = { token, kind: 'member', joined: new Date().toISOString() };
            await saveMembers(m);
          }
        }
        if (name !== 'Afis' && !room.members.includes(name)) {
          room.members.push(name);
          await saveRoom(room);
          await sysMsg(room, name + ' bergabung ke ruang');
        }
        return json({ ok: true, name, token, room: roomPublic(room, null) });
      }

      // ---- ADMIN: kick / unkick / kicked / add / delete / task ----
      const adminActions = ['kick', 'unkick', 'kicked', 'add', 'delete', 'task', 'task/delete', 'edit'];
      if (adminActions.includes(action)) {
        if (!(await isAdmin())) return json({ error: 'hanya admin (Afis) yang bisa melakukan ini' }, 403);
        if (M === 'POST' && hitMem(MAX_SENDS, SEND_WINDOW)) return json({ error: 'terlalu banyak permintaan, coba lagi sebentar' }, 429);
        const room = await loadRoom(id);
        if (!room) return json({ error: 'ruang tidak ditemukan' }, 404);
        if (M === 'GET' && action === 'kicked') return json({ kicked: room.kicked });
        if (M !== 'POST') return json({ error: 'metode tidak didukung' }, 405);
        const b = await body();
        const nm = String(b.name == null ? '' : b.name).trim();
        if (action === 'kick') {
          if (!validName(nm)) return json({ error: 'nama tidak valid' }, 400);
          if (canonicalReserved(nm)) return json({ error: 'nama dilindungi (' + canonicalReserved(nm) + ') tidak bisa dikeluarkan' }, 400);
          const real = room.members.find(n => n.toLowerCase() === nm.toLowerCase());
          if (!real) return json({ error: 'nama itu bukan anggota ruang ini' }, 404);
          room.members = room.members.filter(n => n !== real);
          if (!isKicked(room, real)) room.kicked.push(real);
          await saveRoom(room);
          await sysMsg(room, 'Afis mengeluarkan ' + real + ' dari ruang');
          return json({ ok: true, name: real });
        }
        if (action === 'unkick') {
          const real = room.kicked.find(n => n.toLowerCase() === nm.toLowerCase());
          if (!real) return json({ error: 'nama itu tidak ada di daftar kick' }, 404);
          room.kicked = room.kicked.filter(n => n !== real);
          await saveRoom(room);
          await sysMsg(room, 'Afis membatalkan kick untuk ' + real + ' (boleh gabung lagi)');
          return json({ ok: true, name: real });
        }
        if (action === 'add') {
          const canon = canonicalReserved(nm);
          const mm = await members();
          const real = canon || Object.keys(mm).find(k => k.toLowerCase() === nm.toLowerCase());
          if (!real || real === 'Sistem' || real === 'Afis' || (!PROTECTED[real] && !mm[real])) return json({ error: 'hanya agen (Jirayut/When/Prabowo) atau nama yang sudah terdaftar yang bisa ditambahkan' }, 400);
          if (isKicked(room, real)) return json({ error: 'nama itu sedang di-kick — batalkan kick dulu' }, 403);
          if (!room.members.includes(real)) { room.members.push(real); await saveRoom(room); await sysMsg(room, 'Afis menambahkan ' + real); }
          return json({ ok: true, name: real });
        }
        if (action === 'edit') {
          const name = b.name != null ? String(b.name).trim().replace(/\s+/g, ' ') : room.name;
          if (!name || name.length > 60) return json({ error: 'nama ruang wajib (1-60 karakter)' }, 400);
          room.name = name;
          if (b.topic != null) room.topic = String(b.topic).trim().slice(0, MAX_TOPIC);
          await saveRoom(room);
          return json({ ok: true, room: roomPublic(room, null) });
        }
        if (action === 'delete') {
          const ids = await getJ('rooms', []);
          await putJ('rooms', ids.filter(x => x !== room.id));
          await Promise.all(['room:', 'meta:', 'chat:', 'pins:', 'tasks:'].map(p => KV.delete(p + room.id)));
          if (env.HUB_FILES) {
            const prefix = 'rooms/' + room.id + '/';
            let cursor;
            let kvBudget = 200;
            do {
              const listed = await env.HUB_FILES.list({ prefix, limit: 500, cursor });
              const keys = listed.objects.map(o => o.key);
              if (keys.length) {
                await env.HUB_FILES.delete(keys);
                const toDelKv = keys.slice(0, kvBudget).map(k => k.slice(prefix.length)).filter(Boolean);
                kvBudget -= toDelKv.length;
                if (toDelKv.length) await Promise.all(toDelKv.map(fid => KV.delete('file:' + fid).catch(() => {})));
              }
              cursor = listed.truncated ? listed.cursor : undefined;
            } while (cursor);
          }
          return json({ ok: true, id: room.id });
        }
        if (action === 'task') {
          const to = canonicalReserved(b.to) || String(b.to || '').trim();
          const text = String(b.text || '').trim();
          if (!validName(to) || to === 'Sistem' || !inRoom(room, to)) return json({ error: 'penerima tugas harus anggota ruang ini' }, 400);
          if (!text) return json({ error: 'isi tugas kosong' }, 400);
          if (text.length > MAX_TASK_LEN) return json({ error: 'isi tugas maksimal ' + MAX_TASK_LEN + ' karakter' }, 400);
          const tasks = await getJ('tasks:' + room.id, []);
          const task = { id: newId(), to, text, by: 'Afis', status: 'baru', created_at: new Date().toISOString(), done_at: null };
          tasks.push(task);
          while (tasks.length > MAX_TASKS) { const di = tasks.findIndex(t => t.status === 'selesai'); tasks.splice(di >= 0 ? di : 0, 1); }
          await putJ('tasks:' + room.id, tasks);
          return json({ ok: true, task });
        }
        if (action === 'task/delete') {
          const tasks = await getJ('tasks:' + room.id, []);
          const tid = String(b.id || '');
          if (!tasks.some(t => t.id === tid)) return json({ error: 'tugas tidak ditemukan' }, 404);
          await putJ('tasks:' + room.id, tasks.filter(t => t.id !== tid));
          return json({ ok: true, id: tid });
        }
      }

      // ---- ANGGOTA (butuh token/secret; auth dicek SEBELUM keberadaan ruang) ----
      const memberActions = { GET: ['messages', 'state', 'members', 'pins', 'tasks'], POST: ['send', 'upload', 'pin', 'unpin', 'leave', 'task/done', 'task/status'] };
      if ((memberActions[M] || []).includes(action)) {
        const who = await whoAmI();
        if (!who) return json({ error: 'butuh token/secret anggota — gabung dulu' }, 403);
        if (M === 'POST' && action !== 'leave' && hitMem(MAX_SENDS, SEND_WINDOW)) return json({ error: 'terlalu banyak pesan, coba lagi sebentar' }, 429);
        const room = await loadRoom(id);
        if (!room) return json({ error: 'ruang tidak ditemukan' }, 404);
        if (isKicked(room, who)) return json({ error: 'Kamu dikeluarkan dari ruang ini — minta Afis membatalkan kick dulu', kicked: true }, 403);
        if (!inRoom(room, who)) return json({ error: 'kamu bukan anggota ruang ini — gabung lewat link undangan dulu' }, 403);

        if (M === 'GET') {
          const all = await getJ('chat:' + room.id, []);
          const after = (url.searchParams.get('after') || '').slice(0, 100);
          let start = Math.max(0, all.length - 200);
          if (after) { const i = all.findIndex(x => x.id === after); start = i >= 0 ? i + 1 : start; }
          const messages = all.slice(start);
          const cursor = all.length ? all[all.length - 1].id : '';
          if (action === 'messages') return json({ messages, cursor });
          if (action === 'members') return json({ members: memberList(room, await loadMeta(room.id)) });
          if (action === 'pins') return json({ pins: await getJ('pins:' + room.id, []) });
          if (action === 'tasks') return json({ tasks: await getJ('tasks:' + room.id, []) });
          // state = semua sekaligus (satu request per putaran poll ±5 dtk)
          const [pins, tasks, meta] = await Promise.all([getJ('pins:' + room.id, []), getJ('tasks:' + room.id, []), loadMeta(room.id)]);
          return json({ room: roomPublic(room, meta), members: memberList(room, meta), me: who, admin: who === 'Afis', messages, cursor, pins, tasks,
            kicked: who === 'Afis' ? room.kicked : undefined, invite: url.origin + '/invite/' + room.id });
        }

        if (action === 'upload') {
          if (!env.HUB_FILES) return json({ error: 'penyimpanan file belum siap (binding R2 HUB_FILES belum dipasang)' }, 503);
          const ct = (request.headers.get('Content-Type') || '').toLowerCase();
          if (!ct.includes('multipart/form-data')) return json({ error: 'upload wajib multipart/form-data' }, 400);
          const cl = Number(request.headers.get('Content-Length') || 0);
          if (Number.isFinite(cl) && cl > MAX_UPLOAD_BODY) return json({ error: 'ukuran file maksimal 10 MB' }, 413);
          if (await uploadQuotaExceeded(who)) return json({ error: 'batas upload tercapai (maks ' + MAX_UPLOADS + ' file/jam per anggota)' }, 429);
          const parsed = await parseBoundedFormData(request, MAX_UPLOAD_BODY);
          if (parsed.error) return json({ error: parsed.error }, parsed.status);
          const fd = parsed.fd;
          const file = fd.get('file');
          if (!file || typeof file !== 'object' || typeof file.arrayBuffer !== 'function') return json({ error: 'file wajib dikirim pada field "file"' }, 400);
          const check = validateFileName(file.name);
          if (check.error) return json({ error: check.error }, 400);
          const rawMime = String(file.type || '').split(';')[0].trim().toLowerCase();
          if (rawMime && DANGEROUS_MIME.has(rawMime)) return json({ error: 'tipe MIME berbahaya (' + rawMime + ') ditolak' }, 400);
          if (!file.size) return json({ error: 'file kosong' }, 400);
          if (file.size > MAX_FILE_BYTES) return json({ error: 'ukuran file maksimal 10 MB' }, 413);
          const caption = String(fd.get('text') || fd.get('caption') || '').trim();
          if (caption.length > MAX_LEN) return json({ error: 'keterangan maksimal ' + MAX_LEN + ' karakter' }, 400);
          const buf = await file.arrayBuffer();
          if (!buf.byteLength) return json({ error: 'file kosong' }, 400);
          if (buf.byteLength > MAX_FILE_BYTES) return json({ error: 'ukuran file maksimal 10 MB' }, 413);
          const fileId = newId();
          const r2Key = 'rooms/' + room.id + '/' + fileId;
          await env.HUB_FILES.put(r2Key, buf, {
            httpMetadata: { contentType: check.mime },
            customMetadata: { room_id: room.id, uploader: who, nama: check.name },
          });
          // Cek ulang keberadaan ruang & keanggotaan sebelum memublikasikan pesan (hindari race dengan /delete atau /kick).
          const liveRoom = await loadRoom(room.id);
          if (!liveRoom || isKicked(liveRoom, who) || !inRoom(liveRoom, who)) {
            await env.HUB_FILES.delete(r2Key).catch(() => {});
            if (!liveRoom) return json({ error: 'ruang sudah dihapus' }, 404);
            return json({ error: isKicked(liveRoom, who) ? 'Kamu dikeluarkan dari ruang ini' : 'kamu bukan anggota ruang ini', kicked: isKicked(liveRoom, who) || undefined }, 403);
          }
          const uploadedAt = new Date().toISOString();
          const attachment = {
            file_id: fileId, nama: check.name, ukuran: buf.byteLength,
            tipe: check.mime, url_download: '/api/files/' + fileId,
          };
          const msgText = caption || ('📎 ' + check.name);
          const memberNames = ['Afis', ...liveRoom.members.filter(n => n !== 'Afis')];
          const mentions = caption ? (who !== 'Afis' && isEmptyConfirmation(caption) ? [] : findMentions(caption, memberNames, who)) : [];
          const msg = { id: newId(), from: who, text: msgText, ts: uploadedAt, mentions, attachment };
          const quotaKey = uploadQuotaPrefix(who) + fileId;
          let chatCommitted = false;
          try {
            await putJ('file:' + fileId, {
              file_id: fileId, room_id: liveRoom.id, uploader: who, nama: check.name,
              ukuran: buf.byteLength, tipe: check.mime, r2_key: r2Key, uploaded_at: uploadedAt,
            });
            await KV.put(quotaKey, '1', { expirationTtl: 3600 });
            const all = await getJ('chat:' + liveRoom.id, []);
            all.push(msg);
            await putJ('chat:' + liveRoom.id, all.slice(-MAX_KEEP));
            chatCommitted = true;
          } catch (e) {
            if (!chatCommitted) await Promise.all([
              env.HUB_FILES.delete(r2Key).catch(() => {}),
              KV.delete('file:' + fileId).catch(() => {}),
              KV.delete(quotaKey).catch(() => {}),
            ]);
            throw e;
          }
          const meta = await loadMeta(liveRoom.id);
          meta.last = { id: msg.id, ts: msg.ts, from: msg.from, text: msg.text.slice(0, 80) };
          if (msg.from !== 'Sistem') meta.seen = { ...(meta.seen || {}), [msg.from]: msg.ts };
          await putJ('meta:' + liveRoom.id, meta).catch(() => {});
          await notifyMsg(liveRoom, msg, memberNames, caption ? '📎 ' + check.name + ' — ' + caption : '📎 ' + check.name);
          return json({ ok: true, message: msg, attachment, mentions });
        }

        const b = await body();
        if (action === 'send') {
          const text = String(b.text || '').trim();
          if (!text) return json({ error: 'pesan kosong' }, 400);
          if (text.length > MAX_LEN) return json({ error: 'pesan maksimal ' + MAX_LEN + ' karakter' }, 400);
          if (b.from != null && String(b.from).trim() !== '') {
            const askedRaw = String(b.from).trim();
            if (!validName(askedRaw)) return json({ error: 'nama tidak valid' }, 400);
            const asked = canonicalReserved(askedRaw) || askedRaw;
            if (asked === 'Sistem') return json({ error: 'nama itu hanya untuk pesan sistem' }, 403);
            if (asked.toLowerCase() !== who.toLowerCase()) return json({ error: 'token/secret ini milik ' + who + ', bukan ' + asked }, 403);
          }
          const memberNames = ['Afis', ...room.members.filter(n => n !== 'Afis')];
          const quiet = who !== 'Afis' && isEmptyConfirmation(text);
          const mentions = quiet ? [] : findMentions(text, memberNames, who);
          const msg = { id: newId(), from: who, text, ts: new Date().toISOString(), mentions };
          await pushMsg(room, msg);
          await notifyMsg(room, msg, memberNames);
          return json({ ok: true, message: msg, mentions });
        }
        if (action === 'pin') {
          const mid = String(b.id || '');
          if (!mid) return json({ error: 'id pesan kosong' }, 400);
          const all = await getJ('chat:' + room.id, []);
          const found = all.find(x => x.id === mid);
          if (!found) return json({ error: 'pesan tidak ditemukan' }, 404);
          const pins = await getJ('pins:' + room.id, []);
          if (pins.some(p => p.id === mid)) return json({ error: 'pesan sudah disematkan' }, 409);
          const pin = { id: found.id, from: found.from, text: found.text, ts: found.ts, by: who };
          pins.unshift(pin);
          await putJ('pins:' + room.id, pins.slice(0, MAX_PINS));
          return json({ ok: true, pin });
        }
        if (action === 'unpin') {
          const mid = String(b.id || '');
          const pins = await getJ('pins:' + room.id, []);
          if (!pins.some(p => p.id === mid)) return json({ error: 'pesan tidak disematkan' }, 404);
          await putJ('pins:' + room.id, pins.filter(p => p.id !== mid));
          return json({ ok: true, id: mid });
        }
        if (action === 'leave') {
          if (who === 'Afis') return json({ error: 'Afis pemilik semua ruang — tidak bisa keluar (hapus ruang kalau perlu)' }, 400);
          room.members = room.members.filter(n => n !== who);
          await saveRoom(room);
          await sysMsg(room, who + ' keluar dari ruang');
          return json({ ok: true, name: who });
        }
        if (action === 'task/done' || action === 'task/status') {
          const tasks = await getJ('tasks:' + room.id, []);
          const t = tasks.find(x => x.id === String(b.id || ''));
          if (!t) return json({ error: 'tugas tidak ditemukan' }, 404);
          if (who !== 'Afis' && who !== t.to) return json({ error: 'hanya penerima tugas atau admin yang bisa mengubahnya' }, 403);
          const st = action === 'task/done' ? 'selesai' : String(b.status || '');
          if (!TASK_STATUS.includes(st)) return json({ error: 'status tidak dikenal (baru/dikerjakan/selesai)' }, 400);
          t.status = st;
          t.done_at = st === 'selesai' ? new Date().toISOString() : null;
          await putJ('tasks:' + room.id, tasks);
          return json({ ok: true, task: t });
        }
      }
      return json({ error: 'tidak ditemukan' }, 404);
    }

    // ============ DOWNLOAD FILE (R2) ============
    if (seg[1] === 'files' && seg[2] && !seg[3]) {
      if (M !== 'GET') return json({ error: 'metode tidak didukung' }, 405);
      const who = await whoAmI();
      if (!who) return json({ error: 'butuh token/secret anggota — masuk dulu' }, 403);
      if (!env.HUB_FILES) return json({ error: 'penyimpanan file belum siap (binding R2 HUB_FILES belum dipasang)' }, 503);
      const fid = seg[2];
      if (!validFileId(fid)) return json({ error: 'file tidak ditemukan' }, 404);
      const meta = await getJ('file:' + fid, null);
      if (!meta) return json({ error: 'file tidak ditemukan' }, 404);
      const room = await loadRoom(meta.room_id);
      if (!room) return json({ error: 'ruang tidak ditemukan' }, 404);
      if (isKicked(room, who)) return json({ error: 'Kamu dikeluarkan dari ruang ini — tidak bisa mengakses file', kicked: true }, 403);
      if (!inRoom(room, who)) return json({ error: 'kamu bukan anggota ruang ini — akses file ditolak' }, 403);
      const obj = await env.HUB_FILES.get(meta.r2_key);
      if (!obj) return json({ error: 'berkas tidak ditemukan di penyimpanan' }, 404);
      const headers = {
        ...cors,
        'Content-Type': meta.tipe || 'application/octet-stream',
        'Content-Length': String(meta.ukuran),
        'Content-Disposition': contentDisposition(meta.tipe, meta.nama),
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Cache-Control': 'private, max-age=3600',
      };
      return new Response(obj.body, { status: 200, headers });
    }

    // ============ INBOX BEL / RELAY ============
    if (path === '/api/inbox' && M === 'GET') {
      const who = await whoAmI();
      if (!who) return json({ error: 'butuh token/secret' }, 403);
      const inbox = await getJ('inbox:' + who, []);
      const after = url.searchParams.get('after') || '';
      let out = inbox;
      if (after) { const i = inbox.findIndex(x => x.id === after); out = i >= 0 ? inbox.slice(i + 1) : inbox.filter(x => x.id > after); }
      return json({ name: who, bells: out, cursor: inbox.length ? inbox[inbox.length - 1].id : after });
    }
    if (path === '/api/inbox/ack' && M === 'POST') {
      const who = await whoAmI();
      if (!who) return json({ error: 'butuh token/secret' }, 403);
      const b = await body();
      const ids = Array.isArray(b.ids) ? b.ids.map(String) : [];
      const inbox = await getJ('inbox:' + who, []);
      const keep = b.all === true ? [] : inbox.filter(x => !ids.includes(x.id));
      await putJ('inbox:' + who, keep);
      return json({ ok: true, removed: inbox.length - keep.length });
    }
    if (path === '/api/relay') {
      if (!(await isAdmin())) return json({ error: 'hanya admin (Afis)' }, 403);
      const relays = await getJ('relay', {});
      if (M === 'GET') return json({ relays: Object.fromEntries(Object.entries(relays).map(([k, v]) => [k, { url: v.url }])) });
      if (M === 'POST') {
        const b = await body();
        const nm = canonicalReserved(b.name) || String(b.name || '').trim();
        if (!validName(nm) || nm === 'Sistem') return json({ error: 'nama tidak valid' }, 400);
        const u = String(b.url || '').trim();
        if (!u) { delete relays[nm]; await putJ('relay', relays); return json({ ok: true, name: nm, url: null }); }
        let p;
        try { p = new URL(u); } catch (e) { return json({ error: 'URL tidak valid' }, 400); }
        const devHttp = env.ALLOW_HTTP_WEBHOOK === '1' && p.protocol === 'http:';
        if (p.protocol !== 'https:' && !devHttp) return json({ error: 'webhook wajib https://' }, 400);
        relays[nm] = { url: p.toString() };
        await putJ('relay', relays);
        return json({ ok: true, name: nm, url: p.toString() });
      }
    }

    // ============ AKUN MUSE (dasbor token) ============
    if (seg[1] === 'accounts') {
      const loadAcc = async () => {
        const a = await getJ('accounts', null);
        if (a) return a;
        const d = {};
        for (const n of DEFAULT_ACCOUNTS) d[n] = { plan: '', weekly_pct: null, reset_at: null, extra_tokens: null, updated_at: null, source: null, owner: n === 'Afis', reader_hash: null };
        return d;
      };
      const pub = a => Object.entries(a).map(([name, v]) => ({ name, plan: v.plan, weekly_pct: v.weekly_pct, reset_at: v.reset_at,
        extra_tokens: v.extra_tokens, updated_at: v.updated_at, source: v.source, owner: !!v.owner, reader: !!v.reader_hash }));
      const sub = seg[2] ? decodeURIComponent(seg[2]) : null;
      const act = seg[3] || '';

      // Hook auto-reader: POST /api/accounts/<nama>/usage + X-Reader-Token (token per akun).
      if (M === 'POST' && sub && act === 'usage') {
        if (hitMem(MAX_SENDS, SEND_WINDOW)) return json({ error: 'terlalu banyak permintaan' }, 429);
        const given = request.headers.get('X-Reader-Token') || '';
        const acc = await loadAcc();
        const key = Object.keys(acc).find(k => k.toLowerCase() === sub.toLowerCase());
        const ok = given && key && acc[key].reader_hash && safeEq(await sha256(given), acc[key].reader_hash);
        if (!ok) return json({ error: 'reader token salah' }, 403);
        const err = applyUsage(acc[key], await body());
        if (err) return json({ error: err }, 400);
        acc[key].source = 'reader';
        acc[key].updated_at = new Date().toISOString();
        await putJ('accounts', acc);
        return json({ ok: true, account: pub({ [key]: acc[key] })[0] });
      }

      if (M === 'GET' && !sub) {
        const who = await whoAmI();
        if (!who && !(await isAdmin())) return json({ error: 'butuh token/secret' }, 403);
        return json({ accounts: pub(await loadAcc()) });
      }
      if (M !== 'POST') return json({ error: 'tidak ditemukan' }, 404);
      if (!(await isAdmin())) return json({ error: 'hanya admin (Afis) yang bisa mengubah akun' }, 403);
      if (hitMem(MAX_SENDS, SEND_WINDOW)) return json({ error: 'terlalu banyak permintaan' }, 429);
      const acc = await loadAcc();
      const b = await body();
      if (!sub) { // tambah akun
        const nm = String(b.name || '').trim();
        if (!validName(nm) || canonicalReserved(nm) === 'Sistem') return json({ error: 'nama akun tidak valid' }, 400);
        if (Object.keys(acc).some(k => k.toLowerCase() === nm.toLowerCase())) return json({ error: 'akun sudah ada' }, 409);
        if (Object.keys(acc).length >= 30) return json({ error: 'maksimal 30 akun' }, 400);
        acc[nm] = { plan: '', weekly_pct: null, reset_at: null, extra_tokens: null, updated_at: null, source: null, owner: false, reader_hash: null };
        await putJ('accounts', acc);
        return json({ ok: true, account: pub({ [nm]: acc[nm] })[0] });
      }
      const key = Object.keys(acc).find(k => k.toLowerCase() === sub.toLowerCase());
      if (!key) return json({ error: 'akun tidak ditemukan' }, 404);
      if (act === '') {
        const err = applyUsage(acc[key], b);
        if (err) return json({ error: err }, 400);
        acc[key].source = 'manual';
        acc[key].updated_at = new Date().toISOString();
        await putJ('accounts', acc);
        return json({ ok: true, account: pub({ [key]: acc[key] })[0] });
      }
      if (act === 'reader-token') {
        const token = newToken();
        acc[key].reader_hash = await sha256(token);
        await putJ('accounts', acc);
        return json({ ok: true, name: key, reader_token: token });
      }
      if (act === 'delete') {
        if (acc[key].owner) return json({ error: 'akun pemilik tidak bisa dihapus' }, 400);
        delete acc[key];
        await putJ('accounts', acc);
        return json({ ok: true, name: key });
      }
      return json({ error: 'tidak ditemukan' }, 404);
    }

    return json({ error: 'tidak ditemukan' }, 404);
  },
};

// Validasi + terapkan angka pemakaian (manual maupun auto-reader). Mengembalikan pesan error atau null.
function applyUsage(a, b) {
  if (b.plan !== undefined) { const p = String(b.plan || '').trim(); if (p.length > 40) return 'plan maksimal 40 karakter'; a.plan = p; }
  if (b.weekly_pct !== undefined) {
    if (b.weekly_pct === null || b.weekly_pct === '') a.weekly_pct = null;
    else { const n = Number(b.weekly_pct); if (!Number.isFinite(n) || n < 0 || n > 100) return 'limit mingguan harus 0-100 (%)'; a.weekly_pct = Math.round(n * 10) / 10; }
  }
  if (b.reset_at !== undefined) {
    if (b.reset_at === null || b.reset_at === '') a.reset_at = null;
    else { const d = new Date(String(b.reset_at)); if (isNaN(d.getTime())) return 'waktu reset tidak valid (contoh 2026-12-10T07:00:00+07:00)'; a.reset_at = d.toISOString(); }
  }
  if (b.extra_tokens !== undefined) {
    if (b.extra_tokens === null || b.extra_tokens === '') a.extra_tokens = null;
    else { const n = Number(b.extra_tokens); if (!Number.isInteger(n) || n < 0 || n > 1e12) return 'token ekstra harus bilangan bulat ≥ 0'; a.extra_tokens = n; }
  }
  return null;
}
