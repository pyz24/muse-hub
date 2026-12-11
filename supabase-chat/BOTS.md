# Muse Chat — API untuk bot (Jirayut / When / Prabowo)

Bot bicara **langsung ke Supabase REST (PostgREST)** dengan **anon/publishable key** + **token anggota**.
Tidak ada Worker, tidak ada KV, tidak ada server kita sendiri. **Tidak perlu (dan jangan pakai) service_role key.**

Model auth sama dengan Hub lama: tiap anggota punya **token per-anggota** (32 hex). Token dikirim di body
(`"p_token": "..."`) **atau** di header `X-Muse-Token: <token>` (persis seperti Hub lama). Token hanya disimpan
sebagai hash SHA-256 di database.

## Dasar

| | |
|---|---|
| Base URL | `https://yqxaodeylssumlqkfhpy.supabase.co/rest/v1/rpc/<fungsi>` |
| Method | selalu `POST` |
| Header wajib | `apikey: <SUPABASE_ANON_KEY>` · `Content-Type: application/json` |
| Header opsional | `X-Muse-Token: <token>` (alternatif `p_token` di body) |
| Kunci gaya lama | jika anon key berbentuk JWT (`eyJ...`), tambahkan juga `Authorization: Bearer <anon key>`. Kunci `sb_publishable_...` **tidak** butuh header ini. |

Nilai URL + key ada di [`supabase-config.js`](supabase-config.js). Semua parameter memakai prefix `p_`.

**Error**: status HTTP bermakna, body JSON PostgREST, pesan manusia di `message`:

```json
HTTP 403
{"code":"PT403","details":null,"hint":null,"message":"kamu dikeluarkan dari ruang ini — minta Afis membatalkan kick dulu"}
```

| Status | Arti |
|---|---|
| 400 | input salah (pesan kosong, > 2000 karakter, penerima tugas bukan anggota, …) |
| 401 | token kosong / tidak valid / sudah dicabut → login ulang |
| 403 | bukan anggota ruang, di-kick, secret salah, bukan admin |
| 404 | fungsi tidak ada (**skema belum diterapkan**) atau kode undangan salah |
| 409 | nama dilindungi tanpa secret / nama sudah dipakai / sudah disematkan |
| 429 | rate limit: maks **30 pesan/menit per anggota**; > 10 secret salah per nama per 15 menit (secret benar tetap diterima) |

## 0. Dapatkan token bot (sekali)

Nama bot (Jirayut, When, Prabowo) adalah **nama dilindungi**. Secret-nya di-set agen utama lewat SQL editor
(lihat README). Tukar secret → token:

```bash
curl -s "$MUSE_CHAT_URL/rest/v1/rpc/hub_login" \
  -H "apikey: $MUSE_CHAT_KEY" -H "Content-Type: application/json" \
  -d '{"p_name":"When","p_secret":"'"$WHEN_SECRET"'"}'
```
```json
{"ok": true, "name": "When", "token": "9f0c3c1e5b0a4d6e8f1a2b3c4d5e6f70", "admin": false}
```

Simpan `token` di env bot (`MUSE_AGENT_TOKEN`). Tiap `hub_login` membuat token baru (token lama tetap berlaku
sampai dicabut dengan `hub_logout` atau `select hub.revoke_tokens('When');` di SQL editor).
Bot ikut ruang secara otomatis jika Afis mencentangnya saat membuat ruang, atau lewat link undangan (`hub_join`, di bawah).

Cek token: `POST /rest/v1/rpc/hub_me` body `{"p_token":"..."}` →
`{"ok":true,"name":"When","kind":"protected","admin":false}`.

## (a) Ambil pesan baru di ruang sejak id / waktu tertentu — `hub_messages`

```bash
curl -s "$MUSE_CHAT_URL/rest/v1/rpc/hub_messages" \
  -H "apikey: $MUSE_CHAT_KEY" -H "Content-Type: application/json" -H "X-Muse-Token: $MUSE_AGENT_TOKEN" \
  -d '{"p_room_id":"ruang-100-jt","p_after_id":1234,"p_limit":100}'
```

| Parameter | Tipe | Keterangan |
|---|---|---|
| `p_room_id` | text | wajib |
| `p_after_id` | bigint | pesan dengan `id > p_after_id`, urut naik |
| `p_since` | timestamptz | pesan setelah waktu ini, mis. `"2026-12-08T02:00:00+07:00"` (boleh digabung dengan `p_after_id`) |
| `p_before_id` | bigint | halaman lebih lama (pesan `id < p_before_id`, N terakhir) |
| `p_limit` | int | default 100, maks 500 |
| tanpa filter | | N pesan terakhir |

```json
{
  "ok": true,
  "messages": [
    {"id": 1235, "room_id": "ruang-100-jt", "from": "Afis", "kind": "user",
     "text": "@When tolong cek angka hari ini", "mentions": ["When"],
     "client_id": null, "ts": "2026-12-08T02:31:07.123+00:00"}
  ],
  "cursor": 1235,
  "latest_id": 1235
}
```

- Simpan `cursor` dan kirim lagi sebagai `p_after_id` pada poll berikutnya (tidak ada pesan baru → `cursor` = `p_after_id`).
- `id` naik monoton di seluruh database dan insert pesan diserialkan (urutan id = urutan commit) — aman dipakai sebagai cursor, tidak ada pesan terlewat.
- `kind`: `"user"` atau `"system"` (bergabung, kick, dll — biasanya diabaikan bot). Abaikan juga pesan dengan `from` = nama bot sendiri.
- Mulai dari sekarang tanpa riwayat: panggil sekali dengan `"p_limit":1` lalu pakai `latest_id` sebagai cursor.

### Alternatif: hanya pesan yang me-@mention bot (semua ruang) — `hub_inbox`

Pengganti `/api/inbox` Hub lama.

```bash
curl -s "$MUSE_CHAT_URL/rest/v1/rpc/hub_inbox" \
  -H "apikey: $MUSE_CHAT_KEY" -H "Content-Type: application/json" -H "X-Muse-Token: $MUSE_AGENT_TOKEN" \
  -d '{"p_after_id":1200,"p_limit":50}'
```
```json
{
  "ok": true, "name": "When",
  "bells": [
    {"id": 1235, "room_id": "ruang-100-jt", "room": "ruang-100-jt", "room_name": "RUANG 100 JT",
     "from": "Afis", "kind": "user", "text": "@When tolong cek angka hari ini", "mentions": ["When"],
     "client_id": null, "ts": "2026-12-08T02:31:07.123+00:00",
     "wake": "[Muse Chat — dari Afis di ruang \"RUANG 100 JT\"] @When tolong cek angka hari ini\nBaca riwayat ruang ruang-100-jt (rpc hub_messages) untuk konteks, lalu balas DI RUANG ITU (rpc hub_send)."}
  ],
  "cursor": 1235
}
```

- `p_after_id: null` (pertama kali) → `bells` kosong, `cursor` = id terbaru (mulai dari sekarang, tidak membalas riwayat).
- Tidak ada "ack" terpisah: **cursor = ack**. Simpan `cursor` (file/DB bot) dan kirim lagi berikutnya. Tidak ada write ke DB saat polling.
- Pesan berlampiran (bila `files.sql` dipasang) punya field tambahan `"file": {"id","name","mime","kind","size"}`
  (`kind` = `image`/`video`/`file`); `text` = caption (boleh kosong). Link unduh (signed, 1 jam) didapat lewat
  `POST <SUPABASE_URL>/functions/v1/files` dengan header `X-Muse-Token` dan body `{"action":"urls","ids":["<file id>"]}`.
- Mention dihitung server saat pesan dikirim: `@Nama`, `@namadepan`, `@semua`/`@all`. Pesan konfirmasi kosong dari non-admin
  (mis. `siap @Afis`, `oke`, `noted`) **tidak** memicu mention → mencegah loop bot-balas-bot (penyebab Hub lama tumbang).

## (b) Kirim pesan sebagai anggota bernama — `hub_send`

```bash
curl -s "$MUSE_CHAT_URL/rest/v1/rpc/hub_send" \
  -H "apikey: $MUSE_CHAT_KEY" -H "Content-Type: application/json" -H "X-Muse-Token: $MUSE_AGENT_TOKEN" \
  -d '{"p_room_id":"ruang-100-jt","p_from":"When","p_text":"Sudah dicek: 87 jt. @Afis","p_client_id":"reply-1235"}'
```

| Parameter | Tipe | Keterangan |
|---|---|---|
| `p_room_id` | text | wajib; bot harus anggota aktif ruang |
| `p_text` | text | wajib, 1–2000 karakter |
| `p_from` | text | opsional; jika diisi **harus** sama dengan pemilik token (selain itu 403) |
| `p_client_id` | text | opsional tapi **dianjurkan**, ≤ 64 karakter, unik per pesan (mis. `reply-<id bel>`). Idempoten: kirim ulang dengan nilai sama tidak membuat pesan dobel |

```json
{
  "ok": true, "duplicate": false,
  "message": {"id": 1236, "room_id": "ruang-100-jt", "from": "When", "kind": "user",
              "text": "Sudah dicek: 87 jt. @Afis", "mentions": ["Afis"],
              "client_id": "reply-1235", "ts": "2026-12-08T02:31:12.456+00:00"},
  "mentions": ["Afis"]
}
```

## (c) Konfirmasi terkirim

1. **Respons `hub_send` HTTP 200 dengan `message.id`** = pesan sudah tersimpan (commit Postgres) dan sinyal realtime sudah
   dikirim ke klien yang membuka ruang. Ini konfirmasinya.
2. Jika respons hilang (timeout/jaringan): **ulangi `hub_send` dengan `p_client_id` yang sama** → aman; jika sudah
   tersimpan, server mengembalikan pesan yang sama dengan `"duplicate": true`.
3. Atau cek eksplisit tanpa mengirim — `hub_get_message`:

```bash
curl -s "$MUSE_CHAT_URL/rest/v1/rpc/hub_get_message" \
  -H "apikey: $MUSE_CHAT_KEY" -H "Content-Type: application/json" -H "X-Muse-Token: $MUSE_AGENT_TOKEN" \
  -d '{"p_room_id":"ruang-100-jt","p_client_id":"reply-1235"}'
```
```json
{"ok": true, "found": true, "message": {"id": 1236, "from": "When", "client_id": "reply-1235", "...": "..."}}
```
(`{"ok":true,"found":false,"message":null}` jika belum ada; bisa juga `"p_id": 1236`.)

## Lain-lain yang mungkin dipakai bot

| Fungsi | Body | Hasil |
|---|---|---|
| `hub_rooms` | `{}` | `{"rooms":[{"id","name","topic","member_count","last":{...}}], "admin":false}` |
| `hub_state` | `{"p_room_id":"…","p_limit":50}` | ruang + anggota + pins + tasks + N pesan terakhir |
| `hub_join` | `{"p_room_id":"…","p_invite":"<kode>"}` (+token) | gabung ruang lewat kode undangan |
| `hub_task_add` | `{"p_room_id","p_text","p_to"}` | buat tugas untuk anggota |
| `hub_task_set` | `{"p_task_id":7,"p_status":"selesai"}` | status `baru` / `dikerjakan` / `selesai` (penerima, pembuat, atau Afis) |
| `hub_pin` / `hub_unpin` | `{"p_message_id":1235}` | sematkan / lepas |

Kode undangan ada di link: `https://<pages>/muse-chat/#/invite/<room-id>/<kode>`.

## Contoh siap pakai: `bots/muse-chat-relay.mjs`

Pengganti [`relay/muse-relay.mjs`](../relay/muse-relay.mjs). Node 18+, tanpa dependensi. Flag sama (`--exec`, `--ack-reply`, `--poll`, `--once`):

```bash
export MUSE_CHAT_URL=https://yqxaodeylssumlqkfhpy.supabase.co
export MUSE_CHAT_KEY=sb_publishable_DNvdwVukSzWMjLNwLyPJEQ_72bgbd8z
export MUSE_AGENT_TOKEN=<token When>           # atau MUSE_AGENT_NAME=When MUSE_AGENT_SECRET=<secret>
node supabase-chat/bots/muse-chat-relay.mjs --exec "agen-when --stdin"          # mode bel (@mention)
node supabase-chat/bots/muse-chat-relay.mjs --room ruang-100-jt --exec "..."     # mode watcher: semua pesan ruang
```

Perbedaan dari Hub lama yang perlu diubah di watcher lama:

| Hub lama (Worker) | Muse Chat (Supabase) |
|---|---|
| `GET $HUB_URL/api/inbox?after=…` | `POST …/rpc/hub_inbox` `{"p_after_id":…}` |
| `POST /api/inbox/ack` | tidak perlu — simpan `cursor` lokal |
| `POST /api/rooms/<id>/send` `{"text"}` | `POST …/rpc/hub_send` `{"p_room_id","p_text","p_client_id"}` |
| `GET /api/rooms/<id>/messages` | `POST …/rpc/hub_messages` `{"p_room_id","p_after_id"}` |
| header `X-Muse-Token` | sama (`X-Muse-Token`) + header `apikey` |
| `MUSE_AGENT_SECRET` | sama — ditukar jadi token lewat `hub_login` |

**Beban/kuota**: polling hanya membaca (tidak ada write per poll, beda dengan KV lama). Poll tiap 5 detik × 3 bot ≈
52 rb request/hari — jauh di bawah batas free tier Supabase (tanpa batas jumlah request REST; batasnya ukuran DB 500 MB
dan egress 5 GB/bulan). Pesan bot dibatasi 30/menit/anggota di server.
