// Uji UI fitur baru: header sticky, lampiran file, pengaturan push + service worker (playwright-core + Chrome).
//   CHROME=/path/chrome BASE=http://127.0.0.1:8080/ SB_URL=... SB_KEY=... AFIS_SECRET=... node tests/features_ui_test.mjs
// Butuh files.sql + push.sql + `supabase functions serve` (lihat README "Uji lokal push & lampiran") dan
// tests/serve.py dijalankan dengan VAPID_PUBLIC_KEY. Screenshot -> tests/out/.
import { chromium, devices } from 'playwright-core';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';

const BASE = process.env.BASE || 'http://127.0.0.1:8080/';
const SB = process.env.SB_URL.replace(/\/+$/, ''), KEY = process.env.SB_KEY, AFIS = process.env.AFIS_SECRET;
const OUT = new URL('./out/', import.meta.url).pathname;
mkdirSync(OUT, { recursive: true });
const TAG = 'V' + Math.random().toString(36).slice(2, 6);
let ok = 0, bad = 0;
const check = (name, cond, info = '') => { if (cond) { ok++; console.log('  ok  ', name); } else { bad++; console.log('  FAIL', name, info); } };
const rpc = async (fn, args) => {
  const h = { apikey: KEY, 'Content-Type': 'application/json' };
  if (KEY.startsWith('eyJ')) h.Authorization = 'Bearer ' + KEY;
  const r = await fetch(SB + '/rest/v1/rpc/' + fn, { method: 'POST', headers: h, body: JSON.stringify(args) });
  return r.json();
};
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000100000001008060000001ff3ff610000001949444154789c63f8cfc0f09f12cc306ac0a801a3060c17030030c4fe101c27e4000000000049454e44ae426082', 'hex');

// Profil persisten (bukan konteks incognito): Chrome menolak pushManager.subscribe di konteks incognito.
const ctxs = [];
const mk = async (label, ident, device = devices['iPhone 13']) => {
  const ctx = await chromium.launchPersistentContext(mkdtempSync(tmpdir() + '/muse-ui-'), { executablePath: process.env.CHROME, args: ['--no-sandbox'],
    ...device, isMobile: false, hasTouch: !!device.hasTouch });
  ctxs.push(ctx);
  await ctx.addInitScript(([k, v]) => { if (!localStorage.getItem(k)) localStorage.setItem(k, v); }, ['musechat.v1', JSON.stringify(ident)]);
  const page = ctx.pages()[0] || await ctx.newPage();
  page.on('pageerror', e => console.log('  [' + label + ' pageerror]', e.message));
  page.ctx = ctx;
  return page;
};
const shot = (p, n) => p.screenshot({ path: OUT + n + '.png' });
const box = (p, sel) => p.locator(sel).first().boundingBox();

let RID;
const ad = await rpc('hub_login', { p_name: 'Afis', p_secret: AFIS });
try {
  const cr = await rpc('hub_create_room', { p_token: ad.token, p_name: 'Fitur ' + TAG, p_topic: 'topik sticky ' + TAG });
  RID = cr.room.id;
  const ja = await rpc('hub_join', { p_room_id: RID, p_invite: cr.invite_code, p_name: TAG + '-a' });
  const jb = await rpc('hub_join', { p_room_id: RID, p_invite: cr.invite_code, p_name: TAG + '-b' });
  for (let i = 0; i < 40; i++) await rpc('hub_send', { p_token: i % 2 ? ja.token : jb.token, p_room_id: RID, p_text: 'isi ' + i + ' ' + 'lorem ipsum '.repeat(i % 5 + 1) });

  let a = await mk('a', { token: ja.token, name: ja.name });
  const b = await mk('b', { token: jb.token, name: jb.name });

  // ---------- header sticky ----------
  await a.goto(BASE);
  await a.waitForSelector('#vRooms:not([hidden])');
  await a.goto(BASE + '#/r/' + RID);
  await a.waitForSelector('#vRoom:not([hidden])');
  await a.locator('#log li.msg', { hasText: 'isi 39' }).waitFor();
  const vh = a.viewportSize().height;
  const before = await a.evaluate(() => document.scrollingElement.scrollHeight);
  check('ruang uji lebih tinggi dari layar (bisa digulir)', before > vh * 2, before);
  for (const y of [0, Math.floor(before / 3), Math.floor(before / 2)]) {
    await a.evaluate(y => window.scrollTo(0, y), y);
    await a.waitForTimeout(150);
    const h = await box(a, '#head'), c = await box(a, '#sendForm');
    const titleVis = await a.isVisible('#headTitle'), backVis = await a.isVisible('#backBtn');
    check('scroll ' + y + ': header di atas (top=' + Math.round(h.y) + '), judul + tombol kembali terlihat', Math.abs(h.y) < 1 && titleVis && backVis, h);
    check('scroll ' + y + ': composer di bawah, tidak menimpa header', Math.abs(c.y + c.height - vh) < 2 && c.y > h.y + h.height, { h, c, vh });
    const top = await a.evaluate(([x, y]) => { const e = document.elementFromPoint(x, y); return !e ? 'none' : e.closest('#head') ? 'head' : e.closest('#log, #vRoom') ? 'room' : e.tagName + '.' + e.className; }, [195, h.y + h.height + 4]);
    check('scroll ' + y + ': tepat di bawah header terlihat isi ruang (bukan tertutup header)', top === 'room', top);
  }
  check('nama ruang + subjudul (anggota/online) tampil di header', (await a.textContent('#headTitle')).includes('Fitur ' + TAG) && await a.isVisible('#headSub'));
  await a.evaluate(() => window.scrollTo(0, document.scrollingElement.scrollHeight));
  await a.waitForTimeout(200);
  const lastMsg = await box(a, '#log li.msg:last-child'), comp = await box(a, '#sendForm');
  check('pesan terakhir tidak tertutup composer saat di bawah', lastMsg.y + lastMsg.height <= comp.y + 1, { lastMsg, comp });
  await a.evaluate(() => window.scrollTo(0, document.scrollingElement.scrollHeight / 2));
  await shot(a, '10-sticky-header-scrolled');
  // pin: bar sematan menempel di bawah header
  await rpc('hub_pin', { p_token: ja.token, p_message_id: (await rpc('hub_messages', { p_token: ja.token, p_room_id: RID })).messages.at(-1).id });
  await a.waitForSelector('#pinBar:not([hidden])', { timeout: 10000 }).catch(() => {});
  if (await a.isVisible('#pinBar')) {
    await a.evaluate(() => window.scrollTo(0, document.scrollingElement.scrollHeight / 2)); await a.waitForTimeout(150);
    const h = await box(a, '#head'), pb = await box(a, '#pinBar');
    check('bar sematan sticky tepat di bawah header (tidak tumpang tindih)', Math.abs(pb.y - (h.y + h.height)) < 2, { h, pb });
  } else check('bar sematan muncul', false);
  // daftar ruang
  await a.goto(BASE + '#/');
  await a.waitForSelector('#vRooms:not([hidden])');
  await a.evaluate(() => { const d = document.createElement('div'); d.id = 'tallSpacer'; d.style.height = '2000px'; document.querySelector('#vRooms').append(d); window.scrollTo(0, 800); });
  await a.waitForTimeout(150);
  const rh = await box(a, '#head'), sy = await a.evaluate(() => window.scrollY);
  check('daftar ruang: header tetap di atas saat digulir', sy > 0 && Math.abs(rh.y) < 1 && await a.isVisible('#headTitle'), { rh, sy });
  await a.evaluate(() => document.querySelector('#tallSpacer').remove());

  // ---------- lampiran ----------
  await a.goto(BASE + '#/r/' + RID); await a.waitForSelector('#vRoom:not([hidden])');
  await b.goto(BASE + '#/r/' + RID); await b.waitForSelector('#vRoom:not([hidden])');
  for (const p of [a, b]) await p.locator('#rtState', { hasText: 'realtime' }).waitFor({ timeout: 15000 });
  check('tombol lampirkan ada di composer', await a.isVisible('#fileBtn'));
  await a.fill('#text', 'foto uji ' + TAG);
  await a.setInputFiles('#fileIn', { name: 'foto-uji.png', mimeType: 'image/png', buffer: PNG });
  const imgSel = '#log .mfile img';
  const imgOk = await b.locator(imgSel).first().waitFor({ timeout: 20000 }).then(async () => {
    await b.locator(imgSel).first().scrollIntoViewIfNeeded();
    return b.waitForFunction(s => { const i = document.querySelector(s); return i.complete && i.naturalWidth === 16; }, imgSel, { timeout: 10000 }).then(() => true, () => false);
  }, () => false);
  check('gambar: B melihat pratinjau inline (realtime, signed URL, gambar termuat)', imgOk, await b.evaluate(() => (document.querySelector('#log .mfile') || {}).outerHTML));
  check('gambar: caption tampil', await b.locator('#log li.msg', { hasText: 'foto uji ' + TAG }).count() >= 1);
  check('gambar: composer dikosongkan', (await a.inputValue('#text')) === '');
  const MP4 = Buffer.concat([Buffer.from('00000018667479706d703432000000006d703432', 'hex'), Buffer.alloc(200)]);
  await a.setInputFiles('#fileIn', { name: 'klip.mp4', mimeType: 'video/mp4', buffer: MP4 });
  check('video: B melihat pemutar video inline', await b.locator('#log .mfile video[controls]').first().waitFor({ timeout: 20000 }).then(() => true, () => false));
  await a.setInputFiles('#fileIn', { name: 'laporan.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n%%EOF\n') });
  check('pdf: B melihat tautan unduh', await b.locator('#log .mfile a.fdl', { hasText: 'laporan.pdf' }).first().waitFor({ timeout: 20000 }).then(() => true, () => false));
  const href = await b.getAttribute('#log .mfile a.fdl', 'href');
  const dl = await fetch(href);
  check('pdf: tautan unduh = attachment + isi benar', dl.ok && /attachment/.test(dl.headers.get('content-disposition') || '') && (await dl.text()).startsWith('%PDF'), dl.status);
  await a.setInputFiles('#fileIn', { name: 'virus.exe', mimeType: 'application/x-msdownload', buffer: Buffer.from('MZ') });
  check('exe ditolak di klien dengan pesan jelas', await a.locator('#toast', { hasText: 'tidak diizinkan' }).waitFor({ timeout: 3000 }).then(() => true, () => false));
  await a.setInputFiles('#fileIn', { name: 'besar.mp4', mimeType: 'video/mp4', buffer: Buffer.alloc(10 * 1024 * 1024 + 1) });
  check('> 10 MB ditolak di klien', await a.locator('#toast', { hasText: '10 MB' }).waitFor({ timeout: 3000 }).then(() => true, () => false));
  await a.setInputFiles('#fileIn', { name: 'palsu.png', mimeType: 'image/png', buffer: Buffer.concat([Buffer.from('MZ'), Buffer.alloc(100)]) });
  check('exe berkedok .png ditolak server -> pesan gagal di bubble', await a.locator('#log li.msg.failed', { hasText: 'isi file tidak sesuai' }).waitFor({ timeout: 20000 }).then(() => true, () => false));
  await b.evaluate(() => window.scrollTo(0, document.scrollingElement.scrollHeight)); await b.waitForTimeout(300);
  await shot(b, '11-attachments-b'); await shot(a, '12-attachments-a');
  await b.reload(); await b.waitForSelector('#vRoom:not([hidden])');
  const reImg = await b.locator(imgSel).first().waitFor({ timeout: 20000 }).then(async () => {
    await b.locator(imgSel).first().scrollIntoViewIfNeeded();
    return b.waitForFunction(s => document.querySelector(s).naturalWidth === 16, imgSel, { timeout: 10000 }).then(() => true, () => false);
  }, () => false);
  check('setelah reload: pratinjau gambar dimuat lagi (URL bertanda tangan baru)', reImg);

  // ---------- pengaturan push + service worker ----------
  const origin = new URL(BASE).origin;
  // iPhone di tab browser (bukan PWA terpasang): toggle menjelaskan langkah Tambah ke Layar Utama.
  await a.evaluate(() => { delete window.PushManager; });
  await a.click('#pushBtn');
  check('push iPhone (tab Safari, tanpa PushManager): status minta pasang ke Layar Utama', await a.locator('#pushState.need-install').waitFor({ timeout: 10000 }).then(() => true, () => false), await a.textContent('#sheetBody'));
  await shot(a, '13a-push-ios-tab');
  await a.ctx.close();
  // Push nyata butuh browser desktop (Chrome emulasi iPhone tetap Chrome + FCM).
  a = await mk('a-desktop', { token: ja.token, name: ja.name }, devices['Desktop Chrome']);
  await a.ctx.grantPermissions(['notifications'], { origin });
  await a.goto(BASE + '#/r/' + RID); await a.waitForSelector('#vRoom:not([hidden])');
  await a.waitForFunction(() => navigator.serviceWorker.controller || navigator.serviceWorker.ready, null, { timeout: 10000 });
  await a.click('#pushBtn');
  await a.locator('#pushState', { hasText: 'nonaktif' }).waitFor({ timeout: 10000 });
  check('push: status awal "nonaktif" + langkah iOS ditampilkan', await a.isVisible('#pushToggle') && (await a.textContent('#sheetBody')).includes('Tambah ke Layar Utama'));
  await shot(a, '13-push-off');
  await a.click('#pushToggle');
  const st = await a.locator('#pushState.on, #pushMsg.err').first().waitFor({ timeout: 20000 }).then(async () => (await a.textContent('#pushState')) + ' | ' + (await a.textContent('#pushMsg')), () => 'timeout');
  const subscribed = /Status: aktif di perangkat ini/.test(st);
  check('push: aktifkan -> pushManager.subscribe + tersimpan di server (status aktif)', subscribed, st.slice(0, 200));
  await shot(a, '14-push-on');
  if (subscribed) {
    const ep = await a.evaluate(async () => (await (await navigator.serviceWorker.ready).pushManager.getSubscription()).endpoint);
    const s1 = await rpc('hub_push_status', { p_token: ja.token, p_endpoint: ep });
    check('push: server mencatat endpoint perangkat', s1.subscribed === true, s1);
  }
  let ep = subscribed && await a.evaluate(async () => (await (await navigator.serviceWorker.ready).pushManager.getSubscription()).endpoint);
  // event push di service worker (CDP ServiceWorker.deliverPushMessage = tombol "Push" DevTools)
  const cdp = await a.ctx.newCDPSession(a);
  const regs = [];
  cdp.on('ServiceWorker.workerRegistrationUpdated', e => regs.push(...e.registrations));
  await cdp.send('ServiceWorker.enable');
  await a.waitForTimeout(500);
  const reg = regs.find(r => r.scopeURL.startsWith(origin) && !r.isDeleted);
  check('service worker terdaftar dengan scope app', !!reg, regs);
  await a.goto(BASE + '#/'); await a.waitForSelector('#vRooms:not([hidden])');
  const getNotes = () => a.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications())
    .map(x => ({ title: x.title, body: x.body, tag: x.tag, url: x.data && x.data.url })));
  const poll = async (n, pred = () => true) => { let r = []; for (let i = 0; i < n && !r.some(pred); i++) { await a.waitForTimeout(500); r = await getNotes(); } return r; };
  const swDbg = a.ctx.serviceWorkers()[0];
  if (process.env.DEBUG_SW) await swDbg.evaluate(() => {
    self.__log = [];
    self.addEventListener('push', e => self.__log.push('push ' + (e.data && e.data.text())));
    const o = self.registration.showNotification.bind(self.registration);
    self.registration.showNotification = (...x) => o(...x).then(() => self.__log.push('shown ' + x[0]), err => { self.__log.push('ERR ' + err.message); throw err; });
  });
  // 1) Jalur nyata: pesan @mention dari B -> trigger -> Edge Function push -> FCM (internet) -> Chrome -> SW 'push'.
  if (subscribed) {
    await a.waitForTimeout(3000); // token FCM baru kadang 404 beberapa detik pertama
    await rpc('hub_send', { p_token: jb.token, p_room_id: RID, p_text: '@' + ja.name + ' cek push ' + TAG });
    const real = await poll(60, n => n.body && n.body.includes('cek push ' + TAG));
    const n = real.find(x => x.body && x.body.includes('cek push ' + TAG));
    check('push nyata via FCM: notifikasi mention tampil (pengirim + ruang di judul, cuplikan di isi)', n && n.title.includes(jb.name) && n.title.includes('Fitur ' + TAG) && n.url === BASE + '#/r/' + RID, real);
    await shot(a, '15-after-real-push');
  }
  // 2) Payload terkontrol lewat CDP (tombol "Push" DevTools).
  const payload = { title: TAG + '-b menyebutmu di Fitur ' + TAG, body: 'cek ini', room: RID, id: 1, tag: 'mention-1', mention: true };
  await cdp.send('ServiceWorker.deliverPushMessage', { origin, registrationId: reg.registrationId, data: JSON.stringify(payload) });
  let notes = (await poll(20, x => x.tag === 'mention-1')).filter(x => x.tag === 'mention-1');
  if (process.env.DEBUG_SW) console.log('SWLOG', await swDbg.evaluate(async () => [self.__log, MUST_SHOW, self.navigator.userAgent, (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).map(c => [c.url, c.focused, c.visibilityState])]), a.url());
  check('SW push: notifikasi tampil dengan judul/isi/tag dari payload', notes.length === 1 && notes[0].title === payload.title && notes[0].body === 'cek ini' && notes[0].tag === 'mention-1', notes);
  check('SW push: URL notifikasi = <scope>#/r/<ruang>', notes[0] && notes[0].url === BASE + '#/r/' + RID, notes[0] && notes[0].url);
  const sw = a.ctx.serviceWorkers()[0];
  if (subscribed) {
    await a.click('#pushBtn');
    await a.locator('#pushState.on').waitFor({ timeout: 10000 });
    await a.click('#pushToggle');
    await a.locator('#pushState.off').waitFor({ timeout: 15000 }).catch(() => {});
    const s2 = await rpc('hub_push_status', { p_token: ja.token, p_endpoint: ep });
    const still = await a.evaluate(async () => !!(await (await navigator.serviceWorker.ready).pushManager.getSubscription()));
    check('push: matikan -> langganan browser dicabut + baris server dihapus', s2.subscribed === false && !still, { s2, still });
    // Ganti akun di perangkat yang sama: langganan akun lama tidak boleh tetap aktif.
    await a.locator('#pushToggle').waitFor({ timeout: 10000 });
    await a.click('#pushToggle');
    await a.locator('#pushState.on').waitFor({ timeout: 20000 });
    await a.evaluate(([n, t, prev]) => { const st = JSON.parse(localStorage.getItem('musechat.v1')); Object.assign(st, { name: n, token: t, pushFor: prev }); localStorage.setItem('musechat.v1', JSON.stringify(st)); }, [jb.name, jb.token, ja.name]);
    await a.reload();
    await a.click('#pushBtn');
    await a.locator('#pushState.off').waitFor({ timeout: 15000 }).catch(() => {});
    const gone = await a.evaluate(async () => !(await (await navigator.serviceWorker.ready).pushManager.getSubscription()));
    check('push: ganti akun -> langganan akun lama dicabut di browser, status akun baru "nonaktif"', gone && await a.isVisible('#pushState.off'), await a.textContent('#pushState'));
    await a.evaluate(([n, t]) => { const st = JSON.parse(localStorage.getItem('musechat.v1')); Object.assign(st, { name: n, token: t }); delete st.pushFor; localStorage.setItem('musechat.v1', JSON.stringify(st)); }, [ja.name, ja.token]);
    await a.keyboard.press('Escape').catch(() => {});
    await a.reload();
  }
  await sw.evaluate(rid => openFromNotification({ url: self.registration.scope + '#/r/' + rid }), RID);
  check('notificationclick: jendela terbuka dipindah ke ruang yang benar', await a.waitForFunction(rid => location.hash === '#/r/' + rid && !document.querySelector('#vRoom').hidden, RID, { timeout: 10000 }).then(() => true, () => false), await a.evaluate(() => location.hash));
  // Tanpa jendela terbuka: openWindow hanya diizinkan dari klik notifikasi sungguhan (user activation),
  // jadi di sini clients.matchAll/openWindow diganti perekam untuk memastikan URL yang dibuka.
  const opened = await sw.evaluate(async rid => {
    const orig = [self.clients.matchAll, self.clients.openWindow], seen = [];
    self.clients.matchAll = async () => []; self.clients.openWindow = async u => { seen.push(u); return null; };
    try {
      await openFromNotification({ url: self.registration.scope + '#/r/' + rid });
      await openFromNotification({ url: 'https://evil.example/#/r/x' });
      await openFromNotification(null);
    } finally { [self.clients.matchAll, self.clients.openWindow] = orig; }
    return seen;
  }, RID);
  check('notificationclick tanpa jendela: openWindow(<scope>#/r/<ruang>)', opened[0] === BASE + '#/r/' + RID, opened);
  check('notificationclick: URL di luar scope / tanpa data -> beranda app', opened[1] === BASE && opened[2] === BASE, opened);
  // cache PWA tetap jalan
  const cached = await sw.evaluate(async () => (await (await caches.open('musechat-v2')).keys()).map(r => new URL(r.url).pathname));
  check('SW: cache shell PWA tetap terisi (index, app.js, manifest, ikon)', ['/index.html', '/app.js', '/manifest.webmanifest', '/icons/icon-192.png'].every(p => cached.includes(p)), cached);
} catch (e) {
  bad++; console.log('  FAIL exception', e.stack);
  for (const [i, c] of ctxs.entries()) for (const [j, pg] of c.pages().entries()) await pg.screenshot({ path: OUT + 'fail-' + i + '-' + j + '.png' }).then(() => console.log('  fail shot', i, j, pg.url())).catch(() => {});
}
if (RID) await rpc('hub_delete_room', { p_token: ad.token, p_room_id: RID });
for (const c of ctxs) await c.close().catch(() => {});
console.log('\nFITUR HASIL: %d ok, %d gagal', ok, bad);
process.exit(bad ? 1 : 0);
