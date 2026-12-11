// Edge Function `push` — kirim Web Push untuk Muse Chat. Lihat README.md "Notifikasi push".
//
// Dipanggil oleh:
//   1. Trigger database (pg_net) setelah pesan baru: POST {message_id} + header X-Push-Hook-Secret.
//   2. Aplikasi (tombol "Kirim notifikasi uji"): POST {action:"test"} + header X-Muse-Token.
// Secret (hanya di Edge Function, tidak pernah di repo/klien):
//   VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT (mailto:/https:), PUSH_HOOK_SECRET
//   (dari `select hub.set_push_hook(...)`). SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY disediakan Supabase.
// Opsional: PUSH_ALLOWED_ORIGINS (default https://4ever.ai.id), PUSH_ALLOW_ANY_ENDPOINT=1 (uji lokal saja).
import { endpointOk, sendPush, type PushTarget, type Vapid } from './webpush.ts';

const env = (k: string) => Deno.env.get(k) ?? '';
const SB_URL = env('SUPABASE_URL').replace(/\/+$/, '');
const SVC_KEY = env('PUSH_SERVICE_KEY') || env('SUPABASE_SERVICE_ROLE_KEY');
const VAPID: Vapid = { publicKey: env('VAPID_PUBLIC_KEY'), privateKey: env('VAPID_PRIVATE_KEY'), subject: env('VAPID_SUBJECT') || 'mailto:admin@4ever.ai.id' };
const HOOK_SECRET = env('PUSH_HOOK_SECRET');
const ORIGINS = (env('PUSH_ALLOWED_ORIGINS') || 'https://4ever.ai.id').split(',').map(s => s.trim()).filter(Boolean);
const ALLOW_ANY = env('PUSH_ALLOW_ANY_ENDPOINT') === '1';

interface Target extends PushTarget { member: string; mention: boolean }
class HttpError extends Error { constructor(public status: number, msg: string) { super(msg); } }

function cors(req: Request): Record<string, string> {
  const o = req.headers.get('origin') ?? '';
  const h: Record<string, string> = { 'Vary': 'Origin' };
  if (ORIGINS.includes(o) || ORIGINS.includes('*')) {
    h['Access-Control-Allow-Origin'] = o;
    h['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
    h['Access-Control-Allow-Headers'] = 'content-type, x-muse-token, apikey, authorization, x-client-info';
    h['Access-Control-Max-Age'] = '86400';
  }
  return h;
}
const json = (req: Request, status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors(req), 'Content-Type': 'application/json' } });

async function rpc(fn: string, args: Record<string, unknown>) {
  const headers: Record<string, string> = { apikey: SVC_KEY, 'Content-Type': 'application/json' };
  if (SVC_KEY.startsWith('eyJ')) headers.Authorization = 'Bearer ' + SVC_KEY;
  const r = await fetch(SB_URL + '/rest/v1/rpc/' + fn, { method: 'POST', headers, body: JSON.stringify(args) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new HttpError(r.status === 401 || r.status === 429 ? r.status : 502, j?.message || ('rpc ' + fn + ' HTTP ' + r.status));
  return j;
}

function safeEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

const snippet = (s: string, n = 140) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};

async function topicFor(roomId: string): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('room:' + roomId)));
  return btoa(String.fromCharCode(...h.slice(0, 16))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Kirim paralel; endpoint 404/410 dihapus dari database.
async function deliver(list: { t: Target; payload: unknown; opts: Parameters<typeof sendPush>[3] }[]) {
  const gone: string[] = [], ok: string[] = [];
  let failed = 0;
  await Promise.all(list.map(async ({ t, payload, opts }) => {
    if (!endpointOk(t.endpoint, ALLOW_ANY)) { failed++; return; }
    const st = await sendPush(t, JSON.stringify(payload), VAPID, opts);
    if (st >= 200 && st < 300) ok.push(t.endpoint);
    else { failed++; if (st === 404 || st === 410) gone.push(t.endpoint); else console.warn('push gagal', st, new URL(t.endpoint).host); }
  }));
  if (gone.length || ok.length) await rpc('push_svc_report', { p_gone: gone, p_ok: ok }).catch(e => console.warn('report gagal', e.message));
  return { sent: ok.length, failed, removed: gone.length };
}

async function onMessage(messageId: number) {
  const j = await rpc('push_svc_targets', { p_message_id: messageId });
  const targets: Target[] = j.targets ?? [];
  if (!targets.length) return { sent: 0, failed: 0, removed: 0 };
  const m = j.message as { id: number; room_id: string; room_name: string; from: string; text: string };
  const topic = await topicFor(m.room_id);
  const text = snippet(m.text);
  return deliver(targets.map(t => t.mention
    ? { t, opts: { urgency: 'high', ttl: 86400 },
        payload: { title: `${m.from} menyebutmu di ${m.room_name}`, body: text, room: m.room_id, id: m.id,
                   tag: 'mention-' + m.id, mention: true } }
    // Pesan biasa: lebih tenang — urgency normal, satu notifikasi per ruang (ditimpa), tanpa bunyi ulang.
    : { t, opts: { urgency: 'normal', ttl: 3600, topic },
        payload: { title: m.room_name, body: `${m.from}: ${text}`, room: m.room_id, id: m.id,
                   tag: 'room-' + m.room_id, mention: false, quiet: true } }));
}

async function onTest(token: string) {
  const j = await rpc('push_svc_test', { p_token: token });
  const targets: Target[] = j.targets ?? [];
  if (!targets.length) throw new HttpError(404, 'belum ada perangkat yang berlangganan');
  return deliver(targets.map(t => ({ t, opts: { urgency: 'high', ttl: 600 },
    payload: { title: 'Muse Chat', body: `Notifikasi uji untuk ${j.name} berhasil ✅`, tag: 'test', mention: false } })));
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
  if (req.method !== 'POST') return json(req, 405, { error: 'POST saja' });
  if (!SB_URL || !SVC_KEY || !VAPID.publicKey || !VAPID.privateKey) return json(req, 503, { error: 'push belum dikonfigurasi (secret VAPID)' });
  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch (_e) { /* kosong */ }
  try {
    const hook = req.headers.get('x-push-hook-secret');
    if (hook !== null) {
      if (!safeEqual(hook, HOOK_SECRET)) return json(req, 401, { error: 'hook secret salah' });
      const id = Number(body.message_id);
      if (!Number.isSafeInteger(id) || id <= 0) return json(req, 400, { error: 'message_id wajib' });
      return json(req, 200, { ok: true, ...(await onMessage(id)) });
    }
    const token = req.headers.get('x-muse-token') ?? '';
    if (body.action === 'test' && /^[0-9a-f]{32}$/.test(token)) return json(req, 200, { ok: true, ...(await onTest(token)) });
    return json(req, 400, { error: 'permintaan tidak dikenal' });
  } catch (e) {
    const st = e instanceof HttpError ? e.status : 500;
    return json(req, st, { error: e instanceof Error ? e.message : String(e) });
  }
});
