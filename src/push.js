// ============================================================
// Web Push (RFC 8030) dengan VAPID (RFC 8292) + enkripsi payload aes128gcm (RFC 8291),
// murni WebCrypto supaya jalan di Cloudflare Workers tanpa modul Node.
// Kunci: VAPID_PUBLIC_KEY (base64url, titik P-256 tak terkompresi 65 byte) dan
// VAPID_PRIVATE_KEY (base64url, skalar d 32 byte) — keduanya Worker secret.
// ============================================================
const enc = new TextEncoder();

export const b64u = buf => {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
export const unb64u = str => {
  const s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '='.repeat((4 - s.length % 4) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const hkdf = async (salt, ikm, info, len) => {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, len * 8));
};

// Format kunci publik: 65 byte, diawali 0x04.
export function validPublicKey(s) {
  try { const b = unb64u(s); return b.length === 65 && b[0] === 4; } catch (e) { return false; }
}

let vapidCache = null;
async function vapidKey(pub, priv) {
  if (vapidCache && vapidCache.pub === pub && vapidCache.priv === priv) return vapidCache.key;
  const p = unb64u(pub);
  const jwk = { kty: 'EC', crv: 'P-256', d: priv, x: b64u(p.slice(1, 33)), y: b64u(p.slice(33, 65)), ext: true };
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  vapidCache = { pub, priv, key };
  return key;
}

// JWT ES256 untuk header Authorization: vapid t=..., k=...
export async function vapidAuth(endpoint, pub, priv, subject) {
  const aud = new URL(endpoint).origin;
  const head = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject })));
  const data = head + '.' + claims;
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, await vapidKey(pub, priv), enc.encode(data));
  return 'vapid t=' + data + '.' + b64u(sig) + ', k=' + pub;
}

// Enkripsi satu record aes128gcm untuk langganan {keys:{p256dh, auth}}.
export async function encryptPayload(sub, plaintext) {
  const uaPub = unb64u(sub.keys.p256dh);
  const authSecret = unb64u(sub.keys.auth);
  const as = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256));
  const ikm = await hkdf(authSecret, shared, concat(enc.encode('WebPush: info\0'), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const body = concat(typeof plaintext === 'string' ? enc.encode(plaintext) : plaintext, new Uint8Array([2]));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, body));
  const rs = new Uint8Array([0, 0, 16, 0]); // 4096
  return concat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}

// Kirim satu push. Mengembalikan status HTTP dari push service (0 = gagal jaringan).
export async function sendPush(sub, payload, { publicKey, privateKey, subject, ttl = 86400, urgency = 'high', topic }) {
  const body = await encryptPayload(sub, payload);
  const headers = {
    'Content-Type': 'application/octet-stream',
    'Content-Encoding': 'aes128gcm',
    'TTL': String(ttl),
    'Urgency': urgency,
    'Authorization': await vapidAuth(sub.endpoint, publicKey, privateKey, subject),
  };
  if (topic) headers.Topic = topic;
  try {
    const r = await fetch(sub.endpoint, { method: 'POST', headers, body });
    return r.status;
  } catch (e) { return 0; }
}

// Hanya push service yang dikenal (mencegah Worker dipakai menembak URL sembarang).
const PUSH_HOSTS = ['fcm.googleapis.com', 'android.googleapis.com', 'updates.push.services.mozilla.com',
  'push.services.mozilla.com', 'web.push.apple.com', 'api.push.apple.com'];
const PUSH_SUFFIX = ['.google.com', '.push.apple.com', '.notify.windows.com', '.push.services.mozilla.com'];
export function validSubscription(s, allowAnyHost) {
  if (!s || typeof s !== 'object' || !s.keys || typeof s.endpoint !== 'string' || s.endpoint.length > 1024) return false;
  let u;
  try { u = new URL(s.endpoint); } catch (e) { return false; }
  const hostOk = PUSH_HOSTS.includes(u.hostname) || PUSH_SUFFIX.some(x => u.hostname.endsWith(x));
  if (!allowAnyHost && (u.protocol !== 'https:' || !hostOk)) return false;
  if (allowAnyHost && !/^https?:$/.test(u.protocol)) return false;
  if (!validPublicKey(s.keys.p256dh)) return false;
  try { if (unb64u(s.keys.auth).length !== 16) return false; } catch (e) { return false; }
  return true;
}
