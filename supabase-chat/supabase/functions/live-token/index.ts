// Supabase Edge Function: live-token
// Server-side live token balance sync via Muse Next.js Server Action `fetchSubscriptionAction`
// Secrets (ONLY in Supabase Edge Function secrets — NEVER in repo):
//   MUSE_COOKIE_AFIS, MUSE_COOKIE_JIRAYUT, MUSE_COOKIE_WHEN, MUSE_COOKIE_PRABOWO
//   MUSE_ACTION_ID (optional override; otherwise extracted from /_next/static/*.js bundles with fallback)
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (auto-injected by Supabase)

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';

const MUSE_ORIGIN = 'https://muse.ai';
const FALLBACK_ACTION_ID = '406cd44441421b58cea8309747129141947de9f499';
const MAX_ACTION_SCAN_BUNDLES = 12;
const ACTION_ID_RE = /["']([0-9a-f]{40,42})["'][^;\n]{0,120}"fetchSubscriptionAction"/;
const ACTION_ID_REV_RE = /"fetchSubscriptionAction"[^;\n]{0,120}["']([0-9a-f]{40,42})["']/;

function parseUtcDateString(s: string): string | null {
  const cleaned = String(s || '').trim();
  if (!cleaned) return null;
  const hasTz = /(?:Z|[+-]\d{2}:?\d{2}|\b(?:UTC|GMT)\b)$/i.test(cleaned);
  const d = new Date(hasTz ? cleaned : cleaned + ' UTC');
  return isNaN(d.getTime()) ? null : d.toISOString();
}

async function discoverActionId(authHdrs: Record<string, string> | null): Promise<{ actionId: string; source: string }> {
  const envId = (Deno.env.get('MUSE_ACTION_ID') || '').trim();
  if (envId) return { actionId: envId, source: 'env' };
  if (!authHdrs) return { actionId: FALLBACK_ACTION_ID, source: 'fallback' };
  try {
    const hr = await fetch(MUSE_ORIGIN + '/', { headers: { ...authHdrs, 'User-Agent': 'Mozilla/5.0' } });
    if (!hr.ok) return { actionId: FALLBACK_ACTION_ID, source: 'fallback' };
    const html = await hr.text();
    const allScripts = [...new Set([...html.matchAll(/["'](\/_next\/static\/[^"']+\.js)["']/g)].map((m) => m[1]))];
    const score = (s: string) => /\/chunks\/app\//.test(s) ? 0 : /(?:webpack|polyfills|framework|main-app)/.test(s) ? 2 : 1;
    const candidates = allScripts.sort((a, b) => score(a) - score(b)).slice(0, MAX_ACTION_SCAN_BUNDLES);
    for (const s of candidates) {
      try {
        const sr = await fetch(MUSE_ORIGIN + s, { headers: { 'User-Agent': 'Mozilla/5.0' } });
        if (!sr.ok) continue;
        const js = await sr.text();
        if (!js.includes('fetchSubscriptionAction')) continue;
        const m = js.match(ACTION_ID_RE) || js.match(ACTION_ID_REV_RE);
        if (m) return { actionId: m[1], source: 'bundle:' + s };
      } catch { /* ignore chunk fetch error */ }
    }
  } catch { /* fallback */ }
  return { actionId: FALLBACK_ACTION_ID, source: 'fallback' };
}

function findSubscription(val: unknown, depth = 0): Record<string, unknown> | null {
  if (!val || typeof val !== 'object' || depth > 5) return null;
  const obj = val as Record<string, unknown>;
  if (obj.subscription && typeof obj.subscription === 'object') return obj.subscription as Record<string, unknown>;
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object') {
      const hit = findSubscription(v, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

function parseRscSubscription(rscText: string): Record<string, unknown> {
  let sub: Record<string, unknown> | null = null;
  for (const line of String(rscText || '').split(/\r?\n/)) {
    if (!line.includes('subscription')) continue;
    const idx = line.indexOf('{');
    if (idx < 0) continue;
    try {
      const hit = findSubscription(JSON.parse(line.slice(idx)));
      if (hit) { sub = hit; break; }
    } catch { /* continue */ }
  }
  if (!sub) return {};
  const out: Record<string, unknown> = {};
  const usage = (sub.usage && typeof sub.usage === 'object' ? sub.usage : {}) as Record<string, unknown>;
  const normPct = (n: number | string) => Math.max(0, Math.min(100, Math.floor(Number(n) * 10) / 10));
  if (usage.percentUsed != null && Number.isFinite(Number(usage.percentUsed))) {
    out.weekly_pct = normPct(Number(usage.percentUsed));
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
  if (!out.reset_at && typeof out.reset_label === 'string') {
    const iso = parseUtcDateString(out.reset_label);
    if (iso) out.reset_at = iso;
  }
  const tier = sub.tier as Record<string, unknown> | string | undefined;
  const plan = sub.usageRowLabel || (tier && typeof tier === 'object' ? tier.name : tier);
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

Deno.serve(async (req) => {
  const origin = req.headers.get('Origin') || '*';
  const cors = {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Muse-Token',
    'Cache-Control': 'no-store',
  };
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (req.method !== 'POST') return Response.json({ error: 'Method not allowed' }, { status: 405, headers: cors });

  const sbUrl = Deno.env.get('SUPABASE_URL') || '';
  const svcKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  if (!sbUrl || !svcKey) return Response.json({ error: 'Missing Supabase env' }, { status: 500, headers: cors });

  const body = await req.json().catch(() => ({}));
  const token = req.headers.get('X-Muse-Token') || body.token || '';
  if (!token) return Response.json({ error: 'Missing X-Muse-Token' }, { status: 401, headers: cors });

  const sb = createClient(sbUrl, svcKey, { auth: { persistSession: false } });
  const { data: me, error: meErr } = await sb.rpc('hub_me', { p_token: token });
  if (meErr || !me || !me.admin) return Response.json({ error: 'Hanya admin (Afis)' }, { status: 403, headers: cors });

  const account = String(body.account || '').trim();
  const targets = account ? [account] : ['Afis', 'Jirayut', 'When', 'Prabowo', 'Depin'];

  const results = [];
  let cachedDisc: { actionId: string; source: string } | null = null;
  for (const name of targets) {
    const envSlug = name.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
    const cookie = Deno.env.get('MUSE_COOKIE_' + envSlug) || '';
    const bearer = Deno.env.get('MUSE_TOKEN_' + envSlug) || '';
    const authHdrs: Record<string, string> | null = cookie
      ? { Cookie: cookie }
      : (bearer ? { Authorization: 'Bearer ' + bearer } : null);

    try {
      const disc = cachedDisc || await discoverActionId(authHdrs);
      if (disc.source !== 'fallback') cachedDisc = disc;
      const headers: Record<string, string> = {
        Accept: 'text/x-component',
        'Content-Type': 'text/plain;charset=UTF-8',
        'Next-Action': disc.actionId,
        'User-Agent': 'Mozilla/5.0',
        ...(authHdrs || {}),
      };

      const r = await fetch(MUSE_ORIGIN + '/', {
        method: 'POST',
        headers,
        body: JSON.stringify([{ includeAgreement: false }]),
        redirect: 'manual',
      });
      const raw = await r.text();
      if (!authHdrs || r.status === 401 || r.status === 403) {
        const msg = `Perlu Auth Muse (HTTP ${r.status}) — set secret MUSE_COOKIE_${envSlug} (atau MUSE_TOKEN_${envSlug}) di Supabase Edge Function`;
        await sb.rpc('accounts_svc_update_usage', { p_name: name, p_sync_status: 'auth_required', p_sync_http: r.status, p_sync_error: msg });
        results.push({ name, ok: false, reachable: true, http_status: r.status, sync_status: 'auth_required', action_source: disc.source });
        continue;
      }
      if (!r.ok) {
        await sb.rpc('accounts_svc_update_usage', { p_name: name, p_sync_status: 'error', p_sync_http: r.status, p_sync_error: `HTTP ${r.status}` });
        results.push({ name, ok: false, reachable: true, http_status: r.status, sync_status: 'error', action_source: disc.source });
        continue;
      }
      const parsed = parseRscSubscription(raw);
      if (!Object.keys(parsed).length) {
        await sb.rpc('accounts_svc_update_usage', { p_name: name, p_sync_status: 'error', p_sync_http: r.status, p_sync_error: 'Objek subscription tidak ditemukan di respons RSC' });
        results.push({ name, ok: false, reachable: true, http_status: r.status, sync_status: 'error', action_source: disc.source });
        continue;
      }
      await sb.rpc('accounts_svc_update_usage', {
        p_name: name,
        p_plan: (parsed.plan as string) ?? null,
        p_weekly_pct: (parsed.weekly_pct as number) ?? null,
        p_reset_at: (parsed.reset_at as string) ?? null,
        p_extra_tokens: (parsed.extra_tokens as number) ?? null,
        p_source: 'live',
        p_sync_status: 'ok',
        p_sync_http: r.status,
        p_sync_error: null,
      });
      results.push({ name, ok: true, reachable: true, http_status: r.status, sync_status: 'ok', action_source: disc.source, parsed });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await sb.rpc('accounts_svc_update_usage', { p_name: name, p_sync_status: 'error', p_sync_http: 0, p_sync_error: msg });
      results.push({ name, ok: false, reachable: false, http_status: 0, sync_status: 'error', error: msg });
    }
  }
  return Response.json({ ok: true, results }, { headers: cors });
});
