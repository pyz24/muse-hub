#!/usr/bin/env bash
# Uji migrasi KV->DO: 250 kunci (batch), rekonsiliasi pesan basi, batas body.
cd "$(dirname "$0")/.." && [ -s "$HOME/.nvm/nvm.sh" ] && . ~/.nvm/nvm.sh >/dev/null
export CI=1 WRANGLER_SEND_METRICS=false
D=$(mktemp -d); B=$D/bulk.json
python3 - <<'P' > $B
import json
b=[{"key":"room:lama-1","value":json.dumps({"id":"lama-1","name":"Ruang Lama","topic":"dari KV","created_at":"2026-12-01T00:00:00Z","members":["Afis"],"kicked":[]})},
   {"key":"rooms","value":json.dumps(["lama-1"])},
   {"key":"chat:lama-1","value":json.dumps([{"id":"m1","from":"Afis","text":"pesan lama 1","ts":"2026-12-01T00:00:01Z","mentions":[]}])}]
b+=[{"key":"inbox:Isi%03d"%i,"value":"[]"} for i in range(247)]
print(json.dumps(b))
P
timeout 90 npx wrangler kv bulk put $B --binding HUB_KV --local --preview false --persist-to $D </dev/null >/tmp/mig-kv.log 2>&1 || { echo "bulk put gagal"; tail -3 /tmp/mig-kv.log; exit 1; }
setsid npx wrangler dev --local --port 8788 --persist-to $D --var RECONCILE_MS:4000 </dev/null >/tmp/wd2.log 2>&1 &
W=$!; trap 'kill -- -$W 2>/dev/null; sleep 1; rm -rf "$D"' EXIT
for i in $(seq 60); do curl -sf localhost:8788/healthz >/dev/null && break; sleep 1; done
for i in 1 2 3 4; do echo "permintaan $i: $(curl -s -o /dev/null -w '%{http_code}' localhost:8788/api/rooms/lama-1/info)"; done
echo "info: $(curl -s localhost:8788/api/rooms/lama-1/info)"
# KV versi lama menerima pesan 'telat' (meniru bacaan basi / isolate lama saat rollout)
timeout 60 npx wrangler kv key put --binding HUB_KV --local --preview false --persist-to $D chat:lama-1 '[{"id":"m1","from":"Afis","text":"pesan lama 1","ts":"2026-12-01T00:00:01Z","mentions":[]},{"id":"m2","from":"When","text":"pesan telat 2","ts":"2026-12-01T00:00:02Z","mentions":[]}]' </dev/null >/dev/null 2>&1
sleep 8
python3 - <<'P'
import json,urllib.request
H='http://localhost:8788'
def call(m,p,b=None,h=None):
    r=urllib.request.Request(H+p,method=m,data=json.dumps(b).encode() if b is not None else None,headers=dict({'Content-Type':'application/json'},**(h or {})))
    try:
        with urllib.request.urlopen(r) as x: return x.status, json.load(x)
    except urllib.error.HTTPError as e: return e.code, e.read()[:80]
sec=[l.split('=',1)[1].strip() for l in open('.dev.vars') if l.startswith('MUSE_SECRET=')][0]
st,j=call('POST','/api/admin/afis-token',{},{'X-Muse-Secret':sec}); tok=j['token']
st,j=call('GET','/api/rooms/lama-1/messages',None,{'X-Muse-Token':tok})
print('pesan setelah rekonsiliasi:', [m['text'] for m in j.get('messages',[])])
r=urllib.request.Request(H+'/api/rooms/lama-1/send',method='POST',data=b'{"text":"'+b'x'*40000+b'"}',headers={'Content-Type':'application/json','X-Muse-Token':tok})
try: urllib.request.urlopen(r); print('body besar: diterima (SALAH)')
except urllib.error.HTTPError as e: print('body 40KB ->', e.code)
P
