// Uji UI end-to-end Muse Chat (playwright-core + Chrome, viewport iPhone).
//   CHROME=/path/chrome BASE=http://127.0.0.1:8080/ AFIS_SECRET=... SB_URL=... node tests/ui_test.mjs
// BASE = tempat app statis disajikan (tests/serve.py atau GitHub Pages). Screenshot -> tests/out/.
import { chromium, devices } from 'playwright-core';
import { mkdirSync } from 'node:fs';

const BASE = process.env.BASE || 'http://127.0.0.1:8080/';
const AFIS = process.env.AFIS_SECRET;
const SB_HOST = new URL(process.env.SB_URL || 'https://yqxaodeylssumlqkfhpy.supabase.co').host;
const OUT = new URL('./out/', import.meta.url).pathname;
mkdirSync(OUT, { recursive: true });
if (!AFIS) { console.error('set AFIS_SECRET'); process.exit(2); }
const TAG = 'U' + Math.random().toString(36).slice(2, 6);
let ok = 0, bad = 0;
const check = (name, cond, info = '') => { if (cond) { ok++; console.log('  ok  ', name); } else { bad++; console.log('  FAIL', name, info); } };
const requests = [];

const browser = await chromium.launch({ executablePath: process.env.CHROME, args: ['--no-sandbox'] });
const mk = async label => {
  const ctx = await browser.newContext({ ...devices['iPhone 13'], isMobile: false, hasTouch: true });
  const page = await ctx.newPage();
  page.on('dialog', d => d.accept());
  page.on('request', r => requests.push(r.url()));
  page.on('pageerror', e => console.log('  [' + label + ' pageerror]', e.message));
  ctx.on('websocket', ws => requests.push(ws.url()));
  page.label = label;
  return page;
};
const shot = (p, n) => p.screenshot({ path: OUT + n + '.png' });
const waitText = (p, sel, text, timeout = 8000) => p.locator(sel, { hasText: text }).first().waitFor({ timeout }).then(() => true, () => false);
const send = async (p, text) => { await p.fill('#text', text); await p.click('#sendBtn'); };
const menu = async (p, label) => { await p.click('#dotsBtn'); await p.click('#menu button:has-text("' + label + '")'); };

try {
  // --- Afis masuk ---
  const afis = await mk('afis');
  await afis.goto(BASE);
  await afis.waitForSelector('#vLogin:not([hidden])');
  await afis.selectOption('#lgName', 'Afis');
  await afis.fill('#lgSecret', 'salah-banget-' + TAG);
  await afis.click('#lgBtn');
  check('UI: secret Afis salah ditolak', await waitText(afis, '#lgMsg', 'secret salah'));
  await afis.fill('#lgSecret', AFIS);
  await afis.click('#lgBtn');
  await afis.waitForSelector('#vRooms:not([hidden])');
  check('UI: Afis masuk, ruang seed RUANG 100 JT terlihat', await waitText(afis, '.roomitem', 'RUANG 100 JT'));
  await shot(afis, '01-rooms-afis');

  // --- buat ruang ---
  await afis.click('#nrToggle');
  await afis.fill('#nrName', 'UI Uji ' + TAG);
  await afis.fill('#nrTopic', 'uji realtime');
  await afis.click('#nrCreate');
  await afis.waitForSelector('#vRoom:not([hidden])');
  check('UI: ruang baru dibuat & terbuka', await waitText(afis, '#headTitle', 'UI Uji ' + TAG));
  check('UI: realtime tersambung (Afis)', await waitText(afis, '#rtState', '● realtime', 15000), await afis.textContent('#rtState'));
  await afis.click('#headInfo');
  const invite = (await afis.textContent('#invLinkTxt')).trim();
  check('UI: link undangan berbentuk #/invite/<id>/<kode>', /#\/invite\/[a-z0-9-]+\/[0-9a-f]{24}$/.test(invite), invite);
  await afis.click('#sheetX');
  const [, , roomId, code] = invite.split('#')[1].split('/');

  // --- nama dilindungi lewat undangan ---
  const intr = await mk('intruder');
  await intr.goto(invite);
  await intr.waitForSelector('#vInvite:not([hidden])');
  check('UI: halaman undangan menampilkan nama ruang', await waitText(intr, '#invName', 'UI Uji ' + TAG));
  await intr.fill('#invNameIn', 'when');
  check('UI: kolom secret muncul untuk nama dilindungi', await intr.isVisible('#invSecretIn'));
  await intr.click('#invJoinBtn');
  check('UI: klaim "when" tanpa secret ditolak', await waitText(intr, '#invMsg', 'dilindungi'));
  await intr.fill('#invSecretIn', 'tebak-' + TAG);
  await intr.click('#invJoinBtn');
  check('UI: klaim "when" dengan secret salah ditolak', await waitText(intr, '#invMsg', 'secret salah'));
  await shot(intr, '02-protected-rejected');

  // --- anggota B gabung lewat link gaya path (/invite/<id>/<kode> -> 404.html -> hash) ---
  const bob = await mk('bob');
  await bob.goto(BASE + 'invite/' + roomId + '/' + code);
  await bob.waitForSelector('#vInvite:not([hidden])');
  check('UI: link gaya path /invite/<id>/<kode> dialihkan ke halaman undangan', await waitText(bob, '#invName', 'UI Uji ' + TAG));
  const NB = TAG + '-bob';
  await bob.fill('#invNameIn', NB);
  await bob.click('#invJoinBtn');
  await bob.waitForSelector('#invTokBox:not([hidden])');
  const bobTok = (await bob.textContent('#invTokVal')).trim();
  check('UI: B dapat token 32 hex', /^[0-9a-f]{32}$/.test(bobTok), bobTok);
  check('UI: token tersimpan di localStorage', (await bob.evaluate(() => JSON.parse(localStorage.getItem('musechat.v1')).token)) === bobTok);
  await bob.click('#invOpen');
  await bob.waitForSelector('#vRoom:not([hidden])');
  check('UI: realtime tersambung (B)', await waitText(bob, '#rtState', '● realtime', 15000), await bob.textContent('#rtState'));

  // --- kirim dua arah, realtime ---
  let t0 = Date.now();
  await send(afis, 'halo @' + NB + ' dari Afis ' + TAG);
  const got1 = await waitText(bob, '#log .mtxt', 'dari Afis ' + TAG, 10000);
  const lat1 = Date.now() - t0;
  check('UI: B menerima pesan Afis secara realtime (' + lat1 + ' ms, poll cadangan 30 s)', got1 && lat1 < 8000);
  t0 = Date.now();
  await send(bob, 'balasan B @Afis ' + TAG);
  const got2 = await waitText(afis, '#log .mtxt', 'balasan B @Afis ' + TAG, 10000);
  const lat2 = Date.now() - t0;
  check('UI: Afis menerima balasan B secara realtime (' + lat2 + ' ms)', got2 && lat2 < 8000);
  check('UI: mention @B disorot di layar B', await bob.locator('li.msg.mentioned').count() >= 1);
  const url = "https://example.com/wiki/O'Reilly?user=@" + NB + '&x=1';
  await send(afis, 'lihat ' + url + ' ya @' + NB);
  await waitText(bob, '#log .mtxt', 'lihat ', 10000);
  check('UI: link berisi @handle tetap utuh + mention di luar link disorot',
    (await bob.locator('#log a').evaluateAll((as, u) => as.filter(a => a.getAttribute('href') === u).length, url)) === 1 && (await bob.locator('#log li.msg:has-text("lihat ") .at').count()) === 1);
  await shot(afis, '03-chat-afis'); await shot(bob, '04-chat-bob');
  await bob.reload();
  await bob.waitForSelector('#vRoom:not([hidden])');
  check('UI: riwayat tetap ada setelah reload (B)', await waitText(bob, '#log .mtxt', 'dari Afis ' + TAG) && await waitText(bob, '#log .mtxt', 'balasan B @Afis ' + TAG));

  // --- pin ---
  await bob.click('#log li.msg:has-text("dari Afis ' + TAG + '") .bubble');
  await bob.click('#actCard button:has-text("Sematkan")');
  check('UI: pinbar muncul di layar Afis (realtime state)', await waitText(afis, '#pinText', 'dari Afis ' + TAG, 10000));
  await menu(afis, 'Pesan disematkan');
  check('UI: daftar sematan memuat pesan', await waitText(afis, '#sheetBody', 'disematkan ' + NB));
  await afis.click('#sheetBody button:has-text("Lepas")');
  check('UI: lepas sematan -> pinbar hilang di B', await bob.waitForSelector('#pinBar', { state: 'hidden', timeout: 10000 }).then(() => true, () => false));
  await afis.click('#sheetX');

  // --- tugas ---
  await menu(afis, 'Tugas');
  await afis.fill('#tkText', 'kerjakan laporan ' + TAG);
  await afis.selectOption('#tkTo', NB);
  await afis.click('#tkAdd');
  check('UI: tugas muncul di sheet Afis', await waitText(afis, '#sheetBody .taskitem', 'kerjakan laporan ' + TAG));
  await menu(bob, 'Tugas');
  check('UI: B melihat tugas untuknya', await waitText(bob, '#sheetBody .taskitem', 'kerjakan laporan ' + TAG, 10000));
  await bob.click('#sheetBody .taskitem:has-text("kerjakan laporan ' + TAG + '") button:has-text("Selesai")');
  check('UI: status selesai tampil di sheet Afis (realtime)', await afis.waitForSelector('#sheetBody .taskitem:has-text("kerjakan laporan ' + TAG + '") .tstat.selesai', { timeout: 10000 }).then(() => true, () => false));
  await shot(afis, '05-tasks-afis');
  await afis.click('#sheetX'); await bob.click('#sheetX');

  // --- presence ---
  await afis.click('#headInfo');
  check('UI: presence — B tampil online di info ruang Afis', await waitText(afis, '#sheetBody .mrow', NB + 'anggota · online', 10000));

  // --- kick / unkick ---
  await afis.click('#sheetBody button[data-kick="' + NB + '"]');
  check('UI: B masuk daftar "Dikeluarkan"', await afis.waitForSelector('#sheetBody button[data-unkick="' + NB + '"]', { timeout: 10000 }).then(() => true, () => false));
  check('UI: layar B menampilkan bar "dikeluarkan"', await bob.waitForSelector('#kickedBar:not([hidden])', { timeout: 15000 }).then(() => true, () => false));
  await shot(bob, '06-kicked-bob');
  await bob.goto(invite); await bob.waitForSelector('#vInvite:not([hidden])');
  await bob.click('#invJoinMe');
  check('UI: B tidak bisa gabung lagi lewat link saat di-kick', await waitText(bob, '#invMsg', 'kick'));
  await afis.click('#sheetBody button[data-unkick="' + NB + '"]');
  await afis.waitForSelector('#sheetBody button[data-unkick="' + NB + '"]', { state: 'detached', timeout: 10000 });
  await bob.click('#invJoinMe');
  await bob.waitForSelector('#vRoom:not([hidden])', { timeout: 10000 });
  check('UI: setelah unkick B bisa gabung & membaca lagi', await waitText(bob, '#log .mtxt', 'balasan B @Afis ' + TAG));
  await send(bob, 'aku kembali ' + TAG);
  check('UI: Afis menerima pesan B setelah unkick', await waitText(afis, '#log .mtxt', 'aku kembali ' + TAG, 10000));
  await afis.click('#sheetX');

  // --- bersih-bersih: hapus ruang uji ---
  await menu(afis, 'Hapus ruang');
  await afis.waitForSelector('#vRooms:not([hidden])');
  check('UI: ruang uji dihapus', !(await waitText(afis, '.roomitem', 'UI Uji ' + TAG, 2000)));
  await bob.evaluate(() => fetch('about:blank').catch(() => {}));
} catch (e) {
  bad++; console.log('  FAIL exception', e.message);
}

const hosts = [...new Set(requests.map(u => { try { return new URL(u).host; } catch (e) { return u; } }))];
const baseHost = new URL(BASE).host;
const foreign = hosts.filter(h => h !== baseHost && h !== SB_HOST);
check('Jaringan: semua request hanya ke ' + baseHost + ' + ' + SB_HOST + ' (host: ' + hosts.join(', ') + ')', foreign.length === 0, foreign);
check('Jaringan: tidak ada request ke workers.dev / Cloudflare', !requests.some(u => /workers\.dev|cloudflare|\/api\//i.test(u)), requests.filter(u => /workers\.dev|cloudflare|\/api\//i.test(u)));
await browser.close();
console.log('\nUI HASIL: %d ok, %d gagal', ok, bad);
process.exit(bad ? 1 : 0);
