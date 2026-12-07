#!/usr/bin/env node
// Buat keypair VAPID (P-256) untuk Web Push Muse Hub.
//   node scripts/gen-vapid.mjs --wrangler   → langsung set VAPID_PUBLIC_KEY + VAPID_PRIVATE_KEY
//                                             sebagai Worker secret (npx wrangler secret put), private key tidak dicetak
//   node scripts/gen-vapid.mjs --dev        → tulis/ganti kedua kunci di .dev.vars (untuk wrangler dev lokal)
// Hanya kunci PUBLIK yang dicetak ke layar. Kunci privat jangan pernah di-commit.
import { webcrypto as crypto } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const b64u = b => Buffer.from(b).toString('base64url');
const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const pub = b64u(await crypto.subtle.exportKey('raw', kp.publicKey));
const priv = (await crypto.subtle.exportKey('jwk', kp.privateKey)).d;
const mode = process.argv[2];

if (mode === '--wrangler') {
  for (const [name, val] of [['VAPID_PUBLIC_KEY', pub], ['VAPID_PRIVATE_KEY', priv]]) {
    const r = spawnSync('npx', ['wrangler', 'secret', 'put', name], { input: val + '\n', stdio: ['pipe', 'inherit', 'inherit'] });
    if (r.status !== 0) { console.error('gagal set ' + name); process.exit(1); }
  }
  console.log('VAPID terpasang. Public key: ' + pub);
} else if (mode === '--dev') {
  const f = '.dev.vars';
  let txt = existsSync(f) ? readFileSync(f, 'utf8') : '';
  txt = txt.split('\n').filter(l => !/^VAPID_(PUBLIC|PRIVATE)_KEY=/.test(l)).join('\n').replace(/\n*$/, '\n');
  writeFileSync(f, txt + 'VAPID_PUBLIC_KEY=' + pub + '\nVAPID_PRIVATE_KEY=' + priv + '\n', { mode: 0o600 });
  console.log('.dev.vars diperbarui. Public key: ' + pub);
} else {
  console.log('Pakai: node scripts/gen-vapid.mjs --wrangler | --dev');
  process.exit(2);
}
