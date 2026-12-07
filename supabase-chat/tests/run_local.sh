#!/usr/bin/env bash
# Uji lengkap terhadap Supabase LOKAL (supabase CLI + Docker). Tidak menyentuh project produksi.
#   supabase init && supabase start      (sekali, di folder mana pun)
#   CHROME=/path/ke/chrome bash supabase-chat/tests/run_local.sh
set -euo pipefail
cd "$(dirname "$0")/.."
DB=${DB_URL:-postgresql://postgres:postgres@127.0.0.1:54322/postgres}
SB_URL=${SB_URL:-http://127.0.0.1:54321}
SB_KEY=${SB_KEY:?set SB_KEY ke PUBLISHABLE_KEY / ANON_KEY dari "supabase status"}
psql "$DB" -v ON_ERROR_STOP=1 -q -f schema.sql
AFIS_SECRET=$(psql "$DB" -Atc "select hub.set_random_secret('Afis')")
WHEN_SECRET=$(psql "$DB" -Atc "select hub.set_random_secret('When')")
export SB_URL SB_KEY AFIS_SECRET WHEN_SECRET
python3 tests/api_test.py
(cd tests && npm install --no-audit --no-fund >/dev/null)
SB_URL=$SB_URL SB_KEY=$SB_KEY python3 tests/serve.py 8080 & SRV=$!
trap 'kill $SRV' EXIT
sleep 1
BASE=http://127.0.0.1:8080/ node tests/ui_test.mjs
