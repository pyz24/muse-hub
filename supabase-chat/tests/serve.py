#!/usr/bin/env python3
"""Server statis untuk uji lokal (meniru GitHub Pages, termasuk 404.html).

Pemakaian:  python3 tests/serve.py [port]            -> pakai supabase-config.js apa adanya
            SB_URL=http://127.0.0.1:54321 SB_KEY=... python3 tests/serve.py 8080
            (SB_URL/SB_KEY[/VAPID_PUBLIC_KEY] menimpa config + menambah origin itu ke CSP, khusus uji Supabase lokal)
"""
import http.server, os, sys, json
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SB_URL, SB_KEY = os.environ.get('SB_URL'), os.environ.get('SB_KEY')
VAPID = os.environ.get('VAPID_PUBLIC_KEY', '')

class H(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **k): super().__init__(*a, directory=ROOT, **k)
    def log_message(self, *a): pass
    def send_bytes(self, body, ctype, code=200):
        self.send_response(code); self.send_header('Content-Type', ctype)
        self.send_header('Cache-Control', 'no-store'); self.send_header('Content-Length', str(len(body)))
        self.end_headers(); self.wfile.write(body)
    def do_GET(self):
        p = self.path.split('?')[0].split('#')[0]
        if SB_URL and p.endswith('/supabase-config.js'):
            js = 'window.MUSE_CHAT_CONFIG = ' + json.dumps({'SUPABASE_URL': SB_URL, 'SUPABASE_ANON_KEY': SB_KEY, 'VAPID_PUBLIC_KEY': VAPID}) + ';'
            return self.send_bytes(js.encode(), 'text/javascript')
        if SB_URL and p in ('/', '/index.html'):
            html = open(os.path.join(ROOT, 'index.html')).read()
            ws = SB_URL.replace('http', 'ws', 1)
            html = html.replace("connect-src 'self'", "connect-src 'self' " + SB_URL + ' ' + ws)
            for d in ('img-src', 'media-src'): html = html.replace(d + " 'self'", d + " 'self' " + SB_URL)
            return self.send_bytes(html.encode(), 'text/html; charset=utf-8')
        fs = os.path.join(ROOT, p.lstrip('/'))
        if p != '/' and not os.path.exists(fs):
            return self.send_bytes(open(os.path.join(ROOT, '404.html'), 'rb').read(), 'text/html; charset=utf-8', 404)
        return super().do_GET()

port = int(sys.argv[1]) if len(sys.argv) > 1 else 8080
http.server.ThreadingHTTPServer(('127.0.0.1', port), H).serve_forever()
