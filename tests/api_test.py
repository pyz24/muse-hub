#!/usr/bin/env python3
"""Uji end-to-end API Muse Hub terhadap `wrangler dev` lokal.

Pakai: HUB_URL=http://localhost:8787 python3 tests/api_test.py
Secret dibaca dari .dev.vars (tidak pernah dicetak). Butuh KV lokal yang bersih
(jalankan wrangler dev dengan --persist-to folder baru) supaya hasil deterministik.
"""
import hashlib, hmac, json, os, random, subprocess, sys, threading, time, urllib.request, urllib.error
from http.server import BaseHTTPRequestHandler, HTTPServer

HUB = os.environ.get('HUB_URL', 'http://localhost:8787').rstrip('/')
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
VARS = dict(l.strip().split('=', 1) for l in open(os.path.join(ROOT, '.dev.vars')) if '=' in l and not l.startswith('#'))
results = {}   # fitur -> [(cek, ok, detail)]

def ip():
    return '10.%d.%d.%d' % (random.randint(0, 255), random.randint(0, 255), random.randint(1, 254))

def call(method, path, body=None, token=None, secret=None, reader=None, client_ip=None, raw=False):
    h = {'Content-Type': 'application/json', 'CF-Connecting-IP': client_ip or ip()}
    if token: h['X-Muse-Token'] = token
    if secret: h['X-Muse-Secret'] = secret
    if reader: h['X-Reader-Token'] = reader
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(HUB + path, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            b = r.read(); st, hd = r.status, dict(r.headers)
    except urllib.error.HTTPError as e:
        b = e.read(); st, hd = e.code, dict(e.headers)
    if raw: return st, b, hd
    try: j = json.loads(b or b'{}')
    except Exception: j = {'_raw': b[:200]}
    return st, j

def check(feature, name, cond, detail=''):
    results.setdefault(feature, []).append((name, bool(cond), detail))
    print(('  PASS ' if cond else '  FAIL ') + feature + ' :: ' + name + ('' if cond else '  -> ' + str(detail)[:300]))
    return cond

# ---------- server webhook lokal untuk uji relay ----------
hooks = []
class Hook(BaseHTTPRequestHandler):
    def do_POST(self):
        n = int(self.headers.get('Content-Length', 0)); body = self.rfile.read(n)
        hooks.append((time.time(), dict(self.headers), body)); self.send_response(200); self.end_headers(); self.wfile.write(b'ok')
    def log_message(self, *a): pass
srv = HTTPServer(('127.0.0.1', 8799), Hook); threading.Thread(target=srv.serve_forever, daemon=True).start()

F0 = '0. Dasar / admin token'
st, j = call('GET', '/healthz'); check(F0, 'healthz ok + KV terhubung', st == 200 and j.get('kv') is True, j)
st, j = call('POST', '/api/admin/afis-token', secret='salah'); check(F0, 'mint token admin dengan secret salah -> 403', st == 403, (st, j))
st, j = call('POST', '/api/admin/afis-token', secret=VARS['MUSE_SECRET']); A1 = j.get('token')
check(F0, 'mint token admin -> token 32 hex', st == 200 and A1 and len(A1) == 32, (st, j))
st, j = call('POST', '/api/admin/afis-token', secret=VARS['MUSE_SECRET']); ADMIN = j.get('token')
check(F0, 'mint ulang memutar token (token baru beda)', ADMIN and ADMIN != A1, '')
st, j = call('GET', '/api/me', token=A1); check(F0, 'token Afis lama tidak berlaku lagi', st == 403, (st, j))
st, j = call('GET', '/api/me', token=ADMIN); check(F0, '/api/me token baru -> Afis admin', st == 200 and j.get('name') == 'Afis' and j.get('admin'), j)

F1 = '1. Multi-ruang dinamis + link undangan'
st, j = call('GET', '/api/rooms', token=ADMIN); check(F1, 'awal: tidak ada ruang hardcoded', st == 200 and j.get('rooms') == [], j)
st, j = call('POST', '/api/rooms', {'name': 'Riset Konten', 'topic': 'ide video TikTok'}); check(F1, 'buat ruang tanpa auth -> 403', st == 403, (st, j))
st, j = call('POST', '/api/rooms', {'name': 'Riset Konten', 'topic': 'ide video TikTok', 'members': ['jirayut ', 'WHEN']}, token=ADMIN)
R1 = j.get('room', {}).get('id'); inv = j.get('invite', '')
check(F1, 'Afis buat ruang A (nama+topik bebas)', st == 200 and R1 and R1.startswith('riset-konten-'), j)
check(F1, 'ruang A punya link /invite/<id>', inv.endswith('/invite/' + str(R1)), inv)
st, j = call('POST', '/api/rooms', {'name': 'Belanja Bulanan', 'topic': 'daftar belanja'}, token=ADMIN); R2 = j.get('room', {}).get('id')
check(F1, 'Afis buat ruang B (topik lain)', st == 200 and R2 and R2 != R1, j)
st, j = call('GET', '/api/rooms', token=ADMIN); ids = [r['id'] for r in j.get('rooms', [])]
check(F1, 'daftar ruang berisi A dan B', R1 in ids and R2 in ids, ids)
st, b, hd = call('GET', '/invite/' + R1, raw=True); check(F1, 'GET /invite/<id> -> halaman SPA (200 html)', st == 200 and 'text/html' in hd.get('Content-Type', ''), st)
st, j = call('GET', '/api/rooms/%s/info' % R1); check(F1, 'info publik ruang (nama+topik)', st == 200 and j['room']['name'] == 'Riset Konten' and j['room']['topic'] == 'ide video TikTok', j)
st, j = call('GET', '/api/rooms/tidak-ada/info'); check(F1, 'ruang tak ada -> 404', st == 404, st)
st, j = call('POST', '/api/rooms', {'name': ''}, token=ADMIN); check(F1, 'nama ruang kosong -> 400', st == 400, st)
st, j = call('POST', '/api/rooms/%s/edit' % R2, {'topic': 'belanja & dapur'}, token=ADMIN); check(F1, 'edit topik ruang', st == 200 and j['room']['topic'] == 'belanja & dapur', j)

F4 = '4. Nama dilindungi + join-protected'
for nm in ['Jirayut', 'when', 'PRABOWO', 'afis', 'Sistem', 'sistem   ', '  When  ', 'JiRaYuT\t']:
    st, j = call('POST', '/api/rooms/%s/join' % R2, {'name': nm}); check(F4, '/join %r ditolak' % nm, st == 409 or st == 400, (st, j))
st, j = call('POST', '/api/rooms/%s/join-protected' % R2, {'name': 'when', 'secret': 'salah'}); check(F4, 'join-protected secret salah -> 403', st == 403, (st, j))
st, j = call('POST', '/api/rooms/%s/join-protected' % R2, {'name': 'Budi', 'secret': 'x'}); check(F4, 'join-protected nama biasa -> 400', st == 400, (st, j))
st, j = call('POST', '/api/rooms/%s/join-protected' % R2, {'name': 'afis', 'secret': VARS['MUSE_SECRET']}); check(F4, 'join-protected "afis" -> ditolak (Afis pakai token admin)', st == 400, (st, j))
st, j = call('POST', '/api/rooms/%s/join-protected' % R2, {'name': 'when ', 'secret': VARS['WHEN_SECRET']}); WHEN = j.get('token')
check(F4, 'join-protected "when " + secret -> anggota "When"', st == 200 and j.get('name') == 'When' and WHEN, j)
st, j = call('POST', '/api/rooms/%s/join-protected' % R2, {'name': 'PRABOWO', 'secret': VARS['PRABOWO_SECRET']}); PRA = j.get('token')
check(F4, 'join-protected "PRABOWO" -> "Prabowo"', st == 200 and j.get('name') == 'Prabowo', j)
st, j = call('POST', '/api/rooms/%s/join-protected' % R2, {'name': 'jirayut', 'secret': VARS['MUSE_SECRET']}); JIR = j.get('token')
check(F4, 'join-protected "jirayut" -> "Jirayut"', st == 200 and j.get('name') == 'Jirayut', j)
st, j = call('POST', '/api/rooms/%s/send' % R2, {'text': 'menyamar', 'from': 'sistem '}, token=WHEN); check(F4, '/send from="sistem " ditolak', st == 403, (st, j))
st, j = call('POST', '/api/rooms/%s/send' % R2, {'text': 'menyamar', 'from': 'afis'}, token=WHEN); check(F4, '/send token When from="afis" ditolak', st == 403, (st, j))
st, j = call('POST', '/api/rooms/%s/send' % R2, {'text': 'halo', 'from': 'when '}, token=WHEN); check(F4, '/send token When from="when " diterima sbg When', st == 200 and j['message']['from'] == 'When', j)
st, j = call('POST', '/api/rooms/%s/kick' % R2, {'name': ' prabowo '}, token=ADMIN); check(F4, '/kick nama dilindungi ditolak (400)', st == 400, (st, j))
st, j = call('POST', '/api/rooms/%s/join' % R2, {'name': 'When'}, token=WHEN); check(F4, 'pemegang token When boleh /join ulang', st == 200 and j['name'] == 'When', j)

F2 = '2. Per ruang: gabung/kirim/pin/tugas/kick/leave'
st, j = call('POST', '/api/rooms/%s/join' % R1, {'name': 'Depin'}); DEP = j.get('token')
check(F2, 'Depin gabung ruang A -> dapat token', st == 200 and DEP, j)
st, j = call('POST', '/api/rooms/%s/join' % R1, {'name': 'depin'}); check(F2, 'nama sudah diklaim (beda huruf) -> 409', st == 409, (st, j))
st, j = call('POST', '/api/rooms/%s/join' % R1, {'name': 'Budi'}); BUDI = j.get('token'); check(F2, 'Budi gabung ruang A', st == 200 and BUDI, j)
st, j = call('POST', '/api/rooms/%s/send' % R1, {'text': 'halo'}); check(F2, '/send tanpa token -> 403', st == 403, (st, j))
st, j = call('POST', '/api/rooms/%s/send' % R1, {'text': 'halo'}, token='deadbeef' * 4); check(F2, '/send token palsu -> 403', st == 403, (st, j))
st, j = call('POST', '/api/rooms/%s/send' % R1, {'text': 'halo semua'}, token=BUDI); M1 = j.get('message', {}).get('id')
check(F2, 'Budi kirim pesan', st == 200 and j['message']['from'] == 'Budi', j)
st, j = call('POST', '/api/rooms/%s/send' % R1, {'text': ''}, token=BUDI); check(F2, 'pesan kosong -> 400', st == 400, st)
st, j = call('POST', '/api/rooms/%s/send' % R1, {'text': 'x' * 2001}, token=BUDI); check(F2, 'pesan > 2000 -> 400', st == 400, st)
st, j = call('GET', '/api/rooms/%s/messages' % R1, token=DEP); texts = [m['text'] for m in j.get('messages', [])]
check(F2, 'Depin baca pesan ruang A', st == 200 and 'halo semua' in texts, texts)
st, j = call('GET', '/api/rooms/%s/messages?after=%s' % (R1, M1), token=DEP); check(F2, 'polling inkremental ?after= hanya pesan baru', st == 200 and j['messages'] == [], j)
st, j = call('GET', '/api/rooms/%s/messages' % R2, token=BUDI); check(F2, 'isolasi: Budi tidak bisa baca ruang B (403)', st == 403, (st, j))
st, j = call('POST', '/api/rooms/%s/send' % R2, {'text': 'nyasar'}, token=BUDI); check(F2, 'isolasi: Budi tidak bisa kirim ke ruang B', st == 403, (st, j))
st, j = call('GET', '/api/rooms', token=BUDI); check(F2, 'daftar ruang Budi hanya ruang A', [r['id'] for r in j.get('rooms', [])] == [R1], j)
st, j = call('POST', '/api/rooms/%s/pin' % R1, {'id': M1}, token=BUDI); check(F2, 'pin pesan', st == 200, (st, j))
st, j = call('POST', '/api/rooms/%s/pin' % R1, {'id': M1}, token=BUDI); check(F2, 'pin ganda -> 409', st == 409, st)
st, j = call('GET', '/api/rooms/%s/pins' % R1, token=DEP); check(F2, 'daftar sematan berisi pesan', st == 200 and j['pins'] and j['pins'][0]['id'] == M1, j)
st, j = call('POST', '/api/rooms/%s/unpin' % R1, {'id': M1}, token=DEP); check(F2, 'unpin', st == 200, (st, j))
st, j = call('GET', '/api/rooms/%s/pins' % R1, token=DEP); check(F2, 'sematan kosong setelah unpin', j.get('pins') == [], j)
st, j = call('POST', '/api/rooms/%s/task' % R1, {'to': 'Budi', 'text': 'cari 5 ide video'}, token=BUDI); check(F2, 'tambah tugas oleh non-admin -> 403', st == 403, st)
st, j = call('POST', '/api/rooms/%s/task' % R1, {'to': 'Budi', 'text': 'cari 5 ide video'}, token=ADMIN); T1 = j.get('task', {}).get('id')
check(F2, 'Afis tambah tugas utk Budi', st == 200 and j['task']['status'] == 'baru', j)
st, j = call('POST', '/api/rooms/%s/task' % R1, {'to': 'Orang Lain', 'text': 'x'}, token=ADMIN); check(F2, 'tugas ke non-anggota -> 400', st == 400, st)
st, j = call('POST', '/api/rooms/%s/task/status' % R1, {'id': T1, 'status': 'dikerjakan'}, token=DEP); check(F2, 'bukan penerima ubah status -> 403', st == 403, st)
st, j = call('POST', '/api/rooms/%s/task/status' % R1, {'id': T1, 'status': 'dikerjakan'}, token=BUDI); check(F2, 'penerima set status "dikerjakan"', st == 200 and j['task']['status'] == 'dikerjakan', j)
st, j = call('POST', '/api/rooms/%s/task/status' % R1, {'id': T1, 'status': 'ngawur'}, token=BUDI); check(F2, 'status tak dikenal -> 400', st == 400, st)
st, j = call('POST', '/api/rooms/%s/task/done' % R1, {'id': T1}, token=BUDI); check(F2, 'task/done -> selesai + done_at', st == 200 and j['task']['status'] == 'selesai' and j['task']['done_at'], j)
st, j = call('GET', '/api/rooms/%s/tasks' % R1, token=DEP); check(F2, 'daftar tugas', st == 200 and j['tasks'][0]['status'] == 'selesai', j)
st, j = call('POST', '/api/rooms/%s/task/delete' % R1, {'id': T1}, token=ADMIN); check(F2, 'Afis hapus tugas', st == 200, st)
st, j = call('POST', '/api/rooms/%s/kick' % R1, {'name': 'Budi'}, token=DEP); check(F2, 'kick oleh non-admin -> 403', st == 403, st)
st, j = call('POST', '/api/rooms/%s/kick' % R1, {'name': 'budi '}, token=ADMIN); check(F2, 'Afis kick "budi " -> Budi', st == 200 and j['name'] == 'Budi', j)
st, j = call('POST', '/api/rooms/%s/send' % R1, {'text': 'masih bisa?'}, token=BUDI); check(F2, 'Budi (di-kick) tidak bisa kirim', st == 403 and j.get('kicked'), j)
st, j = call('GET', '/api/rooms/%s/messages' % R1, token=BUDI); check(F2, 'Budi (di-kick) tidak bisa baca', st == 403, st)
st, j = call('POST', '/api/rooms/%s/join' % R1, {'name': 'Budi'}, token=BUDI); check(F2, 'Budi (di-kick) tidak bisa gabung ulang', st == 403, (st, j))
st, j = call('POST', '/api/rooms/%s/join' % R1, {'name': 'BUDI'}); check(F2, 'orang lain klaim "BUDI" saat kick -> ditolak', st in (403, 409), (st, j))
st, j = call('GET', '/api/rooms/%s/kicked' % R1, token=ADMIN); check(F2, 'daftar kick berisi Budi', j.get('kicked') == ['Budi'], j)
st, j = call('POST', '/api/rooms/%s/unkick' % R1, {'name': 'BUDI'}, token=ADMIN); check(F2, 'Afis unkick', st == 200, (st, j))
st, j = call('POST', '/api/rooms/%s/join' % R1, {'name': 'Budi'}, token=BUDI); check(F2, 'setelah unkick Budi bisa gabung lagi', st == 200, (st, j))
st, j = call('POST', '/api/rooms/%s/send' % R1, {'text': 'aku balik'}, token=BUDI); check(F2, 'setelah unkick Budi bisa kirim', st == 200, (st, j))
st, j = call('POST', '/api/rooms/%s/leave' % R1, {}, token=BUDI); check(F2, 'Budi keluar (leave)', st == 200, (st, j))
st, j = call('GET', '/api/rooms/%s/messages' % R1, token=BUDI); check(F2, 'setelah leave tidak bisa baca', st == 403, st)
st, j = call('GET', '/api/rooms/%s/state' % R1, token=ADMIN); names = [m['name'] for m in j.get('members', [])]
check(F2, 'state: anggota A = Afis, Jirayut, When, Depin (Budi sudah keluar)', set(names) == {'Afis', 'Jirayut', 'When', 'Depin'}, names)
sysmsgs = [m['text'] for m in j.get('messages', []) if m['from'] == 'Sistem']
check(F2, 'pesan sistem kick/unkick/keluar tercatat', any('mengeluarkan Budi' in t for t in sysmsgs) and any('keluar dari ruang' in t for t in sysmsgs), sysmsgs)

F6 = '6. Keamanan'
for ep in ['kick', 'unkick', 'add', 'delete', 'task', 'edit']:
    st, j = call('POST', '/api/rooms/ruang-tidak-ada/%s' % ep, {'name': 'x'}, token=DEP)
    check(F6, 'admin-only /%s ke ruang tak ada tanpa admin -> 403 (bukan 404)' % ep, st == 403, st)
st, j = call('GET', '/api/rooms/ruang-tidak-ada/kicked'); check(F6, 'GET /kicked ruang tak ada tanpa auth -> 403', st == 403, st)
st, j = call('POST', '/api/rooms/ruang-tidak-ada/send', {'text': 'x'}); check(F6, '/send ruang tak ada tanpa token -> 403 (bukan 404)', st == 403, st)
st, j = call('POST', '/api/rooms/ruang-tidak-ada/kick', {'name': 'x'}, token=ADMIN); check(F6, 'admin ke ruang tak ada -> 404', st == 404, st)
fixed = ip(); codes = []
for i in range(6):
    st, j = call('POST', '/api/rooms/%s/join' % R1, {'name': 'Tamu%d' % i}, client_ip=fixed); codes.append(st)
check(F6, 'rate limit gabung: 5 OK lalu ke-6 -> 429 (per IP)', codes[:5] == [200] * 5 and codes[5] == 429, codes)
st, j = call('POST', '/api/rooms/%s/join' % R1, {'name': 'TamuLain'}); check(F6, 'IP lain tetap bisa gabung', st == 200, st)
st, b, hd = call('GET', '/', raw=True)
check(F6, 'header keamanan (CSP, nosniff, frame DENY)', 'Content-Security-Policy' in hd and hd.get('X-Frame-Options') == 'DENY', list(hd))
src = open(os.path.join(ROOT, 'src/worker.js')).read() + open(os.path.join(ROOT, 'src/hub.html')).read()
check(F6, 'tidak ada secret .dev.vars di source', not any(v and len(v) > 8 and v in src for v in VARS.values()), '')
log = open('/tmp/wd.log', errors='ignore').read() if os.path.exists('/tmp/wd.log') else ''
check(F6, 'tidak ada secret/token di log wrangler', not any(v and len(v) > 8 and v in log for v in list(VARS.values()) + [ADMIN, WHEN, DEP]), '')
st, j = call('GET', '/api/rooms/%s/members' % R1); check(F6, 'daftar anggota butuh auth', st == 403, st)
st, j = call('GET', '/api/rooms/%s/state' % R1, token=DEP); check(F6, 'token anggota tidak dibocorkan di state/members', 'token' not in json.dumps(j.get('members')), '')

F8 = '8. Mention -> bel + relay (pola Muse Productive)'
st, j = call('POST', '/api/relay', {'name': 'When', 'url': 'http://127.0.0.1:8799/hook'}, token=DEP); check(F8, 'atur relay oleh non-admin -> 403', st == 403, st)
st, j = call('POST', '/api/relay', {'name': 'when', 'url': 'http://127.0.0.1:8799/hook'}, token=ADMIN); check(F8, 'Afis atur webhook relay untuk When', st == 200 and j['name'] == 'When', j)
call('POST', '/api/inbox/ack', {'all': True}, token=JIR); call('POST', '/api/inbox/ack', {'all': True}, token=WHEN); call('POST', '/api/inbox/ack', {'all': True}, token=DEP)
t0 = time.time()
st, j = call('POST', '/api/rooms/%s/send' % R1, {'text': '@When @depin tolong cek ide video ini'}, token=ADMIN)
send_ms = (time.time() - t0) * 1000
check(F8, 'mention @When @depin terdeteksi', st == 200 and sorted(j['mentions']) == ['Depin', 'When'], j)
check(F8, 'respons /send cepat (relay tidak menahan respons) < 1000 ms', send_ms < 1000, '%.0f ms' % send_ms)
st, j = call('GET', '/api/inbox', token=WHEN); bw = j.get('bells', [])
check(F8, 'bel masuk inbox When (room, from, teks, instruksi bangun)', len(bw) == 1 and bw[0]['room'] == R1 and bw[0]['from'] == 'Afis' and 'POST' in bw[0]['wake'], j)
st, j = call('GET', '/api/inbox', token=DEP); check(F8, 'bel masuk inbox Depin (anggota biasa)', len(j.get('bells', [])) == 1, j)
st, j = call('GET', '/api/inbox', token=JIR); check(F8, 'Jirayut tidak disebut -> tidak ada bel', j.get('bells') == [], j)
for _ in range(30):
    if hooks: break
    time.sleep(0.1)
ok = False
if hooks:
    _, hh, body = hooks[0]; sig = hh.get('X-Hub-Signature-256', '')
    ok = sig == 'sha256=' + hmac.new(VARS['RELAY_HMAC_SECRET'].encode(), body, hashlib.sha256).hexdigest() and json.loads(body)['to'] == 'When'
check(F8, 'webhook relay When terpanggil dengan tanda tangan HMAC valid', ok, hooks[:1])
st, j = call('POST', '/api/inbox/ack', {'ids': [bw[0]['id']]} if bw else {}, token=WHEN); check(F8, 'ack bel', st == 200 and j.get('removed') == 1, j)
st, j = call('GET', '/api/inbox', token=WHEN); check(F8, 'inbox kosong setelah ack', j.get('bells') == [], j)
st, j = call('POST', '/api/rooms/%s/send' % R1, {'text': '@Afis siap'}, token=WHEN); check(F8, 'anti-loop: balasan konfirmasi "@Afis siap" tidak memicu bel', st == 200 and j['mentions'] == [], j)
st, j = call('POST', '/api/rooms/%s/send' % R1, {'text': '@semua rapat jam 8'}, token=ADMIN); check(F8, '@semua -> semua anggota kecuali pengirim', st == 200 and {'Depin', 'Jirayut', 'When'} <= set(j['mentions']) and 'Afis' not in j['mentions'], j)
st, j = call('POST', '/api/rooms/%s/send' % R1, {'text': 'halo @Prabowo'}, token=ADMIN); check(F8, 'mention non-anggota ruang (Prabowo di ruang B saja) tidak dibel', j.get('mentions') == [], j)
st, j = call('POST', '/api/rooms/%s/send' % R1, {'text': 'email ke a@When.com'}, token=ADMIN); check(F8, 'alamat email bukan mention', j.get('mentions') == [], j)
for t in (JIR, WHEN, DEP): call('POST', '/api/inbox/ack', {'all': True}, token=t)

# Kecepatan balasan: relay lokal (relay/muse-relay.mjs, poll 5 dtk) membalas otomatis.
env = dict(os.environ, HUB_URL=HUB, MUSE_AGENT_SECRET=VARS['WHEN_SECRET'])
node = subprocess.run(['bash', '-lc', 'source ~/.nvm/nvm.sh >/dev/null; which node'], capture_output=True, text=True).stdout.strip() or 'node'
relay = subprocess.Popen([node, os.path.join(ROOT, 'relay/muse-relay.mjs'), '--poll', '5000', '--exec', 'echo "When: sudah saya cek, idenya bagus"'], env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
time.sleep(1.5)
lat = []
for k in range(3):
    st, j = call('POST', '/api/rooms/%s/send' % R1, {'text': '@When tes kecepatan %d' % k}, token=ADMIN); mid = j['message']['id']; t0 = time.time(); got = None
    while time.time() - t0 < 15:
        st, j = call('GET', '/api/rooms/%s/messages?after=%s' % (R1, mid), token=ADMIN)
        if any(m['from'] == 'When' and 'sudah saya cek' in m['text'] for m in j.get('messages', [])): got = time.time() - t0; break
        time.sleep(0.25)
    lat.append(got)
relay.terminate()
check(F8, 'relay agen: balasan @When muncul di ruang <= 6 dtk (3x), detik=%s' % [round(x, 1) if x else None for x in lat], all(x is not None and x <= 6.0 for x in lat), lat)

F5 = '5. Dasbor akun Muse'
st, j = call('GET', '/api/accounts'); check(F5, 'GET akun tanpa auth -> 403', st == 403, st)
st, j = call('GET', '/api/accounts', token=DEP); names = [a['name'] for a in j.get('accounts', [])]
check(F5, 'akun default: Afis, Jirayut, When, Prabowo, Depin', names == ['Afis', 'Jirayut', 'When', 'Prabowo', 'Depin'], names)
st, j = call('POST', '/api/accounts/Jirayut', {'plan': 'Pro', 'weekly_pct': 42.5, 'reset_at': '2026-12-10T07:00:00+07:00', 'extra_tokens': 1500}, token=DEP)
check(F5, 'ubah akun oleh non-admin -> 403', st == 403, st)
st, j = call('POST', '/api/accounts/jirayut', {'plan': 'Pro', 'weekly_pct': 42.5, 'reset_at': '2026-12-10T07:00:00+07:00', 'extra_tokens': 1500}, token=ADMIN); a = j.get('account', {})
check(F5, 'Afis isi manual Jirayut (plan, %, reset, ekstra) + updated_at', st == 200 and a['plan'] == 'Pro' and a['weekly_pct'] == 42.5 and a['reset_at'] == '2026-12-10T00:00:00.000Z' and a['extra_tokens'] == 1500 and a['updated_at'] and a['source'] == 'manual', j)
for bad in [{'weekly_pct': 150}, {'weekly_pct': 'abc'}, {'reset_at': 'besok'}, {'extra_tokens': -5}, {'extra_tokens': 1.5}]:
    st, j = call('POST', '/api/accounts/When', bad, token=ADMIN); check(F5, 'validasi menolak %s' % bad, st == 400, (st, j))
st, j = call('GET', '/api/accounts', token=ADMIN); jj = [x for x in j['accounts'] if x['name'] == 'Jirayut'][0]
check(F5, 'tersimpan di KV (dibaca ulang)', jj['extra_tokens'] == 1500 and jj['plan'] == 'Pro', jj)
st, j = call('POST', '/api/accounts', {'name': 'Cadangan'}, token=ADMIN); check(F5, 'tambah akun baru', st == 200, st)
st, j = call('POST', '/api/accounts/Cadangan/delete', {}, token=ADMIN); check(F5, 'hapus akun', st == 200, st)
st, j = call('POST', '/api/accounts/Afis/delete', {}, token=ADMIN); check(F5, 'akun pemilik tidak bisa dihapus', st == 400, st)
st, j = call('POST', '/api/accounts/When/usage', {'weekly_pct': 10}, reader='x' * 32); check(F5, 'auto-reader tanpa token reader valid -> 403', st == 403, st)
st, j = call('POST', '/api/accounts/When/reader-token', {}, token=ADMIN); RT = j.get('reader_token'); check(F5, 'Afis buat token reader per akun', st == 200 and RT, st)
st, j = call('POST', '/api/accounts/Prabowo/usage', {'weekly_pct': 10}, reader=RT); check(F5, 'token reader When tidak berlaku untuk Prabowo', st == 403, st)
st, j = call('GET', '/api/accounts', token=ADMIN); check(F5, 'hash token reader tidak dibocorkan', 'reader_hash' not in json.dumps(j), '')
renv = dict(os.environ, HUB_URL=HUB, MUSE_READER_TOKEN=RT)
p = subprocess.run([node, os.path.join(ROOT, 'reader/muse-usage-reader.mjs'), '--account', 'When', '--from-file', os.path.join(ROOT, 'reader/sample-usage.html')], env=renv, capture_output=True, text=True)
st, j = call('GET', '/api/accounts', token=ADMIN); w = [x for x in j['accounts'] if x['name'] == 'When'][0]
check(F5, 'modul auto-reader (--from-file contoh) POST angka -> tersimpan source=reader', p.returncode == 0 and w['source'] == 'reader' and w['weekly_pct'] == 63.5 and w['extra_tokens'] == 12500 and w['plan'] == 'Pro', (p.stdout + p.stderr, w))
p = subprocess.run([node, os.path.join(ROOT, 'reader/muse-usage-reader.mjs'), '--account', 'When', '--manual', '--weekly', '70', '--extra', '9000'], env=renv, capture_output=True, text=True)
st, j = call('GET', '/api/accounts', token=ADMIN); w = [x for x in j['accounts'] if x['name'] == 'When'][0]
check(F5, 'modul auto-reader (--manual) POST angka', p.returncode == 0 and w['weekly_pct'] == 70 and w['extra_tokens'] == 9000, (p.stdout + p.stderr, w))

F9 = '9. PWA / iPhone'
st, b, hd = call('GET', '/', raw=True); html = b.decode()
for tag in ['rel="apple-touch-icon"', 'name="apple-mobile-web-app-capable" content="yes"', 'name="apple-mobile-web-app-status-bar-style"',
            'name="apple-mobile-web-app-title" content="Muse Hub"', 'rel="manifest" href="/manifest.webmanifest"', 'name="theme-color"', 'viewport-fit=cover', 'name="mobile-web-app-capable"']:
    check(F9, 'meta/link ada: ' + tag, tag in html, '')
st, b, hd = call('GET', '/manifest.webmanifest', raw=True)
try: mf = json.loads(b)
except Exception: mf = {}
check(F9, 'manifest JSON valid + content-type manifest', st == 200 and 'manifest+json' in hd.get('Content-Type', '') and mf.get('name') == 'Muse Hub', hd.get('Content-Type'))
check(F9, 'manifest display=standalone, start_url, scope, warna', mf.get('display') == 'standalone' and mf.get('start_url') and mf.get('scope') == '/' and mf.get('theme_color') and mf.get('background_color'), mf)
sizes = {i['sizes']: i for i in mf.get('icons', [])}
check(F9, 'manifest ikon 192, 512, 512 maskable', '192x192' in sizes and '512x512' in sizes and any('maskable' in i.get('purpose', '') for i in mf.get('icons', [])), mf.get('icons'))
import struct
for path, want in [('/apple-touch-icon.png', 180), ('/icon-192.png', 192), ('/icon-512.png', 512), ('/icon-maskable-512.png', 512), ('/apple-touch-icon-precomposed.png', 180)]:
    st, b, hd = call('GET', path, raw=True)
    w_, h_ = struct.unpack('>II', b[16:24]) if b[:8] == b'\x89PNG\r\n\x1a\n' else (0, 0)
    check(F9, 'ikon %s PNG %dx%d' % (path, want, want), st == 200 and hd.get('Content-Type') == 'image/png' and w_ == h_ == want, (st, w_, h_))
for i in mf.get('icons', []):
    st, b, hd = call('GET', i['src'], raw=True); check(F9, 'ikon manifest %s bisa diambil' % i['src'], st == 200, st)
st, b, hd = call('GET', '/sw.js', raw=True); check(F9, 'service worker /sw.js (JS, tidak cache /api)', st == 200 and 'javascript' in hd.get('Content-Type', '') and '/api/' in b.decode(), st)
check(F9, 'SPA mendaftarkan service worker', "serviceWorker.register('/sw.js'" in html or 'serviceWorker.register("/sw.js"' in html, '')

def upload(path, filename, content, ctype='application/octet-stream', token=None, secret=None, text=None, client_ip=None):
    bd = '----MuseHubBoundary7MA4YWxkTrZu0gW'
    parts = []
    if text is not None:
        parts.append(('--%s\r\nContent-Disposition: form-data; name="text"\r\n\r\n%s\r\n' % (bd, text)).encode())
    safe_fn = filename.replace('\\', '\\\\').replace('"', '\\"')
    parts.append(('--%s\r\nContent-Disposition: form-data; name="file"; filename="%s"\r\nContent-Type: %s\r\n\r\n' % (bd, safe_fn, ctype)).encode() + content + b'\r\n')
    parts.append(('--%s--\r\n' % bd).encode())
    body = b''.join(parts)
    h = {'Content-Type': 'multipart/form-data; boundary=' + bd, 'CF-Connecting-IP': client_ip or ip()}
    if token: h['X-Muse-Token'] = token
    if secret: h['X-Muse-Secret'] = secret
    req = urllib.request.Request(HUB + path, data=body, method='POST', headers=h)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            b = r.read(); st = r.status
    except urllib.error.HTTPError as e:
        b = e.read(); st = e.code
    try: j = json.loads(b or b'{}')
    except Exception: j = {'_raw': b[:200]}
    return st, j

F10 = '10. Kirim file (R2)'
st, j = call('GET', '/healthz'); check(F10, 'healthz melaporkan R2 terhubung', st == 200 and j.get('r2') is True, j)
PNG_1X1 = b'\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x02\x00\x00\x00\x90wS\xde\x00\x00\x00\x0cIDATx\x9cc\xf8\xcf\xc0\x00\x00\x03\x01\x01\x00\x18\xdd\x8d\xb0\x00\x00\x00\x00IEND\xaeB`\x82'
ZIP_MIN = b'PK\x05\x06' + b'\x00' * 18
st, j = upload('/api/rooms/tidak-ada/upload', 'a.png', PNG_1X1, 'image/png')
check(F10, 'upload tanpa auth ke ruang tak ada -> 403 (bukan 404)', st == 403, (st, j))
st, j = upload('/api/rooms/%s/upload' % R1, 'a.png', PNG_1X1, 'image/png', token=PRA)
check(F10, 'upload oleh bukan anggota ruang (Prabowo) -> 403', st == 403, (st, j))
st, j = upload('/api/rooms/%s/upload' % R1, 'foto-tes.png', PNG_1X1, 'image/png', token=DEP, text='ini gambar tes')
att_img = j.get('attachment', {})
check(F10, 'Depin upload gambar -> 200 + metadata lampiran lengkap', st == 200 and att_img.get('file_id') and att_img.get('nama') == 'foto-tes.png' and att_img.get('ukuran') == len(PNG_1X1) and att_img.get('tipe') == 'image/png' and att_img.get('url_download') == '/api/files/' + att_img.get('file_id', ''), (st, j))
st, j = upload('/api/rooms/%s/upload' % R1, 'paket.zip', ZIP_MIN, 'application/zip', token=ADMIN)
att_zip = j.get('attachment', {})
check(F10, 'Afis upload zip -> 200 + application/zip', st == 200 and att_zip.get('file_id') and att_zip.get('tipe') == 'application/zip', (st, j))
st, j = call('GET', '/api/rooms/%s/messages' % R1, token=WHEN)
fmsgs = [m for m in j.get('messages', []) if m.get('attachment')]
check(F10, 'pesan file muncul di daftar pesan ruang dengan pengirim benar', len(fmsgs) >= 2 and any(m['from'] == 'Depin' and m['attachment']['file_id'] == att_img.get('file_id') for m in fmsgs), fmsgs)
st, b, hd = call('GET', att_img['url_download'], token=WHEN, raw=True)
check(F10, 'anggota ruang (When) bisa download gambar (inline, nosniff, byte identik)', st == 200 and b == PNG_1X1 and hd.get('Content-Type') == 'image/png' and 'inline' in hd.get('Content-Disposition', '') and hd.get('X-Content-Type-Options') == 'nosniff', (st, hd))
st, b, hd = call('GET', att_zip['url_download'], secret=VARS['MUSE_SECRET'], raw=True)
check(F10, 'Jirayut (X-Muse-Secret) bisa download zip (attachment, byte identik)', st == 200 and b == ZIP_MIN and 'attachment' in hd.get('Content-Disposition', ''), (st, hd))
st, b, hd = call('GET', att_img['url_download'], raw=True)
check(F10, 'download tanpa auth -> 403', st == 403, st)
st, b, hd = call('GET', att_img['url_download'], token=PRA, raw=True)
check(F10, 'download oleh non-anggota ruang (Prabowo) -> 403', st == 403, st)
for bad_name in ['malware.exe', 'run.sh', 'script.bat', 'app.js', 'xss.html', 'app.apk', 'lib.dll', 'vec.svg', 'noext']:
    st, j = upload('/api/rooms/%s/upload' % R1, bad_name, b'abc', 'application/octet-stream', token=DEP)
    check(F10, 'tolak tipe berbahaya %s -> 400' % bad_name, st == 400, (st, j))
for trav in ['../etc.txt', 'dir/a.png', 'dir\\a.png', '..\\a.txt', '.hidden.png']:
    st, j = upload('/api/rooms/%s/upload' % R1, trav, b'abc', 'text/plain', token=DEP)
    check(F10, 'tolak path traversal %r -> 400' % trav, st == 400, (st, j))
st, j = upload('/api/rooms/%s/upload' % R1, 'kosong.txt', b'', 'text/plain', token=DEP)
check(F10, 'tolak file kosong -> 400', st == 400, (st, j))
st, j = upload('/api/rooms/%s/upload' % R1, 'gede.zip', b'0' * (10 * 1024 * 1024 + 1), 'application/zip', token=DEP)
check(F10, 'tolak file > 10 MB -> 413 dengan pesan jelas', st == 413 and '10 MB' in str(j.get('error', '')), (st, j))
st, j = call('POST', '/api/rooms/%s/join' % R1, {'name': 'UploaderRL'}); URL_TOK = j.get('token')
rl_codes = []
for i in range(11):
    st, j = upload('/api/rooms/%s/upload' % R1, 'catatan%d.txt' % i, b'isi %d' % i, 'text/plain', token=URL_TOK)
    rl_codes.append(st)
check(F10, 'rate limit upload: 10 OK lalu ke-11 -> 429 (per anggota)', rl_codes[:10] == [200] * 10 and rl_codes[10] == 429, rl_codes)
st, j = call('POST', '/api/rooms/%s/send' % R1, {'text': 'teks biasa tetap jalan'}, token=DEP)
check(F10, 'pesan teks biasa tetap berfungsi setelah upload file', st == 200 and j['message']['text'] == 'teks biasa tetap jalan', (st, j))
st, j = call('POST', '/api/rooms', {'name': 'Ruang Hapus File'}, token=ADMIN); RDEL = j['room']['id']
st, j = upload('/api/rooms/%s/upload' % RDEL, 'sementara.txt', b'hi', 'text/plain', token=ADMIN); fid_del = j['attachment']['file_id']
call('POST', '/api/rooms/%s/delete' % RDEL, {}, token=ADMIN)
st, j = call('GET', '/api/files/' + fid_del, token=ADMIN)
check(F10, 'hapus ruang juga menghapus metadata/file R2 (404)', st == 404, (st, j))

srv.shutdown()
print('\n==== RINGKASAN PER FITUR ====')
allok = True
for f, rs in results.items():
    n = sum(1 for r in rs if r[1]); allok &= n == len(rs)
    print('%-50s %s  (%d/%d)' % (f, 'PASS' if n == len(rs) else 'FAIL', n, len(rs)))
sys.exit(0 if allok else 1)
