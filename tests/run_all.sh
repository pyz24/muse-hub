#!/usr/bin/env bash
# Jalankan wrangler dev dengan KV lokal bersih, lalu uji API + UI.
# Pakai: CHROME=/path/ke/chrome bash tests/run_all.sh
set -u
cd "$(dirname "$0")/.."
[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh" >/dev/null
if curl -s -o /dev/null localhost:8787/healthz; then echo "port 8787 sudah dipakai — hentikan server lain dulu"; exit 2; fi
STATE=$(mktemp -d)
setsid npx wrangler dev --local --port 8787 --persist-to "$STATE" > /tmp/wd.log 2>&1 &
WPID=$!
trap 'kill -- -$WPID 2>/dev/null; sleep 1; rm -rf "$STATE"' EXIT
for i in $(seq 60); do curl -sf localhost:8787/healthz >/dev/null && break; sleep 1; done
rc=0
python3 tests/api_test.py || rc=1
node tests/ui_test.mjs || rc=1
node tests/push_test.mjs || rc=1
# Opsional (butuh layar + internet ke push service Google): PUSH_BROWSER=1
[ "${PUSH_BROWSER:-}" = 1 ] && { node tests/push_browser_test.mjs || rc=1; }
exit $rc
