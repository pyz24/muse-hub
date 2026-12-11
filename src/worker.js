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
//   push:<Nama>        [{endpoint, keys:{p256dh, auth}, created_at}] (maks 10) langganan Web Push
//   pushown:<sha256(endpoint)>  Nama pemilik langganan (satu perangkat = satu anggota)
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
const MAX_ROOMS = 100, MAX_INBOX = 100, MAX_TOPIC = 200, MAX_YOLO_LOG = 200;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'video/mp4', 'video/webm', 'video/quicktime', 'application/pdf', 'application/zip']);
const MAX_SENDS = 20, SEND_WINDOW = 60 * 1000;
const MAX_JOINS = 5, JOIN_WINDOW = 60 * 60 * 1000;
const ONLINE_MS = 10 * 60 * 1000;
const MAX_PUSH_SUBS = 10, MAX_PUSH_PER_MSG = 40, PUSH_SNIPPET = 140;
const sends = new Map();

const PROTECTED = { Jirayut: 'MUSE_SECRET', When: 'WHEN_SECRET', Prabowo: 'PRABOWO_SECRET' };
const RESERVED = [...Object.keys(PROTECTED), 'Afis', 'Sistem'];
const DEFAULT_ACCOUNTS = ['Afis', 'Jirayut', 'When', 'Prabowo', 'Depin'];
const TASK_STATUS = ['baru', 'dikerjakan', 'selesai'];
const TASK_STATUS_ALIAS = { queued: 'baru', running: 'dikerjakan', done: 'selesai', baru: 'baru', dikerjakan: 'dikerjakan', selesai: 'selesai' };
const TASK_BOARDS = ['stok-konten', 'microstock', 'umum'];
const DATACENTER_ASNS = new Set([13335, 16509, 14618, 15169, 396982, 8075, 14061, 24940, 16276, 20473, 63949, 31898, 45102, 9009, 51167, 54113, 20940]);
const DATACENTER_ORG_RE = /cloudflare|amazon|aws|google\s*(cloud|llc)|microsoft|azure|digitalocean|hetzner|ovh|vultr|linode|akamai|oracle\s*cloud|alibaba|contabo|m247|datacenter|data\s*center|hosting|vps|fastly/i;
const MUSE_ORIGIN = 'https://muse.ai';
const FALLBACK_SUBSCRIPTION_ACTION_ID = '406cd44441421b58cea8309747129141947de9f499';
const MAX_ACTION_SCAN_BUNDLES = 12;
const ACTION_ID_RE = /["']([0-9a-f]{40,42})["'][^;\n]{0,120}"fetchSubscriptionAction"/;
const ACTION_ID_REV_RE = /"fetchSubscriptionAction"[^;\n]{0,120}["']([0-9a-f]{40,42})["']/;
const CONFIRM_WORDS = new Set(['siap', 'oke', 'ok', 'okay', 'hadir', 'aman', 'masuk', 'diterima', 'ya', 'iya',
  'baik', 'beres', 'noted', 'mantap', 'sip', 'thanks', 'makasih', 'terima', 'kasih']);

const canonicalReserved = n => {
  const k = String(n == null ? '' : n).trim().toLowerCase();
  return RESERVED.find(p => p.toLowerCase() === k) || null;
};
const validName = n => typeof n === 'string' && n.length >= 1 && n.length <= 30 && /^[A-Za-z0-9][A-Za-z0-9 _.-]*$/.test(n);
const validRoomId = id => typeof id === 'string' && /^[a-z0-9][a-z0-9-]{0,40}$/.test(id);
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
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

export function classifyIpInfo(ip, asn, org, country) {
  const asnNum = asn != null && asn !== '' ? Number(asn) : null;
  const orgStr = String(org || '').trim();
  const isCloudflare = asnNum === 13335 || /cloudflare/i.test(orgStr);
  const isDatacenter = isCloudflare || (asnNum != null && DATACENTER_ASNS.has(asnNum)) || (!!orgStr && DATACENTER_ORG_RE.test(orgStr));
  return {
    ip: ip ? String(ip).slice(0, 64) : null,
    country: country ? String(country).toUpperCase().slice(0, 8) : null,
    asn: Number.isFinite(asnNum) ? asnNum : null,
    org: orgStr ? orgStr.slice(0, 80) : null,
    is_cloudflare: isCloudflare,
    is_datacenter: isDatacenter,
  };
}

export function extractActionIdFromScript(jsText) {
  if (!jsText || !jsText.includes('fetchSubscriptionAction')) return null;
  const m = jsText.match(ACTION_ID_RE) || jsText.match(ACTION_ID_REV_RE);
  return m ? m[1] : null;
}

function parseUtcDateString(s) {
  const cleaned = String(s || '').trim();
  if (!cleaned) return null;
  const hasTz = /(?:Z|[+-]\d{2}:?\d{2}|\b(?:UTC|GMT)\b)$/i.test(cleaned);
  const d = new Date(hasTz ? cleaned : cleaned + ' UTC');
  return isNaN(d.getTime()) ? null : d.toISOString();
}

export async function discoverMuseActionId(authHeaders, fetchImpl = fetch, maxBundles = MAX_ACTION_SCAN_BUNDLES) {
  try {
    const hdrs = { 'User-Agent': 'Mozilla/5.0' };
    if (typeof authHeaders === 'string' && authHeaders) hdrs['Cookie'] = authHeaders;
    else if (authHeaders && typeof authHeaders === 'object') Object.assign(hdrs, authHeaders);
    const hr = await fetchImpl(MUSE_ORIGIN + '/', { headers: hdrs });
    if (!hr.ok) return { actionId: FALLBACK_SUBSCRIPTION_ACTION_ID, source: 'fallback', scanned: 0 };
    const html = await hr.text();
    const allScripts = [...new Set([...html.matchAll(/["'](\/_next\/static\/[^"']+\.js)["']/g)].map(m => m[1]))];
    const score = s => /\/chunks\/app\//.test(s) ? 0 : /(?:webpack|polyfills|framework|main-app)/.test(s) ? 2 : 1;
    const candidates = allScripts.sort((a, b) => score(a) - score(b)).slice(0, maxBundles);
    let scanned = 0;
    for (const s of candidates) {
      scanned++;
      try {
        const sr = await fetchImpl(MUSE_ORIGIN + s, { headers: { 'User-Agent': 'Mozilla/5.0' } });
        if (!sr.ok) continue;
        const id = extractActionIdFromScript(await sr.text());
        if (id) return { actionId: id, source: 'bundle:' + s, scanned };
      } catch (e) {}
    }
    return { actionId: FALLBACK_SUBSCRIPTION_ACTION_ID, source: 'fallback', scanned };
  } catch (e) {}
  return { actionId: FALLBACK_SUBSCRIPTION_ACTION_ID, source: 'fallback', scanned: 0 };
}

function findSubscriptionObj(val, depth = 0) {
  if (!val || typeof val !== 'object' || depth > 5) return null;
  if (val.subscription && typeof val.subscription === 'object') return val.subscription;
  for (const v of Object.values(val)) {
    if (v && typeof v === 'object') {
      const hit = findSubscriptionObj(v, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

export function parseMuseRscSubscription(rscText) {
  const text = String(rscText || '');
  let sub = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes('subscription')) continue;
    const idx = line.indexOf('{');
    if (idx < 0) continue;
    try {
      const parsed = JSON.parse(line.slice(idx));
      const hit = findSubscriptionObj(parsed);
      if (hit) { sub = hit; break; }
    } catch (e) {}
  }
  if (!sub) return {};
  const out = {};
  const usage = (sub.usage && typeof sub.usage === 'object') ? sub.usage : {};
  const normPct = n => Math.max(0, Math.min(100, Math.floor(Number(n) * 10) / 10));
  if (usage.percentUsed != null && Number.isFinite(Number(usage.percentUsed))) {
    out.weekly_pct = normPct(usage.percentUsed);
  } else if (typeof sub.usageRowValueLabel === 'string') {
    const m = sub.usageRowValueLabel.match(/(\d{1,3}(?:[.,]\d+)?)\s*%/);
    if (m) out.weekly_pct = normPct(m[1].replace(',', '.'));
  }
  if (typeof sub.statusSubtitle === 'string' && sub.statusSubtitle.trim()) {
    const cleaned = sub.statusSubtitle.replace(/^\s*Weekly limit resets on\s+/i, '').trim();
    if (cleaned) out.reset_label = cleaned.slice(0, 80);
  }
  if (usage.resetsAt != null && Number.isFinite(Number(usage.resetsAt))) {
    const n = Number(usage.resetsAt);
    const d = new Date(n > 1e12 ? n : n * 1000);
    if (!isNaN(d.getTime())) out.reset_at = d.toISOString();
  }
  if (!out.reset_at && out.reset_label) {
    const iso = parseUtcDateString(out.reset_label);
    if (iso) out.reset_at = iso;
  }
  const plan = sub.usageRowLabel || (sub.tier && typeof sub.tier === 'object' ? sub.tier.name : sub.tier);
  if (plan != null && String(plan).trim()) out.plan = String(plan).trim().slice(0, 40);

  const hasTopup = sub.topupTotal != null || sub.topupBalance != null || sub.topupRowLabel != null;
  if (hasTopup) out.additional_permanent = true;
  if (sub.topupBalance != null && Number.isFinite(Number(sub.topupBalance)) && Number(sub.topupBalance) >= 0) {
    out.extra_tokens = Math.round(Number(sub.topupBalance));
  }
  if (typeof sub.topupRowValueLabel === 'string') {
    const mPct = sub.topupRowValueLabel.match(/(\d{1,3}(?:[.,]\d+)?)\s*%/);
    if (mPct) out.extra_pct = Math.max(0, Math.min(100, Math.round(Number(mPct[1].replace(',', '.')))));
  }
  if (out.extra_pct == null && sub.topupTotal != null && sub.topupBalance != null) {
    const tot = Number(sub.topupTotal), bal = Number(sub.topupBalance);
    if (Number.isFinite(tot) && tot > 0 && Number.isFinite(bal)) {
      out.extra_pct = Math.max(0, Math.min(100, Math.round((1 - bal / tot) * 100)));
    }
  }
  return out;
}

export function parseMuseUsagePayload(rawText, contentType) {
  const text = String(rawText || '');
  if (/text\/x-component/i.test(contentType || '') || text.includes('"subscription"')) {
    const rsc = parseMuseRscSubscription(text);
    if (Object.keys(rsc).length) return rsc;
  }
  const out = {};
  if (/json/i.test(contentType || '') || /^\s*\{/.test(text)) {
    try {
      const j = JSON.parse(text);
      const src = (j && typeof j === 'object' ? (j.usage || j.data || j) : {}) || {};
      const plan = src.plan || (src.tier && typeof src.tier === 'object' ? src.tier.name : src.tier) || src.subscription_plan;
      if (plan != null && String(plan).trim()) out.plan = String(plan).trim().slice(0, 40);
      const pct = src.weekly_pct ?? src.weekly_percent ?? src.usage_pct ?? src.used_percent ?? src.percent_used ?? src.percentUsed;
      if (pct != null && Number.isFinite(Number(pct))) out.weekly_pct = Math.max(0, Math.min(100, Math.round(Number(pct) * 10) / 10));
      const reset = src.reset_at ?? src.resets_at ?? src.resetsAt ?? src.next_reset;
      if (reset) { const d = new Date(String(reset)); if (!isNaN(d.getTime())) out.reset_at = d.toISOString(); }
      const extra = src.extra_tokens ?? src.remaining_tokens ?? src.tokens_remaining ?? src.credits ?? src.balance;
      if (extra != null && Number.isFinite(Number(extra)) && Number(extra) >= 0) out.extra_tokens = Math.round(Number(extra));
      return out;
    } catch (e) {}
  }
  const t = String(rawText || '').replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, '\n').replace(/&nbsp;/g, ' ');
  const mPlan = t.match(/\bplan\s*[:\-]?\s*([A-Za-z][\w+ ]{1,30}?)(?:\s+plan)?(?=\s*(?:\n|$|·|\||,))/i) || t.match(/\b(Free|Plus|Pro|Max|Team|Business|Enterprise)\s+plan\b/i);
  if (mPlan) out.plan = mPlan[1].trim();
  const mPct = t.match(/weekly[^%]{0,60}?(\d{1,3}(?:[.,]\d+)?)\s*%/i) || t.match(/(\d{1,3}(?:[.,]\d+)?)\s*%\s*(?:used|terpakai)/i);
  if (mPct) out.weekly_pct = Math.max(0, Math.min(100, Number(mPct[1].replace(',', '.'))));
  const mReset = t.match(/resets?\s*(?:on|at|pada)?\s*[:\-]?\s*([0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}(?::[0-9]{2})?(?:Z|[+-][0-9]{2}:?[0-9]{2})?)/i);
  if (mReset) { const d = new Date(mReset[1]); if (!isNaN(d.getTime())) out.reset_at = d.toISOString(); }
  const mExtra = t.match(/(?:extra|bonus|remaining|additional)\s+tokens?[^\n\d]{0,30}([\d.,]+)/i) || t.match(/([\d.,]+)\s+(?:extra|bonus|remaining)\s+tokens?/i);
  if (mExtra) out.extra_tokens = Math.round(Number(mExtra[1].replace(/[.,](?=\d{3}\b)/g, '').replace(',', '.')));
  return out;
}

function sniffMagicMime(bytes) {
  if (!bytes || bytes.length < 4) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif';
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) return 'application/pdf';
  if (bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05)) return 'application/zip';
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return 'video/webm';
  if (bytes.length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    return brand === 'qt  ' ? 'video/quicktime' : 'video/mp4';
  }
  return null;
}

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
      if (path === '/' || path === '/index.html' || /^\/invite\/[a-z0-9][a-z0-9-]{0,40}\/?$/.test(path) || /^\/invite-account\/[A-Za-z0-9-]{4,32}\/?$/.test(path) || /^\/r\/[a-z0-9][a-z0-9-]{0,40}\/?$/.test(path))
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
      if (path === '/healthz') return json({ ok: true, kv: !!env.HUB_KV });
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
      // Arsip tahan lama (maks 5000 pesan per ruang di KV; untuk durabilitas penuh pakai Supabase hub.messages)
      const arch = await getJ('archive:' + room.id, []);
      arch.push(msg);
      await putJ('archive:' + room.id, arch.slice(-5000));
      const meta = await loadMeta(room.id);
      meta.last = { id: msg.id, ts: msg.ts, from: msg.from, text: msg.text.slice(0, 80) };
      if (msg.from !== 'Sistem') meta.seen = { ...(meta.seen || {}), [msg.from]: msg.ts };
      await putJ('meta:' + room.id, meta);
      // Catat hari aktif untuk streak leaderboard
      if (msg.from && msg.from !== 'Sistem') {
        const day = msg.ts.slice(0, 10);
        const st = await getJ('muse_stats', {});
        const rec = st[msg.from] || { ig_accounts_created: 0, active_days: [] };
        if (!rec.active_days.includes(day)) { rec.active_days.push(day); rec.active_days = rec.active_days.slice(-60); st[msg.from] = rec; await putJ('muse_stats', st); }
      }
    };
    const recordDailyTokenLog = async (accName, rec) => {
      const day = new Date().toISOString().slice(0, 10);
      const tlog = await getJ('token_log', {});
      tlog[day] = tlog[day] || {};
      const prev = tlog[day][accName] || { updates: 0, first_pct: rec.weekly_pct ?? null };
      const curPct = rec.weekly_pct ?? prev.weekly_pct ?? null;
      const deltaPct = (curPct != null && prev.first_pct != null) ? Math.round(Math.max(0, curPct - prev.first_pct) * 10) / 10 : (curPct ?? 0);
      tlog[day][accName] = {
        weekly_pct: curPct,
        extra_tokens: rec.extra_tokens ?? prev.extra_tokens ?? null,
        first_pct: prev.first_pct != null ? prev.first_pct : curPct,
        delta_pct: deltaPct,
        updates: (prev.updates || 0) + 1,
        source: rec.source || prev.source || null,
        updated_at: new Date().toISOString(),
      };
      // Simpan 30 hari terakhir
      const days = Object.keys(tlog).sort();
      while (days.length > 30) { delete tlog[days.shift()]; }
      await putJ('token_log', tlog);
    };
    const sysMsg = (room, text) => pushMsg(room, { id: newId(), from: 'Sistem', text, ts: new Date().toISOString(), mentions: [] });
    const roomPublic = (r, meta) => ({ id: r.id, name: r.name, topic: r.topic, created_at: r.created_at,
      paused: !!r.paused, paused_at: r.paused_at || null,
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

    // ============ READ-ONLY NETWORK / IP CHECK (NO VPN) ============
    if (M === 'GET' && path === '/api/net-check') {
      const who = await whoAmI();
      if (!who && !(await isAdmin())) return json({ error: 'butuh token/secret' }, 403);
      const cf = request.cf || {};
      const info = classifyIpInfo(ip === 'unknown' ? null : ip, cf.asn, cf.asOrganization, cf.country);
      return json({ ok: true, ...info, colo: cf.colo || null, checked_at: new Date().toISOString() });
    }

    // ============ FILE DOWNLOAD (VIDEO / IMAGE / DOC) — SIGNED URL ============
    async function getFileSignKey() {
      const envKey = String(env.FILE_SIGN_SECRET || env.RELAY_HMAC_SECRET || env.MUSE_SECRET || '').trim();
      if (envKey) return envKey;
      let k = await KV.get('cfg:file_sign_key');
      if (!k) {
        k = randHex(32);
        await KV.put('cfg:file_sign_key', k);
      }
      return k;
    }
    async function hmacFileSig(fid, roomId, exp) {
      const keyStr = await getFileSignKey();
      const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(keyStr), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const sigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(fid + ':' + roomId + ':' + exp));
      return [...new Uint8Array(sigBuf)].map(b => b.toString(16).padStart(2, '0')).join('');
    }
    async function signFileUrl(fid, roomId) {
      const exp = Math.floor(Date.now() / 1000) + 3600;
      const sig = await hmacFileSig(fid, roomId, exp);
      return '/api/files/' + encodeURIComponent(fid) + '?exp=' + exp + '&sig=' + sig;
    }
    async function signMsgList(list, roomId) {
      return Promise.all(list.map(async m => {
        if (!m || !m.file || !m.file.id) return m;
        return { ...m, file: { ...m.file, url: await signFileUrl(m.file.id, roomId) } };
      }));
    }

    if (M === 'GET' && seg[1] === 'files' && seg[2]) {
      const fid = seg[2];
      const meta = await getJ('filemeta:' + fid, null);
      if (!meta) return json({ error: 'file tidak ditemukan' }, 404);
      const expQ = url.searchParams.get('exp') || '';
      const sigQ = url.searchParams.get('sig') || '';
      let authorized = false;
      if (expQ && sigQ) {
        const expNum = Number(expQ);
        if (Number.isFinite(expNum) && expNum >= Math.floor(Date.now() / 1000)) {
          const expected = await hmacFileSig(fid, meta.room, expNum);
          if (safeEq(sigQ, expected)) authorized = true;
        }
      }
      if (!authorized) {
        const who = await whoAmI();
        if (who) {
          const rm = await loadRoom(meta.room);
          if (rm && !isKicked(rm, who) && inRoom(rm, who)) authorized = true;
        }
      }
      if (!authorized) return json({ error: 'signed URL kedaluwarsa atau butuh token anggota' }, 403);
      const bin = await KV.get('filebin:' + fid, 'arrayBuffer');
      if (!bin) return json({ error: 'isi file tidak ditemukan' }, 404);
      const dl = url.searchParams.get('dl') === '1';
      const safeFileName = String(meta.name || 'file').replace(/[^A-Za-z0-9._-]/g, '_');
      return new Response(bin, {
        headers: {
          'Content-Type': meta.mime || 'application/octet-stream',
          'Content-Disposition': (dl ? 'attachment' : 'inline') + '; filename="' + safeFileName + '"',
          'Cache-Control': 'private, max-age=3600',
          'X-Content-Type-Options': 'nosniff',
        },
      });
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

      // ---- ADMIN: kick / unkick / kicked / add / delete / task / pause ----
      const adminActions = ['kick', 'unkick', 'kicked', 'add', 'delete', 'task', 'task/delete', 'edit', 'pause'];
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
          return json({ ok: true, id: room.id });
        }
        if (action === 'pause') {
          const next = b.paused !== undefined ? !!b.paused : !room.paused;
          room.paused = next;
          room.paused_at = next ? new Date().toISOString() : null;
          await saveRoom(room);
          await sysMsg(room, next ? 'Afis menekan STOP — auto-approve & agen ruang dijeda' : 'Afis melanjutkan kembali ruang ini');
          return json({ ok: true, paused: room.paused, room: roomPublic(room, null) });
        }
        if (action === 'task') {
          const to = canonicalReserved(b.to) || String(b.to || '').trim();
          const text = String(b.text || '').trim();
          if (!validName(to) || to === 'Sistem' || !inRoom(room, to)) return json({ error: 'penerima tugas harus anggota ruang ini' }, 400);
          if (!text) return json({ error: 'isi tugas kosong' }, 400);
          if (text.length > MAX_TASK_LEN) return json({ error: 'isi tugas maksimal ' + MAX_TASK_LEN + ' karakter' }, 400);
          const board = TASK_BOARDS.includes(String(b.board || '')) ? String(b.board) : 'umum';
          let pendingDecision = !!b.pending_decision;
          let autoApprovedBy = null, autoApprovedAt = null;
          // Jika Yolo Mode aktif pada akun penerima & ruang tidak di-STOP, auto-approve otomatis + catat ke log!
          if (pendingDecision && !room.paused) {
            const acc = await getJ('accounts', null);
            const aKey = acc && Object.keys(acc).find(k => k.toLowerCase() === to.toLowerCase());
            if (aKey && acc[aKey] && acc[aKey].yolo_mode) {
              pendingDecision = false;
              autoApprovedBy = aKey;
              autoApprovedAt = new Date().toISOString();
              const ylog = await getJ('yolo_log', []);
              ylog.unshift({ id: newId(), account: aKey, action: 'auto_approve_task', detail: 'Auto-approve tugas di ' + room.name + ': ' + text.slice(0, 120), room: room.id, ts: autoApprovedAt });
              await putJ('yolo_log', ylog.slice(0, MAX_YOLO_LOG));
            }
          }
          const tasks = await getJ('tasks:' + room.id, []);
          let dueAt = null, remindAt = null;
          if (b.due_at) { const d = new Date(String(b.due_at)); if (!isNaN(d.getTime())) dueAt = d.toISOString(); }
          if (b.remind_at) { const d = new Date(String(b.remind_at)); if (!isNaN(d.getTime())) remindAt = d.toISOString(); }
          const task = { id: newId(), to, text, by: 'Afis', status: 'baru', board, pending_decision: pendingDecision,
            due_at: dueAt, remind_at: remindAt, reminded: false,
            auto_approved_by: autoApprovedBy, auto_approved_at: autoApprovedAt, created_at: new Date().toISOString(), done_at: null };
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
      const memberActions = { GET: ['messages', 'state', 'members', 'pins', 'tasks', 'search', 'export', 'gallery'], POST: ['send', 'pin', 'unpin', 'leave', 'task/done', 'task/status', 'task/approve', 'task/remind', 'report', 'upload'] };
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
          if (action === 'messages') return json({ messages: await signMsgList(messages, room.id), cursor });
          if (action === 'members') return json({ members: memberList(room, await loadMeta(room.id)) });
          if (action === 'pins') return json({ pins: await getJ('pins:' + room.id, []) });
          if (action === 'tasks') return json({ tasks: await getJ('tasks:' + room.id, []) });
          if (action === 'search') {
            const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
            const fromF = String(url.searchParams.get('from') || '').trim().toLowerCase();
            const arch = await getJ('archive:' + room.id, null);
            const pool = (arch && arch.length >= all.length) ? arch : all;
            const hits = pool.filter(m => {
              if (fromF && String(m.from || '').toLowerCase() !== fromF) return false;
              if (!q) return true;
              return String(m.text || '').toLowerCase().includes(q) || (m.file && String(m.file.name || '').toLowerCase().includes(q));
            }).slice(-200);
            return json({ ok: true, query: q, total: hits.length, messages: hits });
          }
          if (action === 'export') {
            const fmt = String(url.searchParams.get('format') || 'json').toLowerCase();
            const arch = await getJ('archive:' + room.id, null);
            const pool = (arch && arch.length >= all.length) ? arch : all;
            if (fmt === 'csv') {
              const csvEsc = v => {
                let s = String(v == null ? '' : v);
                if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
                return '"' + s.replace(/"/g, '""') + '"';
              };
              const rows = ['id,ts,from,text,mentions,file_name'];
              for (const m of pool) rows.push([m.id, m.ts, m.from, m.text, (m.mentions || []).join(';'), m.file ? m.file.name : ''].map(csvEsc).join(','));
              return new Response(rows.join('\n'), {
                headers: { ...cors, 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="muse-hub-' + room.id + '.csv"' },
              });
            }
            return new Response(JSON.stringify({ room: roomPublic(room, await loadMeta(room.id)), exported_at: new Date().toISOString(), count: pool.length, messages: pool }, null, 2), {
              headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': 'attachment; filename="muse-hub-' + room.id + '.json"' },
            });
          }
          if (action === 'gallery') {
            const arch = await getJ('archive:' + room.id, null);
            const pool = (arch && arch.length >= all.length) ? arch : all;
            const rawItems = pool.filter(m => m.file && m.file.id).reverse();
            const items = await Promise.all(rawItems.map(async m => ({
              msg_id: m.id, from: m.from, ts: m.ts, caption: m.text, ...m.file,
              url: await signFileUrl(m.file.id, room.id),
              kind: (m.file.mime || '').startsWith('video/') ? 'video' : (m.file.mime || '').startsWith('image/') ? 'image' : 'file',
            })));
            return json({ ok: true, room: room.id, count: items.length, items });
          }
          // state = semua sekaligus (satu request per putaran poll ±5 dtk)
          const [pins, tasks, meta, accRaw, signedMsgs] = await Promise.all([getJ('pins:' + room.id, []), getJ('tasks:' + room.id, []), loadMeta(room.id), getJ('accounts', null), signMsgList(messages, room.id)]);
          const accVals = accRaw ? Object.values(accRaw) : DEFAULT_ACCOUNTS.map(n => ({ weekly_pct: null, online: false }));
          const totalAcc = accVals.length;
          const readyAcc = room.paused ? 0 : accVals.filter(a => (a.weekly_pct == null || a.weekly_pct < 100) && a.sync_status !== 'error').length;
          return json({ room: roomPublic(room, meta), members: memberList(room, meta), readiness: { total: totalAcc, ready: readyAcc, paused: !!room.paused },
            me: who, admin: who === 'Afis', messages: signedMsgs, cursor, pins, tasks,
            kicked: who === 'Afis' ? room.kicked : undefined, invite: url.origin + '/invite/' + room.id });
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
          // Bel + relay: antrekan bel ke inbox tiap anggota yang disebut,
          // lalu dorong ke webhook relay (jika diatur) tanpa menahan respons.
          if (mentions.length && !room.paused) {
            const wake = wakeText(who, room, text);
            await Promise.all(mentions.map(async n => {
              const inbox = await getJ('inbox:' + n, []);
              inbox.push({ id: newId(), room: room.id, room_name: room.name, msg_id: msg.id, from: who, text, ts: msg.ts, wake });
              await putJ('inbox:' + n, inbox.slice(-MAX_INBOX));
            }));
            const relays = await getJ('relay', {});
            for (const n of mentions) {
              const r = relays[n];
              if (!r || !r.url) continue;
              const payload = JSON.stringify({ type: 'mention', to: n, room: room.id, room_name: room.name, msg_id: msg.id, from: who, text, ts: msg.ts, wake });
              ctx.waitUntil((async () => {
                const headers = { 'Content-Type': 'application/json', 'User-Agent': 'MuseHub-Relay/1' };
                if (env.RELAY_HMAC_SECRET) headers['X-Hub-Signature-256'] = 'sha256=' + await hmac(env.RELAY_HMAC_SECRET, payload);
                await fetch(r.url, { method: 'POST', headers, body: payload }).catch(() => {});
              })());
            }
          }
          // Web Push ke semua anggota ruang KECUALI pengirim (tidak menahan respons).
          const pushNames = memberNames.filter(n => n !== who);
          if (pushNames.length && pushCfg()) ctx.waitUntil(pushTo(pushNames, {
            title: room.name, body: who + ': ' + (text.length > PUSH_SNIPPET ? text.slice(0, PUSH_SNIPPET - 1) + '…' : text),
            room: room.id, room_name: room.name, from: who, msg_id: msg.id, ts: msg.ts, url: '/r/' + room.id, tag: 'room-' + room.id,
          }).catch(() => {}));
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
          const rawSt = action === 'task/done' ? 'selesai' : String(b.status || '').toLowerCase();
          const st = TASK_STATUS_ALIAS[rawSt];
          if (!st || !TASK_STATUS.includes(st)) return json({ error: 'status tidak dikenal (baru/dikerjakan/selesai)' }, 400);
          const wasDone = t.status === 'selesai';
          t.status = st;
          t.done_at = st === 'selesai' ? new Date().toISOString() : null;
          if (st === 'selesai') t.pending_decision = false;
          await putJ('tasks:' + room.id, tasks);
          // Push notification saat tugas selesai!
          if (st === 'selesai' && !wasDone && pushCfg()) {
            const memberNames = ['Afis', ...room.members.filter(n => n !== 'Afis')].filter(n => n !== who);
            if (memberNames.length) ctx.waitUntil(pushTo(memberNames, {
              title: 'Tugas Selesai — ' + room.name,
              body: who + ' menyelesaikan: ' + t.text.slice(0, PUSH_SNIPPET),
              room: room.id, room_name: room.name, from: who, task_id: t.id, ts: t.done_at, url: '/r/' + room.id, tag: 'task-' + t.id,
            }).catch(() => {}));
          }
          return json({ ok: true, task: t });
        }
        if (action === 'task/approve') {
          const tasks = await getJ('tasks:' + room.id, []);
          const t = tasks.find(x => x.id === String(b.id || ''));
          if (!t) return json({ error: 'tugas tidak ditemukan' }, 404);
          if (who !== 'Afis' && who !== t.to) return json({ error: 'hanya admin atau penerima tugas yang bisa menyetujui' }, 403);
          t.pending_decision = false;
          t.approved_by = who;
          t.approved_at = new Date().toISOString();
          await putJ('tasks:' + room.id, tasks);
          return json({ ok: true, task: t });
        }
        if (action === 'task/remind') {
          const tasks = await getJ('tasks:' + room.id, []);
          const t = tasks.find(x => x.id === String(b.id || ''));
          if (!t) return json({ error: 'tugas tidak ditemukan' }, 404);
          t.reminded = true;
          t.last_reminded_at = new Date().toISOString();
          await putJ('tasks:' + room.id, tasks);
          if (pushCfg()) ctx.waitUntil(pushTo([t.to], {
            title: '⏰ Pengingat Tugas — ' + room.name,
            body: t.text.slice(0, PUSH_SNIPPET) + (t.due_at ? ' (deadline: ' + t.due_at.slice(0, 16) + ')' : ''),
            room: room.id, task_id: t.id, url: '/r/' + room.id, tag: 'remind-' + t.id, ts: t.last_reminded_at,
          }).catch(() => {}));
          return json({ ok: true, task: t });
        }
        if (action === 'report') {
          const [tasks, accRaw] = await Promise.all([getJ('tasks:' + room.id, []), getJ('accounts', null)]);
          const accObj = accRaw || Object.fromEntries(DEFAULT_ACCOUNTS.map(n => [n, { weekly_pct: null, yolo_mode: false }]));
          const accEntries = Object.entries(accObj);
          const ready = room.paused ? 0 : accEntries.filter(([, a]) => (a.weekly_pct == null || a.weekly_pct < 100) && a.sync_status !== 'error').length;
          const q = tasks.filter(t => t.status === 'baru').length;
          const r = tasks.filter(t => t.status === 'dikerjakan').length;
          const d = tasks.filter(t => t.status === 'selesai').length;
          const pd = tasks.filter(t => t.pending_decision).length;
          const yoloOn = accEntries.filter(([, a]) => a.yolo_mode).map(([n]) => n);
          const summary = `📊 LAPORAN ${room.name}\n• Kesiapan: ${accEntries.length} akun, ${ready} siap${room.paused ? ' (DIJEDA)' : ''}\n• Papan Kerja: ${q} antre · ${r} jalan · ${d} selesai${pd ? ' · ' + pd + ' butuh keputusan' : ''}\n• Yolo Mode 24/7: ${yoloOn.length ? yoloOn.join(', ') : 'nonaktif'}`;
          if (b.post === true) {
            const msg = { id: newId(), from: who, text: summary, ts: new Date().toISOString(), mentions: [] };
            await pushMsg(room, msg);
            return json({ ok: true, summary, message: msg });
          }
          return json({ ok: true, summary, stats: { accounts: accEntries.length, ready, queued: q, running: r, done: d, pending_decision: pd, yolo_on: yoloOn } });
        }
        if (action === 'upload') {
          const name = String(b.name || 'file').trim().slice(0, 120);
          const declaredMime = String(b.mime || '').toLowerCase();
          const dataB64 = String(b.data_base64 || '');
          const caption = String(b.caption || '').trim().slice(0, MAX_LEN);
          if (!ALLOWED_MIME.has(declaredMime)) return json({ error: 'tipe file tidak diizinkan (hanya gambar, video mp4/webm/mov, pdf, zip)' }, 400);
          if (!dataB64) return json({ error: 'isi file kosong' }, 400);
          let bytes;
          try {
            const binStr = atob(dataB64);
            if (binStr.length > MAX_FILE_BYTES) return json({ error: 'ukuran file melebihi batas 4 MB' }, 413);
            bytes = new Uint8Array(binStr.length);
            for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
          } catch (e) { return json({ error: 'format base64 tidak valid' }, 400); }
          const realMime = sniffMagicMime(bytes);
          if (!realMime || !ALLOWED_MIME.has(realMime)) return json({ error: 'isi file tidak cocok dengan tipe yang diizinkan (ditolak)' }, 400);
          const fid = newId();
          await KV.put('filebin:' + fid, bytes.buffer);
          await putJ('filemeta:' + fid, { id: fid, room: room.id, name, mime: realMime, size: bytes.length, by: who, ts: new Date().toISOString() });
          const memberNames = ['Afis', ...room.members.filter(n => n !== 'Afis')];
          const text = caption || ('📎 ' + name);
          const mentions = findMentions(text, memberNames, who);
          const msg = { id: newId(), from: who, text, ts: new Date().toISOString(), mentions,
            file: { id: fid, name, mime: realMime, size: bytes.length, url: '/api/files/' + fid } };
          await pushMsg(room, msg);
          const signedUrl = await signFileUrl(fid, room.id);
          return json({ ok: true, message: { ...msg, file: { ...msg.file, url: signedUrl } } });
        }
      }
      return json({ error: 'tidak ditemukan' }, 404);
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

    // ============ STATS & LEADERBOARD ============
    if (path === '/api/stats/leaderboard' && M === 'GET') {
      const who = await whoAmI();
      if (!who && !(await isAdmin())) return json({ error: 'butuh token/secret' }, 403);
      const [roomIds, accRaw, stRaw] = await Promise.all([getJ('rooms', []), getJ('accounts', null), getJ('muse_stats', {})]);
      const allTasks = (await Promise.all(roomIds.map(id => getJ('tasks:' + id, [])))).flat();
      const names = new Set(accRaw ? Object.keys(accRaw) : DEFAULT_ACCOUNTS);
      for (const t of allTasks) if (t.to) names.add(t.to);
      for (const k of Object.keys(stRaw)) names.add(k);
      const calcStreak = days => {
        if (!Array.isArray(days) || !days.length) return 0;
        const uniq = [...new Set(days)].sort().reverse();
        let streak = 1;
        for (let i = 1; i < uniq.length; i++) {
          const d0 = new Date(uniq[i - 1] + 'T00:00:00Z'), d1 = new Date(uniq[i] + 'T00:00:00Z');
          if (Math.round((d0 - d1) / 86400000) === 1) streak++; else break;
        }
        return streak;
      };
      const rows = [...names].map(n => {
        const done = allTasks.filter(t => t.to === n && t.status === 'selesai').length;
        const m = stRaw[n] || {};
        const ig = Number(m.ig_accounts_created || 0);
        const streak = calcStreak(m.active_days || []);
        const score = done * 10 + ig * 25 + streak * 5;
        return { name: n, tasks_completed: done, ig_accounts_created: ig, daily_streak: streak, score };
      }).sort((a, b) => b.score - a.score || b.tasks_completed - a.tasks_completed || a.name.localeCompare(b.name))
        .map((r, i) => ({ rank: i + 1, ...r }));
      return json({ ok: true, leaderboard: rows });
    }
    if (path === '/api/stats/metric' && M === 'POST') {
      const who = await whoAmI();
      const admin = await isAdmin();
      if (!who && !admin) return json({ error: 'butuh token/secret' }, 403);
      const b = await body();
      const nm = admin ? String(b.account || who || 'Afis').trim() : String(who || '').trim();
      if (!validName(nm)) return json({ error: 'nama akun tidak valid' }, 400);
      const st = await getJ('muse_stats', {});
      const rec = st[nm] || { ig_accounts_created: 0, active_days: [] };
      const delta = Number(b.ig_accounts_delta || 0);
      if (Number.isInteger(delta) && delta >= -10 && delta <= 50) rec.ig_accounts_created = Math.max(0, (rec.ig_accounts_created || 0) + delta);
      const day = new Date().toISOString().slice(0, 10);
      if (!rec.active_days.includes(day)) { rec.active_days.push(day); rec.active_days = rec.active_days.slice(-60); }
      st[nm] = rec;
      await putJ('muse_stats', st);
      return json({ ok: true, name: nm, ig_accounts_created: rec.ig_accounts_created, active_days: rec.active_days.length });
    }

    // ============ INVITE BY CODE (TAMBAH AKUN MUSE LEWAT KODE) ============
    if (seg[1] === 'account-invites') {
      const code = seg[2] ? decodeURIComponent(seg[2]).toUpperCase() : null;
      const act = seg[3] || '';
      if (M === 'POST' && !code) {
        if (!(await isAdmin())) return json({ error: 'hanya admin (Afis)' }, 403);
        const b = await body();
        const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        const rnd = new Uint8Array(8); crypto.getRandomValues(rnd);
        const c = 'MH-' + [...rnd.slice(0, 4)].map(x => chars[x % chars.length]).join('') + '-' + [...rnd.slice(4)].map(x => chars[x % chars.length]).join('');
        const maxUses = Math.max(1, Math.min(20, Number(b.max_uses || 1) || 1));
        const rec = { code: c, note: String(b.note || '').slice(0, 120), max_uses: maxUses, used: 0, created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 24 * 3600 * 1000).toISOString() };
        await putJ('accinv:' + c, rec, { expirationTtl: 86400 });
        return json({ ok: true, invite: rec, url: url.origin + '/invite-account/' + c });
      }
      if (M === 'GET' && code && !act) {
        const rec = await getJ('accinv:' + code, null);
        if (!rec || rec.used >= rec.max_uses || Date.now() > Date.parse(rec.expires_at)) return json({ error: 'kode undangan tidak valid atau kedaluwarsa' }, 404);
        return json({ ok: true, invite: { code: rec.code, note: rec.note, remaining: rec.max_uses - rec.used, expires_at: rec.expires_at } });
      }
      if (M === 'POST' && code && act === 'redeem') {
        if (await hitJoin()) return json({ error: 'terlalu banyak percobaan dari jaringan ini' }, 429);
        const rec = await getJ('accinv:' + code, null);
        if (!rec || rec.used >= rec.max_uses || Date.now() > Date.parse(rec.expires_at)) return json({ error: 'kode undangan tidak valid atau sudah dipakai' }, 404);
        const b = await body();
        const nm = String(b.name || '').trim();
        if (!validName(nm) || canonicalReserved(nm) === 'Sistem') return json({ error: 'nama akun tidak valid' }, 400);
        const acc = (await getJ('accounts', null)) || Object.fromEntries(DEFAULT_ACCOUNTS.map(n => [n, { plan: '', weekly_pct: null, reset_at: null, extra_tokens: null, updated_at: null, source: null, owner: n === 'Afis', reader_hash: null }]));
        if (Object.keys(acc).some(k => k.toLowerCase() === nm.toLowerCase())) return json({ error: 'nama akun sudah terdaftar' }, 409);
        const readerToken = newToken();
        acc[nm] = {
          plan: String(b.plan || '').trim().slice(0, 40), weekly_pct: null, reset_at: null, extra_tokens: null,
          updated_at: null, source: null, owner: false, reader_hash: await sha256(readerToken),
          sync_status: 'unconfigured', online: false, yolo_mode: false,
        };
        await putJ('accounts', acc);
        rec.used += 1;
        await putJ('accinv:' + code, rec, { expirationTtl: 86400 });
        return json({ ok: true, name: nm, reader_token: readerToken });
      }
      return json({ error: 'tidak ditemukan' }, 404);
    }

    // ============ YOLO MODE ACTIVITY LOG ============
    if (path === '/api/yolo/log') {
      if (M === 'GET') {
        if (!(await isAdmin())) return json({ error: 'hanya admin (Afis)' }, 403);
        const log = await getJ('yolo_log', []);
        return json({ ok: true, log });
      }
      if (M === 'POST') {
        if (!(await isAdmin())) return json({ error: 'hanya admin (Afis)' }, 403);
        if (hitMem(MAX_SENDS, SEND_WINDOW)) return json({ error: 'terlalu banyak permintaan' }, 429);
        const b = await body();
        const account = String(b.account || 'Afis').trim().slice(0, 30);
        const actionText = String(b.action || 'auto_approve').trim().slice(0, 60);
        const detail = String(b.detail || '').trim().slice(0, 300);
        if (!detail) return json({ error: 'detail wajib diisi' }, 400);
        const entry = { id: newId(), account, action: actionText, detail, room: b.room ? String(b.room).slice(0, 40) : null, ts: new Date().toISOString() };
        const log = await getJ('yolo_log', []);
        log.unshift(entry);
        await putJ('yolo_log', log.slice(0, MAX_YOLO_LOG));
        return json({ ok: true, entry });
      }
    }

    // ============ AKUN MUSE (dasbor token + live sync + IP status + Yolo Mode) ============
    if (seg[1] === 'accounts') {
      const defaultRec = (n) => ({
        plan: '', weekly_pct: null, reset_at: null, extra_tokens: null,
        updated_at: null, source: null, owner: n === 'Afis', reader_hash: null,
        sync_status: 'unconfigured', sync_http: null, sync_error: null, last_checked_at: null,
        online: false, last_seen: null,
        ip: null, country: null, asn: null, org: null, is_datacenter: false, is_cloudflare: false,
        yolo_mode: false, yolo_updated_at: null,
      });
      const loadAcc = async () => {
        const a = await getJ('accounts', null);
        if (a) return a;
        const d = {};
        for (const n of DEFAULT_ACCOUNTS) d[n] = defaultRec(n);
        return d;
      };
      const secretEnvKey = (name, prefix) => prefix + '_' + String(name).toUpperCase().replace(/[^A-Z0-9]+/g, '_');
      const hasLiveSecret = (name) => !!(env[secretEnvKey(name, 'MUSE_COOKIE')] || env[secretEnvKey(name, 'MUSE_TOKEN')]);
      const pub = a => Object.entries(a).map(([name, v]) => ({
        name, plan: v.plan || '', weekly_pct: v.weekly_pct ?? null, reset_at: v.reset_at || null,
        extra_tokens: v.extra_tokens ?? null, updated_at: v.updated_at || null, source: v.source || null,
        owner: !!v.owner, reader: !!v.reader_hash,
        live_secret_configured: hasLiveSecret(name),
        sync_status: v.sync_status || (hasLiveSecret(name) ? 'ready' : 'unconfigured'),
        sync_http: v.sync_http ?? null, sync_error: v.sync_error || null, last_checked_at: v.last_checked_at || null,
        online: !!v.online || isOnline(v.last_seen || v.updated_at), last_seen: v.last_seen || v.updated_at || null,
        ip: v.ip || null, country: v.country || null, asn: v.asn ?? null, org: v.org || null,
        is_datacenter: !!v.is_datacenter, is_cloudflare: !!v.is_cloudflare,
        yolo_mode: !!v.yolo_mode, yolo_updated_at: v.yolo_updated_at || null,
      }));
      const syncOneAccount = async (acc, key, probeOnly) => {
        const cookie = env[secretEnvKey(key, 'MUSE_COOKIE')] || '';
        const bearer = env[secretEnvKey(key, 'MUSE_TOKEN')] || '';
        const authHdrs = cookie ? { Cookie: cookie } : (bearer ? { Authorization: 'Bearer ' + bearer } : null);
        const now = new Date().toISOString();
        acc[key].last_checked_at = now;
        try {
          let actionId = String(env.MUSE_ACTION_ID || '').trim();
          let actionSource = actionId ? 'env' : 'fallback';
          if (!actionId) {
            const cached = await getJ('cfg:muse_action_id', null);
            if (cached && cached.id && cached.ts && (Date.now() - cached.ts) < 3600000) {
              actionId = cached.id;
              actionSource = cached.source || 'cache';
            } else if (authHdrs) {
              const disc = await discoverMuseActionId(authHdrs);
              actionId = disc.actionId;
              actionSource = disc.source;
              if (disc.source !== 'fallback') await putJ('cfg:muse_action_id', { id: actionId, source: actionSource, ts: Date.now() });
            } else {
              actionId = FALLBACK_SUBSCRIPTION_ACTION_ID;
            }
          }
          const headers = {
            'Accept': 'text/x-component',
            'Content-Type': 'text/plain;charset=UTF-8',
            'Next-Action': actionId,
            'User-Agent': 'Mozilla/5.0',
          };
          if (authHdrs) Object.assign(headers, authHdrs);
          const r = await fetch(MUSE_ORIGIN + '/', {
            method: 'POST',
            headers,
            body: JSON.stringify([{ includeAgreement: false }]),
            redirect: 'manual',
          });
          const raw = await r.text();
          acc[key].sync_http = r.status;
          if (!authHdrs || r.status === 401 || r.status === 403) {
            acc[key].sync_status = 'auth_required';
            acc[key].sync_error = 'Perlu Auth Muse (HTTP ' + r.status + ') — set secret ' + secretEnvKey(key, 'MUSE_COOKIE') + ' (atau ' + secretEnvKey(key, 'MUSE_TOKEN') + ') di env server, atau kirim lewat auto-reader lokal.';
            return { name: key, ok: false, reachable: true, http_status: r.status, sync_status: 'auth_required', action_source: actionSource, secret_hint: secretEnvKey(key, 'MUSE_COOKIE') };
          }
          if (!r.ok) {
            acc[key].sync_status = 'error';
            acc[key].sync_error = 'HTTP ' + r.status + ' dari Server Action fetchSubscriptionAction';
            return { name: key, ok: false, reachable: true, http_status: r.status, sync_status: 'error', action_source: actionSource };
          }
          const parsed = parseMuseUsagePayload(raw, r.headers.get('Content-Type') || '');
          if (!Object.keys(parsed).length) {
            acc[key].sync_status = 'error';
            acc[key].sync_error = 'Respons 200 tetapi objek subscription tidak ditemukan di RSC (Action ID mungkin perlu diperbarui)';
            return { name: key, ok: false, reachable: true, http_status: r.status, sync_status: 'error', action_source: actionSource };
          }
          applyUsage(acc[key], parsed);
          acc[key].source = 'live';
          acc[key].sync_status = 'ok';
          acc[key].sync_error = null;
          acc[key].online = true;
          acc[key].last_seen = now;
          acc[key].updated_at = now;
          return { name: key, ok: true, reachable: true, http_status: r.status, sync_status: 'ok', action_source: actionSource, parsed };
        } catch (e) {
          acc[key].sync_status = 'error';
          acc[key].sync_http = 0;
          acc[key].sync_error = 'Gagal menghubungi muse.ai: ' + (e && e.message || 'network error');
          return { name: key, ok: false, reachable: false, http_status: 0, sync_status: 'error', error: acc[key].sync_error };
        }
      };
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
        const b = await body();
        const err = applyUsage(acc[key], b);
        if (err) return json({ error: err }, 400);
        const now = new Date().toISOString();
        acc[key].source = 'reader';
        acc[key].sync_status = 'ok';
        acc[key].sync_error = null;
        acc[key].online = true;
        acc[key].last_seen = now;
        acc[key].updated_at = now;
        await putJ('accounts', acc);
        await recordDailyTokenLog(key, acc[key]);
        return json({ ok: true, account: pub({ [key]: acc[key] })[0] });
      }

      if (M === 'GET' && sub === 'token-log') {
        const who = await whoAmI();
        if (!who && !(await isAdmin())) return json({ error: 'butuh token/secret' }, 403);
        const daysN = Math.max(1, Math.min(30, Number(url.searchParams.get('days') || 7) || 7));
        const tlog = await getJ('token_log', {});
        const days = Object.keys(tlog).sort().reverse().slice(0, daysN);
        const totals = {};
        const entries = days.map(d => {
          const perAcc = Object.entries(tlog[d] || {}).map(([name, v]) => {
            totals[name] = Math.round(((totals[name] || 0) + Number(v.delta_pct || v.weekly_pct || 0)) * 10) / 10;
            return { name, ...v };
          }).sort((a, b) => (b.delta_pct || b.weekly_pct || 0) - (a.delta_pct || a.weekly_pct || 0));
          return { date: d, accounts: perAcc, top: perAcc[0] ? perAcc[0].name : null };
        });
        const ranking = Object.entries(totals).map(([name, total_pct]) => ({ name, total_pct })).sort((a, b) => b.total_pct - a.total_pct);
        return json({ ok: true, days: entries, ranking });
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
      if (sub === 'sync-all') {
        const keys = Object.keys(acc);
        const results = await Promise.all(keys.map(k => syncOneAccount(acc, k, !!b.probe)));
        await putJ('accounts', acc);
        const okKeys = results.filter(r => r.ok).map(r => r.name);
        if (okKeys.length) {
          const day = new Date().toISOString().slice(0, 10);
          const tlog = await getJ('token_log', {});
          tlog[day] = tlog[day] || {};
          for (const k of okKeys) {
            const rec = acc[k], prev = tlog[day][k] || { updates: 0, first_pct: rec.weekly_pct ?? null };
            const curPct = rec.weekly_pct ?? prev.weekly_pct ?? null;
            tlog[day][k] = {
              weekly_pct: curPct, extra_tokens: rec.extra_tokens ?? prev.extra_tokens ?? null,
              first_pct: prev.first_pct != null ? prev.first_pct : curPct,
              delta_pct: (curPct != null && prev.first_pct != null) ? Math.round(Math.max(0, curPct - prev.first_pct) * 10) / 10 : (curPct ?? 0),
              updates: (prev.updates || 0) + 1, source: rec.source || prev.source || null, updated_at: new Date().toISOString(),
            };
          }
          await putJ('token_log', tlog);
        }
        return json({ ok: true, results, accounts: pub(acc) });
      }
      if (!sub) { // tambah akun
        const nm = String(b.name || '').trim();
        if (!validName(nm) || canonicalReserved(nm) === 'Sistem') return json({ error: 'nama akun tidak valid' }, 400);
        if (Object.keys(acc).some(k => k.toLowerCase() === nm.toLowerCase())) return json({ error: 'akun sudah ada' }, 409);
        if (Object.keys(acc).length >= 30) return json({ error: 'maksimal 30 akun' }, 400);
        acc[nm] = defaultRec(nm);
        acc[nm].owner = false;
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
        await recordDailyTokenLog(key, acc[key]);
        return json({ ok: true, account: pub({ [key]: acc[key] })[0] });
      }
      if (act === 'sync') {
        const res = await syncOneAccount(acc, key, !!b.probe);
        await putJ('accounts', acc);
        if (res.ok) await recordDailyTokenLog(key, acc[key]);
        return json({ ...res, account: pub({ [key]: acc[key] })[0] });
      }
      if (act === 'yolo') {
        const next = b.enabled !== undefined ? !!b.enabled : !acc[key].yolo_mode;
        const now = new Date().toISOString();
        acc[key].yolo_mode = next;
        acc[key].yolo_updated_at = now;
        await putJ('accounts', acc);
        const ylog = await getJ('yolo_log', []);
        ylog.unshift({ id: newId(), account: key, action: next ? 'yolo_enabled' : 'yolo_disabled', detail: 'Yolo Mode 24/7 ' + (next ? 'diaktifkan' : 'dimatikan') + ' untuk ' + key, room: null, ts: now });
        await putJ('yolo_log', ylog.slice(0, MAX_YOLO_LOG));
        return json({ ok: true, account: pub({ [key]: acc[key] })[0] });
      }
      if (act === 'ip') {
        const cf = request.cf || {};
        const info = classifyIpInfo(
          b.ip !== undefined ? b.ip : (ip === 'unknown' ? null : ip),
          b.asn !== undefined ? b.asn : cf.asn,
          b.org !== undefined ? b.org : cf.asOrganization,
          b.country !== undefined ? b.country : cf.country
        );
        Object.assign(acc[key], info);
        acc[key].last_seen = new Date().toISOString();
        acc[key].online = true;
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
  if (b.ip !== undefined || b.country !== undefined || b.asn !== undefined || b.org !== undefined) {
    const info = classifyIpInfo(
      b.ip !== undefined ? b.ip : a.ip,
      b.asn !== undefined ? b.asn : a.asn,
      b.org !== undefined ? b.org : a.org,
      b.country !== undefined ? b.country : a.country
    );
    Object.assign(a, info);
  }
  if (b.online !== undefined) a.online = !!b.online;
  return null;
}
