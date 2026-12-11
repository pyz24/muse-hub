# Muse Chat (Supabase) — pengganti Muse Hub

Chat grup multi-ruang, **statis murni** (GitHub Pages) + **Supabase** (Postgres + Realtime, free tier).
**Tanpa Cloudflare Worker, tanpa KV, tanpa server sendiri, tanpa build step.**
Kode Hub lama (`src/worker.js`, `src/hub.html`, `wrangler.toml`) tidak disentuh.

## Isi folder

| Berkas | Fungsi |
|---|---|
| `index.html` | SPA (markup + CSS, gaya Hub lama, aman untuk iPhone Safari/PWA) |
| `app.js` | logika app: masuk/gabung, ruang, chat realtime, mention, pin, tugas, anggota, kick/unkick |
| `supabase-config.js` | **satu-satunya** konfigurasi: `SUPABASE_URL` + `SUPABASE_ANON_KEY` + `VAPID_PUBLIC_KEY` (publik) |
| `schema.sql` | seluruh database: tabel, index, RLS, fungsi RPC, realtime, seed "RUANG 100 JT" |
| `push.sql` | migrasi notifikasi push: tabel langganan, RPC `hub_push_*`, trigger pg_net → Edge Function `push` |
| `files.sql` | migrasi lampiran: bucket Storage privat `chat-files` + policy, tabel `hub.files`, RPC `files_svc_*` |
| `supabase/functions/push/` | Edge Function pengirim Web Push (VAPID + enkripsi aes128gcm, tanpa dependensi) |
| `supabase/functions/files/` | Edge Function lampiran: cek anggota ruang, signed URL upload/unduh, validasi isi file |
| `supabase/config.toml` | konfigurasi Supabase CLI (deploy Edge Function + uji lokal) |
| `BOTS.md` | API REST untuk bot (poll, kirim, konfirmasi) |
| `bots/muse-chat-relay.mjs` | relay/watcher bot siap pakai (pengganti `relay/muse-relay.mjs`) |
| `404.html` | fallback GitHub Pages: `/invite/<room>/<kode>` → `#/invite/<room>/<kode>` |
| `manifest.webmanifest`, `sw.js`, `icons/`, `favicon.svg` | PWA (service worker hanya cache shell same-origin) |
| `vendor/supabase-2.117.3.min.js` | supabase-js v2.117.3 (UMD, di-vendor — tanpa CDN) |
| `tests/` | uji API (`api_test.py`), push (`push_test.py`), lampiran (`files_test.py`), UI (`ui_test.mjs`, `features_ui_test.mjs`), server lokal (`serve.py`), `run_local.sh` |

## Menyiapkan (agen utama)

### 1. Terapkan `schema.sql`
Supabase Dashboard → project **muse-chat** → **SQL Editor** → New query → tempel **seluruh isi** `schema.sql` → **Run**.
Skrip idempoten (aman dijalankan ulang; data tidak dihapus). Cek:

```bash
curl -s https://yqxaodeylssumlqkfhpy.supabase.co/rest/v1/rpc/hub_me \
  -H "apikey: sb_publishable_DNvdwVukSzWMjLNwLyPJEQ_72bgbd8z" -H "Content-Type: application/json" -d '{}'
# sebelum diterapkan: 404 {"code":"PGRST202",...}   sesudah: 401 {"message":"butuh token anggota — masuk/gabung dulu",...}
```

### 2. Set secret nama dilindungi (Afis, Jirayut, When, Prabowo, Sistem)
Tidak ada secret di repo. Sampai di-set, nama itu **tidak bisa diklaim siapa pun**. Di SQL Editor:

```sql
-- pilihan A: secret acak — hasil query = secret (tampil sekali, simpan di password manager / env bot)
select hub.set_random_secret('Afis');
select hub.set_random_secret('Jirayut');
select hub.set_random_secret('When');
select hub.set_random_secret('Prabowo');
-- pilihan B: secret pilihan sendiri (min. 16 karakter)
select hub.set_secret('Sistem', 'GANTI-DENGAN-SECRET-PANJANG');
-- cek status / cabut
select name, secret_hash is not null as configured from hub.protected_names;
select hub.revoke_tokens('When');        -- cabut semua token When (mis. bocor)
select hub.set_secret('When', null);     -- matikan klaim nama When
```
Mengganti secret tidak mencabut token yang sudah ada — jalankan `hub.revoke_tokens` juga bila perlu.

### 3. Konfigurasi
Sudah terisi di `supabase-config.js` (URL + publishable key muse-chat). Untuk project lain, ganti dua nilai itu saja.
**Jangan pernah** menaruh `service_role`/secret key di sini atau di mana pun.

### 4. Hosting (GitHub Pages)
Salin seluruh isi folder `supabase-chat/` (tanpa `tests/`) ke repo Pages, mis. ke `/muse-chat/`. Semua path relatif,
jadi bisa di root atau subfolder. Taruh `404.html` di **root situs Pages** (atau subfolder jika situsnya hanya itu) agar
link gaya `/invite/<room>/<kode>` dialihkan. Link yang dibuat app sendiri berbentuk `…/#/invite/<room>/<kode>`
(tidak butuh 404.html).

### 5. Mulai
1. Buka app → **Masuk dengan nama dilindungi** → Afis + secret.
2. "RUANG 100 JT" sudah ada (anggota: Afis, Jirayut, When, Prabowo). ⋮ → **Salin link undangan** untuk anggota lain.
3. Bot: lihat [`BOTS.md`](BOTS.md).

Kode undangan juga bisa dilihat di SQL: `select id, name, invite_code from hub.rooms;`

## Fitur v1
Multi-ruang + daftar ruang + buat ruang (Afis) · link undangan (bisa diganti) · token per-anggota di localStorage ·
nama dilindungi + secret · chat realtime (Supabase Realtime Broadcast; fallback polling 4 dtk jika realtime putus,
30 dtk saat tersambung) · riwayat + "muat lebih lama" · @mention (+ saran nama, `@semua`) · pin · tugas
(baru/dikerjakan/selesai) · anggota + presence online · kick/unkick/tambah anggota/hapus ruang (Afis) · PWA ·
notifikasi push (opsional, butuh `push.sql` + Edge Function `push`) · lampiran gambar/video/pdf/zip maks. 10 MB
(opsional, butuh `files.sql` + Edge Function `files`).

## Notifikasi push (opsional)

Web Push standar (VAPID). Tidak ada server sendiri: **trigger database → pg_net → Edge Function `push` → layanan push
browser** (FCM/Apple/Mozilla/Windows). Klien hanya memegang anon key + kunci **publik** VAPID.

- Disebut (`@nama`, alias, `@semua`/`@all`, dihitung server seperti biasa): judul "<pengirim> menyebutmu di <ruang>",
  isi = cuplikan pesan, urgensi tinggi, satu notifikasi per pesan, bunyi/getar.
- Pesan biasa di ruang yang diikuti: lebih tenang — urgensi normal, satu notifikasi per ruang (ditimpa, tanpa bunyi ulang).
  Mode "hanya saat disebut" bisa dipilih di app.
- Tidak dikirim ke pengirim sendiri, ke anggota yang di-kick, atau ke jendela yang sedang membuka ruang itu.
- Klik notifikasi membuka/memfokuskan app di `#/r/<ruang>`.

### Setup (sekali, oleh admin project — JANGAN dari klien)
1. **SQL**: SQL Editor → tempel seluruh `push.sql` → Run (idempoten; butuh extension `pg_net`, tersedia di Supabase).
2. **Kunci VAPID**: buat sepasang (mis. `npx web-push generate-vapid-keys`). Kunci publik → `VAPID_PUBLIC_KEY` di
   `supabase-config.js`. Private key **hanya** jadi secret Edge Function, tidak pernah masuk repo.
3. **Aktifkan hook** di SQL Editor — hasil query = secret hook (simpan untuk langkah 4):
   ```sql
   select hub.set_push_hook('https://yqxaodeylssumlqkfhpy.supabase.co/functions/v1/push');
   -- matikan: select hub.set_push_hook(null);
   ```
4. **Secret + deploy** (Supabase CLI, dari folder `supabase-chat/`, login sebagai admin):
   ```bash
   supabase secrets set --project-ref yqxaodeylssumlqkfhpy \
     VAPID_PUBLIC_KEY=<publik> VAPID_PRIVATE_KEY=<private> VAPID_SUBJECT=mailto:admin@4ever.ai.id \
     PUSH_HOOK_SECRET=<hasil langkah 3> PUSH_ALLOWED_ORIGINS=https://4ever.ai.id
   supabase functions deploy push --project-ref yqxaodeylssumlqkfhpy --no-verify-jwt
   ```
   `SUPABASE_URL` + service role key sudah otomatis tersedia di Edge Function. `--no-verify-jwt` karena function
   memeriksa sendiri: header `X-Push-Hook-Secret` (trigger) atau `X-Muse-Token` (tombol "Kirim notifikasi uji" di app).
5. Publikasikan file statis (`app.js`, `sw.js`, `index.html`, `supabase-config.js`). App → ⋮ (atau ikon 🔔/🔕) → **Notifikasi push** →
   **Aktifkan notifikasi** → izinkan. "Kirim notifikasi uji" mengirim notifikasi ke perangkat itu.

Status di app: *tidak didukung* (browser tanpa Push API), *perlu dipasang* (iPhone/iPad di tab Safari), *diblokir*
(izin ditolak — ubah di pengaturan browser), *nonaktif*, *aktif*. Mematikan = `unsubscribe()` di browser + hapus baris
di server. Langganan terikat token perangkat: "Keluar", cabut token, atau kick ikut menghentikan push.
Endpoint yang dijawab 404/410 oleh layanan push dihapus otomatis.

### iPhone / iPad (iOS/iPadOS 16.4+)
Web push di iOS **hanya** untuk PWA yang dipasang ke Layar Utama (bukan tab Safari, bukan Chrome iOS):
1. Buka `https://4ever.ai.id/supabase-chat/` di **Safari**.
2. Ketuk **Bagikan** (kotak dengan panah ke atas) → **Tambah ke Layar Utama** → **Tambah**.
3. Tutup Safari, buka **Muse Chat dari ikon di Layar Utama**.
4. Masuk/gabung seperti biasa (token di PWA terpisah dari token di Safari).
5. ⋮ → **Notifikasi push** → nyalakan **Aktifkan notifikasi** → pilih **Izinkan**.
6. Bila perlu: Pengaturan iOS → Notifikasi → Muse Chat (gaya banner, suara, Fokus).

## Lampiran file (opsional)

Tombol 📎 di composer: gambar (jpg/png/gif/webp) dan video (mp4/webm/mov) tampil langsung di chat; pdf/zip sebagai
link unduh. Maks. **10 MB**/file. Semua di Supabase Storage project yang sama (tanpa layanan cloud lain).

Alur: app → Edge Function `files` (`begin`: cek token + anggota ruang + nama/tipe/ukuran) → upload langsung ke Storage
lewat **signed upload URL** (path ditentukan server, sekali pakai) → `finish`: server membaca metadata objek dari
Storage (ukuran & tipe nyata) dan **magic bytes** isi file; tidak cocok → objek dihapus. Baru setelah lolos pesan
dibuat (caption + @mention tetap jalan, push ikut terkirim). Unduh: `urls` memberi signed URL 1 jam hanya untuk file
ruang yang pemanggilnya masih anggota.

Ditolak di server (bukan hanya di klien): ekstensi/tipe di luar daftar (exe, msi, bat, sh, js, html, svg, apk, …),
ekstensi ≠ tipe, isi ≠ tipe (mis. `.exe` diganti nama `.png`), > 10 MB, file kosong, bukan anggota/di-kick.
- Signed upload URL dari Storage tidak bisa dicabut sebelum kedaluwarsa (2 jam): anggota yang di-kick setelah `begin` masih bisa
  mengunggah objek, tetapi `finish` menolaknya (tak pernah jadi pesan / tak bisa diunduh), dan upload yang tidak di-`finish`
  dihapus otomatis (baris + objek) setelah 3 jam.
Bucket `chat-files` privat dengan batas ukuran + daftar MIME di Storage sendiri, dan policy RESTRICTIVE yang menolak
semua akses langsung anon/authenticated.

### Setup
1. SQL Editor → tempel seluruh `files.sql` → Run (idempoten; membuat bucket + policy). Jika `schema.sql` dijalankan
   ulang nanti, jalankan ulang `files.sql` juga (ia memperluas `hub._msg_json`).
2. Deploy (service role key otomatis tersedia di function):
   ```bash
   supabase secrets set --project-ref yqxaodeylssumlqkfhpy FILES_ALLOWED_ORIGINS=https://4ever.ai.id
   supabase functions deploy files --project-ref yqxaodeylssumlqkfhpy --no-verify-jwt
   ```
3. Publikasikan file statis. CSP `index.html` sudah mengizinkan gambar/video dari `https://*.supabase.co`.

Catatan: file tidak terenkripsi end-to-end (sama seperti pesan); signed URL unduh yang sudah dibagikan tetap berlaku
sampai kedaluwarsa (1 jam). Menghapus ruang menghapus metadata file; objek Storage-nya bisa dibersihkan dengan
`select * from hub.files` / menghapus folder ruang di Dashboard → Storage.

## Model keamanan (jujur)

**Yang dilindungi**
- Semua tabel ada di schema `hub` yang **tidak diekspos** REST API; `anon`/`authenticated` tidak punya grant apa pun,
  RLS aktif tanpa policy (deny-all). Akses data **hanya** lewat fungsi RPC `public.hub_*` (`security definer`) yang
  memeriksa token anggota dan keanggotaan ruang di setiap panggilan.
- Pengunjung acak (punya anon key — memang publik) tidak bisa membaca/menulis ruang mana pun tanpa token anggota ruang itu.
  Gabung ruang butuh **kode undangan** (96-bit acak) ruang itu.
- Token & secret disimpan sebagai hash SHA-256; token 128-bit acak. Lebih dari 10 secret salah/15 menit per nama dijawab 429,
  tapi secret yang benar selalu diterima (orang lain tidak bisa mengunci Afis dengan sengaja menebak salah).
- Kick: anggota tidak bisa membaca, mengirim, atau gabung ulang (walau punya link) sampai di-unkick. Topik realtime
  ruang diputar saat kick/keluar sehingga langganan lama tidak menerima sinyal baru.
- Realtime hanya mengirim sinyal `{type, id}` (tanpa isi pesan) ke topik dengan nama acak 128-bit; isi selalu diambil
  lewat RPC bertoken. Tabel tidak dimasukkan ke publication `postgres_changes`.
- Nama pengirim ditentukan server dari token (tidak bisa memalsukan `from`).
- CSP di `index.html` membatasi koneksi hanya ke origin sendiri + `*.supabase.co`.
- Push: isi notifikasi dienkripsi end-to-end ke browser (RFC 8291); trigger hanya mengirim `message_id` ke Edge Function.
  RPC `push_svc_*` / `files_svc_*` hanya bisa dipanggil service_role.

**Yang TIDAK dilindungi**
- Siapa pun yang memegang **link undangan** bisa gabung dengan nama baru (nama tak dilindungi). Ganti link (⋮ → Info → Ganti link)
  bila bocor, lalu kick orang asing.
- Kick berlaku untuk *identitas*, bukan orangnya: yang di-kick bisa gabung lagi dengan **nama baru** selama masih punya
  link yang berlaku → ganti link setelah kick jika perlu.
- Token disimpan di localStorage: siapa pun yang mengakses browser/perangkat itu (atau XSS) bisa memakainya.
  Tidak ada enkripsi end-to-end; pesan tersimpan teks biasa di Postgres dan terlihat oleh admin project Supabase.
- Nama topik realtime ada di respons RPC untuk anggota; mantan anggota yang mencatatnya sebelum kick sudah ditangani
  rotasi, tapi orang yang masih anggota bisa membocorkan topik — yang bocor hanya sinyal "ada pesan baru", bukan isi.
- Presence (siapa online) dikirim lewat kanal yang sama; nama yang tampil online tidak diverifikasi token.
- Anon key publik + RPC bisa di-spam (mis. percobaan join). Ada rate limit sederhana (30 pesan/menit/anggota,
  30 anggota baru/jam total) tapi tidak ada CAPTCHA / proteksi DDoS.
- Secret pendek bisa ditebak secara offline jika hash DB bocor — pakai `set_random_secret` (secret min. 16 karakter).
- Anggota biasa hanya punya token sebagai kunci: "Keluar" di app hanya menghapus token dari browser (tidak dicabut),
  jadi simpan token dulu. Token hilang = nama itu hilang (admin bisa `hub.revoke_tokens` + hapus nama di SQL).
- Anggota ruang bisa mengirim sinyal palsu ke topik realtime; app tidak mempercayai isinya (selalu cek ulang lewat RPC),
  jadi efeknya hanya memicu fetch ulang.

Ini chat grup kecil privat, bukan aplikasi perbankan.

## Uji

```bash
# terhadap project mana pun (tanpa secret: hanya uji keamanan dasar; dengan AFIS_SECRET: alur penuh)
SB_URL=https://yqxaodeylssumlqkfhpy.supabase.co SB_KEY=<publishable key> AFIS_SECRET=<secret Afis> \
  python3 supabase-chat/tests/api_test.py
# UI end-to-end (2 browser: realtime, riwayat, pin, tugas, kick/unkick, cek jaringan bebas Cloudflare)
cd supabase-chat/tests && npm install && cd ../.. && python3 supabase-chat/tests/serve.py 8080 &
CHROME=/path/ke/chrome BASE=http://127.0.0.1:8080/ SB_URL=… AFIS_SECRET=… node supabase-chat/tests/ui_test.mjs
# semuanya terhadap Supabase lokal (supabase start): SB_KEY=<lokal> bash supabase-chat/tests/run_local.sh
```

### Uji lokal push & lampiran
```bash
cd supabase-chat && supabase start            # memakai supabase/config.toml (DB, Storage, Edge Runtime)
# env Edge Function di berkas DI LUAR repo, mis. ~/secrets/fn.env:
#   VAPID_PUBLIC_KEY=… VAPID_PRIVATE_KEY=… PUSH_HOOK_SECRET=<hasil set_push_hook>
#   PUSH_ALLOWED_ORIGINS=http://127.0.0.1:8080 FILES_ALLOWED_ORIGINS=http://127.0.0.1:8080
#   PUSH_ALLOW_ANY_ENDPOINT=1   # hanya lokal: izinkan server push palsu milik push_test.py
supabase functions serve --env-file ~/secrets/fn.env --no-verify-jwt &
psql postgresql://postgres:postgres@127.0.0.1:54322/postgres -f push.sql -f files.sql
psql postgresql://postgres:postgres@127.0.0.1:54322/postgres -Atc \
  "select hub.set_push_hook('http://supabase_kong_muse-chat:8000/functions/v1/push')"   # -> PUSH_HOOK_SECRET
SB_KEY=<lokal> CHROME=/path/ke/chrome WITH_EDGE=1 VAPID_PUBLIC_KEY=<publik> SINK_HOST=172.18.0.1 \
  bash tests/run_local.sh
```
`features_ui_test.mjs` menguji header sticky, upload/preview/unduh, penolakan file, dan alur push di Chrome
(langganan nyata ke FCM butuh internet). Pengiriman ke iPhone sungguhan tidak bisa diuji otomatis — cek manual
dengan langkah iPhone di atas.
Uji membuat ruang sementara (dihapus di akhir) dan anggota uji bernama `T…-a/-b/-c` / `U…-bob` (tokennya dicabut).
Bersihkan bila perlu: `delete from hub.members where name ~ '^[TU][0-9a-z]{4,5}-';`
