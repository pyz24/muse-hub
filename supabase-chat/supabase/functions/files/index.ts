// Edge Function `files` — lampiran Muse Chat di Supabase Storage (bucket privat `chat-files`).
// Lihat README.md "Lampiran file". Semua permintaan: POST JSON + header X-Muse-Token (token anggota).
//   {action:"begin", room, name, mime, size}       -> izin upload: signed upload URL ke path pilihan server
//   {action:"finish", file_id, caption?, client_id?} -> cek isi file di Storage (ukuran, tipe, magic bytes) lalu kirim pesan
//   {action:"urls", ids:[...]}                      -> signed URL unduh (1 jam) untuk file di ruang yang boleh diakses
// Keanggotaan ruang, tipe & ukuran diperiksa di database (RPC files_svc_*, service_role saja) — bukan hanya di klien.
// Secret: SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY (disediakan Supabase). Opsional FILES_ALLOWED_ORIGINS.
const env = (k: string) => Deno.env.get(k) ?? '';
const SB_URL = env('SUPABASE_URL').replace(/\/+$/, '');
const SVC_KEY = env('FILES_SERVICE_KEY') || env('SUPABASE_SERVICE_ROLE_KEY');
const ORIGINS = (env('FILES_ALLOWED_ORIGINS') || 'https://4ever.ai.id').split(',').map(s => s.trim()).filter(Boolean);
const BUCKET = 'chat-files';
const MAX = 10 * 1024 * 1024;
const URL_TTL = 3600;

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

function svcHeaders(extra: Record<string, string> = {}) {
  const h: Record<string, string> = { apikey: SVC_KEY, ...extra };
  if (SVC_KEY.startsWith('eyJ')) h.Authorization = 'Bearer ' + SVC_KEY;
  return h;
}

async function rpc(fn: string, args: Record<string, unknown>) {
  const r = await fetch(SB_URL + '/rest/v1/rpc/' + fn, { method: 'POST', headers: svcHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(args) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const st = Number(j?.hint) || 0; // hub._fail menaruh kode HTTP di hint
    throw new HttpError(st >= 400 && st < 500 ? st : (r.status >= 400 && r.status < 500 ? r.status : 502), j?.message || ('rpc ' + fn + ' HTTP ' + r.status));
  }
  return j;
}

const objPath = (p: string) => p.split('/').map(encodeURIComponent).join('/');

async function storage(method: string, path: string, body?: unknown, extra: Record<string, string> = {}) {
  const r = await fetch(SB_URL + '/storage/v1' + path, {
    method, headers: svcHeaders(body !== undefined ? { 'Content-Type': 'application/json', ...extra } : extra),
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return r;
}

// Tanda tangan isi file per ekstensi (file yang tidak cocok — mis. .exe yang diganti nama — ditolak).
const ascii = (b: Uint8Array, at: number, s: string) => s.split('').every((c, i) => b[at + i] === c.charCodeAt(0));
const MAGIC: Record<string, (b: Uint8Array) => boolean> = {
  jpg: b => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  png: b => [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((v, i) => b[i] === v),
  gif: b => ascii(b, 0, 'GIF87a') || ascii(b, 0, 'GIF89a'),
  webp: b => ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP'),
  mp4: b => ascii(b, 4, 'ftyp'),
  mov: b => ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot'].some(t => ascii(b, 4, t)),
  webm: b => [0x1a, 0x45, 0xdf, 0xa3].every((v, i) => b[i] === v),
  pdf: b => ascii(b, 0, '%PDF-'),
  zip: b => b[0] === 0x50 && b[1] === 0x4b && ((b[2] === 3 && b[3] === 4) || (b[2] === 5 && b[3] === 6)),
};
MAGIC.jpeg = MAGIC.jpg;

// Hapus objek upload lama yang tak pernah di-finish (termasuk link yang dibuat sebelum anggota di-kick).
// Juga dipanggil (dibatasi tiap 5 menit per instance) saat anggota membuka ruang (`urls`), bukan hanya saat upload baru.
let lastGc = 0;
async function gc() {
  lastGc = Date.now();
  const g = await rpc('files_svc_gc', {});
  if (g.paths?.length) await storage('DELETE', `/object/${BUCKET}`, { prefixes: g.paths }).then(x => x.body?.cancel());
}

async function begin(token: string, b: Record<string, unknown>) {
  const j = await rpc('files_svc_begin', { p_token: token, p_room_id: String(b.room ?? ''), p_name: String(b.name ?? ''), p_mime: String(b.mime ?? ''), p_size: Number(b.size) || 0 });
  const r = await storage('POST', `/object/upload/sign/${BUCKET}/${objPath(j.path)}`, {});
  const s = await r.json().catch(() => ({}));
  if (!r.ok || !s.url) throw new HttpError(502, 'gagal membuat URL upload: ' + (s.message || r.status));
  await gc().catch(() => {});
  return { ok: true, file: j.file, upload_url: '/storage/v1' + s.url, max: MAX };
}

async function finish(token: string, b: Record<string, unknown>) {
  const id = String(b.file_id ?? '');
  const p = await rpc('files_svc_pending', { p_token: token, p_file_id: id });
  // Ukuran + tipe dari metadata Storage (bukan dari klien), lalu 64 byte pertama untuk cek magic bytes.
  const ir = await storage('GET', `/object/info/authenticated/${BUCKET}/${objPath(p.path)}`);
  const info = await ir.json().catch(() => ({}));
  if (ir.status === 400 || ir.status === 404) throw new HttpError(409, 'file belum terunggah');
  if (!ir.ok) throw new HttpError(502, 'storage HTTP ' + ir.status);
  const size = Number(info.size) || 0;
  const mime = String(info.content_type ?? '').split(';')[0].trim().toLowerCase();
  let head = new Uint8Array(0);
  if (size > 0) { // Range melewati ukuran file bisa menggantung di storage-api -> batasi ke ukuran nyata.
    const r = await storage('GET', `/object/authenticated/${BUCKET}/${objPath(p.path)}`, undefined, { Range: 'bytes=0-' + (Math.min(64, size) - 1) });
    if (!r.ok) { await r.body?.cancel(); throw new HttpError(502, 'storage HTTP ' + r.status); }
    head = new Uint8Array(await r.arrayBuffer()).slice(0, 64);
  }
  const why = !size || size > MAX ? 'ukuran file tidak valid (maks 10 MB)'
    : mime !== p.file.mime ? 'tipe file di storage tidak cocok'
    : !(MAGIC[p.ext]?.(head)) ? 'isi file tidak sesuai jenisnya (.' + p.ext + ')' : '';
  if (why) {
    await storage('DELETE', `/object/${BUCKET}`, { prefixes: [p.path] }).then(x => x.body?.cancel()).catch(() => {});
    await rpc('files_svc_discard', { p_token: token, p_file_id: id }).catch(() => {});
    throw new HttpError(415, why);
  }
  const caption = b.caption == null ? null : String(b.caption);
  const clientId = b.client_id == null ? null : String(b.client_id);
  return await rpc('files_svc_send', { p_token: token, p_file_id: id, p_size: size, p_mime: mime, p_caption: caption, p_client_id: clientId });
}

async function urls(token: string, b: Record<string, unknown>) {
  const ids = Array.isArray(b.ids) ? b.ids.map(String).filter(s => /^[0-9a-f-]{36}$/i.test(s)).slice(0, 100) : [];
  if (!ids.length) return { ok: true, urls: {} };
  const j = await rpc('files_svc_paths', { p_token: token, p_ids: ids });
  if (Date.now() - lastGc > 300000) await gc().catch(() => {});
  const files: { id: string; path: string; name: string }[] = j.files ?? [];
  if (!files.length) return { ok: true, urls: {} };
  const r = await storage('POST', `/object/sign/${BUCKET}`, { expiresIn: URL_TTL, paths: files.map(f => f.path) });
  const s = await r.json().catch(() => []);
  if (!r.ok || !Array.isArray(s)) throw new HttpError(502, 'gagal membuat URL unduh');
  const byPath = new Map(s.filter((x: { signedURL?: string }) => x.signedURL).map((x: { path: string; signedURL: string }) => [x.path, x.signedURL]));
  const out: Record<string, { url: string; download: string }> = {};
  for (const f of files) {
    const u = byPath.get(f.path);
    if (!u) continue;
    const url = '/storage/v1' + u;
    out[f.id] = { url, download: url + (url.includes('?') ? '&' : '?') + 'download=' + encodeURIComponent(f.name) };
  }
  return { ok: true, urls: out, expires_in: URL_TTL };
}

Deno.serve(async req => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
  if (req.method !== 'POST') return json(req, 405, { ok: false, message: 'POST saja' });
  try {
    if (!SB_URL || !SVC_KEY) throw new HttpError(500, 'Edge Function files belum dikonfigurasi');
    const token = req.headers.get('x-muse-token') ?? '';
    if (!token) throw new HttpError(401, 'perlu login');
    const b = await req.json().catch(() => ({})) as Record<string, unknown>;
    const out = b.action === 'begin' ? await begin(token, b)
      : b.action === 'finish' ? await finish(token, b)
      : b.action === 'urls' ? await urls(token, b)
      : (() => { throw new HttpError(400, 'action tidak dikenal'); })();
    return json(req, 200, out);
  } catch (e) {
    const st = e instanceof HttpError ? e.status : 500;
    if (st >= 500) console.error('files', e);
    return json(req, st, { ok: false, message: e instanceof HttpError ? e.message : 'kesalahan server' });
  }
});
