#!/usr/bin/env bash
# Uji lengkap terhadap Supabase LOKAL (supabase CLI + Docker). Tidak menyentuh project produksi.
#   supabase init && supabase start      (sekali, di folder mana pun)
#   CHROME=/path/ke/chrome bash supabase-chat/tests/run_local.sh
# Uji push + lampiran (opsional, butuh `supabase start` dengan storage dari folder supabase-chat/ dan
# `supabase functions serve --env-file <berkas di luar repo>`; lihat README "Uji lokal push & lampiran"):
#   WITH_EDGE=1 VAPID_PUBLIC_KEY=... SINK_HOST=172.18.0.1 bash supabase-chat/tests/run_local.sh
set -euo pipefail
cd "$(dirname "$0")/.."
DB=${DB_URL:-postgresql://postgres:postgres@127.0.0.1:54322/postgres}
SB_URL=${SB_URL:-http://127.0.0.1:54321}
SB_KEY=${SB_KEY:?set SB_KEY ke PUBLISHABLE_KEY / ANON_KEY dari "supabase status"}
psql "$DB" -v ON_ERROR_STOP=1 -q -f schema.sql
if [ -n "${WITH_EDGE:-}" ]; then
  psql "$DB" -v ON_ERROR_STOP=1 -q -f push.sql
  psql "$DB" -v ON_ERROR_STOP=1 -q -f files.sql
fi
AFIS_SECRET=$(psql "$DB" -Atc "select hub.set_random_secret('Afis')")
WHEN_SECRET=$(psql "$DB" -Atc "select hub.set_random_secret('When')")
export SB_URL SB_KEY AFIS_SECRET WHEN_SECRET
# DB lokal saja: mundurkan created_at anggota uji agar batas 30 anggota baru/jam tidak terpicu antar-suite.
age() { psql "$DB" -qAtc "update hub.members set created_at = created_at - interval '2 hours' where kind = 'member'" >/dev/null; }
python3 tests/api_test.py; age
if [ -n "${WITH_EDGE:-}" ]; then
  DB_URL=$DB python3 tests/files_test.py; age
  DB_URL=$DB python3 tests/push_test.py; age
fi
(cd tests && npm install --no-audit --no-fund >/dev/null)
SB_URL=$SB_URL SB_KEY=$SB_KEY VAPID_PUBLIC_KEY=${VAPID_PUBLIC_KEY:-} python3 tests/serve.py 8080 & SRV=$!
trap 'kill $SRV' EXIT
sleep 1
BASE=http://127.0.0.1:8080/ node tests/ui_test.mjs
if [ -n "${WITH_EDGE:-}" ]; then age; BASE=http://127.0.0.1:8080/ node tests/features_ui_test.mjs; fi
