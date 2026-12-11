#!/usr/bin/env python3
"""Uji end-to-end fitur Pro Muse Hub (Brief 1 + Brief 2) terhadap wrangler dev lokal."""
import base64, json, os, random, sys, urllib.request, urllib.error

HUB = os.environ.get('HUB_URL', 'http://localhost:8787').rstrip('/')
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
VARS = dict(l.strip().split('=', 1) for l in open(os.path.join(ROOT, '.dev.vars')) if '=' in l and not l.startswith('#'))
fails = 0
passes = 0

def ip():
    return '10.%d.%d.%d' % (random.randint(0, 255), random.randint(0, 255), random.randint(1, 254))

def call(method, path, body=None, token=None, secret=None, reader=None, raw=False):
    h = {'Content-Type': 'application/json', 'CF-Connecting-IP': ip()}
    if token: h['X-Muse-Token'] = token
    if secret: h['X-Muse-Secret'] = secret
    if reader: h['X-Reader-Token'] = reader
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(HUB + path, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=25) as r:
            b = r.read(); st, hd = r.status, dict(r.headers)
    except urllib.error.HTTPError as e:
        b = e.read(); st, hd = e.code, dict(e.headers)
    if raw: return st, b, hd
    try: j = json.loads(b or b'{}')
    except Exception: j = {'_raw': b[:200].decode('utf-8', 'replace')}
    return st, j

def check(name, cond, detail=''):
    global fails, passes
    if cond: passes += 1; print('  PASS  ' + name)
    else: fails += 1; print('  FAIL  ' + name + '  -> ' + str(detail)[:300])

# Bootstrap admin token
st, j = call('POST', '/api/admin/afis-token', secret=VARS['MUSE_SECRET'])
ADMIN = j.get('token')
check('bootstrap admin token', st == 200 and ADMIN, j)

# 1. LIVE TOKEN — real reachability probe to https://muse.ai/ Server Action (no fake numbers!)
st, j = call('POST', '/api/accounts/Afis/sync', {'probe': True}, token=ADMIN)
check('live sync probe ke Server Action muse.ai terjangkau (HTTP 401/403 auth_required, tanpa angka palsu)',
      st == 200 and j.get('reachable') is True and j.get('http_status') in (401, 403) and j.get('sync_status') == 'auth_required'
      and j.get('account', {}).get('weekly_pct') is None and j.get('account', {}).get('extra_tokens') is None, j)

# Reader-token live push + IP telemetry
st, j = call('POST', '/api/accounts/Jirayut/reader-token', {}, token=ADMIN)
RTOK = j.get('reader_token')
check('buat reader token Jirayut', st == 200 and RTOK, j)
st, j = call('POST', '/api/accounts/Jirayut/usage', {
    'plan': 'Pro', 'weekly_pct': 41.5, 'extra_tokens': 8200,
    'ip': '36.80.1.2', 'country': 'ID', 'asn': 7713, 'org': 'PT Telekomunikasi Indonesia'
}, reader=RTOK)
check('auto-reader kirim saldo live + IP residensial',
      st == 200 and j['account']['source'] == 'reader' and j['account']['weekly_pct'] == 41.5
      and j['account']['extra_tokens'] == 8200 and j['account']['is_datacenter'] is False and j['account']['online'] is True, j)

# 2. PRO DASHBOARD — IP + Datacenter / Cloudflare warning badge (read-only, no VPN)
st, j = call('POST', '/api/accounts/When/ip', {'ip': '104.16.0.1', 'country': 'US', 'asn': 13335, 'org': 'Cloudflare, Inc.'}, token=ADMIN)
check('deteksi IP Cloudflare -> warning badge is_cloudflare & is_datacenter',
      st == 200 and j['account']['is_cloudflare'] is True and j['account']['is_datacenter'] is True, j)
st, j = call('GET', '/api/net-check', token=ADMIN)
check('GET /api/net-check read-only', st == 200 and j.get('ok') is True, j)

# 3. YOLO MODE + ACTIVITY LOG + ROOM STOP
st, j = call('POST', '/api/rooms', {'name': 'RUANG 100 JT PRO', 'topic': 'produksi konten', 'members': ['Jirayut', 'When', 'Prabowo']}, token=ADMIN)
RID = j.get('room', {}).get('id')
check('buat ruang uji', st == 200 and RID, j)
st, j = call('POST', '/api/accounts/When/yolo', {'enabled': True}, token=ADMIN)
check('aktifkan Yolo Mode 24/7 untuk When', st == 200 and j['account']['yolo_mode'] is True, j)

# 4. WORK BOARDS + SCHEDULER + YOLO AUTO-APPROVE
st, j = call('POST', '/api/rooms/%s/task' % RID, {
    'to': 'When', 'text': 'Upload 10 video Stok Konten', 'board': 'stok-konten',
    'pending_decision': True, 'due_at': '2026-12-20T12:00:00Z', 'remind_at': '2026-12-20T10:00:00Z'
}, token=ADMIN)
T1 = j.get('task', {})
check('tugas pending_decision pada akun Yolo ON -> otomatis auto-approved',
      st == 200 and T1.get('pending_decision') is False and T1.get('auto_approved_by') == 'When'
      and T1.get('board') == 'stok-konten' and T1.get('due_at') == '2026-12-20T12:00:00.000Z', j)

# Stop button pauses room so next pending_decision is NOT auto-approved
st, j = call('POST', '/api/rooms/%s/pause' % RID, {'paused': True}, token=ADMIN)
check('tombol Stop menjeda ruang', st == 200 and j.get('paused') is True, j)
st, j = call('POST', '/api/rooms/%s/task' % RID, {
    'to': 'When', 'text': 'Upload Microstock batch 2', 'board': 'microstock', 'pending_decision': True
}, token=ADMIN)
T2 = j.get('task', {})
check('saat ruang Stop, pending_decision menunggu persetujuan manual', st == 200 and T2.get('pending_decision') is True, j)
st, j = call('POST', '/api/rooms/%s/task/approve' % RID, {'id': T2['id']}, token=ADMIN)
check('setujui tugas manual -> pending_decision=False', st == 200 and j['task']['pending_decision'] is False, j)
st, j = call('POST', '/api/rooms/%s/task/remind' % RID, {'id': T1['id']}, token=ADMIN)
check('kirim pengingat tugas (scheduler)', st == 200 and j['task']['reminded'] is True, j)
st, j = call('POST', '/api/rooms/%s/task/status' % RID, {'id': T1['id'], 'status': 'done'}, token=ADMIN)
check('alias status "done" -> "selesai"', st == 200 and j['task']['status'] == 'selesai', j)
call('POST', '/api/rooms/%s/pause' % RID, {'paused': False}, token=ADMIN)

# Yolo log contains enable + auto-approve
st, j = call('GET', '/api/yolo/log', token=ADMIN)
check('log aktivitas Yolo mencatat auto_approve_task',
      st == 200 and any(x.get('action') == 'auto_approve_task' and x.get('account') == 'When' for x in j.get('log', [])), j)

# 5. GROUP CHAT CONTROLS + VIDEO/FILE UPLOAD + WORK GALLERY
png_1x1 = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=')
mp4_hdr = b'\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2mp41'
st, j = call('POST', '/api/rooms/%s/upload' % RID, {'name': 'thumb.png', 'mime': 'image/png', 'data_base64': base64.b64encode(png_1x1).decode(), 'caption': 'hasil render @When'}, token=ADMIN)
check('upload gambar valid (magic bytes PNG)', st == 200 and j['message']['file']['mime'] == 'image/png', j)
st, j = call('POST', '/api/rooms/%s/upload' % RID, {'name': 'clip.mp4', 'mime': 'video/mp4', 'data_base64': base64.b64encode(mp4_hdr).decode(), 'caption': 'video stok'}, token=ADMIN)
VID_URL = j.get('message', {}).get('file', {}).get('url', '')
check('upload video MP4 valid + signed URL (tanpa ?tok=)', st == 200 and j['message']['file']['mime'] == 'video/mp4' and VID_URL.startswith('/api/files/') and 'exp=' in VID_URL and 'sig=' in VID_URL and 'tok=' not in VID_URL, j)
st, b, hd = call('GET', VID_URL + '&dl=1', raw=True)
check('unduh video via signed URL tanpa header token login', st == 200 and b == mp4_hdr and 'attachment' in hd.get('Content-Disposition', ''), (st, hd))
base_vid = VID_URL.split('?')[0]
st_tok, _, _ = call('GET', base_vid + '?tok=' + ADMIN, raw=True)
check('query ?tok= ditolak 403 (token login tidak berlaku di URL)', st_tok == 403, st_tok)
st, j = call('POST', '/api/rooms/%s/upload' % RID, {'name': 'evil.png', 'mime': 'image/png', 'data_base64': base64.b64encode(b'<script>alert(1)</script>').decode()}, token=ADMIN)
check('file palsu (.png isi HTML/script) ditolak 400', st == 400, (st, j))

st, j = call('GET', '/api/rooms/%s/gallery' % RID, token=ADMIN)
check('Galeri Karya memuat foto & video ruang', st == 200 and j.get('count') == 2 and {x['kind'] for x in j['items']} == {'image', 'video'}, j)

st, j = call('POST', '/api/rooms/%s/report' % RID, {'post': True}, token=ADMIN)
check('tombol Laporan memposting ringkasan kesiapan + papan kerja', st == 200 and 'LAPORAN' in j.get('summary', '') and 'akun' in j.get('summary', ''), j)

# 6. CHAT ARCHIVE & SEARCH + EXPORT (JSON & CSV)
st, j = call('GET', '/api/rooms/%s/search?q=render' % RID, token=ADMIN)
check('pencarian arsip menemukan pesan "render"', st == 200 and j.get('total', 0) >= 1, j)
st, b, hd = call('GET', '/api/rooms/%s/export?format=json' % RID, token=ADMIN, raw=True)
check('ekspor arsip JSON valid', st == 200 and 'application/json' in hd.get('Content-Type', '') and json.loads(b).get('count', 0) >= 3, st)
st, b, hd = call('GET', '/api/rooms/%s/export?format=csv' % RID, token=ADMIN, raw=True)
check('ekspor arsip CSV valid', st == 200 and 'text/csv' in hd.get('Content-Type', '') and b'id,ts,from,text' in b, st)

# 7. STATS & LEADERBOARD
st, j = call('POST', '/api/stats/metric', {'account': 'When', 'ig_accounts_delta': 2}, token=ADMIN)
check('catat metrik IG accounts created', st == 200 and j.get('ig_accounts_created') == 2, j)
st, j = call('GET', '/api/stats/leaderboard', token=ADMIN)
top = (j.get('leaderboard') or [{}])[0]
check('leaderboard mengurutkan When di peringkat #1 (tasks + IG + streak)',
      st == 200 and top.get('name') == 'When' and top.get('tasks_completed') >= 1 and top.get('ig_accounts_created') == 2 and top.get('score') >= 65, j)

# 8. INVITE BY CODE
st, j = call('POST', '/api/account-invites', {'note': 'Akun baru', 'max_uses': 1}, token=ADMIN)
CODE = j.get('invite', {}).get('code')
check('buat kode undangan akun MH-XXXX-YYYY', st == 200 and CODE and CODE.startswith('MH-'), j)
st, j = call('GET', '/api/account-invites/' + CODE)
check('validasi kode undangan publik', st == 200 and j['invite']['remaining'] == 1, j)
st, j = call('POST', '/api/account-invites/' + CODE + '/redeem', {'name': 'MuseBaru', 'plan': 'Pro'})
check('klaim kode -> akun baru + reader_token', st == 200 and j.get('name') == 'MuseBaru' and len(j.get('reader_token', '')) == 32, j)
st, j = call('POST', '/api/account-invites/' + CODE + '/redeem', {'name': 'MuseKedua'})
check('kode single-use tidak bisa dipakai ulang -> 404', st == 404, (st, j))

# 9. DAILY TOKEN LOG
st, j = call('GET', '/api/accounts/token-log?days=7', token=ADMIN)
check('Log Token Harian mencatat pemakaian Jirayut hari ini',
      st == 200 and len(j.get('days', [])) >= 1 and any(a['name'] == 'Jirayut' for a in j['days'][0]['accounts']), j)

print(f'\n==== PRO FEATURES TEST: {passes} PASS, {fails} FAIL ====')
sys.exit(1 if fails else 0)
