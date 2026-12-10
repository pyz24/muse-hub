// Supabase Edge Function: live-token
// Server-side live token balance sync from https://muse.ai/api/usage
// Secrets (ONLY in Supabase Edge Function secrets — NEVER in repo):
//   MUSE_COOKIE_AFIS, MUSE_COOKIE_JIRAYUT, MUSE_COOKIE_WHEN, MUSE_COOKIE_PRABOWO (or MUSE_TOKEN_<NAME>)
//   MUSE_USAGE_URL (optional, default https://muse.ai/api/usage)
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (auto-injected by Supabase)

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';

const DEFAULT_URL = 'https://muse.ai/api/usage';

function parseUsage(raw: string, contentType: string) {
  const out: Record<string, unknown> = {};
  if (/json/i.test(contentType) || /^\s*\{/.test(raw)) {
    try {
      const j = JSON.parse(raw);
      const src = (j && typeof j === 'object' ? (j.usage || j.data || j) : {}) as Record<string, unknown>;
      if (src.plan || src.tier) out.plan = String(src.plan || src.tier).slice(0, 40);
      const pct = src.weekly_pct ?? src.weekly_percent ?? src.usage_pct ?? src.used_percent;
      if (pct != null && Number.isFinite(Number(pct))) out.weekly_pct = Math.max(0, Math.min(100, Number(pct)));
      const reset = src.reset_at ?? src.resets_at;
      if (reset) { const d = new Date(String(reset)); if (!isNaN(d.getTime())) out.reset_at = d.toISOString(); }
      const extra = src.extra_tokens ?? src.remaining_tokens ?? src.tokens_remaining ?? src.credits;
      if (extra != null && Number.isFinite(Number(extra)) && Number(extra) >= 0) out.extra_tokens = Math.round(Number(extra));
      return out;
    } catch { /* fall through */ }
  }
  const mPct = raw.match(/weekly[^%]{0,60}?(\d{1,3}(?:[.,]\d+)?)\s*%/i);
  if (mPct) out.weekly_pct = Number(mPct[1].replace(',', '.'));
  const mExtra = raw.match(/(?:extra|remaining|bonus)\s+tokens?[^\n\d]{0,30}([\d.,]+)/i);
  if (mExtra) out.extra_tokens = Math.round(Number(mExtra[1].replace(/[.,](?=\d{3}\b)/g, '').replace(',', '.')));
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
  const targetUrl = Deno.env.get('MUSE_USAGE_URL') || DEFAULT_URL;
  const targets = account ? [account] : ['Afis', 'Jirayut', 'When', 'Prabowo', 'Depin'];

  const results = [];
  for (const name of targets) {
    const envSlug = name.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
    const cookie = Deno.env.get('MUSE_COOKIE_' + envSlug) || '';
    const bearer = Deno.env.get('MUSE_TOKEN_' + envSlug) || '';
    const headers: Record<string, string> = { Accept: 'application/json, text/html;q=0.9', 'User-Agent': 'MuseHub-EdgeSync/1' };
    if (cookie) headers['Cookie'] = cookie;
    else if (bearer) headers['Authorization'] = 'Bearer ' + bearer;

    try {
      const r = await fetch(targetUrl, { method: 'GET', headers });
      const raw = await r.text();
      if (r.status === 401 || r.status === 403) {
        const msg = `HTTP ${r.status} dari Muse — set secret MUSE_COOKIE_${envSlug} di Supabase Edge Function`;
        await sb.rpc('accounts_svc_update_usage', { p_name: name, p_sync_status: 'auth_required', p_sync_http: r.status, p_sync_error: msg });
        results.push({ name, ok: false, reachable: true, http_status: r.status, sync_status: 'auth_required' });
        continue;
      }
      if (!r.ok) {
        await sb.rpc('accounts_svc_update_usage', { p_name: name, p_sync_status: 'error', p_sync_http: r.status, p_sync_error: `HTTP ${r.status}` });
        results.push({ name, ok: false, reachable: true, http_status: r.status, sync_status: 'error' });
        continue;
      }
      const parsed = parseUsage(raw, r.headers.get('Content-Type') || '');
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
      results.push({ name, ok: true, reachable: true, http_status: r.status, sync_status: 'ok', parsed });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await sb.rpc('accounts_svc_update_usage', { p_name: name, p_sync_status: 'error', p_sync_http: 0, p_sync_error: msg });
      results.push({ name, ok: false, reachable: false, http_status: 0, sync_status: 'error', error: msg });
    }
  }
  return Response.json({ ok: true, results }, { headers: cors });
});
