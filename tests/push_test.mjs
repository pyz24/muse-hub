// Uji Web Push end-to-end terhadap wrangler dev + push service tiruan (lokal).
// Push service tiruan memverifikasi JWT VAPID (ES256) dan MENDEKRIPSI payload aes128gcm
// memakai pustaka referensi http_ece — jadi enkripsi Worker diuji oleh implementasi independen.
// Pakai: HUB_URL=http://localhost:8787 node tests/push_test.mjs  (butuh ALLOW_HTTP_WEBHOOK=1 + VAPID di .dev.vars)
import http from 'node:http';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import ece from 'http_ece';
import { validSubscription, encryptPayload } from '../src/push.js';

const BASE = process.env.HUB_URL || 'http://localhost:8787';
const vars = Object.fromEntries(readFileSync(new URL('../.dev.vars', import.meta.url), 'utf8').split('\n').filter(l => l.includes('=')).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const PORT = 8799;
let pass = 0, fail = 0;
const check = (name, ok, extra) => { if (ok) pass++; else fail++; console.log((ok ? '  PASS ' : '  FAIL ') + name + (ok || extra === undefined ? '' : ' :: ' + JSON.stringify(extra))); };
const rip = () => '10.9.' + Math.floor(Math.random() * 250) + '.' + Math.floor(Math.random() * 250);
const call = async (method, path, body, token) => {
  const h = { 'Content-Type': 'application/json', 'CF-Connecting-IP': rip() };
  if (token) h['X-Muse-Token'] = token;
  const r = await fetch(BASE + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  let j = {}; try { j = await r.json(); } catch (e) {}
  return [r.status, j];
};

// ---- push service tiruan ----
const received = []; // {who, headers, body}
const gone = new Set(['Rina']);
const srv = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    const who = decodeURIComponent(req.url.split('/').pop());
    received.push({ who, headers: req.headers, body: Buffer.concat(chunks), at: Date.now() });
    res.statusCode = gone.has(who) ? 410 : 201;
    res.end();
  });
});
await new Promise(r => srv.listen(PORT, '127.0.0.1', r));

// ---- perangkat (user agent) tiruan ----
const device = name => {
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  return { name, ecdh, auth, sub: { endpoint: `http://127.0.0.1:${PORT}/push/${name}`, keys: { p256dh: ecdh.getPublicKey('base64url'), auth: auth.toString('base64url') } } };
};
const decrypt = (dev, body) => ece.decrypt(body, { version: 'aes128gcm', privateKey: dev.ecdh, authSecret: dev.auth.toString('base64url') }).toString('utf8');
const verifyVapid = (authz, endpoint) => {
  const m = /^vapid t=([^,]+), k=(.+)$/.exec(authz || '');
  if (!m) return 'header Authorization bukan format vapid';
  const [h, c, s] = m[1].split('.');
  if (m[2] !== vars.VAPID_PUBLIC_KEY) return 'k bukan public key server';
  const pub = Buffer.from(m[2], 'base64url');
  const key = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') }, format: 'jwk' });
  const ok = crypto.verify('sha256', Buffer.from(h + '.' + c), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'));
  if (!ok) return 'tanda tangan ES256 tidak valid';
  const head = JSON.parse(Buffer.from(h, 'base64url')), cl = JSON.parse(Buffer.from(c, 'base64url'));
  if (head.alg !== 'ES256') return 'alg bukan ES256';
  if (cl.aud !== new URL(endpoint).origin) return 'aud salah: ' + cl.aud;
  const now = Date.now() / 1000;
  if (!(cl.exp > now && cl.exp <= now + 24 * 3600)) return 'exp di luar 24 jam';
  if (!/^(mailto:|https?:)/.test(cl.sub || '')) return 'sub bukan mailto:/https:';
  return null;
};
const waitFor = async (pred, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { if (pred()) return true; await new Promise(r => setTimeout(r, 100)); } return pred(); };

try {
  console.log('[Web Push]');
  // unit: validasi langganan + format record
  const d0 = device('x');
  check('validSubscription: endpoint FCM https diterima', validSubscription({ ...d0.sub, endpoint: 'https://fcm.googleapis.com/fcm/send/abc' }, false));
  check('validSubscription: endpoint Apple (web.push.apple.com) diterima', validSubscription({ ...d0.sub, endpoint: 'https://web.push.apple.com/QAbc' }, false));
  check('validSubscription: host sembarang ditolak (anti-SSRF)', !validSubscription({ ...d0.sub, endpoint: 'https://evil.example.com/x' }, false));
  check('validSubscription: http ditolak di produksi', !validSubscription({ ...d0.sub, endpoint: 'http://fcm.googleapis.com/x' }, false));
  check('validSubscription: kunci p256dh rusak ditolak', !validSubscription({ ...d0.sub, endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: 'abc', auth: d0.sub.keys.auth } }, false));
  const rec = Buffer.from(await encryptPayload(d0.sub, 'halo'));
  check('encryptPayload: header aes128gcm (salt16, rs=4096, idlen=65, kunci 0x04)', rec.readUInt32BE(16) === 4096 && rec[20] === 65 && rec[21] === 4 && rec.length === 21 + 65 + 4 + 1 + 16);
  check('encryptPayload: didekripsi http_ece = "halo"', decrypt(d0, rec) === 'halo');

  // server
  let [st, j] = await call('GET', '/api/push/key');
  check('GET /api/push/key → enabled + public key server', st === 200 && j.enabled && j.publicKey === vars.VAPID_PUBLIC_KEY, j);
  const ADMIN = (await (await fetch(BASE + '/api/admin/afis-token', { method: 'POST', headers: { 'X-Muse-Secret': vars.MUSE_SECRET, 'CF-Connecting-IP': rip() } })).json()).token;
  [st, j] = await call('POST', '/api/rooms', { name: 'Ruang Push', topic: 'uji web push' }, ADMIN);
  const R = j.room.id;
  const tok = {};
  for (const n of ['Budi', 'Rina', 'Sari']) { [st, j] = await call('POST', `/api/rooms/${R}/join`, { name: n + Date.now().toString(36).slice(-3) }); tok[n] = j.token; tok[n + '_name'] = j.name; }
  const dev = { Afis: device('Afis'), Budi: device(tok.Budi_name), Rina: device('Rina'), Sari: device(tok.Sari_name) };
  dev.Rina.sub.endpoint = `http://127.0.0.1:${PORT}/push/Rina`;

  [st] = await call('POST', '/api/push/subscribe', { subscription: dev.Afis.sub });
  check('subscribe tanpa token → 403', st === 403);
  [st] = await call('POST', '/api/push/subscribe', { subscription: { endpoint: 'ftp://x', keys: {} } }, ADMIN);
  check('subscribe langganan rusak → 400', st === 400);
  [st, j] = await call('POST', '/api/push/subscribe', { subscription: dev.Afis.sub }, ADMIN);
  check('Afis subscribe → 200 (1 perangkat)', st === 200 && j.devices === 1, j);
  [st, j] = await call('POST', '/api/push/subscribe', { subscription: dev.Afis.sub }, ADMIN);
  check('subscribe ulang endpoint sama tidak dobel', st === 200 && j.devices === 1, j);
  for (const n of ['Budi', 'Rina', 'Sari']) { [st, j] = await call('POST', '/api/push/subscribe', { subscription: dev[n].sub }, tok[n]); check(n + ' subscribe → 200', st === 200, j); }
  [st, j] = await call('GET', '/api/push/status?endpoint=' + encodeURIComponent(dev.Afis.sub.endpoint), null, ADMIN);
  check('status: Afis subscribed=true', st === 200 && j.subscribed === true && j.devices === 1, j);

  // kirim pesan sebagai Budi → push ke Afis, Rina (410), Sari; BUKAN Budi
  received.length = 0;
  const t0 = Date.now();
  [st, j] = await call('POST', `/api/rooms/${R}/send`, { text: 'Halo semua, ini pesan uji push dari Budi 🚀' }, tok.Budi);
  check('/send Budi → 200', st === 200, j);
  const msgId = j.message && j.message.id;
  await waitFor(() => received.length >= 3);
  await new Promise(r => setTimeout(r, 500));
  const by = Object.fromEntries(received.map(x => [x.who, x]));
  check('push diterima untuk Afis, Sari, dan Rina (3 endpoint)', !!by.Afis && !!by[tok.Sari_name] && !!by.Rina, received.map(x => x.who));
  check('pengirim (Budi) TIDAK menerima push', !by[tok.Budi_name], received.map(x => x.who));
  check('push sampai < 3 dtk setelah /send', by.Afis && by.Afis.at - t0 < 3000, by.Afis && by.Afis.at - t0);
  const a = by.Afis;
  if (a) {
    check('header: Content-Encoding aes128gcm + TTL + Urgency high', a.headers['content-encoding'] === 'aes128gcm' && Number(a.headers.ttl) > 0 && a.headers.urgency === 'high', a.headers);
    const vErr = verifyVapid(a.headers.authorization, dev.Afis.sub.endpoint);
    check('JWT VAPID ES256 valid (aud, exp, sub, k)', !vErr, vErr);
    check('payload tidak terkirim polos (teks tidak ada di body mentah)', !a.body.toString('latin1').includes('Budi'));
    let p = null; try { p = JSON.parse(decrypt(dev.Afis, a.body)); } catch (e) { p = { error: String(e) }; }
    check('payload terdekripsi: nama ruang, pengirim, cuplikan teks', p.title === 'Ruang Push' && p.from === tok.Budi_name && p.body === tok.Budi_name + ': Halo semua, ini pesan uji push dari Budi 🚀' && p.room === R && p.msg_id === msgId && p.url === '/r/' + R, p);
    const ps = JSON.parse(decrypt(dev.Sari, by[tok.Sari_name].body));
    check('payload untuk Sari didekripsi dengan kunci Sari sendiri', ps.msg_id === msgId, ps);
  }
  // 410 → langganan Rina dihapus
  await new Promise(r => setTimeout(r, 500));
  [st, j] = await call('GET', '/api/push/status', null, tok.Rina);
  check('langganan yang dijawab 410 dihapus dari KV', st === 200 && j.devices === 0, j);

  // pesan panjang → cuplikan dipotong
  received.length = 0;
  await call('POST', `/api/rooms/${R}/send`, { text: 'x'.repeat(1500) }, tok.Sari);
  await waitFor(() => received.some(x => x.who === 'Afis'));
  const pl = JSON.parse(decrypt(dev.Afis, received.find(x => x.who === 'Afis').body));
  check('cuplikan teks panjang dipotong ≤140 karakter', pl.body.length <= tok.Sari_name.length + 2 + 140 && pl.body.endsWith('…'), pl.body.length);

  // kick → anggota yang di-kick tidak menerima push
  [st] = await call('POST', `/api/rooms/${R}/kick`, { name: tok.Sari_name }, ADMIN);
  received.length = 0;
  await call('POST', `/api/rooms/${R}/send`, { text: 'setelah kick' }, tok.Budi);
  await waitFor(() => received.some(x => x.who === 'Afis'));
  await new Promise(r => setTimeout(r, 400));
  check('anggota yang di-kick tidak menerima push', kickOk(st) && !received.some(x => x.who === tok.Sari_name), received.map(x => x.who));

  // tes kirim ke diri sendiri
  received.length = 0;
  [st, j] = await call('POST', '/api/push/test', {}, ADMIN);
  check('/api/push/test → terkirim ke perangkat sendiri', st === 200 && j.sent === 1 && received.length === 1 && received[0].who === 'Afis', j);

  // pindah pemilik: endpoint Budi didaftarkan Afis → lepas dari Budi
  [st, j] = await call('POST', '/api/push/subscribe', { subscription: dev.Budi.sub }, ADMIN);
  [st, j] = await call('GET', '/api/push/status', null, tok.Budi);
  check('perangkat berganti akun: langganan pindah (Budi 0 perangkat)', st === 200 && j.devices === 0, j);
  await call('POST', '/api/push/unsubscribe', { endpoint: dev.Budi.sub.endpoint }, ADMIN);

  // unsubscribe → tidak menerima lagi
  [st, j] = await call('POST', '/api/push/unsubscribe', { endpoint: dev.Afis.sub.endpoint }, ADMIN);
  check('unsubscribe → removed', st === 200 && j.removed === true, j);
  received.length = 0;
  await call('POST', `/api/rooms/${R}/send`, { text: 'setelah unsubscribe' }, tok.Budi);
  await new Promise(r => setTimeout(r, 1500));
  check('setelah unsubscribe Afis tidak menerima push', !received.some(x => x.who === 'Afis'), received.map(x => x.who));
  [st] = await call('POST', '/api/push/unsubscribe', { endpoint: 'x' });
  check('unsubscribe tanpa token → 403', st === 403);
} catch (e) {
  fail++; console.log('  FAIL pengecualian: ' + (e && e.stack || e));
} finally {
  srv.close();
  console.log(`Web Push: ${pass}/${pass + fail} lolos`);
  process.exit(fail ? 1 : 0);
}
function kickOk(st) { return st === 200; }
