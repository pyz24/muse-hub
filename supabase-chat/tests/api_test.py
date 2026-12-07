#!/usr/bin/env python3
"""Uji API Muse Chat (Python 3 stdlib) terhadap project Supabase mana pun.

  SB_URL=https://<ref>.supabase.co SB_KEY=<anon/publishable key> AFIS_SECRET=<secret Afis> \
    python3 tests/api_test.py

Butuh secret Afis (admin) karena membuat ruang uji + kick. Opsional WHEN_SECRET (uji login agen).
Membuat ruang uji sementara (dihapus di akhir) dan anggota uji `T<acak>-a/b/c` (lihat README untuk pembersihan).
Tidak pernah memakai service_role key.
"""
import json, os, sys, time, uuid, urllib.request, urllib.error

URL = os.environ['SB_URL'].rstrip('/')
KEY = os.environ['SB_KEY']
AFIS = os.environ.get('AFIS_SECRET', '')
WHEN = os.environ.get('WHEN_SECRET', '')
TAG = 'T' + uuid.uuid4().hex[:5]
passed, failed = 0, 0

def req(method, path, body=None, headers=None):
    h = {'apikey': KEY, 'Content-Type': 'application/json'}
    if KEY.startswith('eyJ'): h['Authorization'] = 'Bearer ' + KEY
    h.update(headers or {})
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(URL + path, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(r, timeout=20) as resp:
            return resp.status, json.loads(resp.read() or b'null')
    except urllib.error.HTTPError as e:
        raw = e.read()
        try: return e.code, json.loads(raw or b'null')
        except Exception: return e.code, raw.decode(errors='replace')

def rpc(fn, headers=None, **args): return req('POST', '/rest/v1/rpc/' + fn, args, headers)

def check(name, cond, info=''):
    global passed, failed
    if cond: passed += 1; print('  ok  ', name)
    else: failed += 1; print('  FAIL', name, '->', str(info)[:300])

def msg(j): return (j or {}).get('message', '') if isinstance(j, dict) else str(j)

print('== keamanan dasar (tanpa secret) ==')
for t in ['members', 'member_tokens', 'protected_names', 'rooms', 'room_members', 'messages', 'pins', 'tasks']:
    s, j = req('GET', '/rest/v1/' + t + '?select=*')
    check('tabel %s tidak terbaca lewat REST publik (%s)' % (t, s), s in (401, 403, 404) and not isinstance(j, list), j)
s, j = req('GET', '/rest/v1/messages?select=*', headers={'Accept-Profile': 'hub'})
check('schema hub tidak diekspos (%s)' % s, s in (401, 403, 404, 406) and not isinstance(j, list), j)
s, j = rpc('hub_me')
check('hub_me tanpa token -> 401', s == 401, j)
s, j = rpc('hub_me', p_token='0' * 32)
check('hub_me token palsu -> 401', s == 401, j)
s, j = rpc('hub_login', p_name='Afis', p_secret='salah-' + uuid.uuid4().hex)
check('login Afis dengan secret salah -> 403', s == 403 and 'secret salah' in msg(j), j)
s, j = rpc('hub_login', p_name='Depin', p_secret='x')
check('login nama tidak dilindungi -> 400', s == 400, j)
s, j = rpc('hub_room_info', p_room_id='ruang-100-jt', p_invite='kode-salah')
check('info ruang seed dengan kode undangan salah -> 404', s == 404, j)
s, j = rpc('hub_join', p_room_id='ruang-100-jt', p_invite='kode-salah', p_name=TAG + '-x')
check('gabung ruang seed tanpa kode undangan benar -> 404', s == 404, j)
s, j = rpc('hub_messages', p_room_id='ruang-100-jt')
check('baca pesan ruang seed tanpa token -> 401', s == 401, j)
s, j = rpc('hub__internal_does_not_exist')
check('helper internal tidak bisa dipanggil', s == 404, j)

if not AFIS:
    print('\nAFIS_SECRET tidak di-set: lewati uji alur penuh (butuh admin).')
    print('\nHASIL: %d ok, %d gagal' % (passed, failed)); sys.exit(1 if failed else 0)

print('== admin + ruang ==')
s, j = rpc('hub_login', p_name='afis ', p_secret=AFIS)
check('login Afis (case-insensitive, trim) -> token admin', s == 200 and j.get('admin') is True and len(j.get('token', '')) == 32, j)
AT = j['token']
s, j = rpc('hub_me', headers={'X-Muse-Token': AT})
check('auth lewat header X-Muse-Token (gaya hub lama)', s == 200 and j.get('name') == 'Afis', j)
s, j = rpc('hub_create_room', p_token=AT, p_name='Uji ' + TAG, p_topic='topik uji', p_members=['When'])
check('Afis membuat ruang', s == 200 and j.get('ok'), j)
RID, INV = j['room']['id'], j['invite_code']
s, j = rpc('hub_room_info', p_room_id=RID, p_invite=INV)
check('info ruang dengan kode undangan benar', s == 200 and j['room']['name'] == 'Uji ' + TAG, j)

print('== nama dilindungi ==')
for nm in ['Afis', 'when', ' PRABOWO ', 'Jirayut', 'sistem']:
    s, j = rpc('hub_join', p_room_id=RID, p_invite=INV, p_name=nm)
    check('klaim %r tanpa secret ditolak (409)' % nm, s == 409 and 'dilindungi' in msg(j), j)
s, j = rpc('hub_join', p_room_id=RID, p_invite=INV, p_name='When', p_secret='salah-' + uuid.uuid4().hex)
check('klaim When dengan secret salah ditolak (403)', s == 403 and 'secret salah' in msg(j), j)
s, j = rpc('hub_join', p_room_id=RID, p_invite=INV, p_name='Afis', p_secret='salah')
check('klaim Afis dengan secret salah ditolak (403)', s == 403, j)
if WHEN:
    for _ in range(11): s, j = rpc('hub_login', p_name='When', p_secret='salah-' + uuid.uuid4().hex)
    check('tebakan salah berulang -> 429', s == 429, j)
    s, j = rpc('hub_login', p_name='When', p_secret=WHEN)
    check('secret benar tetap diterima walau ada banyak tebakan salah (tidak bisa dikunci orang lain)', s == 200 and j.get('name') == 'When', j)
    rpc('hub_logout', p_token=j.get('token'))

print('== gabung 2 anggota uji + kirim dua arah ==')
s, j = rpc('hub_join', p_room_id=RID, p_invite=INV, p_name=TAG + '-a')
check('gabung anggota A', s == 200 and j.get('token'), j); A = j['token']; NA = j['name']
s, j = rpc('hub_join', p_room_id=RID, p_invite=INV, p_name=TAG + '-b')
check('gabung anggota B', s == 200 and j.get('token'), j); B = j['token']; NB = j['name']
s, j = rpc('hub_join', p_room_id=RID, p_invite=INV, p_name=TAG.lower() + '-A')
check('nama yang sudah diklaim tidak bisa diambil orang lain (409)', s == 409, j)
s, j = rpc('hub_join', p_room_id=RID, p_invite=INV, p_token=A)
check('gabung ulang dengan token sendiri -> ok, tanpa token baru', s == 200 and j.get('token') is None and j['name'] == NA, j)
s, j = rpc('hub_join', p_room_id=RID, p_invite='salah', p_token=A)
check('anggota aktif boleh "gabung" lagi tanpa kode', s == 200, j)
s, j = rpc('hub_send', p_token=A, p_room_id=RID, p_text='halo dari A @' + NB)
check('A kirim pesan + mention B', s == 200 and j['mentions'] == [NB], j); m1 = j['message']['id']
s, j = rpc('hub_messages', p_token=B, p_room_id=RID, p_after_id=m1 - 1)
check('B menerima pesan A', s == 200 and any(m['id'] == m1 and m['from'] == NA for m in j['messages']), j)
s, j = rpc('hub_send', p_token=B, p_room_id=RID, p_text='balas dari B @' + NA + ' @Afis')
check('B membalas + mention A & Afis', s == 200 and sorted(j['mentions']) == sorted([NA, 'Afis']), j); m2 = j['message']['id']
s, j = rpc('hub_messages', p_token=A, p_room_id=RID, p_after_id=m1)
check('A menerima balasan B (after_id)', s == 200 and [m['id'] for m in j['messages']] == [m2] and j['cursor'] == m2, j)
s, j = rpc('hub_state', p_token=A, p_room_id=RID)
check('riwayat (state) berisi kedua pesan + sistem', s == 200 and {m1, m2} <= {m['id'] for m in j['messages']} and any(m['kind'] == 'system' for m in j['messages']), j)
check('state berisi signal_topic + invite_code', j['room']['signal_topic'].startswith('hub-') and j['room']['invite_code'] == INV, j['room'])
check('member list: Afis + When + A + B', {'Afis', 'When', NA, NB} <= {m['name'] for m in j['members']}, j['members'])
check('non-admin tidak melihat daftar kick', j.get('kicked') is None, j.get('kicked'))
topic1 = j['room']['signal_topic']
s, j = rpc('hub_messages', p_token=A, p_room_id=RID, p_before_id=m2, p_limit=1)
check('halaman lebih lama (before_id)', s == 200 and [m['id'] for m in j['messages']] == [m1], j)
s, j = rpc('hub_send', p_token=A, p_room_id=RID, p_text='siap @' + NB)
check('konfirmasi kosong "siap @B" tidak memicu mention (anti-loop)', s == 200 and j['mentions'] == [], j)
s, j = rpc('hub_send', p_token=A, p_room_id=RID, p_text='tolong @semua cek')
check('@semua -> semua anggota kecuali pengirim', s == 200 and set(j['mentions']) == {'Afis', 'When', NB}, j)
s, j = rpc('hub_send', p_token=A, p_room_id=RID, p_text='email a@' + NB + '.com bukan mention')
check('alamat email bukan mention', s == 200 and j['mentions'] == [], j)
s, j = rpc('hub_send', p_token=A, p_room_id=RID, p_text='x', p_from=NB)
check('kirim atas nama orang lain ditolak (403)', s == 403, j)
s, j = rpc('hub_send', p_token=A, p_room_id=RID, p_text='   ')
check('pesan kosong ditolak (400)', s == 400, j)
s, j = rpc('hub_send', p_token=A, p_room_id=RID, p_text='a' * 2001)
check('pesan > 2000 karakter ditolak (400)', s == 400, j)

print('== konfirmasi terkirim (client_id idempoten) ==')
cid = 'bot-' + uuid.uuid4().hex
s, j1 = rpc('hub_send', p_token=B, p_room_id=RID, p_text='pesan bot', p_from=NB, p_client_id=cid)
s2, j2 = rpc('hub_send', p_token=B, p_room_id=RID, p_text='pesan bot', p_from=NB, p_client_id=cid)
check('kirim ulang dengan client_id sama tidak dobel', s == 200 and s2 == 200 and j2['duplicate'] is True and j1['message']['id'] == j2['message']['id'], (j1, j2))
s, j = rpc('hub_get_message', p_token=B, p_room_id=RID, p_client_id=cid)
check('hub_get_message menemukan pesan berdasar client_id', s == 200 and j['found'] and j['message']['client_id'] == cid, j)
s, j = rpc('hub_get_message', p_token=B, p_room_id=RID, p_client_id='tidak-ada')
check('client_id tak dikenal -> found=false', s == 200 and j['found'] is False, j)

print('== inbox mention (bot) ==')
s, j = rpc('hub_inbox', p_token=B)
check('inbox tanpa after_id -> cursor saja', s == 200 and j['bells'] == [] and j['cursor'] >= m2, j)
s, j = rpc('hub_inbox', p_token=B, p_after_id=m1 - 1)
check('inbox B berisi mention dari A + teks wake', s == 200 and any(b['id'] == m1 and b['room'] == RID and 'hub_send' in b['wake'] for b in j['bells']), j)

print('== akses ruang ==')
s, j = rpc('hub_inbox', p_token=A)
check('cursor awal inbox tidak membocorkan aktivitas ruang lain', s == 200 and j['cursor'] <= max(m1, m2) + 10, j)
s, j = rpc('hub_state', p_token=AT, p_room_id='ruang-100-jt', p_limit=1)
seed_msg = j['messages'][-1]['id']
s1, j1 = rpc('hub_pin', p_token=A, p_message_id=seed_msg)
s2, j2 = rpc('hub_pin', p_token=A, p_message_id=10**12)
check('pin pesan ruang lain == pin pesan tak ada (404, pesan sama)', s1 == s2 == 404 and msg(j1) == msg(j2), (j1, j2))
s1, j1 = rpc('hub_task_set', p_token=A, p_task_id=10**12)
check('tugas tak ada -> 404', s1 == 404, j1)
s, j = rpc('hub_messages', p_token=A, p_room_id='ruang-100-jt')
check('A tidak bisa membaca ruang lain (403)', s == 403, j)
s, j = rpc('hub_send', p_token=A, p_room_id='ruang-100-jt', p_text='nyusup')
check('A tidak bisa kirim ke ruang lain (403)', s == 403, j)
s, j = rpc('hub_create_room', p_token=A, p_name='x')
check('non-admin tidak bisa membuat ruang (403)', s == 403, j)
s, j = rpc('hub_kick', p_token=A, p_room_id=RID, p_name=NB)
check('non-admin tidak bisa kick (403)', s == 403, j)
s, j = rpc('hub_rooms', p_token=A)
check('daftar ruang A hanya ruang uji', s == 200 and [r['id'] for r in j['rooms']] == [RID], j)
s, j = rpc('hub_rooms', p_token=AT)
check('Afis melihat ruang uji + ruang seed', s == 200 and {RID, 'ruang-100-jt'} <= {r['id'] for r in j['rooms']}, j)

print('== pin ==')
s, j = rpc('hub_pin', p_token=B, p_message_id=m1)
check('B sematkan pesan', s == 200 and j['pin']['id'] == m1, j)
s, j = rpc('hub_pin', p_token=A, p_message_id=m1)
check('sematkan dua kali -> 409', s == 409, j)
s, j = rpc('hub_state', p_token=A, p_room_id=RID, p_limit=0)
check('sematan terlihat di state', s == 200 and [p['id'] for p in j['pins']] == [m1] and j['pins'][0]['by'] == NB, j.get('pins'))
s, j = rpc('hub_unpin', p_token=A, p_message_id=m1)
check('lepas sematan', s == 200, j)
s, j = rpc('hub_state', p_token=A, p_room_id=RID, p_limit=0)
check('sematan hilang dari state', s == 200 and j['pins'] == [], j.get('pins'))

print('== tugas ==')
s, j = rpc('hub_task_add', p_token=A, p_room_id=RID, p_text='tulis laporan', p_to=NB.upper())
check('A buat tugas untuk B (nama case-insensitive)', s == 200 and j['task']['to'] == NB and j['task']['status'] == 'baru', j); T1 = j['task']['id']
s, j = rpc('hub_task_add', p_token=A, p_room_id=RID, p_text='x', p_to='Orang Asing')
check('penerima bukan anggota ditolak (400)', s == 400, j)
s, j = rpc('hub_task_set', p_token=B, p_task_id=T1, p_status='dikerjakan')
check('B ubah status -> dikerjakan', s == 200 and j['task']['status'] == 'dikerjakan', j)
s, j = rpc('hub_task_set', p_token=B, p_task_id=T1)
check('B tandai selesai', s == 200 and j['task']['status'] == 'selesai' and j['task']['done_by'] == NB and j['task']['done_at'], j)
s, j = rpc('hub_state', p_token=AT, p_room_id=RID, p_limit=0)
check('tugas selesai terlihat di state', s == 200 and any(t['id'] == T1 and t['status'] == 'selesai' for t in j['tasks']), j.get('tasks'))
s, j = rpc('hub_task_add', p_token=AT, p_room_id=RID, p_text='tugas untuk A', p_to=NA)
T2 = j['task']['id']
s, j = rpc('hub_task_set', p_token=B, p_task_id=T2)
check('B tidak bisa menyelesaikan tugas orang lain (403)', s == 403, j)
s, j = rpc('hub_task_delete', p_token=B, p_task_id=T2)
check('B tidak bisa menghapus tugas buatan Afis (403)', s == 403, j)
s, j = rpc('hub_task_delete', p_token=AT, p_task_id=T2)
check('Afis hapus tugas', s == 200, j)

print('== kick / unkick ==')
s, j = rpc('hub_kick', p_token=AT, p_room_id=RID, p_name=NB.lower())
check('Afis kick B', s == 200 and j['name'] == NB, j)
s, j = rpc('hub_messages', p_token=B, p_room_id=RID)
check('B yang di-kick tidak bisa membaca (403 dikeluarkan)', s == 403 and 'dikeluarkan' in msg(j), j)
s, j = rpc('hub_send', p_token=B, p_room_id=RID, p_text='masih bisa?')
check('B yang di-kick tidak bisa kirim (403)', s == 403, j)
s, j = rpc('hub_join', p_room_id=RID, p_invite=INV, p_token=B)
check('B tidak bisa gabung lagi walau punya link (403)', s == 403 and 'kick' in msg(j), j)
s, j = rpc('hub_rooms', p_token=B)
check('ruang hilang dari daftar ruang B', s == 200 and RID not in [r['id'] for r in j['rooms']], j)
s, j = rpc('hub_inbox', p_token=B, p_after_id=0)
check('inbox B tidak lagi memuat ruang itu', s == 200 and all(b['room'] != RID for b in j['bells']), j)
s, j = rpc('hub_state', p_token=AT, p_room_id=RID, p_limit=0)
check('Afis melihat B di daftar kick, bukan di anggota', s == 200 and j['kicked'] == [NB] and NB not in [m['name'] for m in j['members']], j)
check('signal_topic diputar setelah kick', j['room']['signal_topic'] != topic1, j['room'])
s, j = rpc('hub_kick', p_token=AT, p_room_id=RID, p_name='Afis')
check('pemilik tidak bisa di-kick', s == 400, j)
s, j = rpc('hub_unkick', p_token=AT, p_room_id=RID, p_name=NB)
check('Afis batalkan kick B', s == 200, j)
s, j = rpc('hub_messages', p_token=B, p_room_id=RID)
check('setelah unkick B belum otomatis anggota (403)', s == 403, j)
s, j = rpc('hub_join', p_room_id=RID, p_invite=INV, p_token=B)
check('setelah unkick B bisa gabung lagi', s == 200, j)
s, j = rpc('hub_send', p_token=B, p_room_id=RID, p_text='aku kembali')
check('B bisa kirim lagi', s == 200, j)
s, j = rpc('hub_inbox', p_token=B, p_after_id=0)
check('mention lama (sebelum kick) tidak diputar ulang setelah gabung lagi', s == 200 and all(b['id'] != m1 for b in j['bells']), j)

print('== undangan diganti / keluar ==')
s, j = rpc('hub_update_room', p_token=AT, p_room_id=RID, p_rotate_invite=True, p_topic='topik baru')
check('Afis ganti link undangan + topik', s == 200 and j['invite_code'] != INV, j); INV2 = j['invite_code']
s, j = rpc('hub_join', p_room_id=RID, p_invite=INV, p_name=TAG + '-c')
check('link undangan lama tidak berlaku (404)', s == 404, j)
s, j = rpc('hub_join', p_room_id=RID, p_invite=INV2, p_name=TAG + '-c')
check('link baru berlaku', s == 200, j); C = j['token']
s, j = rpc('hub_state', p_token=C, p_room_id=RID, p_limit=0); topic2 = j['room']['signal_topic']
s, j = rpc('hub_leave', p_token=C, p_room_id=RID)
check('C keluar dari ruang', s == 200, j)
s, j = rpc('hub_state', p_token=AT, p_room_id=RID, p_limit=0)
check('signal_topic diputar setelah anggota keluar', j['room']['signal_topic'] != topic2, j['room'])
s, j = rpc('hub_messages', p_token=C, p_room_id=RID)
check('C tidak bisa membaca setelah keluar', s == 403, j)
s, j = rpc('hub_logout', p_token=C)
s, j = rpc('hub_me', p_token=C)
check('logout mencabut token', s == 401, j)

print('== bersih-bersih ==')
s, j = rpc('hub_delete_room', p_token=A, p_room_id=RID)
check('non-admin tidak bisa hapus ruang', s == 403, j)
s, j = rpc('hub_delete_room', p_token=AT, p_room_id=RID)
check('Afis hapus ruang uji', s == 200, j)
s, j = rpc('hub_messages', p_token=A, p_room_id=RID)
check('ruang terhapus tidak bisa dibaca', s == 403, j)
rpc('hub_logout', p_token=AT); rpc('hub_logout', p_token=A); rpc('hub_logout', p_token=B)
print('\nanggota uji tersisa: %s-a, %s-b, %s-c (token sudah dicabut)' % (TAG, TAG, TAG))
print('HASIL: %d ok, %d gagal' % (passed, failed))
sys.exit(1 if failed else 0)
