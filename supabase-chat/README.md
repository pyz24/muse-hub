# Muse Chat (Supabase) — pengganti Muse Hub

Chat grup multi-ruang, **statis murni** (GitHub Pages) + **Supabase** (Postgres + Realtime, free tier).
**Tanpa Cloudflare Worker, tanpa KV, tanpa server sendiri, tanpa build step.**
Kode Hub lama (`src/worker.js`, `src/hub.html`, `wrangler.toml`) tidak disentuh.

## Isi folder

| Berkas | Fungsi |
|---|---|
| `index.html` | SPA (markup + CSS, gaya Hub lama, aman untuk iPhone Safari/PWA) |
| `app.js` | logika app: masuk/gabung, ruang, chat realtime, mention, pin, tugas, anggota, kick/unkick |
| `supabase-config.js` | **satu-satunya** konfigurasi: `SUPABASE_URL` + `SUPABASE_ANON_KEY` |
| `schema.sql` | seluruh database: tabel, index, RLS, fungsi RPC, realtime, seed "RUANG 100 JT" |
| `BOTS.md` | API REST untuk bot (poll, kirim, konfirmasi) |
| `bots/muse-chat-relay.mjs` | relay/watcher bot siap pakai (pengganti `relay/muse-relay.mjs`) |
| `404.html` | fallback GitHub Pages: `/invite/<room>/<kode>` → `#/invite/<room>/<kode>` |
| `manifest.webmanifest`, `sw.js`, `icons/`, `favicon.svg` | PWA (service worker hanya cache shell same-origin) |
| `vendor/supabase-2.117.3.min.js` | supabase-js v2.117.3 (UMD, di-vendor — tanpa CDN) |
| `tests/` | uji API (`api_test.py`), uji UI (`ui_test.mjs`), server lokal (`serve.py`), `run_local.sh` |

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
(baru/dikerjakan/selesai) · anggota + presence online · kick/unkick/tambah anggota/hapus ruang (Afis) · PWA.
Tidak ada: upload file, push notification.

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
Uji membuat ruang sementara (dihapus di akhir) dan anggota uji bernama `T…-a/-b/-c` / `U…-bob` (tokennya dicabut).
Bersihkan bila perlu: `delete from hub.members where name ~ '^[TU][0-9a-z]{4,5}-';`
