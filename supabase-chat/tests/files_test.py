#!/usr/bin/env python3
"""Uji lampiran file (files.sql + Edge Function `files`) terhadap Supabase LOKAL.

  SB_URL=http://127.0.0.1:54321 SB_KEY=<anon/publishable> AFIS_SECRET=<secret Afis> \
    DB_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres python3 tests/files_test.py

Butuh: files.sql sudah dijalankan, `supabase functions serve` aktif. DB_URL (psql) hanya untuk
memastikan objek yang ditolak benar-benar terhapus dari storage. Tidak memakai service_role key.
"""
import json, os, subprocess, sys, uuid, urllib.request, urllib.error

URL = os.environ['SB_URL'].rstrip('/')
KEY = os.environ['SB_KEY']
AFIS = os.environ['AFIS_SECRET']
DB = os.environ.get('DB_URL', '')
TAG = 'F' + uuid.uuid4().hex[:5]
passed, failed = 0, 0

def http(method, url, data=None, headers=None):
    r = urllib.request.Request(url, data=data, method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(r, timeout=30) as resp: return resp.status, resp.read(), dict(resp.headers)
    except urllib.error.HTTPError as e: return e.code, e.read(), dict(e.headers)

def jload(b):
    try: return json.loads(b or b'null')
    except Exception: return b.decode(errors='replace')

def rpc(fn, **args):
    h = {'apikey': KEY, 'Content-Type': 'application/json'}
    if KEY.startswith('eyJ'): h['Authorization'] = 'Bearer ' + KEY
    s, b, _ = http('POST', URL + '/rest/v1/rpc/' + fn, json.dumps(args).encode(), h)
    return s, jload(b)

def fn(token, **body):
    h = {'Content-Type': 'application/json'}
    if token: h['X-Muse-Token'] = token
    s, b, _ = http('POST', URL + '/functions/v1/files', json.dumps(body).encode(), h)
    return s, jload(b)

def check(name, cond, info=''):
    global passed, failed
    if cond: passed += 1; print('  ok  ', name)
    else: failed += 1; print('  FAIL', name, '->', str(info)[:300])

def msg(j): return (j or {}).get('message', '') if isinstance(j, dict) else str(j)

PNG = bytes.fromhex('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082')
MP4 = b'\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom' + b'\x00' * 64
PDF = b'%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n'
EXE = b'MZ\x90\x00' + b'\x00' * 200

def upload(token, room, name, data, mime, put_mime=None, caption=None):
    s, j = fn(token, action='begin', room=room, name=name, mime=mime, size=len(data))
    if s != 200: return ('begin', s, j)
    st, b, _ = http('PUT', URL + j['upload_url'], data, {'Content-Type': put_mime or j['file']['mime'], 'x-upsert': 'false'})
    if st >= 300: return ('put', st, jload(b), j)
    s2, j2 = fn(token, action='finish', file_id=j['file']['id'], caption=caption, client_id=str(uuid.uuid4()))
    return ('finish', s2, j2, j)

def psql(q):
    return subprocess.run(['psql', DB, '-Atc', q], capture_output=True, text=True).stdout.strip() if DB else ''

print('== siapkan ruang ==')
s, j = rpc('hub_login', p_name='Afis', p_secret=AFIS); AT = j['token']
s, j = rpc('hub_create_room', p_token=AT, p_name='File ' + TAG); RID, INV = j['room']['id'], j['invite_code']
s, j = rpc('hub_create_room', p_token=AT, p_name='Lain ' + TAG); RID2, INV2 = j['room']['id'], j['invite_code']
s, j = rpc('hub_join', p_room_id=RID, p_invite=INV, p_name=TAG + '-a'); A = j['token']
s, j = rpc('hub_join', p_room_id=RID, p_invite=INV, p_name=TAG + '-b'); B = j['token']; NB = j['name']
s, j = rpc('hub_join', p_room_id=RID2, p_invite=INV2, p_name=TAG + '-c'); C = j['token']
check('siapkan 2 ruang + 3 anggota', A and B and C)

print('== validasi server (begin) ==')
s, j = fn(None, action='begin', room=RID, name='a.png', mime='image/png', size=10)
check('tanpa token -> 401', s == 401, j)
s, j = fn('0' * 32, action='begin', room=RID, name='a.png', mime='image/png', size=10)
check('token palsu -> 401', s == 401, j)
s, j = fn(C, action='begin', room=RID, name='a.png', mime='image/png', size=10)
check('bukan anggota ruang -> 403', s == 403, j)
for nm, mt in [('virus.exe', 'application/x-msdownload'), ('skrip.js', 'text/javascript'), ('a.html', 'text/html'),
               ('a.svg', 'image/svg+xml'), ('setup.apk', 'application/vnd.android.package-archive'), ('tanpa-ekstensi', ''),
               ('x.png.exe', 'image/png'), ('run.sh', 'text/x-sh')]:
    s, j = fn(A, action='begin', room=RID, name=nm, mime=mt, size=100)
    check('tipe ditolak: %s -> 415' % nm, s == 415, j)
s, j = fn(A, action='begin', room=RID, name='foto.png', mime='application/x-msdownload', size=100)
check('MIME tidak cocok dengan ekstensi -> 415', s == 415, j)
s, j = fn(A, action='begin', room=RID, name='besar.mp4', mime='video/mp4', size=10 * 1024 * 1024 + 1)
check('lebih dari 10 MB -> 413', s == 413 and '10 MB' in msg(j), j)
s, j = fn(A, action='begin', room=RID, name='kosong.pdf', mime='application/pdf', size=0)
check('file kosong -> 400', s == 400, j)
s, j = fn(A, action='begin', room=RID, name='../../etc/x.png', mime='image/png', size=len(PNG))
check('nama dengan path dibersihkan; path objek ditentukan server', s == 200 and '/' not in j['file']['name']
      and j['upload_url'].split('?')[0].endswith('.png') and ('/' + RID + '/') in j['upload_url'], j)

print('== akses langsung ke Storage dengan anon key ditolak ==')
h = {'apikey': KEY}
if KEY.startswith('eyJ'): h['Authorization'] = 'Bearer ' + KEY
st, b, _ = http('POST', URL + '/storage/v1/object/chat-files/' + RID + '/x.png', PNG, {**h, 'Content-Type': 'image/png'})
check('upload langsung (anon) ditolak (%s)' % st, st >= 400, b[:200])
st, b, _ = http('POST', URL + '/storage/v1/object/list/chat-files', json.dumps({'prefix': RID}).encode(), {**h, 'Content-Type': 'application/json'})
check('list bucket (anon) tidak mengembalikan apa pun (%s)' % st, st >= 400 or jload(b) == [], b[:200])

print('== upload gambar valid ==')
r = upload(A, RID, 'foto kucing.png', PNG, 'image/png', caption='lihat @' + NB)
check('upload + finish PNG -> pesan', r[0] == 'finish' and r[1] == 200 and r[2]['message']['file']['kind'] == 'image', r)
mid = r[2]['message']['id']; F1 = r[2]['message']['file']['id']; up1 = r[3]['upload_url']
check('caption + mention tetap diproses server', r[2]['message']['text'] == 'lihat @' + NB and NB in r[2]['message']['mentions'], r[2])
s, j = fn(A, action='finish', file_id=F1)
check('finish dua kali -> 404', s == 404, j)
st, b, _ = http('PUT', URL + up1, PNG, {'Content-Type': 'image/png', 'x-upsert': 'true'})
check('signed upload URL tidak bisa dipakai menimpa file (%s)' % st, st >= 400, b[:200])
s, j = rpc('hub_messages', p_token=B, p_room_id=RID, p_after_id=mid - 1)
mm = [m for m in j.get('messages', []) if m['id'] == mid]
check('B melihat pesan dengan metadata file', mm and mm[0].get('file', {}).get('id') == F1 and mm[0]['file']['size'] == len(PNG), j)
s, j = fn(B, action='urls', ids=[F1])
u = (j.get('urls') or {}).get(F1) if isinstance(j, dict) else None
check('B (anggota) dapat signed URL', s == 200 and u, j)
if u:
    st, b, hd = http('GET', URL + u['url'])
    check('unduh lewat signed URL = isi asli, Content-Type image/png', st == 200 and b == PNG and hd.get('Content-Type', '').startswith('image/png'), (st, hd))
    st, b, hd = http('GET', URL + u['download'])
    check('link unduh -> Content-Disposition attachment', st == 200 and 'attachment' in {k.lower(): v for k, v in hd.items()}.get('content-disposition', ''), hd)
    st, b, _ = http('GET', URL + u['url'].split('?')[0] + '?token=salah')
    check('signed URL dengan token palsu ditolak (%s)' % st, st >= 400)
s, j = fn(C, action='urls', ids=[F1])
check('C (bukan anggota) tidak mendapat URL', s == 200 and j.get('urls') == {}, j)
s, j = rpc('hub_messages', p_token=C, p_room_id=RID)
check('C tidak bisa membaca pesan ruang', s == 403, j)

print('== nama file: mention & nama panjang ==')
r = upload(A, RID, 'catatan @' + NB + ' @semua.pdf', PDF, 'application/pdf')
check('tanpa caption: nama file dengan @nama/@semua TIDAK jadi mention', r[0] == 'finish' and r[1] == 200 and r[2]['message']['mentions'] == [] and r[2]['message']['text'] == '📎 catatan @' + NB + ' @semua.pdf', r)
r = upload(A, RID, 'klip.pdf', PDF, 'application/pdf', caption='📎')
check('caption hanya "📎" tetap disimpan apa adanya', r[0] == 'finish' and r[1] == 200 and r[2]['message']['text'] == '📎', r)
longname = 'x' * 130 + '.pdf'
r = upload(A, RID, longname, PDF, 'application/pdf')
nm = r[2]['message']['file']['name'] if r[1] == 200 else ''
check('nama > 120 karakter: ekstensi tetap .pdf, diterima', r[0] == 'finish' and r[1] == 200 and nm.endswith('.pdf') and len(nm) <= 120, (r[:2], nm))
if DB:
    s, j = fn(A, action='begin', room=RID, name='basi.png', mime='image/png', size=len(PNG))
    http('PUT', URL + j['upload_url'], PNG, {'Content-Type': 'image/png', 'x-upsert': 'false'})
    path = j['upload_url'].split('/chat-files/')[1].split('?')[0]
    psql("update hub.files set created_at = now() - interval '4 hours' where id = '%s'" % j['file']['id'])
    fn(A, action='begin', room=RID, name='pemicu.png', mime='image/png', size=len(PNG))
    check('upload pending > 3 jam dibersihkan (baris + objek storage)',
          psql("select count(*) from hub.files where id='%s'" % j['file']['id']) == '0'
          and psql("select count(*) from storage.objects where bucket_id='chat-files' and name='%s'" % path) == '0')

print('== isi file dicek di server ==')
r = upload(A, RID, 'bukan-gambar.png', EXE, 'image/png')
check('exe yang diganti nama .png ditolak saat finish (415)', r[0] == 'finish' and r[1] == 415, r)
if DB and len(r) > 3:
    path = r[3]['upload_url'].split('/chat-files/')[1].split('?')[0]
    check('objek yang ditolak dihapus dari storage', psql("select count(*) from storage.objects where bucket_id='chat-files' and name='%s'" % path) == '0')
    check('baris file pending ikut dihapus', psql("select count(*) from hub.files where id='%s'" % r[3]['file']['id']) == '0')
r = upload(A, RID, 'a.png', PNG, 'image/png', put_mime='application/x-msdownload')
check('PUT dengan Content-Type terlarang ditolak storage (%s)' % (r[1],), r[0] == 'put' and r[1] >= 400, r)
r = upload(A, RID, 'kecil.pdf', PDF, 'application/pdf', put_mime='application/pdf')
check('pdf valid', r[0] == 'finish' and r[1] == 200 and r[2]['message']['file']['kind'] == 'file', r)
s, j = fn(A, action='begin', room=RID, name='kecil.zip', mime='application/zip', size=100)
big = b'PK\x03\x04' + b'\x00' * (10 * 1024 * 1024 + 10)
st, b, _ = http('PUT', URL + j['upload_url'], big, {'Content-Type': 'application/zip'})
check('isi > 10 MB lewat signed URL ditolak storage (%s)' % st, st >= 400, b[:200])
s, j = fn(A, action='finish', file_id=j['file']['id'])
check('finish tanpa objek -> 409', s == 409, j)
r = upload(A, RID, 'klip.mp4', MP4, 'video/mp4')
check('mp4 valid -> kind video', r[0] == 'finish' and r[1] == 200 and r[2]['message']['file']['kind'] == 'video', r)
F2 = r[2]['message']['file']['id'] if r[1] == 200 else ''
r = upload(A, RID, 'film.mov', MP4.replace(b'mp42', b'qt  ', 1), 'video/quicktime')
check('mov valid', r[0] == 'finish' and r[1] == 200, r)

print('== kick mencabut akses ==')
s, j = rpc('hub_kick', p_token=AT, p_room_id=RID, p_name=NB)
check('Afis kick B', s == 200, j)
s, j = fn(B, action='urls', ids=[F1, F2])
check('B (dikick) tidak mendapat URL lagi', s == 200 and j.get('urls') == {}, j)
s, j = fn(B, action='begin', room=RID, name='a.png', mime='image/png', size=10)
check('B (dikick) tidak bisa upload', s == 403, j)

print('== bersih-bersih ==')
for rid in (RID, RID2): rpc('hub_delete_room', p_token=AT, p_room_id=rid)
for t in (AT, A, B, C): rpc('hub_logout', p_token=t)
print('HASIL: %d ok, %d gagal' % (passed, failed))
sys.exit(1 if failed else 0)
