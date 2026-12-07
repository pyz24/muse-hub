// Uji UI end-to-end Muse Hub (Playwright, viewport iPhone) terhadap wrangler dev lokal.
// Pakai: HUB_URL=http://localhost:8787 CHROME=/path/chrome node tests/ui_test.mjs
// Screenshot disimpan di tests/out/. Secret dibaca dari .dev.vars (tidak dicetak).
import { chromium } from 'playwright-core';
import { readFileSync, mkdirSync } from 'node:fs';

const HUB = (process.env.HUB_URL || 'http://localhost:8787').replace(/\/+$/, '');
const VARS = Object.fromEntries(readFileSync(new URL('../.dev.vars', import.meta.url), 'utf8').split('\n').filter(l => l.includes('=')).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()]));
const OUT = new URL('./out/', import.meta.url).pathname; mkdirSync(OUT, { recursive: true });
const results = {};
const check = (f, name, ok, detail = '') => { (results[f] ||= []).push([name, !!ok]); console.log((ok ? '  PASS ' : '  FAIL ') + f + ' :: ' + name + (ok ? '' : '  -> ' + String(detail).slice(0, 300))); return ok; };
const until = async (fn, ms = 8000, step = 100) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { const v = await fn(); if (v) return Date.now() - t0; } catch (e) {} await new Promise(r => setTimeout(r, step)); } return null; };

const browser = await chromium.launch({ executablePath: process.env.CHROME, headless: true });
const iphone = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true,
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1' };
const mk = async () => { const c = await browser.newContext({ ...iphone, permissions: ['clipboard-read', 'clipboard-write'] }); const p = await c.newPage(); p.on('dialog', d => d.accept()); p.on('pageerror', e => console.log('  [pageerror]', e.message)); return p; };
const A = await mk(), B = await mk(), W = await mk();
const vis = (p, sel) => p.locator(sel).isVisible();
const shot = (p, n) => p.screenshot({ path: OUT + n + '.png' });

// admin token dicetak lewat endpoint (sama seperti owner): POST /api/admin/afis-token + MUSE_SECRET
const ADMIN = (await (await fetch(HUB + '/api/admin/afis-token', { method: 'POST', headers: { 'X-Muse-Secret': VARS.MUSE_SECRET } })).json()).token;

let F = 'UI-0 Masuk admin';
await A.goto(HUB + '/');
check(F, 'halaman masuk tampil (bahasa Indonesia)', await vis(A, '#vLogin') && (await A.textContent('#vLogin')).includes('Masuk'));
await A.fill('#adminTok', ADMIN); await A.click('#adminLoginBtn');
check(F, 'login token admin -> daftar ruang', await until(() => vis(A, '#vRooms')) !== null);

F = 'UI-1 Buat ruang + link undangan';
await A.click('#newRoomToggle'); await A.fill('#nrName', 'Tim Konten UI'); await A.fill('#nrTopic', 'rencana posting minggu ini'); await A.click('#nrCreate');
check(F, 'ruang dibuat dari halaman', await until(() => vis(A, '#nrDone')) !== null);
const invite = (await A.textContent('#nrLink')).trim(); const RID = invite.split('/invite/')[1];
check(F, 'link undangan /invite/<id> tampil', /\/invite\/tim-konten-ui-[a-z0-9]+$/.test(invite), invite);
await A.click('#nrCopy'); check(F, 'tombol salin link undangan -> clipboard', (await A.evaluate(() => navigator.clipboard.readText())) === invite);
await A.goto(HUB + '/');
check(F, 'ruang muncul di daftar', await until(async () => (await A.textContent('#roomList')).includes('Tim Konten UI')) !== null);
await shot(A, '01-daftar-ruang');

F = 'UI-2 Gabung lewat undangan';
await B.goto(invite);
check(F, 'halaman undangan menampilkan nama+topik', await until(async () => (await B.textContent('#invName')) === 'Tim Konten UI') !== null && (await B.textContent('#invTopic')).includes('rencana posting'));
await B.fill('#invNameIn', 'sistem '); await B.click('#invJoinBtn');
check(F, 'nama dilindungi "sistem " ditolak di UI', await until(async () => (await B.textContent('#invMsg')).includes('dilindungi')) !== null);
await B.fill('#invNameIn', 'Rina'); await B.click('#invJoinBtn');
check(F, 'Rina gabung -> token ditampilkan', await until(() => vis(B, '#invTokBox')) !== null && /^[0-9a-f]{32}$/.test((await B.textContent('#invTokVal')).trim()));
await shot(B, '02-undangan-token');
await B.click('#invOpen'); check(F, 'Rina masuk ruang', await until(() => vis(B, '#vRoom')) !== null);
await W.goto(invite); await W.fill('#invAgName', 'when'); await W.fill('#invAgSecret', VARS.WHEN_SECRET); await W.click('#invAgBtn');
check(F, 'agen "when" + secret -> gabung sebagai When', await until(async () => (await W.textContent('#invTokName')) === 'When') !== null);

F = 'UI-3 Chat + kirim non-blocking';
await A.goto(HUB + '/r/' + RID);
check(F, 'Afis buka ruang', await until(() => vis(A, '#sendForm')) !== null);
await B.fill('#text', 'halo dari Rina'); const tB = Date.now(); await B.click('#sendBtn');
const optimistic = await until(async () => (await B.textContent('#log')).includes('halo dari Rina'), 2000, 20);
check(F, 'pesan langsung tampil (optimistis) < 300 ms: ' + optimistic + ' ms', optimistic !== null && optimistic < 300);
check(F, 'kolom input langsung kosong & aktif (non-blocking)', (await B.inputValue('#text')) === '' && await B.isEnabled('#text'));
const seenA = await until(async () => (await A.textContent('#log')).includes('halo dari Rina'), 9000);
check(F, 'pesan Rina muncul di layar Afis via polling (' + seenA + ' ms, ≤ 6000)', seenA !== null && seenA <= 6000);

F = 'UI-3b Kirim file (gambar + zip)';
const pngBuf = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const zipBuf = Buffer.concat([Buffer.from('PK\x05\x06', 'binary'), Buffer.alloc(18)]);
check(F, 'tombol lampirkan (📎) tampil di composer', await vis(B, '#attachBtn'));
await B.locator('#fileInput').setInputFiles({ name: 'contoh.png', mimeType: 'image/png', buffer: pngBuf });
check(F, 'preview nama file muncul sebelum kirim', await until(() => vis(B, '#filePrev')) !== null && (await B.textContent('#filePrevName')).includes('contoh.png'));
await B.fill('#text', 'cek gambar ini');
await B.click('#sendBtn');
check(F, 'preview hilang & gambar tampil inline (blob:) di layar Rina', await until(async () => !(await vis(B, '#filePrev')) && (await B.locator('#log img.att-img[src^="blob:"]').count()) >= 1, 8000) !== null);
check(F, 'gambar Rina tampil inline di layar Afis via polling', await until(async () => (await A.locator('#log img.att-img[src^="blob:"]').count()) >= 1, 9000) !== null);
await B.locator('#fileInput').setInputFiles({ name: 'berkas.zip', mimeType: 'application/zip', buffer: zipBuf });
check(F, 'preview zip muncul', await until(() => vis(B, '#filePrev')) !== null && (await B.textContent('#filePrevName')).includes('berkas.zip'));
await B.click('#sendBtn');
check(F, 'kartu download zip tampil di layar Afis (nama + ukuran)', await until(async () => (await A.locator('#log .att-card', { hasText: 'berkas.zip' }).count()) >= 1, 9000) !== null);
await shot(A, '03b-kirim-file');

F = 'UI-4 Mention -> bel + balasan cepat';
await W.goto(HUB + '/');  // When tidak sedang membuka ruang -> bel harus muncul
await until(() => vis(W, '#vRooms'));
await A.waitForTimeout(1200);
await A.click('#text'); await A.type('#text', 'tolong cek @Wh');
check(F, 'saran @mention muncul', await until(async () => (await vis(A, '#suggest')) && (await A.textContent('#suggest')).includes('@When'), 2000) !== null);
await A.click('#suggest [data-n="When"]'); await A.type('#text', 'ide posting besok');
check(F, 'saran mengisi "@When "', (await A.inputValue('#text')).includes('@When ide posting besok'));
await A.click('#sendBtn'); const tM = Date.now();
const bell = await until(() => vis(W, '#bellN'), 9000);
check(F, 'bel 🔔 di layar When muncul ' + bell + ' ms setelah mention (≤ 6000)', bell !== null && bell <= 6000);
await shot(W, '03-bel-mention');
await W.click('#bellBtn'); check(F, 'daftar bel berisi pesan mention', (await W.textContent('#bellList')).includes('ide posting besok'));
await W.click('#bellList [data-room="' + RID + '"]');
check(F, 'ketuk bel -> buka ruang', await until(() => vis(W, '#sendForm')) !== null);
await W.fill('#text', '@Afis sudah saya cek, 3 ide siap'); await W.click('#sendBtn');
const rep = await until(async () => (await A.textContent('#log')).includes('3 ide siap'), 9000);
check(F, 'balasan When muncul di layar Afis dalam ' + rep + ' ms (≤ 6000)', rep !== null && rep <= 6000);
await shot(A, '04-balasan-cepat');

F = 'UI-5 Sematkan';
await A.locator('#log .msg', { hasText: 'halo dari Rina' }).first().click();
check(F, 'menu pesan muncul', await until(() => vis(A, '#msgMenu'), 2000) !== null);
await A.click('#mmPin');
check(F, 'bar sematan tampil', await until(async () => (await vis(A, '#pinBar')) && (await A.textContent('#pinText')).includes('halo dari Rina')) !== null);
await A.click('#pinBar'); check(F, 'lembar sematan berisi pesan', await until(async () => (await A.textContent('#pinList')).includes('halo dari Rina'), 3000) !== null);
await A.click('#pinList [data-unpin]');
check(F, 'lepas sematan', await until(async () => !(await vis(A, '#pinBar'))) !== null);
await A.keyboard.press('Escape'); await A.evaluate(() => document.querySelectorAll('.sheet').forEach(s => s.hidden = true));

F = 'UI-6 Tugas';
await A.click('#dotsBtn'); await A.click('#roomMenu [data-act="tasks"]');
await until(async () => (await A.locator('#taskTo option').count()) > 2);
await A.selectOption('#taskTo', 'Rina'); await A.fill('#taskText', 'buat 3 caption'); await A.click('#taskAdd');
check(F, 'Afis tambah tugas untuk Rina', await until(async () => (await A.textContent('#taskList')).includes('buat 3 caption')) !== null);
await A.evaluate(() => document.querySelectorAll('.sheet').forEach(s => s.hidden = true));
await B.click('#dotsBtn'); await B.click('#roomMenu [data-act="tasks"]');
check(F, 'Rina melihat tugasnya', await until(async () => (await B.textContent('#taskList')).includes('buat 3 caption'), 8000) !== null);
await B.selectOption('#taskList [data-tstat]', 'dikerjakan');
check(F, 'Rina ubah status -> dikerjakan', await until(async () => (await B.textContent('#taskList')).includes('dikerjakan')) !== null);
await B.click('#taskList [data-tdone]');
check(F, 'Rina tandai selesai', await until(async () => (await B.textContent('#taskList')).includes('selesai')) !== null);
await shot(B, '05-tugas');
await B.evaluate(() => document.querySelectorAll('.sheet').forEach(s => s.hidden = true));

F = 'UI-7 Kick / unkick / undangan dari info ruang';
await A.click('#headInfo');
check(F, 'info ruang: link undangan', await until(async () => (await A.inputValue('#inviteLink')) === invite, 3000) !== null);
await A.click('#inviteCopy'); check(F, 'tombol salin undangan (info ruang)', (await A.evaluate(() => navigator.clipboard.readText())) === invite);
check(F, 'tombol Kick ada untuk Rina, tidak untuk When (dilindungi)', await A.locator('#memList [data-kick="Rina"]').count() === 1 && await A.locator('#memList [data-kick="When"]').count() === 0);
await shot(A, '06-info-anggota');
await A.click('#memList [data-kick="Rina"]');
check(F, 'Rina pindah ke daftar kick', await until(async () => (await A.textContent('#kickList')).includes('Rina')) !== null);
const kb = await until(() => vis(B, '#kickedBar'), 9000);
check(F, 'layar Rina: "dikeluarkan", form kirim hilang (' + kb + ' ms)', kb !== null && !(await vis(B, '#sendForm')));
await shot(B, '07-dikick');
await B.goto(invite); await until(() => vis(B, '#invAsMe')); await B.click('#invJoinMe');
check(F, 'Rina coba gabung lagi saat di-kick -> ditolak', await until(async () => (await B.textContent('#invMsg')).includes('kick')) !== null);
await A.click('#kickList [data-unkick="Rina"]');
check(F, 'Afis unkick Rina', await until(async () => !(await A.textContent('#kickList')).includes('Rina')) !== null);
await B.click('#invJoinMe');
check(F, 'setelah unkick Rina bisa gabung lagi', await until(() => vis(B, '#sendForm')) !== null);
await A.evaluate(() => document.querySelectorAll('.sheet').forEach(s => s.hidden = true));

F = 'UI-8 Keluar ruang';
await B.click('#dotsBtn'); if (await until(() => vis(B, '#menuLeave'), 2000) === null) await B.click('#dotsBtn'); await B.click('#menuLeave');
check(F, 'Rina keluar -> kembali ke daftar, ruang hilang', await until(async () => (await vis(B, '#vRooms')) && !(await B.textContent('#roomList')).includes('Tim Konten UI')) !== null);

F = 'UI-9 Dasbor Muse';
await A.goto(HUB + '/?tab=muse');
await until(async () => (await A.locator('#accList [data-acc]').count()) >= 5);
const accNames = await A.locator('#accList [data-acc]').evaluateAll(els => els.map(e => e.dataset.acc));
check(F, 'tab Muse: 5 akun (Afis, Jirayut, When, Prabowo, Depin)', ['Afis', 'Jirayut', 'When', 'Prabowo', 'Depin'].every(n => accNames.includes(n)), accNames);
const card = A.locator('[data-acc="Prabowo"]');
await card.locator('[data-aedit]').click();
await card.locator('[data-f="plan"]').fill('Plus'); await card.locator('[data-f="weekly_pct"]').fill('75');
await card.locator('[data-f="reset_at"]').fill('2026-12-14T09:30'); await card.locator('[data-f="extra_tokens"]').fill('2500');
await card.locator('[data-asave]').click();
check(F, 'simpan manual -> kartu menampilkan 75%, 2.500, Plus, "manual"', await until(async () => { const t = await A.textContent('[data-acc="Prabowo"]'); return t.includes('75%') && t.includes('2.500') && t.includes('Plus') && t.includes('manual'); }) !== null);
await A.reload();
check(F, 'tersimpan di KV (setelah reload)', await until(async () => (await A.textContent('[data-acc="Prabowo"]')).includes('2.500')) !== null);
await shot(A, '08-dasbor-muse');
await B.goto(HUB + '/?tab=muse');
check(F, 'anggota biasa bisa lihat tapi tanpa tombol Ubah', await until(async () => (await B.locator('#accList [data-acc]').count()) >= 5) !== null && await B.locator('[data-aedit]').count() === 0);

F = 'UI-10 PWA iPhone';
const head = await A.evaluate(() => ({
  m: [...document.querySelectorAll('meta')].map(x => [x.name, x.content]), l: [...document.querySelectorAll('link')].map(x => [x.rel, x.href, x.sizes && x.sizes.value]) }));
const meta = Object.fromEntries(head.m);
check(F, 'apple-mobile-web-app-capable=yes', meta['apple-mobile-web-app-capable'] === 'yes');
check(F, 'apple-mobile-web-app-status-bar-style', !!meta['apple-mobile-web-app-status-bar-style']);
check(F, 'apple-mobile-web-app-title=Muse Hub', meta['apple-mobile-web-app-title'] === 'Muse Hub');
check(F, 'theme-color', !!meta['theme-color']);
check(F, 'apple-touch-icon 180', head.l.some(([r, h, s]) => r === 'apple-touch-icon' && s === '180x180'));
const mf = head.l.find(([r]) => r === 'manifest');
const man = await (await fetch(mf[1])).json();
check(F, 'manifest terhubung & valid', man.display === 'standalone' && man.icons.length >= 3);
const sw = await until(() => A.evaluate(async () => !!(await navigator.serviceWorker.getRegistration())), 5000);
check(F, 'service worker terdaftar', sw !== null);

await browser.close();
console.log('\n==== RINGKASAN UI ====');
let all = true;
for (const [f, rs] of Object.entries(results)) { const n = rs.filter(r => r[1]).length; all &&= n === rs.length; console.log(f.padEnd(48), n === rs.length ? 'PASS' : 'FAIL', `(${n}/${rs.length})`); }
process.exit(all ? 0 : 1);
