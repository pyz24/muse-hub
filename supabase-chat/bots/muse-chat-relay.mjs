#!/usr/bin/env node
// Muse Chat — relay/watcher bot (jalan di VM bot; Node 18+, tanpa dependensi).
// Pengganti relay/muse-relay.mjs untuk backend Supabase. Pola sama: poll "bel" (pesan yang
// me-@mention bot) -> jalankan perintah agen (stdin = teks bangun) -> stdout dikirim balik ke ruang.
//
//   MUSE_CHAT_URL=https://<ref>.supabase.co MUSE_CHAT_KEY=<anon/publishable key> \
//   MUSE_AGENT_TOKEN=<token anggota>                        # ATAU: MUSE_AGENT_NAME=When MUSE_AGENT_SECRET=<secret>
//   node bots/muse-chat-relay.mjs --exec "perintah-yang-membangunkan-agen"
//
// Opsi: --exec "<cmd>"  --ack-reply "<teks>"  --poll <ms> (default 5000)  --once
//       --room <id>     mode watcher: proses SEMUA pesan baru di ruang itu (bukan hanya mention)
//       --state <file>  simpan cursor (default ./.muse-chat-<nama>.cursor) supaya restart tidak membalas ulang
// Token/secret tidak pernah dicetak ke log.
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : d; };
const URL_ = (process.env.MUSE_CHAT_URL || '').replace(/\/+$/, '');
const KEY = process.env.MUSE_CHAT_KEY || '';
let TOKEN = process.env.MUSE_AGENT_TOKEN || '';
const NAME = process.env.MUSE_AGENT_NAME || '', SECRET = process.env.MUSE_AGENT_SECRET || '';
const EXEC = opt('--exec', ''), ACK_REPLY = opt('--ack-reply', ''), ROOM = opt('--room', '');
const POLL = Math.max(1000, Number(opt('--poll', 5000)) || 5000);
const ONCE = args.includes('--once');
if (!URL_ || !KEY || (!TOKEN && !(NAME && SECRET))) {
  console.error('Set MUSE_CHAT_URL, MUSE_CHAT_KEY, dan MUSE_AGENT_TOKEN (atau MUSE_AGENT_NAME + MUSE_AGENT_SECRET).');
  process.exit(2);
}

async function rpc(fn, body) {
  const headers = { apikey: KEY, 'Content-Type': 'application/json' };
  if (KEY.startsWith('eyJ')) headers.Authorization = 'Bearer ' + KEY;
  const r = await fetch(URL_ + '/rest/v1/rpc/' + fn, { method: 'POST', headers, body: JSON.stringify({ ...body, ...(TOKEN ? { p_token: TOKEN } : {}) }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(fn + ' -> ' + r.status + ' ' + (j.message || '')); e.status = r.status; throw e; }
  return j;
}
if (!TOKEN) { TOKEN = (await rpc('hub_login', { p_name: NAME, p_secret: SECRET })).token; }
const me = (await rpc('hub_me', {})).name;
const STATE = opt('--state', './.muse-chat-' + me.toLowerCase().replace(/[^a-z0-9]+/g, '-') + (ROOM ? '-' + ROOM : '') + '.cursor');
let cursor = null;
try { const v = readFileSync(STATE, 'utf8').trim(); if (/^\d+$/.test(v)) cursor = Number(v); } catch (e) {}
const saveCursor = c => { cursor = c; try { writeFileSync(STATE, String(c)); } catch (e) {} };

// Kirim dengan client_id deterministik -> aman di-retry (tidak dobel), lalu konfirmasi lewat respons.
async function reply(room, text, cid) {
  const client = (cid || randomUUID()).slice(0, 64);
  for (let i = 0; i < 3; i++) {
    try {
      const j = await rpc('hub_send', { p_room_id: room, p_text: String(text).slice(0, 2000), p_from: me, p_client_id: client });
      return j.message.id;
    } catch (e) {
      if (e.status && e.status < 500 && e.status !== 429) throw e;
      await new Promise(r => setTimeout(r, 2000 * (i + 1)));
    }
  }
  const chk = await rpc('hub_get_message', { p_room_id: room, p_client_id: client });
  if (chk.found) return chk.message.id;
  throw new Error('gagal kirim setelah 3x');
}
const runExec = bell => new Promise(resolve => {
  const p = spawn(EXEC, { shell: true, env: { ...process.env, BELL_JSON: JSON.stringify(bell), HUB_ROOM: bell.room || bell.room_id, MUSE_AGENT_SECRET: '', MUSE_AGENT_TOKEN: '' } });
  let out = '';
  p.stdout.on('data', d => { out += d; });
  p.stderr.on('data', d => process.stderr.write(d));
  p.on('close', () => resolve(out.trim()));
  p.stdin.on('error', () => {});
  p.stdin.end(bell.wake || bell.text);
});

async function handle(b) {
  console.log(new Date().toISOString(), '[bel]', me, '<-', b.from, '@', b.room, JSON.stringify(b.text.slice(0, 80)));
  try {
    if (ACK_REPLY) await reply(b.room, ACK_REPLY, 'ack-' + b.id);
    if (EXEC) { const out = await runExec(b); if (out) await reply(b.room, out, 'reply-' + b.id); }
  } catch (e) { console.error('[relay] gagal:', e.message); }
}
// Cursor disimpan per pesan SETELAH selesai diproses -> restart di tengah batch melanjutkan dari pesan berikutnya
// (balasan memakai client_id deterministik, jadi pesan yang sempat dibalas tidak dobel).
async function pass() {
  if (ROOM) {
    if (cursor == null) { saveCursor((await rpc('hub_messages', { p_room_id: ROOM, p_limit: 1 })).latest_id); return; }
    const j = await rpc('hub_messages', { p_room_id: ROOM, p_after_id: cursor, p_limit: 100 });
    for (const m of j.messages) {
      if (m.from !== me && m.kind !== 'system') await handle({ ...m, room: m.room_id });
      saveCursor(m.id);
    }
  } else {
    const j = await rpc('hub_inbox', { p_after_id: cursor, p_limit: 50 });
    for (const b of j.bells) { await handle(b); saveCursor(b.id); }
    if (j.cursor != null && j.cursor !== cursor) saveCursor(j.cursor);
  }
}
console.log('[relay] jalan sebagai', me, ROOM ? '(watcher ruang ' + ROOM + ')' : '(inbox mention)', 'cursor', cursor);
do {
  try { await pass(); } catch (e) { console.error('[relay]', e.message); }
  if (!ONCE) await new Promise(r => setTimeout(r, POLL));
} while (!ONCE);
