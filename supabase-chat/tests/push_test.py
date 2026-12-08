#!/usr/bin/env python3
"""Uji push (push.sql + Edge Function `push`) end-to-end terhadap Supabase LOKAL, dengan layanan push palsu.

  SB_URL=http://127.0.0.1:54321 SB_KEY=<anon> AFIS_SECRET=<secret Afis> \
    DB_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres \
    VAPID_PUBLIC_KEY=<publik> SINK_HOST=<IP host yang terlihat dari container, mis. 172.18.0.1> \
    python3 tests/push_test.py

Butuh: `supabase functions serve --env-file ...` dengan PUSH_ALLOW_ANY_ENDPOINT=1 dan PUSH_HOOK_SECRET
dari `select hub.set_push_hook('http://supabase_kong_<project>:8000/functions/v1/push')`.
Butuh paket python `cryptography` untuk mendekripsi payload (RFC 8291) seperti browser.
Selama uji, hub.push_config 'allow_any_endpoint' dinyalakan (dimatikan lagi di akhir).
"""
import base64, hashlib, hmac, json, os, queue, subprocess, sys, threading, time, uuid, urllib.request, urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

URL = os.environ['SB_URL'].rstrip('/')
KEY = os.environ['SB_KEY']
AFIS = os.environ['AFIS_SECRET']
DB = os.environ['DB_URL']
VAPID = os.environ.get('VAPID_PUBLIC_KEY', '')
SINK_HOST = os.environ.get('SINK_HOST', '172.18.0.1')
TAG = 'P' + uuid.uuid4().hex[:5]
passed, failed = 0, 0
b64u = lambda b: base64.urlsafe_b64encode(b).rstrip(b'=').decode()
unb64u = lambda s: base64.urlsafe_b64decode(s + '=' * (-len(s) % 4))

def http(method, url, body=None, headers=None):
    r = urllib.request.Request(url, data=json.dumps(body).encode() if body is not None else None, method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(r, timeout=20) as resp: return resp.status, json.loads(resp.read() or b'null')
    except urllib.error.HTTPError as e:
        raw = e.read()
        try: return e.code, json.loads(raw or b'null')
        except Exception: return e.code, raw.decode(errors='replace')

def rpc(fn, **args):
    h = {'apikey': KEY, 'Content-Type': 'application/json'}
    if KEY.startswith('eyJ'): h['Authorization'] = 'Bearer ' + KEY
    return http('POST', URL + '/rest/v1/rpc/' + fn, args, h)

def check(name, cond, info=''):
    global passed, failed
    if cond: passed += 1; print('  ok  ', name)
    else: failed += 1; print('  FAIL', name, '->', str(info)[:300])

def psql(q): return subprocess.run(['psql', DB, '-Atc', q], capture_output=True, text=True, check=True).stdout.strip()

# ---- layanan push palsu: menerima POST terenkripsi, membalas status per path (/gone -> 410)
got = queue.Queue()
class Sink(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get('Content-Length', 0)))
        got.put((self.path, {k.lower(): v for k, v in self.headers.items()}, body))
        self.send_response(410 if self.path.startswith('/gone') else 201); self.send_header('Content-Length', '0'); self.end_headers()
srv = ThreadingHTTPServer(('0.0.0.0', 0), Sink)
threading.Thread(target=srv.serve_forever, daemon=True).start()
SINK = 'http://%s:%d' % (SINK_HOST, srv.server_address[1])

class Device:
    """Meniru PushSubscription browser: kunci P-256 + auth secret, bisa mendekripsi aes128gcm."""
    def __init__(self, path):
        self.k = ec.generate_private_key(ec.SECP256R1())
        self.pub = self.k.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
        self.auth = os.urandom(16)
        self.endpoint = SINK + path
    def decrypt(self, body):
        salt, rs, idlen = body[:16], int.from_bytes(body[16:20], 'big'), body[20]
        as_pub = body[21:21 + idlen]; ct = body[21 + idlen:]
        shared = self.k.exchange(ec.ECDH(), ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), as_pub))
        H = lambda k, m: hmac.new(k, m, hashlib.sha256).digest()
        ikm = H(H(self.auth, shared), b'WebPush: info\x00' + self.pub + as_pub + b'\x01')
        prk = H(salt, ikm)
        cek, nonce = H(prk, b'Content-Encoding: aes128gcm\x00\x01')[:16], H(prk, b'Content-Encoding: nonce\x00\x01')[:12]
        pt = AESGCM(cek).decrypt(nonce, ct, None).rstrip(b'\x00')
        assert pt[-1:] == b'\x02', 'padding delimiter'
        return json.loads(pt[:-1])

def wait_push(timeout=12):
    try: return got.get(timeout=timeout)
    except queue.Empty: return None
def drain():
    while not got.empty(): got.get_nowait()

def vapid_ok(h):
    a = h.get('authorization', '')
    if not a.startswith('vapid t=') or ', k=' not in a: return False
    jwt, k = a[8:].split(', k=')
    claims = json.loads(unb64u(jwt.split('.')[1]))
    return (not VAPID or k == VAPID) and claims['aud'] == SINK and claims['exp'] > time.time() and claims['sub'].startswith(('mailto:', 'https:'))

print('== allowlist endpoint (tanpa allow_any_endpoint) ==')
for ep, want in [('https://fcm.googleapis.com/fcm/send/x', 't'), ('https://jmt17.google.com/fcm/send/x', 't'),
                 ('https://web.push.apple.com/x', 't'), ('https://updates.push.services.mozilla.com/wpush/v2/x', 't'),
                 ('https://wns2-par02p.notify.windows.com/w/?token=x', 't'), ('https://evil.example/x', 'f'),
                 ('https://google.com.evil.example/x', 'f'), ('http://fcm.googleapis.com/x', 'f'), ('https://127.0.0.1:54321/x', 'f')]:
    res = psql("select hub._push_endpoint_ok('%s')" % ep)
    check('endpoint %s -> %s' % (ep.split('/')[2], 'diterima' if want == 't' else 'ditolak'), res == want, res)

print('== siapkan ==')
psql("insert into hub.push_config values ('allow_any_endpoint','on') on conflict (key) do update set value='on'")
s, j = rpc('hub_login', p_name='Afis', p_secret=AFIS); AT = j['token']
s, j = rpc('hub_create_room', p_token=AT, p_name='Push ' + TAG); RID, INV = j['room']['id'], j['invite_code']; RNAME = j['room']['name']
s, j = rpc('hub_join', p_room_id=RID, p_invite=INV, p_name=TAG + '-a'); A, NA = j['token'], j['name']
s, j = rpc('hub_join', p_room_id=RID, p_invite=INV, p_name=TAG + '-b'); B, NB = j['token'], j['name']
dev = Device('/push/' + TAG)
check('push hook aktif (hub_push_status.enabled)', rpc('hub_push_status', p_token=B)[1].get('enabled') is True)

print('== RPC subscribe / status / unsubscribe ==')
s, j = rpc('hub_push_subscribe', p_endpoint=dev.endpoint, p_p256dh=b64u(dev.pub), p_auth=b64u(dev.auth))
check('subscribe tanpa token -> 401', s == 401, j)
s, j = rpc('hub_push_subscribe', p_token=B, p_endpoint='javascript:alert(1)', p_p256dh=b64u(dev.pub), p_auth=b64u(dev.auth))
check('endpoint bukan http(s) -> 400', s == 400, j)
s, j = rpc('hub_push_subscribe', p_token=B, p_endpoint=dev.endpoint, p_p256dh='abc', p_auth=b64u(dev.auth))
check('kunci p256dh tidak valid -> 400', s == 400, j)
s, j = rpc('hub_push_subscribe', p_token=B, p_endpoint=dev.endpoint, p_p256dh=b64u(dev.pub), p_auth=b64u(dev.auth), p_user_agent='uji')
check('B subscribe', s == 200 and j.get('subscribed') and j.get('devices') == 1, j)
s, j = rpc('hub_push_subscribe', p_token=B, p_endpoint=dev.endpoint, p_p256dh=b64u(dev.pub), p_auth=b64u(dev.auth))
check('subscribe ulang endpoint sama -> tetap 1 perangkat (dedup)', s == 200 and j.get('devices') == 1, j)
s, j = rpc('hub_push_status', p_token=B, p_endpoint=dev.endpoint)
check('status subscribed', j.get('subscribed') is True and j.get('mode') == 'all', j)
s, j = rpc('hub_push_unsubscribe', p_token=A, p_endpoint=dev.endpoint)
check('anggota lain tidak bisa menghapus langganan B', s == 200 and j.get('removed') is False, j)
for fn, args in [('push_svc_targets', {'p_message_id': 1}), ('push_svc_test', {'p_token': B}), ('push_svc_report', {'p_gone': [dev.endpoint]})]:
    s, j = rpc(fn, **args)
    check('%s tidak bisa dipanggil dengan anon key (%s)' % (fn, s), s in (401, 403, 404), j)
s, j = http('GET', URL + '/rest/v1/push_subs?select=*', None, {'apikey': KEY})
check('tabel push_subs tidak terbaca lewat REST (%s)' % s, s in (401, 403, 404) and not isinstance(j, list), j)

print('== push dari pesan baru (trigger -> pg_net -> Edge Function -> layanan push) ==')
drain()
s, j = rpc('hub_send', p_token=A, p_room_id=RID, p_text='halo @' + NB + ' cek ini ya')
p = wait_push()
check('mention -> push diterima layanan push', p is not None)
if p:
    path, h, body = p
    pl = dev.decrypt(body)
    check('header aes128gcm + TTL + Urgency high', h.get('content-encoding') == 'aes128gcm' and int(h.get('ttl', 0)) > 0 and h.get('urgency') == 'high', h)
    check('VAPID JWT valid (aud, exp, sub, k = kunci publik)', vapid_ok(h), h.get('authorization'))
    check('payload mention: pengirim + nama ruang + cuplikan + room id', pl['mention'] is True and NA in pl['title'] and RNAME in pl['title']
          and 'cek ini ya' in pl['body'] and pl['room'] == RID, pl)
drain()
s, j = rpc('hub_send', p_token=A, p_room_id=RID, p_text='pesan biasa tanpa mention')
p = wait_push()
check('pesan biasa -> push lebih tenang', p is not None)
if p:
    pl = dev.decrypt(p[2])
    check('payload biasa: quiet, judul nama ruang, Urgency normal + Topic', pl.get('quiet') is True and pl['mention'] is False and pl['title'] == RNAME
          and pl['body'].startswith(NA + ':') and p[1].get('urgency') == 'normal' and p[1].get('topic'), (pl, p[1]))
drain()
s, j = rpc('hub_send', p_token=A, p_room_id=RID, p_text='halo @semua')
p = wait_push()
check('@semua -> push mention', p is not None and dev.decrypt(p[2])['mention'] is True)
drain()
s, j = rpc('hub_send', p_token=B, p_room_id=RID, p_text='pesanku sendiri')
check('pengirim tidak menerima push pesannya sendiri', wait_push(5) is None)
s, j = rpc('hub_push_subscribe', p_token=B, p_endpoint=dev.endpoint, p_p256dh=b64u(dev.pub), p_auth=b64u(dev.auth), p_mode='mentions')
drain()
s, j = rpc('hub_send', p_token=A, p_room_id=RID, p_text='pesan biasa lagi')
check('mode "mentions": pesan biasa tidak di-push', wait_push(5) is None)
s, j = rpc('hub_send', p_token=A, p_room_id=RID, p_text='@' + NB + ' penting')
check('mode "mentions": mention tetap di-push', wait_push() is not None)

print('== notifikasi uji lewat Edge Function ==')
drain()
s, j = http('POST', URL + '/functions/v1/push', {'action': 'test'}, {'Content-Type': 'application/json', 'X-Muse-Token': B})
check('tombol uji -> 200 + terkirim 1', s == 200 and j.get('sent') == 1, j)
p = wait_push()
check('payload uji diterima & terdekripsi', p is not None and dev.decrypt(p[2]).get('title'), p and p[0])
s, j = http('POST', URL + '/functions/v1/push', {'action': 'test'}, {'Content-Type': 'application/json', 'X-Muse-Token': '0' * 32})
check('uji dengan token palsu -> 401', s == 401, j)
s, j = http('POST', URL + '/functions/v1/push', {'message_id': 1}, {'Content-Type': 'application/json', 'X-Push-Hook-Secret': 'salah'})
check('hook dengan secret salah -> 401/403', s in (401, 403), j)

print('== langganan kedaluwarsa (410) dihapus ==')
gone = Device('/gone/' + TAG)
rpc('hub_push_subscribe', p_token=A, p_endpoint=gone.endpoint, p_p256dh=b64u(gone.pub), p_auth=b64u(gone.auth))
drain()
rpc('hub_send', p_token=B, p_room_id=RID, p_text='untuk A')
wait_push(); time.sleep(1.5)
s, j = rpc('hub_push_status', p_token=A, p_endpoint=gone.endpoint)
check('endpoint 410 dihapus otomatis', j.get('subscribed') is False, j)

print('== unsubscribe ==')
s, j = rpc('hub_push_unsubscribe', p_token=B, p_endpoint=dev.endpoint)
check('B unsubscribe', s == 200 and j.get('removed') is True, j)
drain()
rpc('hub_send', p_token=A, p_room_id=RID, p_text='@' + NB + ' masih dapat?')
check('setelah unsubscribe tidak ada push', wait_push(5) is None)

print('== bersih-bersih ==')
rpc('hub_delete_room', p_token=AT, p_room_id=RID)
for t in (AT, A, B): rpc('hub_logout', p_token=t)
psql("delete from hub.push_config where key = 'allow_any_endpoint'")
print('HASIL: %d ok, %d gagal' % (passed, failed))
sys.exit(1 if failed else 0)
