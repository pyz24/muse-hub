// Web Push (RFC 8030) + VAPID (RFC 8292) + payload aes128gcm (RFC 8291), murni WebCrypto (tanpa dependensi).
// Port dari src/push.js (Muse Hub lama) untuk Deno / Supabase Edge Functions.
const enc = new TextEncoder();

export interface PushTarget { endpoint: string; p256dh: string; auth: string }
export interface Vapid { publicKey: string; privateKey: string; subject: string }

export const b64u = (buf: ArrayBuffer | Uint8Array): string => {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
export const unb64u = (str: string): Uint8Array => {
  const s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '='.repeat((4 - s.length % 4) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};
const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const hkdf = async (salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, len: number): Promise<Uint8Array> => {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, len * 8));
};

let vapidCache: { pub: string; priv: string; key: CryptoKey } | null = null;
async function vapidKey(pub: string, priv: string): Promise<CryptoKey> {
  if (vapidCache && vapidCache.pub === pub && vapidCache.priv === priv) return vapidCache.key;
  const p = unb64u(pub);
  const jwk = { kty: 'EC', crv: 'P-256', d: priv, x: b64u(p.slice(1, 33)), y: b64u(p.slice(33, 65)), ext: true };
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  vapidCache = { pub, priv, key };
  return key;
}

// JWT ES256 untuk header Authorization: vapid t=..., k=...
export async function vapidAuth(endpoint: string, v: Vapid): Promise<string> {
  const aud = new URL(endpoint).origin;
  const head = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: v.subject })));
  const data = head + '.' + claims;
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, await vapidKey(v.publicKey, v.privateKey), enc.encode(data));
  return 'vapid t=' + data + '.' + b64u(sig) + ', k=' + v.publicKey;
}

// Enkripsi satu record aes128gcm untuk kunci langganan (p256dh, auth).
export async function encryptPayload(t: PushTarget, plaintext: string): Promise<Uint8Array> {
  const uaPub = unb64u(t.p256dh);
  const authSecret = unb64u(t.auth);
  const as = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']) as CryptoKeyPair;
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256));
  const ikm = await hkdf(authSecret, shared, concat(enc.encode('WebPush: info\0'), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const body = concat(enc.encode(plaintext), new Uint8Array([2]));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, body));
  const rs = new Uint8Array([0, 0, 16, 0]); // 4096
  return concat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}

export interface SendOpts { ttl?: number; urgency?: 'very-low' | 'low' | 'normal' | 'high'; topic?: string }

// Kirim satu push. Mengembalikan status HTTP dari push service (0 = gagal jaringan).
export async function sendPush(t: PushTarget, payload: string, v: Vapid, o: SendOpts = {}): Promise<number> {
  const body = await encryptPayload(t, payload);
  const headers: Record<string, string> = {
    'Content-Type': 'application/octet-stream',
    'Content-Encoding': 'aes128gcm',
    'TTL': String(o.ttl ?? 86400),
    'Urgency': o.urgency ?? 'normal',
    'Authorization': await vapidAuth(t.endpoint, v),
  };
  if (o.topic) headers.Topic = o.topic;
  try {
    const r = await fetch(t.endpoint, { method: 'POST', headers, body });
    await r.body?.cancel();
    return r.status;
  } catch (_e) { return 0; }
}

// Hanya push service yang dikenal (Edge Function tidak bisa dipakai menembak URL sembarang).
const PUSH_HOSTS = ['fcm.googleapis.com', 'android.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com'];
// Chrome desktop kini juga memberi endpoint FCM di *.google.com (mis. jmt17.google.com/fcm/send/...).
const PUSH_SUFFIX = ['.google.com', '.push.apple.com', '.notify.windows.com', '.push.services.mozilla.com'];
export function endpointOk(endpoint: string, allowAny = false): boolean {
  let u: URL;
  try { u = new URL(endpoint); } catch (_e) { return false; }
  if (allowAny) return /^https?:$/.test(u.protocol);
  return u.protocol === 'https:' && (PUSH_HOSTS.includes(u.hostname) || PUSH_SUFFIX.some(x => u.hostname.endsWith(x)));
}
