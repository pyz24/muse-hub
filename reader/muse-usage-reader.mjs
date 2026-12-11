#!/usr/bin/env node
// Muse Hub — AUTO-READER sisa token (modul terpisah, jalan LOKAL, bukan di Worker).
//
// Jalur utama: Next.js Server Action `fetchSubscriptionAction` dari sesi browser muse.ai
// yang sudah login (cookie sesi ikut via `credentials: 'include'`), lalu fallback ke
// pembacaan DOM teks halaman ("% used" / "Weekly limit") bila Server Action gagal.
//
// Mode:
//   1) --manual   kirim angka langsung (tanpa browser):
//        node reader/muse-usage-reader.mjs --account Jirayut --manual --plan Pro --weekly 42 --reset 2026-12-10T07:00:00+07:00 --extra 1500
//   2) --from-file <file.rsc|.html|.txt>  urai respons RSC Server Action atau teks halaman Usage lalu kirim.
//   3) --browser  buka https://muse.ai/ pakai Playwright + profil Chrome yang sudah login:
//        npm i playwright-core   (sekali)
//        CHROME_PROFILE_DIR=<folder profil> SUPABASE_URL=... SUPABASE_ANON_KEY=... MUSE_READER_TOKEN=... \
//        node reader/muse-usage-reader.mjs --account Jirayut --browser --supabase
//      Skrip TIDAK pernah mengetik password dan tidak membaca/menyimpan/mencetak cookie.
import { readFile } from 'node:fs/promises';

export const MUSE_ORIGIN = 'https://muse.ai';
export const FALLBACK_SUBSCRIPTION_ACTION_ID = '406cd44441421b58cea8309747129141947de9f499';
export const ACTION_ID_RE = /["']([0-9a-f]{40,42})["'][^;\n]{0,120}"fetchSubscriptionAction"/;
export const ACTION_ID_REV_RE = /"fetchSubscriptionAction"[^;\n]{0,120}["']([0-9a-f]{40,42})["']/;

export const PATTERNS = {
  plan: [/\bplan\s*[:\-]?\s*([A-Za-z][\w+ ]{1,30}?)(?:\s+plan)?(?=\s*(?:\n|$|·|\||,))/i, /\b(Free|Plus|Pro|Max|Team|Business|Enterprise)\s+plan\b/i],
  weekly_pct: [/weekly(?:(?!additional|extra|bonus|topup)[^%]){0,60}?(\d{1,3}(?:[.,]\d+)?)\s*%/i, /(\d{1,3}(?:[.,]\d+)?)\s*%\s*(?:used|terpakai)[^\n]{0,30}week/i, /(\d{1,3}(?:[.,]\d+)?)\s*%\s*(?:of\s+)?(?:weekly|mingguan)/i],
  reset_at: [/resets?\s*(?:on|at|pada)?\s*[:\-]?\s*([0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}(?::[0-9]{2})?(?:Z|[+-][0-9]{2}:?[0-9]{2})?)/i,
             /resets?\s*(?:on|at|pada)?\s*[:\-]?\s*((?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,?\s+[A-Z][a-z]{2,8}\s+\d{1,2},?\s+(?:\d{4}\s+)?(?:at\s+)?\d{1,2}:\d{2}\s*(?:AM|PM)?)/i],
  extra_tokens: [/(?:extra|bonus|additional)\s+tokens?[^\n\d]{0,30}([\d.,]+)\b(?!\s*%)/i, /\b([\d.,]+)\b(?!\s*%)\s+(?:extra|bonus|additional)\s+tokens?/i],
};
const first = (text, list) => { for (const re of list) { const m = text.match(re); if (m) return m[1].trim(); } return null; };

export function extractActionIdFromScript(jsText) {
  if (!jsText || !jsText.includes('fetchSubscriptionAction')) return null;
  const m = jsText.match(ACTION_ID_RE) || jsText.match(ACTION_ID_REV_RE);
  return m ? m[1] : null;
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

function parseUtcDateString(s) {
  const cleaned = String(s || '').trim();
  if (!cleaned) return null;
  const hasTz = /(?:Z|[+-]\d{2}:?\d{2}|\b(?:UTC|GMT)\b)$/i.test(cleaned);
  const d = new Date(hasTz ? cleaned : cleaned + ' UTC');
  return isNaN(d.getTime()) ? null : d.toISOString();
}

export function parseMuseRscSubscription(rscText) {
  const text = String(rscText || '');
  let sub = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes('subscription')) continue;
    const idx = line.indexOf('{');
    if (idx < 0) continue;
    try {
      const hit = findSubscriptionObj(JSON.parse(line.slice(idx)));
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
  if (sub.topupTotal != null || sub.topupBalance != null || sub.topupRowLabel != null) out.additional_permanent = true;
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

export function parseUsageText(text) {
  const raw = String(text || '');
  if (raw.includes('"subscription"')) {
    const rsc = parseMuseRscSubscription(raw);
    if (Object.keys(rsc).length) return rsc;
  }
  const t = raw.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, '\n').replace(/&nbsp;/g, ' ').replace(/[ \t]+/g, ' ');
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
    // 1. Jalur utama: ekstrak Action ID `fetchSubscriptionAction` dari bundle /_next/static/* lalu POST Server Action
    const actionRes = await page.evaluate(async (fallbackId) => {
      const re1 = /["']([0-9a-f]{40,42})["'][^;\n]{0,120}"fetchSubscriptionAction"/;
      const re2 = /"fetchSubscriptionAction"[^;\n]{0,120}["']([0-9a-f]{40,42})["']/;
      const srcs = new Set();
      document.querySelectorAll('script[src*="/_next/static/"]').forEach(s => { if (s.src) srcs.add(s.src); });
      if (performance && performance.getEntriesByType) {
        performance.getEntriesByType('resource').forEach(r => { if (r.name && r.name.includes('/_next/static/') && r.name.endsWith('.js')) srcs.add(r.name); });
      }
      let actionId = null, source = 'fallback';
      for (const src of srcs) {
        try {
          const r = await fetch(src, { credentials: 'include' });
          if (!r.ok) continue;
          const js = await r.text();
          if (!js.includes('fetchSubscriptionAction')) continue;
          const m = js.match(re1) || js.match(re2);
          if (m) { actionId = m[1]; source = src; break; }
        } catch (e) {}
      }
      if (!actionId) actionId = fallbackId;
      try {
        const res = await fetch('/', {
          method: 'POST',
          credentials: 'include',
          headers: {
            Accept: 'text/x-component',
            'Content-Type': 'text/plain;charset=UTF-8',
            'Next-Action': actionId,
          },
          body: JSON.stringify([{ includeAgreement: false }]),
        });
        const text = await res.text();
        return { ok: res.ok, status: res.status, source, text };
      } catch (e) {
        return { ok: false, status: 0, source, error: String(e) };
      }
    }, FALLBACK_SUBSCRIPTION_ACTION_ID);

    if (actionRes && actionRes.ok && actionRes.text) {
      const parsed = parseMuseRscSubscription(actionRes.text);
      if (Object.keys(parsed).length) return { usage: parsed, via: 'server_action (' + actionRes.source + ')' };
    }
    if (actionRes && (actionRes.status === 401 || actionRes.status === 403)) {
      throw new Error('Perlu Auth Muse (HTTP ' + actionRes.status + ') — login dulu di profil Chrome ini dengan --headed');
    }
    // 2. Fallback: baca DOM teks halaman ("% used" / "Weekly limit")
    const bodyText = await page.innerText('body');
    return { usage: parseUsageText(bodyText), via: 'dom_fallback' };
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
    const url = process.env.MUSE_USAGE_URL || (MUSE_ORIGIN + '/');
    const res = await readWithBrowser(url, a.includes('--headed'));
    usage = res.usage;
    console.log('sumber:', res.via);
  } else throw new Error('pilih mode: --manual | --from-file <file> | --browser');
  if (!Object.keys(usage).length) throw new Error('tidak ada angka yang terbaca — pastikan sesi Muse sudah login');
  if (!a.includes('--no-ip')) {
    const net = await readEgressIp();
    Object.assign(usage, net);
  }
  console.log('terbaca:', JSON.stringify(usage));
  if (a.includes('--dry-run')) return;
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
