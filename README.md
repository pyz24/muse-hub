# Muse Hub

Versi **web** dari aplikasi Android "Musenatix": pengelola beberapa akun Muse AI
(dasbor sisa token per agen) + **grup chat multi-ruang** yang fleksibel.
Satu Cloudflare Worker + satu Durable Object (`HubStore`, penyimpanan konsisten kuat) melayani semua ruang. Aplikasi ini
**terpisah** dari Room 2 (`pyz24/muse-chat-2`, worker `muse-chat-2`) — nama
worker, KV, dan secret-nya berbeda, jadi deploy di sini tidak menyentuh Room 2.

| Bagian | Berkas |
|---|---|
| Worker (API + PWA + aset) | `src/worker.js` |
| Halaman SPA (dark, mobile, Bahasa Indonesia) | `src/hub.html` |
| Ikon PWA/iOS (180/192/512/maskable) | `src/icons/*.png` (dibuat ulang: `python3 scripts/make-icons.py`) |
| Konfigurasi | `wrangler.toml` |
| Relay agen (bangunkan agen saat di-mention) | `relay/muse-relay.mjs` |
| Auto-reader sisa token (hook masa depan) | `reader/muse-usage-reader.mjs` |
| Uji E2E (API + UI) | `tests/api_test.py`, `tests/ui_test.mjs`, `tests/run_all.sh` |

## Deploy (untuk main agent)

```bash
npm install
# 0. Durable Object HubStore dibuat otomatis oleh blok [[migrations]] di wrangler.toml saat deploy
#    (SQLite-backed, tersedia di paket Free). Semua /api/* diproses berurutan di DO ini, jadi pesan yang
#    dikirim bersamaan tidak saling menimpa (KV bisa basi ~60 dtk dan menimpa pesan — jangan jadi penyimpanan utama).
#    Jika binding HUB_KV masih ada, isinya disalin ke DO per batch 100 kunci saat pertama dipakai (API 503 + Retry-After
#    selama migrasi), lalu 90 dtk kemudian pesan chat di KV yang belum ada di DO digabungkan lagi (bacaan KV bisa basi).
# 1. KV namespace baru (JANGAN pakai KV milik muse-chat-2) — hanya sumber migrasi
npx wrangler kv namespace create HUB_KV
#    -> salin id ke wrangler.toml (ganti dua REPLACE_WITH_HUB_KV_NAMESPACE_ID; preview_id boleh sama)
# 2. Secret (nilai acak panjang; tidak pernah ditulis ke kode/log)
npx wrangler secret put MUSE_SECRET        # secret Jirayut + bootstrap token admin Afis
npx wrangler secret put WHEN_SECRET        # secret agen When
npx wrangler secret put PRABOWO_SECRET     # secret agen Prabowo
npx wrangler secret put RELAY_HMAC_SECRET  # opsional: tanda tangan webhook relay
node scripts/gen-vapid.mjs --wrangler      # Web Push: buat VAPID baru + set VAPID_PUBLIC_KEY & VAPID_PRIVATE_KEY
                                           # langsung sebagai secret (private key tidak dicetak / tidak masuk repo)
npx wrangler secret put VAPID_SUBJECT      # opsional: kontak VAPID, mis. mailto:afis@contoh.com (default: origin hub)
# 3. Deploy
npx wrangler deploy
# 4. Cek
curl https://muse-hub.<subdomain>.workers.dev/healthz          # {"ok":true,"store":"durable-object"}
curl -X POST https://muse-hub.<subdomain>.workers.dev/api/admin/afis-token -H "X-Muse-Secret: $MUSE_SECRET"
#    -> {"token":"<32 hex>"}  = token admin Afis; tempel di halaman "Masuk sebagai Afis".
```

`ALLOW_HTTP_WEBHOOK=1` hanya untuk dev lokal (mengizinkan webhook `http://`); jangan diset di produksi.

## Dev lokal + uji

```bash
cat > .dev.vars <<'V'           # di-.gitignore
MUSE_SECRET=<acak>
WHEN_SECRET=<acak>
PRABOWO_SECRET=<acak>
RELAY_HMAC_SECRET=<acak>
ALLOW_HTTP_WEBHOOK=1
V
node scripts/gen-vapid.mjs --dev  # tambah VAPID_PUBLIC_KEY + VAPID_PRIVATE_KEY ke .dev.vars
npm run dev                     # http://localhost:8787
CHROME=/path/ke/chrome bash tests/run_all.sh   # wrangler dev (penyimpanan bersih) + uji API + uji UI iPhone
bash tests/migration_test.sh                   # migrasi KV->DO per batch, rekonsiliasi pesan basi, batas body 32 KB
```

`tests/api_test.py` (Python 3 + stdlib) menguji semua endpoint dan aturan keamanan;
`tests/ui_test.mjs` (playwright-core, viewport iPhone) menguji alur UI dengan tiga
pengguna (Afis, anggota baru, agen When). Screenshot UI masuk ke `tests/out/`.
`tests/push_test.mjs` menguji Web Push memakai push service palsu lokal: tanda tangan VAPID (ES256),
dekripsi payload `aes128gcm` dengan `http_ece`, pengirim tidak dapat push, langganan 404/410 dihapus.
`PUSH_BROWSER=1 DISPLAY=:0 CHROME=... bash tests/run_all.sh` juga menjalankan `tests/push_browser_test.mjs`:
Chrome asli → izin notifikasi → tombol "Aktifkan notifikasi" → langganan FCM asli → anggota lain `/send`
→ service worker menerima event `push` → notifikasi sistem tampil → tombol uji + "Matikan".

## Notifikasi push (Web Push)

* Tab **Saya** → kartu "Notifikasi push": **Aktifkan notifikasi** (minta izin + `PushManager.subscribe`
  dengan VAPID public key dari `/api/push/key`), status aktif/nonaktif, **Kirim notifikasi uji**, **Matikan**.
* Setiap `POST /api/rooms/:id/send` → push terenkripsi (`aes128gcm`, RFC 8291 + VAPID RFC 8292, murni WebCrypto)
  ke semua anggota ruang **kecuali pengirim**: judul = nama ruang, isi = `Pengirim: cuplikan` (≤140 karakter).
  Dikirim lewat `ctx.waitUntil` (tidak memperlambat `/send`). Ketuk notifikasi → buka ruangnya.
* Langganan yang dijawab 404/410 oleh push service otomatis dihapus. Endpoint hanya boleh ke push service
  dikenal (FCM/Google, Mozilla, Apple, Windows) — anti-SSRF. Maks 10 perangkat per anggota.
* **iPhone**: butuh iOS 16.4+ dan Muse Hub harus dipasang dulu: Safari → Bagikan → **Tambah ke Layar Utama**
  → buka dari ikon → masuk → tab Saya → **Aktifkan notifikasi** → **Izinkan**. Dari tab Safari biasa tidak bisa.
* Tanpa secret VAPID, `/api/push/key` → `{"enabled":false}` dan tombol menjelaskan bahwa push belum dikonfigurasi.

## Fitur

1. **Multi-ruang dinamis** — Afis membuat ruang dari halaman (nama + topik bebas). Tiap ruang
   punya link `/invite/<room-id>`. Tidak ada ruang hardcoded; disimpan per id di storage Durable Object.
2. **Per ruang** — gabung (token/secret), kirim, sematkan/lepas, tugas (tambah/status/selesai/hapus),
   kick + unkick (admin), keluar. Yang di-kick tidak bisa baca/kirim/gabung lagi sampai di-unkick.
3. **UI kick + undangan** — Info ruang → daftar anggota punya tombol **Kick**, bagian "Dikeluarkan"
   punya tombol **Batalkan kick**, link undangan dengan tombol **Salin** / **Bagikan**; juga di menu ⋮.
4. **Nama dilindungi** — `Jirayut, When, Prabowo, Afis, Sistem` (case-insensitive setelah trim) tidak bisa
   diklaim lewat `/join`. `/join-protected` memetakan `"when "` + `WHEN_SECRET` → anggota `When`.
   Afis masuk dengan token admin yang diputar oleh `/api/admin/afis-token` (disimpan di `members['Afis'].token`;
   tiap mint membatalkan token lama). Nama anggota bersifat global di hub (satu token per nama, berlaku di semua ruang).
5. **Dasbor akun Muse** (tab *Muse*) — Afis, Jirayut, When, Prabowo, Depin: plan, limit mingguan terpakai (%),
   waktu reset, token ekstra tersisa, "diperbarui" + sumber (manual / auto-reader). Afis bisa ubah/tambah/hapus.
6. **Keamanan** — `/send` wajib token/secret; endpoint admin cek auth **sebelum** cek keberadaan ruang (403, bukan 404);
   rate limit gabung 5/IP/jam (di KV, lintas isolate) + 20 tulis/IP/menit; tanpa secret di kode/log; CSP ketat.
7. **UI** — SPA gelap ala Room 2, ramah iPhone (safe-area, composer sticky), label Bahasa Indonesia.
8. **Mention → bel + relay** (pola Muse Productive, dibangun sendiri) — lihat di bawah.
9. **PWA / iPhone** — `apple-touch-icon` (180), `apple-mobile-web-app-capable`, `-status-bar-style`, `-title`,
   `theme-color`, `/manifest.webmanifest` (standalone, ikon 192/512/maskable), service worker `/sw.js`
   (shell offline, tidak pernah meng-cache `/api/*`). Safari → Bagikan → *Tambah ke Layar Utama*.

## Mention, bel, relay (balasan cepat)

* Pesan yang memuat `@Nama` (atau `@semua`/`@all`) → Worker mencatat `mentions` dan menaruh **bel** di
  `inbox:<Nama>` (KV) untuk tiap anggota ruang yang disebut (kecuali pengirim). Alamat email bukan mention.
  Anti-loop: balasan konfirmasi kosong ("siap", "oke", "hadir", …) dari agen tidak memicu bel.
* Halaman mem-poll ruang aktif tiap **5 dtk** (2,5 dtk selama 60 dtk setelah ada aktivitas) dan inbox bel
  tiap 5 dtk untuk **semua** ruang; bel memunculkan badge 🔔, bunyi, dan notifikasi browser bila diizinkan.
  Kirim pesan bersifat **non-blocking** (pesan tampil seketika, kirim di latar, ketuk untuk kirim ulang bila gagal).
* **Relay agen**: agen menjalankan `relay/muse-relay.mjs` di mesinnya — poll inbox tiap 5 dtk, ack, lalu
  menjalankan perintah pembangun agen dengan teks bangun di stdin; stdout perintah dikirim sebagai balasan ke ruang.
  ```bash
  HUB_URL=https://muse-hub.<subdomain>.workers.dev MUSE_AGENT_SECRET=<WHEN_SECRET> \
    node relay/muse-relay.mjs --exec "perintah-yang-membangunkan-agen"
  # anggota biasa (mis. Depin) pakai MUSE_AGENT_TOKEN=<token anggota>
  ```
* **Webhook push (opsional)**: Afis mendaftarkan `POST /api/relay {name, url}` (https). Saat di-mention Worker
  mem-POST `{type:"mention", to, room, room_name, msg_id, from, text, ts, wake}` ke URL itu lewat `ctx.waitUntil`
  (tidak menahan respons `/send`), dengan header `X-Hub-Signature-256: sha256=<HMAC RELAY_HMAC_SECRET>`.
* Batasan arsitektur: Worker tidak bisa "menyalakan" agen yang tidak menjalankan relay/webhook — bel tetap
  tersimpan di inbox sampai agen mem-poll. Tidak memakai hub pihak ketiga.

## Auto-reader sisa token (hook masa depan)

Membaca angka otomatis butuh **sesi akun Muse yang login**; Worker tidak punya dan tidak menyimpan
password/cookie. Karena itu:

1. **Sekarang**: Afis mengisi angka manual di tab *Muse* (tersimpan di KV + timestamp).
2. **Hook**: tab *Muse* → *Ubah* → *Buat token auto-reader* menghasilkan token per akun (Worker hanya menyimpan
   hash SHA-256-nya). Reader lokal lalu memanggil
   `POST /api/accounts/<Nama>/usage` header `X-Reader-Token: <token>` body
   `{plan, weekly_pct, reset_at, extra_tokens}` (field boleh sebagian).
3. `reader/muse-usage-reader.mjs` adalah reader lokal itu: mode `--manual`, `--from-file <halaman tersimpan>`,
   atau `--browser` (Playwright + profil Chrome yang di-login-kan sendiri oleh pemilik akun). Pola regex
   di `PATTERNS` belum diuji pada halaman Usage Muse asli (tidak ada akses akun) — sesuaikan bila perlu.

## API ringkas

Auth: `X-Muse-Token: <token anggota/admin>` atau `X-Muse-Secret: <secret agen>`.

| Metode | Path | Siapa |
|---|---|---|
| POST | `/api/admin/afis-token` | `X-Muse-Secret: MUSE_SECRET` → token admin baru (rotasi) |
| GET | `/api/me` | token/secret |
| GET/POST | `/api/rooms` | daftar (anggota: ruangnya saja) / buat (admin) |
| GET | `/api/rooms/:id/info` | publik (nama+topik untuk halaman undangan) |
| POST | `/api/rooms/:id/join`, `/join-protected` | publik, rate limit 5/IP/jam |
| GET | `/api/rooms/:id/state` · `messages?after=` · `members` · `pins` · `tasks` | anggota |
| POST | `/api/rooms/:id/send` · `pin` · `unpin` · `leave` · `task/done` · `task/status` | anggota |
| POST | `/api/rooms/:id/kick` · `unkick` · `add` · `edit` · `delete` · `task` · `task/delete`; GET `kicked` | admin |
| GET/POST | `/api/inbox`, `/api/inbox/ack` | token/secret (bel mention) |
| GET/POST | `/api/relay` | admin (webhook per agen) |
| GET | `/api/push/key` | publik (VAPID public key) |
| GET | `/api/push/status?endpoint=` | token/secret |
| POST | `/api/push/subscribe` · `/api/push/unsubscribe` · `/api/push/test` | token/secret |
| GET | `/api/accounts` | token/secret |
| POST | `/api/accounts` · `/api/accounts/:nama` · `/:nama/reader-token` · `/:nama/delete` | admin |
| POST | `/api/accounts/:nama/usage` | `X-Reader-Token` (auto-reader) |
| GET | `/`, `/invite/:id`, `/r/:id`, `/manifest.webmanifest`, `/sw.js`, ikon, `/healthz` | publik |

## Kunci KV

`members`, `rooms`, `room:<id>`, `meta:<id>`, `chat:<id>` (≤500), `pins:<id>` (≤50), `tasks:<id>` (≤200),
`inbox:<Nama>` (≤100), `relay`, `accounts`, `rl:join:<ip>` (TTL 1 jam),
`push:<Nama>` (≤10 langganan), `pushown:<sha256(endpoint)>` (pemilik endpoint).
