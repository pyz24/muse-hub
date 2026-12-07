// Uji Web Push di browser ASLI lewat push service ASLI (FCM untuk Chrome):
// subscribe dari halaman Hub (tombol "Aktifkan notifikasi"), kirim pesan sebagai anggota lain,
// lalu pastikan service worker menerima push dan menampilkan notifikasinya.
// Pakai: HUB_URL=http://localhost:8787 CHROME=/path/chrome DISPLAY=:0 node tests/push_browser_test.mjs
// (butuh internet ke fcm.googleapis.com; Chrome harus mode berjendela — headless tidak punya push service)
import { chromium } from 'playwright-core';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BASE = process.env.HUB_URL || 'http://localhost:8787';
const vars = Object.fromEntries(readFileSync(new URL('../.dev.vars', import.meta.url), 'utf8').split('\n').filter(l => l.includes('=')).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
let pass = 0, fail = 0;
const check = (name, ok, extra) => { if (ok) pass++; else fail++; console.log((ok ? '  PASS ' : '  FAIL ') + name + (ok || extra === undefined ? '' : ' :: ' + JSON.stringify(extra))); };
// Polling dari sisi Node (page.waitForFunction memakai eval yang diblokir CSP halaman Hub).
const until = async (page, fn, ms) => { const t = Date.now(); while (Date.now() - t < ms) { if (await page.evaluate(fn).catch(() => false)) return true; await new Promise(r => setTimeout(r, 250)); } return false; };
const rip = () => '10.8.' + Math.floor(Math.random() * 250) + '.' + Math.floor(Math.random() * 250);
const call = async (method, path, body, token, secret) => {
  const h = { 'Content-Type': 'application/json', 'CF-Connecting-IP': rip() };
  if (token) h['X-Muse-Token'] = token;
  if (secret) h['X-Muse-Secret'] = secret;
  const r = await fetch(BASE + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  let j = {}; try { j = await r.json(); } catch (e) {}
  return [r.status, j];
};

const dir = mkdtempSync(join(tmpdir(), 'pushprof-'));
const ctx = await chromium.launchPersistentContext(dir, { executablePath: process.env.CHROME, headless: false, viewport: { width: 390, height: 844 }, args: ['--no-first-run'],
  // IP sendiri untuk halaman: batas 20 POST/menit per IP tidak tercampur dengan suite uji sebelumnya.
  extraHTTPHeaders: { 'CF-Connecting-IP': rip() } });
try {
  console.log('[Web Push — browser asli + FCM]');
  await ctx.grantPermissions(['notifications'], { origin: BASE });
  const [, adm] = await call('POST', '/api/admin/afis-token', null, null, vars.MUSE_SECRET);
  const ADMIN = adm.token;
  const [, room] = await call('POST', '/api/rooms', { name: 'Ruang Push Browser', topic: 'uji FCM' }, ADMIN);
  const R = room.room.id;
  const [, bj] = await call('POST', `/api/rooms/${R}/join`, { name: 'Tono' + Date.now().toString(36).slice(-3) });

  const page = ctx.pages()[0] || await ctx.newPage();
  page.on('console', m => { if (m.type() === 'error') console.log('  console: ' + m.text()); });
  page.on('pageerror', e => console.log('  pageerror: ' + e.message));
  await page.goto(BASE + '/');
  await page.fill('#adminTok', ADMIN); await page.click('#adminLoginBtn');
  await page.waitForSelector('#tabMe:not([hidden])', { timeout: 10000 });
  await page.click('#tabMe');
  await until(page, () => document.querySelector('#pushState').textContent !== 'memeriksa…', 15000);
  check('status awal "nonaktif"', (await page.textContent('#pushState')).startsWith('nonaktif'), await page.textContent('#pushState'));
  await page.click('#notifBtn');
  await until(page, () => /aktif di perangkat ini/.test(document.querySelector('#pushState').textContent) || /Gagal/.test(document.querySelector('#notifMsg').textContent), 60000);
  const state = await page.textContent('#pushState'), msg = await page.textContent('#notifMsg');
  check('tombol "Aktifkan notifikasi" → status "aktif di perangkat ini"', state === 'aktif di perangkat ini', { state, msg });
  const ep = await page.evaluate(async () => (await (await navigator.serviceWorker.ready).pushManager.getSubscription())?.endpoint || '');
  check('langganan dibuat di push service asli (' + (ep ? new URL(ep).host : '-') + ')', /^https:\/\/(fcm\.googleapis\.com|[a-z0-9]+\.google\.com)\//.test(ep), ep.slice(0, 40));
  const [, stt] = await call('GET', '/api/push/status?endpoint=' + encodeURIComponent(ep), null, ADMIN);
  check('server menyimpan langganan Afis', stt.subscribed === true, stt);

  // Halaman di tab lain (ruang daftar) — pesan dikirim sebagai Tono lewat API
  const t0 = Date.now();
  const text = 'Pesan uji push asli dari ' + bj.name + ' ' + t0;
  const [sst] = await call('POST', `/api/rooms/${R}/send`, { text }, bj.token);
  check('/send sebagai ' + bj.name + ' → 200', sst === 200);
  const got = await until(page, () => window.__museHubPushCount > 0 && !!window.__museHubLastPush, 30000);
  const dt = Date.now() - t0;
  const last = await page.evaluate(() => window.__museHubLastPush || null);
  check('service worker menerima push (event "push")', got, last);
  check('payload push berisi ruang + pengirim + cuplikan', !!last && last.title === 'Ruang Push Browser' && last.body === bj.name + ': ' + text && last.room === R, last);
  console.log('  info: push tiba di service worker ' + dt + ' ms setelah /send');
  const notes = await page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).map(n => ({ title: n.title, body: n.body, tag: n.tag })));
  check('notifikasi sistem ditampilkan (registration.getNotifications)', notes.some(n => n.title === 'Ruang Push Browser' && n.body.includes(text)), notes);
  await page.screenshot({ path: '/tmp/push_browser.png' });

  // Tombol uji + matikan
  await page.click('#pushTest');
  await until(page, () => /Terkirim ke/.test(document.querySelector('#notifMsg').textContent), 15000);
  check('tombol "Kirim notifikasi uji" → terkirim', /Terkirim ke [1-9]\d* perangkat/.test(await page.textContent('#notifMsg')), await page.textContent('#notifMsg'));
  await page.click('#pushOff');
  await until(page, () => document.querySelector('#pushState').textContent === 'nonaktif', 15000);
  check('tombol "Matikan" → status nonaktif + server menghapus langganan', (await page.textContent('#pushState')) === 'nonaktif' && (await call('GET', '/api/push/status?endpoint=' + encodeURIComponent(ep), null, ADMIN))[1].subscribed === false);
} catch (e) {
  fail++; console.log('  FAIL pengecualian: ' + (e && e.stack || e));
} finally {
  await ctx.close();
  rmSync(dir, { recursive: true, force: true });
  console.log(`Web Push browser: ${pass}/${pass + fail} lolos`);
  process.exit(fail ? 1 : 0);
}
