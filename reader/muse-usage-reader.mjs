#!/usr/bin/env node
// Muse Hub — AUTO-READER sisa token (modul terpisah, jalan LOKAL, bukan di Worker).
//
// Kenapa terpisah: membaca angka pemakaian butuh sesi akun Muse yang SUDAH LOGIN.
// Worker tidak punya (dan tidak boleh menyimpan) password/cookie akun. Jadi
// pembacaan dilakukan di komputer pemilik akun, dengan profil browser yang ia
// login-kan SENDIRI, lalu angkanya di-POST ke Worker memakai token reader per akun
// (dicetak Afis di tab Muse → Ubah → "Buat token auto-reader").
//
// Mode:
//   1) --manual   kirim angka langsung (tanpa browser):
//        node reader/muse-usage-reader.mjs --account Jirayut --manual --plan Pro --weekly 42 --reset 2026-12-10T07:00:00+07:00 --extra 1500
//   2) --from-file <halaman.html|.txt>  urai halaman Usage yang disimpan (Save Page As) lalu kirim.
//   3) --browser  buka halaman Usage pakai Playwright + profil Chrome yang sudah login:
//        npm i playwright-core   (sekali)
//        MUSE_USAGE_URL=<url halaman Usage akun>  CHROME_PROFILE_DIR=<folder profil>  \
//        node reader/muse-usage-reader.mjs --account Jirayut --browser
//      Login dilakukan manual oleh pemilik akun di profil itu (jalankan sekali dengan --headed).
//      Skrip TIDAK pernah mengetik password dan tidak membaca/menyimpan cookie.
//
// Env wajib: HUB_URL, MUSE_READER_TOKEN (token reader akun tsb).
// Tambah --dry-run untuk hanya mencetak hasil urai tanpa mengirim.
//
// CATATAN JUJUR: tata letak halaman Usage Muse tidak diketahui/diuji dari sini
// (tidak ada akses ke akun). Fungsi parseUsageText() memakai pola teks umum
// ("Plan", "% used"/"weekly", "reset", "extra/bonus tokens"); kalau halaman aslinya
// berbeda, sesuaikan regex di PATTERNS di bawah — itu satu-satunya bagian yang perlu diubah.
import { readFile } from 'node:fs/promises';

export const PATTERNS = {
  plan: [/\bplan\s*[:\-]?\s*([A-Za-z][\w+ ]{1,30}?)(?:\s+plan)?(?=\s*(?:\n|$|·|\||,))/i, /\b(Free|Plus|Pro|Max|Team|Business|Enterprise)\s+plan\b/i],
  weekly_pct: [/weekly[^%]{0,60}?(\d{1,3}(?:[.,]\d+)?)\s*%/i, /(\d{1,3}(?:[.,]\d+)?)\s*%\s*(?:used|terpakai)[^\n]{0,30}week/i, /(\d{1,3}(?:[.,]\d+)?)\s*%\s*(?:of\s+)?(?:weekly|mingguan)/i],
  reset_at: [/resets?\s*(?:on|at|pada)?\s*[:\-]?\s*([0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}(?::[0-9]{2})?(?:Z|[+-][0-9]{2}:?[0-9]{2})?)/i,
             /resets?\s*(?:on|at|pada)?\s*[:\-]?\s*((?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,?\s+[A-Z][a-z]{2,8}\s+\d{1,2},?\s+(?:\d{4}\s+)?(?:at\s+)?\d{1,2}:\d{2}\s*(?:AM|PM)?)/i],
  extra_tokens: [/(?:extra|bonus|additional)\s+tokens?[^\n\d]{0,30}([\d.,]+)/i, /([\d.,]+)\s+(?:extra|bonus|additional)\s+tokens?/i],
};
const first = (text, list) => { for (const re of list) { const m = text.match(re); if (m) return m[1].trim(); } return null; };
export function parseUsageText(text) {
  const t = String(text).replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, '\n').replace(/&nbsp;/g, ' ').replace(/[ \t]+/g, ' ');
  const out = {};
  const plan = first(t, PATTERNS.plan); if (plan) out.plan = plan;
  const pct = first(t, PATTERNS.weekly_pct); if (pct != null) out.weekly_pct = Number(pct.replace(',', '.'));
  const reset = first(t, PATTERNS.reset_at);
  if (reset) { const d = new Date(reset.replace(/\s+at\s+/i, ' ')); if (!isNaN(d)) out.reset_at = d.toISOString(); }
  const extra = first(t, PATTERNS.extra_tokens); if (extra != null) out.extra_tokens = Number(extra.replace(/[.,](?=\d{3}\b)/g, '').replace(',', '.'));
  return out;
}

async function readWithBrowser(url, headed) {
  let pw;
  try { pw = await import('playwright-core'); } catch (e) { throw new Error('playwright-core belum terpasang: npm i playwright-core'); }
  const dir = process.env.CHROME_PROFILE_DIR;
  if (!dir) throw new Error('Set CHROME_PROFILE_DIR ke folder profil Chrome yang sudah login ke Muse');
  const ctx = await pw.chromium.launchPersistentContext(dir, { headless: !headed, channel: process.env.CHROME_CHANNEL || 'chrome' });
  try {
    const page = await ctx.newPage();
    await page.goto(url, { waitUntil: 'networkidle', timeout: 60000 });
    if (headed) { console.log('Login dulu di jendela ini kalau belum, lalu tekan Enter di terminal…'); await new Promise(r => process.stdin.once('data', r)); await page.reload({ waitUntil: 'networkidle' }); }
    return await page.innerText('body');
  } finally { await ctx.close(); }
}

async function readEgressIp() {
  try {
    const r = await fetch('https://ipinfo.io/json', { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(5000) });
    if (!r.ok) return {};
    const j = await r.json();
    const org = String(j.org || '');
    const mAsn = org.match(/^AS(\d+)/i);
    return {
      ip: j.ip || undefined,
      country: j.country || undefined,
      asn: mAsn ? Number(mAsn[1]) : undefined,
      org: org || undefined,
    };
  } catch (e) { return {}; }
}

async function main() {
  const a = process.argv.slice(2);
  const opt = k => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
  const account = opt('--account');
  if (!account) throw new Error('--account <Nama> wajib');
  let usage;
  if (a.includes('--manual')) {
    usage = {};
    if (opt('--plan') !== undefined) usage.plan = opt('--plan');
    if (opt('--weekly') !== undefined) usage.weekly_pct = Number(opt('--weekly'));
    if (opt('--reset') !== undefined) usage.reset_at = opt('--reset');
    if (opt('--extra') !== undefined) usage.extra_tokens = Number(opt('--extra'));
  } else if (opt('--from-file')) {
    usage = parseUsageText(await readFile(opt('--from-file'), 'utf8'));
  } else if (a.includes('--browser')) {
    const url = process.env.MUSE_USAGE_URL;
    if (!url) throw new Error('Set MUSE_USAGE_URL ke alamat halaman Usage akun');
    usage = parseUsageText(await readWithBrowser(url, a.includes('--headed')));
  } else throw new Error('pilih mode: --manual | --from-file <file> | --browser');
  if (!Object.keys(usage).length) throw new Error('tidak ada angka yang terbaca — sesuaikan PATTERNS');
  if (!a.includes('--no-ip')) {
    const net = await readEgressIp();
    Object.assign(usage, net);
  }
  console.log('terbaca:', JSON.stringify(usage));
  if (a.includes('--dry-run')) return;
  // Mode Supabase langsung (TANPA Cloudflare Worker):
  //   SUPABASE_URL=https://xxx.supabase.co SUPABASE_ANON_KEY=sb_publishable_... MUSE_READER_TOKEN=... \
  //   node reader/muse-usage-reader.mjs --account Jirayut --browser --supabase
  if (a.includes('--supabase') || (process.env.SUPABASE_URL && !process.env.HUB_URL)) {
    const sbUrl = (opt('--supabase-url') || process.env.SUPABASE_URL || '').replace(/\/+$/, '');
    const sbKey = opt('--supabase-key') || process.env.SUPABASE_ANON_KEY || '';
    const tok = opt('--reader-token') || process.env.MUSE_READER_TOKEN || '';
    if (!sbUrl || !sbKey || !tok) throw new Error('Set SUPABASE_URL, SUPABASE_ANON_KEY, dan MUSE_READER_TOKEN');
    const r = await fetch(sbUrl + '/rest/v1/rpc/hub_account_push_usage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: sbKey, ...(sbKey.startsWith('eyJ') ? { Authorization: 'Bearer ' + sbKey } : {}) },
      body: JSON.stringify({
        p_name: account, p_reader_token: tok,
        p_plan: usage.plan ?? null, p_weekly_pct: usage.weekly_pct ?? null,
        p_reset_at: usage.reset_at ?? null, p_extra_tokens: usage.extra_tokens ?? null,
        p_ip: usage.ip ?? null, p_country: usage.country ?? null,
        p_asn: usage.asn ?? null, p_org: usage.org ?? null,
      }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error('Supabase menolak: ' + r.status + ' ' + (j.message || j.error || ''));
    console.log('terkirim langsung ke Supabase (tanpa Worker):', JSON.stringify(j));
    return;
  }
  const hub = (process.env.HUB_URL || '').replace(/\/+$/, ''), tok = process.env.MUSE_READER_TOKEN || '';
  if (!hub || !tok) throw new Error('Set HUB_URL (atau SUPABASE_URL + --supabase) dan MUSE_READER_TOKEN');
  const r = await fetch(hub + '/api/accounts/' + encodeURIComponent(account) + '/usage', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Reader-Token': tok }, body: JSON.stringify(usage) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Worker menolak: ' + r.status + ' ' + (j.error || ''));
  console.log('terkirim ke Muse Hub:', JSON.stringify(j.account));
}
if (import.meta.url === 'file://' + process.argv[1]) main().catch(e => { console.error('Gagal:', e.message); process.exit(1); });
