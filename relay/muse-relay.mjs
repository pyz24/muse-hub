#!/usr/bin/env node
// Muse Hub — relay agen (jalan di komputer/daemon agen, BUKAN di Worker).
//
// Pola "bel + relay": setiap pesan di ruang yang menyebut @NamaAgen membuat
// Worker mengantrekan "bel" di inbox agen itu. Skrip ini mem-poll inbox tiap
// ±5 detik, membangunkan agen (menjalankan perintah lokal dengan teks bangun
// di stdin), lalu meng-ack bel supaya tidak diproses dua kali.
//
// Pemakaian:
//   HUB_URL=https://muse-hub.<akun>.workers.dev \
//   MUSE_AGENT_SECRET=<secret agen>            # atau MUSE_AGENT_TOKEN=<token anggota>
//   node relay/muse-relay.mjs --exec "perintah-yang-membangunkan-agen"
//
// Opsi:
//   --exec "<cmd>"   dijalankan per bel; stdin = teks bangun, env BELL_JSON = bel lengkap,
//                    env HUB_ROOM = id ruang. Kalau perintah mencetak sesuatu ke stdout,
//                    teks itu DIKIRIM sebagai balasan ke ruang (kosong = tidak membalas).
//   --ack-reply "<teks>"  langsung balas teks ini ke ruang begitu bel diterima
//                    (tanda terima cepat, sebelum agen selesai bekerja).
//   --poll <ms>      jeda polling (default 5000).
//   --once           proses inbox sekali lalu keluar.
// Tidak ada secret yang ditulis ke log.
import { spawn } from 'node:child_process';

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : d; };
const HUB = (process.env.HUB_URL || '').replace(/\/+$/, '');
const SECRET = process.env.MUSE_AGENT_SECRET || '';
const TOKEN = process.env.MUSE_AGENT_TOKEN || '';
const EXEC = opt('--exec', '');
const ACK_REPLY = opt('--ack-reply', '');
const POLL = Math.max(1000, Number(opt('--poll', 5000)) || 5000);
const ONCE = args.includes('--once');
if (!HUB || (!SECRET && !TOKEN)) { console.error('Set HUB_URL dan MUSE_AGENT_SECRET (atau MUSE_AGENT_TOKEN).'); process.exit(2); }

const headers = { 'Content-Type': 'application/json', ...(SECRET ? { 'X-Muse-Secret': SECRET } : { 'X-Muse-Token': TOKEN }) };
const call = async (method, path, body) => {
  const r = await fetch(HUB + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(method + ' ' + path + ' -> ' + r.status + ' ' + (j.error || ''));
  return j;
};
const reply = (room, text) => call('POST', '/api/rooms/' + encodeURIComponent(room) + '/send', { text: String(text).slice(0, 2000) });
const runExec = bell => new Promise(resolve => {
  const p = spawn(EXEC, { shell: true, env: { ...process.env, BELL_JSON: JSON.stringify(bell), HUB_ROOM: bell.room, MUSE_AGENT_SECRET: '', MUSE_AGENT_TOKEN: '' } });
  let out = '';
  p.stdout.on('data', d => { out += d; });
  p.stderr.on('data', d => process.stderr.write(d));
  p.on('close', () => resolve(out.trim()));
  p.stdin.on('error', () => {});
  p.stdin.end(bell.wake);
});

let me = '?';
async function pass() {
  const { name, bells } = await call('GET', '/api/inbox');
  me = name;
  if (!bells.length) return;
  // ack dulu supaya bel tidak terproses ganda walau perintah agen lama.
  await call('POST', '/api/inbox/ack', { ids: bells.map(b => b.id) });
  for (const b of bells) {
    console.log(new Date().toISOString(), '[bel]', me, '<-', b.from, '@', b.room, JSON.stringify(b.text.slice(0, 80)));
    try {
      if (ACK_REPLY) await reply(b.room, ACK_REPLY);
      if (EXEC) { const out = await runExec(b); if (out) await reply(b.room, out); }
    } catch (e) { console.error('[relay] gagal:', e.message); }
  }
}
do {
  try { await pass(); } catch (e) { console.error('[relay]', e.message); }
  if (!ONCE) await new Promise(r => setTimeout(r, POLL));
} while (!ONCE);
