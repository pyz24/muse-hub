// Muse Chat — SPA statis (GitHub Pages). Backend: Supabase (RPC Postgres + Realtime Broadcast).
// Tidak ada Worker, tidak ada KV, tidak ada server sendiri. Semua akses data lewat RPC `hub_*`
// yang memeriksa token anggota; Realtime hanya "ping" {type,id} ke topik rahasia per ruang.
(() => {
  'use strict';
  const CFG = window.MUSE_CHAT_CONFIG || {};
  const SB_URL = String(CFG.SUPABASE_URL || '').replace(/\/+$/, '');
  const SB_KEY = String(CFG.SUPABASE_ANON_KEY || '');
  const VAPID_KEY = String(CFG.VAPID_PUBLIC_KEY || '');
  const LS = 'musechat.v1';
  const POLL_LIVE = 30000, POLL_DEAD = 4000;
  const PROTECTED = ['Afis', 'Jirayut', 'When', 'Prabowo', 'Sistem'];
  const COLORS = ['#e17076', '#7bc862', '#65aadd', '#a695e7', '#ee7aae', '#6ec9cb', '#faa774', '#e5ca77'];

  const $ = id => document.getElementById(id);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const color = n => { let h = 0; for (const c of String(n)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return COLORS[h % COLORS.length]; };
  const initial = n => String(n || '?').trim().charAt(0).toUpperCase() || '?';
  const fmtTime = ts => { const d = new Date(ts); return d.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' }); };
  const fmtDay = ts => { const d = new Date(ts), t = new Date(); const y = new Date(t); y.setDate(t.getDate() - 1);
    if (d.toDateString() === t.toDateString()) return 'Hari ini'; if (d.toDateString() === y.toDateString()) return 'Kemarin';
    return d.toLocaleDateString('id-ID', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }); };
  const fmtShort = ts => { if (!ts) return ''; const d = new Date(ts); return d.toDateString() === new Date().toDateString() ? fmtTime(ts) : d.toLocaleDateString('id-ID', { day: 'numeric', month: 'short' }); };
  const isProtected = n => PROTECTED.some(p => p.toLowerCase() === String(n || '').trim().toLowerCase());
  const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

  // ---------- penyimpanan lokal ----------
  const store = (() => { try { return JSON.parse(localStorage.getItem(LS)) || {}; } catch (e) { return {}; } })();
  store.lastRead = store.lastRead || {};
  const save = () => { try { localStorage.setItem(LS, JSON.stringify(store)); } catch (e) {} };
  const setIdentity = (name, token, admin) => {
    if (store.token && store.token !== token && store.pushFor && store.pushFor !== name) dropPush(store.token);
    store.name = name; store.token = token; store.admin = !!admin; save();
  };
  const clearIdentity = () => { delete store.name; delete store.token; delete store.admin; save(); };

  // ---------- API (PostgREST RPC) ----------
  class ApiError extends Error { constructor(msg, status) { super(msg); this.status = status; } }
  async function api(fn, args = {}, { auth = true } = {}) {
    if (!SB_URL || !SB_KEY || /REPLACE|YOUR_/i.test(SB_URL + SB_KEY)) throw new ApiError('Supabase belum dikonfigurasi (supabase-config.js)', 0);
    const body = { ...args };
    if (auth && store.token) body.p_token = store.token;
    const headers = { apikey: SB_KEY, 'Content-Type': 'application/json' };
    if (SB_KEY.startsWith('eyJ')) headers.Authorization = 'Bearer ' + SB_KEY; // anon key gaya lama (JWT)
    let r;
    try { r = await fetch(SB_URL + '/rest/v1/rpc/' + fn, { method: 'POST', headers, body: JSON.stringify(body) }); }
    catch (e) { throw new ApiError('jaringan bermasalah — coba lagi', 0); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      if (r.status === 401 && auth && store.token) { clearIdentity(); setTimeout(route, 0); }
      throw new ApiError((j && (j.message || j.error)) || ('HTTP ' + r.status), r.status);
    }
    return j;
  }

  // ---------- Realtime ----------
  const sb = (window.supabase && SB_URL && SB_KEY) ? window.supabase.createClient(SB_URL, SB_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    realtime: { params: { eventsPerSecond: 10 } },
  }) : null;

  // ---------- UI util ----------
  let toastT;
  const toast = msg => { const t = $('toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, 2600); };
  const line = (id, msg, kind) => { const e = $(id); e.textContent = msg || ''; e.className = 'msgline' + (kind ? ' ' + kind : ''); };
  const copy = async text => { try { await navigator.clipboard.writeText(text); toast('Disalin'); } catch (e) { prompt('Salin:', text); } };
  const views = ['vLogin', 'vRooms', 'vInvite', 'vRoom', 'vAccounts', 'vSettings'];
  const show = v => {
    views.forEach(x => { if ($(x)) $(x).hidden = x !== v; });
    const tb = $('tabbar');
    if (tb) {
      tb.hidden = !['vRooms', 'vAccounts', 'vSettings'].includes(v);
      const map = { vRooms: 'rooms', vAccounts: 'accounts', vSettings: 'settings' };
      for (const b of tb.querySelectorAll('button')) b.classList.toggle('on', b.dataset.tab === map[v]);
    }
  };
  const setHead = (title, sub, { back = false, av = null } = {}) => {
    $('headTitle').textContent = title; $('headSub').textContent = sub || '';
    $('backBtn').hidden = !back; $('headAv').textContent = initial(av || title); $('headAv').style.background = av ? color(av) : '';
  };
  const baseUrl = () => location.href.split('#')[0].split('?')[0];
  const inviteLink = (id, code) => baseUrl() + '#/invite/' + id + '/' + code;
  const URL_RE = /https?:\/\/[^\s<>"]+[^\s<>"'.,;:!?)\]]/g;
  const mentionify = t => esc(t).replace(/(^|[^a-zA-Z0-9_.@\/])@([A-Za-z0-9][A-Za-z0-9_.-]*)/g, '$1<span class="at">@$2</span>');
  const linkify = s => {
    const str = String(s == null ? '' : s); let out = '', i = 0;
    for (const m of str.matchAll(URL_RE)) {
      out += mentionify(str.slice(i, m.index)) + '<a href="' + esc(m[0]) + '" target="_blank" rel="noopener noreferrer">' + esc(m[0]) + '</a>';
      i = m.index + m[0].length;
    }
    return out + mentionify(str.slice(i));
  };

  // ---------- menu header ----------
  let menuItems = [];
  const setMenu = items => { menuItems = items; $('dotsBtn').hidden = !items.length; };
  $('dotsBtn').onclick = e => {
    e.stopPropagation();
    const m = $('menu');
    if (!m.hidden) { m.hidden = true; return; }
    m.innerHTML = menuItems.map((it, i) => '<button type="button" data-i="' + i + '"' + (it.danger ? ' class="danger"' : '') + '>' + esc(it.label) + '</button>').join('');
    m.hidden = false;
  };
  $('menu').onclick = e => { const b = e.target.closest('button'); if (!b) return; $('menu').hidden = true; menuItems[+b.dataset.i].fn(); };
  document.addEventListener('click', () => { $('menu').hidden = true; });
  $('backBtn').onclick = () => { location.hash = '#/'; };

  // ---------- sheet ----------
  let sheetRender = null;
  const openSheet = render => { sheetRender = render; $('sheet').hidden = false; render($('sheetBody')); };
  const closeSheet = () => { sheetRender = null; $('sheet').hidden = true; $('sheetBody').innerHTML = ''; };
  const refreshSheet = () => { if (sheetRender) sheetRender($('sheetBody')); };
  $('sheetX').onclick = closeSheet;
  $('sheet').onclick = e => { if (e.target === $('sheet')) closeSheet(); };
  const actions = (preview, items) => {
    const c = $('actCard');
    c.innerHTML = (preview ? '<div class="prev">' + esc(preview) + '</div>' : '') +
      items.map((it, i) => '<button type="button" data-i="' + i + '"' + (it.danger ? ' style="color:var(--danger)"' : '') + '>' + esc(it.label) + '</button>').join('') +
      '<button type="button" data-i="x" class="mute">Batal</button>';
    $('act').hidden = false;
    c.onclick = e => { const b = e.target.closest('button'); if (!b) return; $('act').hidden = true; if (b.dataset.i !== 'x') items[+b.dataset.i].fn(); };
  };
  $('act').onclick = e => { if (e.target === $('act')) $('act').hidden = true; };

  // ================= ROUTER =================
  function parseRoute() {
    const q = new URLSearchParams(location.search);
    if (q.get('invite')) { const [id, code] = q.get('invite').split('/'); history.replaceState(null, '', baseUrl() + '#/invite/' + id + '/' + (code || '')); }
    const h = location.hash.replace(/^#\/?/, '');
    const p = h.split('/').filter(Boolean);
    if (p[0] === 'invite' && p[1]) return { v: 'invite', id: p[1], code: p[2] || '' };
    if (p[0] === 'r' && p[1]) return { v: 'room', id: p[1], code: p[2] || '' };
    if (p[0] === 'accounts') return { v: 'accounts' };
    if (p[0] === 'settings') return { v: 'settings' };
    return { v: 'home' };
  }
  async function route() {
    if ('serviceWorker' in navigator) navigator.serviceWorker.ready.then(r => r.active && r.active.postMessage({ type: 'musechat-view', hash: location.hash })).catch(() => {});
    leaveRoom();
    closeSheet();
    const r = parseRoute();
    if (r.v === 'invite') return showInvite(r.id, r.code);
    if (!store.token) { showLogin(); return; }
    if (r.v === 'room') return openRoom(r.id, r.code);
    if (r.v === 'accounts') return showAccounts();
    if (r.v === 'settings') return showSettings();
    return showRooms();
  }
  window.addEventListener('hashchange', route);

  // ================= MASUK =================
  function showLogin() {
    show('vLogin'); setHead('Muse Chat', 'belum masuk'); setMenu([]); $('pushBtn').hidden = true;
    line('lgMsg'); line('tkMsg');
  }
  $('lgBtn').onclick = async () => {
    const name = $('lgName').value, secret = $('lgSecret').value;
    if (!secret) return line('lgMsg', 'isi secret dulu', 'err');
    line('lgMsg', 'memeriksa…');
    try {
      const j = await api('hub_login', { p_name: name, p_secret: secret }, { auth: false });
      setIdentity(j.name, j.token, j.admin); $('lgSecret').value = '';
      location.hash = '#/'; route();
    } catch (e) { line('lgMsg', e.message, 'err'); }
  };
  $('tkBtn').onclick = async () => {
    const t = $('tkIn').value.trim();
    if (!t) return line('tkMsg', 'tempel token dulu', 'err');
    try {
      const j = await api('hub_me', { p_token: t }, { auth: false });
      setIdentity(j.name, t, j.admin); $('tkIn').value = '';
      location.hash = '#/'; route();
    } catch (e) { line('tkMsg', e.message, 'err'); }
  };
  // Nama dilindungi bisa login ulang dengan secret -> token perangkat ini dicabut.
  // Anggota biasa hanya punya token itu sebagai kunci -> cukup dihapus dari browser (token tetap berlaku).
  const logout = async () => {
    const prot = isProtected(store.name);
    if (!confirm(prot ? 'Keluar dari perangkat ini? Token perangkat ini dicabut; masuk lagi pakai secret.'
      : 'Keluar dari perangkat ini? Simpan dulu token kamu (Token saya) — hanya itu cara masuk lagi sebagai ' + store.name + '.')) return;
    await pushDisable().catch(() => {});
    if (prot) { try { await api('hub_logout', {}); } catch (e) {} }
    clearIdentity();
    if ($('ltBox')) $('ltBox').hidden = true;
    if ($('ltCode')) $('ltCode').textContent = '';
    location.hash = '#/'; route();
  };

  // ================= DAFTAR RUANG =================
  let roomsTimer = null;
  async function showRooms() {
    show('vRooms'); setHead('Muse Chat', 'memuat ruang…'); 
    setMenu([{ label: 'Muat ulang', fn: loadRooms }, { label: 'Notifikasi push 🔔', fn: openPush }, { label: 'Keluar (logout)', fn: logout, danger: true }]);
    refreshPush();
    $('meName').textContent = store.name; $('meAdmin').textContent = store.admin ? ' · admin' : '';
    $('myTokBox').hidden = true; $('newRoomCard').hidden = !store.admin;
    await loadRooms();
    clearInterval(roomsTimer);
    roomsTimer = setInterval(() => { if (!$('vRooms').hidden && !document.hidden) loadRooms(); }, 15000);
  }
  async function loadRooms() {
    try {
      const j = await api('hub_rooms');
      store.admin = j.admin; save();
      $('newRoomCard').hidden = !j.admin;
      $('headSub').textContent = j.rooms.length + ' ruang';
      $('roomList').innerHTML = j.rooms.length ? j.rooms.map(r => {
        const unread = r.last && r.last.from !== store.name && r.last.id > (store.lastRead[r.id] || 0);
        return '<button class="roomitem" type="button" data-id="' + esc(r.id) + '">' +
          '<span class="gav" style="background:' + color(r.name) + '">' + esc(initial(r.name)) + '</span>' +
          '<span class="rt"><span class="rn"><span>' + esc(r.name) + '</span></span>' +
          '<span class="rp">' + (r.last ? esc(r.last.from + ': ' + r.last.text) : esc(r.topic || 'belum ada pesan')) + '</span></span>' +
          '<span class="rr"><span>' + esc(r.last ? fmtShort(r.last.ts) : '') + '</span>' + (unread ? '<span class="badge">baru</span>' : '') +
          '<span>' + r.member_count + ' anggota</span></span></button>';
      }).join('') : '<div class="empty">Belum ada ruang.' + (j.admin ? ' Buat ruang baru di atas.' : ' Minta link undangan ke Afis.') + '</div>';
    } catch (e) { $('headSub').textContent = e.message; }
  }
  $('roomList').onclick = e => { const b = e.target.closest('.roomitem'); if (b) location.hash = '#/r/' + b.dataset.id; };
  $('showTokBtn').onclick = () => { $('myTok').textContent = store.token; $('myTokBox').hidden = !$('myTokBox').hidden; };
  $('myTokCopy').onclick = () => copy(store.token);
  $('nrToggle').onclick = () => { $('nrForm').hidden = !$('nrForm').hidden; line('nrMsg'); };
  $('nrCancel').onclick = () => { $('nrForm').hidden = true; };
  $('nrCreate').onclick = async () => {
    const name = $('nrName').value.trim();
    if (!name) return line('nrMsg', 'nama ruang wajib', 'err');
    const members = [...document.querySelectorAll('.nrAgent:checked')].map(x => x.value);
    try {
      const j = await api('hub_create_room', { p_name: name, p_topic: $('nrTopic').value.trim(), p_members: members });
      $('nrName').value = ''; $('nrTopic').value = ''; $('nrForm').hidden = true;
      toast('Ruang dibuat');
      location.hash = '#/r/' + j.room.id;
    } catch (e) { line('nrMsg', e.message, 'err'); }
  };

  // ================= UNDANGAN =================
  let inv = null;
  async function showInvite(id, code) {
    inv = { id, code };
    show('vInvite'); setHead('Undangan', 'ruang ' + id, { back: !!store.token }); setMenu([]); $('pushBtn').hidden = true;
    $('invTokBox').hidden = true; line('invMsg');
    $('invName').textContent = '…'; $('invTopic').textContent = '';
    const asMe = !!store.token;
    $('invAsMe').hidden = !asMe; $('invNew').hidden = asMe; $('invMeName').textContent = store.name || '';
    $('invSecretIn').hidden = true;
    try {
      const j = await api('hub_room_info', { p_room_id: id, p_invite: code }, { auth: false });
      $('invName').textContent = j.room.name; $('invTopic').textContent = (j.room.topic ? 'Topik: ' + j.room.topic + ' · ' : '') + j.room.member_count + ' anggota';
    } catch (e) {
      $('invName').textContent = 'Link undangan tidak valid'; line('invMsg', e.message, 'err');
      $('invAsMe').hidden = true; $('invNew').hidden = true;
    }
  }
  $('invNameIn').oninput = () => { $('invSecretIn').hidden = !isProtected($('invNameIn').value); };
  $('invSwitch').onclick = () => { $('invAsMe').hidden = true; $('invNew').hidden = false; };
  $('invJoinMe').onclick = async () => {
    try {
      await api('hub_join', { p_room_id: inv.id, p_invite: inv.code });
      location.hash = '#/r/' + inv.id;
    } catch (e) { line('invMsg', e.message, 'err'); }
  };
  $('invJoinBtn').onclick = async () => {
    const name = $('invNameIn').value.trim(), secret = $('invSecretIn').value;
    if (!name) return line('invMsg', 'isi nama dulu', 'err');
    line('invMsg', 'bergabung…');
    try {
      const j = await api('hub_join', { p_room_id: inv.id, p_invite: inv.code, p_name: name, p_secret: secret || null }, { auth: false });
      setIdentity(j.name, j.token, j.admin); $('invSecretIn').value = '';
      line('invMsg', 'Berhasil gabung sebagai ' + j.name, 'ok');
      $('invTokName').textContent = j.name; $('invTokVal').textContent = j.token; $('invTokBox').hidden = false;
      $('invNew').hidden = true;
    } catch (e) { line('invMsg', e.message, 'err'); }
  };
  $('invTokCopy').onclick = () => copy($('invTokVal').textContent);
  $('invOpen').onclick = () => { location.hash = '#/r/' + inv.id; };

  // ================= RUANG =================
  let R = null; // state ruang aktif
  function leaveRoom() {
    if (!R) return;
    clearInterval(R.poll); clearTimeout(R.stateT);
    if (R.channel && sb) sb.removeChannel(R.channel).catch(() => {});
    R = null;
  }
  async function openRoom(id, code) {
    show('vRoom'); setHead('…', 'memuat…', { back: true }); refreshPush();
    $('log').innerHTML = ''; $('kickedBar').hidden = true; $('pinBar').hidden = true;
    R = { id, msgs: new Map(), pending: new Map(), state: null, live: false, channel: null, topic: null, online: new Set(), hasMore: false };
    const my = R;
    try {
      let j;
      try { j = await api('hub_state', { p_room_id: id, p_limit: 150 }); }
      catch (e) {
        if (e.status === 403 && code && !/dikeluarkan/.test(e.message)) { await api('hub_join', { p_room_id: id, p_invite: code }); j = await api('hub_state', { p_room_id: id, p_limit: 150 }); }
        else throw e;
      }
      if (R !== my) return;
      applyState(j);
      j.messages.forEach(m => R.msgs.set(m.id, m));
      R.cursor = j.cursor;
      R.hasMore = j.has_more;
      renderLog(true);
      subscribe();
      R.poll = setInterval(() => { if (!document.hidden) fetchNew(); }, POLL_DEAD);
    } catch (e) {
      if (R !== my) return;
      setHead('Ruang', e.message, { back: true });
      if (/dikeluarkan/.test(e.message)) { $('kickedBar').hidden = false; }
      $('log').innerHTML = '<li class="empty">' + esc(e.message) + '</li>';
      setComposer(false);
    }
  }
  function setComposer(on) { $('text').disabled = !on; $('sendBtn').disabled = !on; $('atBtn').disabled = !on; $('fileBtn').disabled = !on; }
  function applyState(j) {
    R.state = j;
    store.admin = j.admin; save();
    const room = j.room;
    setHead(room.name, '', { back: true, av: room.name });
    updateSub();
    $('sendAs').textContent = 'sebagai ' + j.me + (j.admin ? ' (admin)' : '');
    setComposer(true); $('kickedBar').hidden = true;
    const pins = j.pins || [];
    $('pinBar').hidden = !pins.length;
    if (pins.length) { $('pinText').textContent = pins[0].from + ': ' + pins[0].text; $('pinCount').textContent = pins.length > 1 ? pins.length + ' sematan' : ''; }
    const items = [
      { label: 'Info ruang & anggota', fn: openInfo },
      { label: 'Tugas 📋 (' + (j.tasks || []).filter(t => t.status !== 'selesai').length + ' aktif)', fn: openTasks },
      { label: 'Pesan disematkan 📌 (' + pins.length + ')', fn: openPins },
      { label: 'Salin link undangan 🔗', fn: () => copy(inviteLink(room.id, room.invite_code)) },
      { label: 'Notifikasi push 🔔', fn: openPush },
    ];
    if (!j.admin) items.push({ label: 'Keluar dari ruang', danger: true, fn: leaveRoomAction });
    else items.push({ label: 'Hapus ruang', danger: true, fn: deleteRoomAction });
    setMenu(items);
    if (room.signal_topic !== R.topic && R.channel) subscribe();
    refreshSheet();
  }
  function updateSub() {
    if (!R || !R.state) return;
    const names = R.state.members.map(m => m.name);
    const on = names.filter(n => R.online.has(n));
    $('headSub').textContent = on.length ? on.join(', ') + ' online' : names.join(', ');
  }
  function subscribe() {
    if (!sb || !R || !R.state) { setRt(false); return; }
    const my = R;
    if (R.channel) sb.removeChannel(R.channel).catch(() => {});
    R.topic = R.state.room.signal_topic;
    const ch = sb.channel(R.topic, { config: { private: false, broadcast: { self: true }, presence: { key: store.name } } });
    R.channel = ch;
    ch.on('broadcast', { event: 'change' }, ({ payload }) => {
      if (R !== my) return;
      if (payload && payload.type === 'msg') fetchNew();
      else scheduleState(); // termasuk 'deleted': sinyal tidak dipercaya, state dicek ulang lewat RPC
    });
    ch.on('presence', { event: 'sync' }, () => {
      if (R !== my) return;
      R.online = new Set(Object.keys(ch.presenceState()));
      updateSub(); refreshSheet();
    });
    ch.subscribe(status => {
      if (R !== my) return;
      const live = status === 'SUBSCRIBED';
      setRt(live);
      if (live) { ch.track({ name: store.name, at: new Date().toISOString() }).catch(() => {}); fetchNew(); }
    });
  }
  function setRt(live) {
    if (!R) return;
    R.live = live;
    const e = $('rtState'); e.textContent = live ? '● realtime' : '○ polling'; e.className = 'rtstate' + (live ? ' live' : '');
    clearInterval(R.poll);
    let n = 0;
    R.poll = setInterval(() => { if (!document.hidden) { fetchNew(); if (live || ++n % 3 === 0) scheduleState(); } }, live ? POLL_LIVE : POLL_DEAD);
  }
  function scheduleState() {
    if (!R) return;
    clearTimeout(R.stateT);
    const my = R;
    R.stateT = setTimeout(async () => {
      try { const j = await api('hub_state', { p_room_id: my.id, p_limit: 0 }); if (R === my) applyState(j); }
      catch (e) { if (R === my) roomError(e); }
    }, 250);
  }
  function roomError(e) {
    if (e.status === 403 && !/dikeluarkan/.test(e.message)) { toast(e.message); location.hash = '#/'; return; }
    if (e.status === 403) {
      $('kickedBar').textContent = e.message; $('kickedBar').hidden = false; setComposer(false);
      if (R && R.channel && sb) { sb.removeChannel(R.channel).catch(() => {}); R.channel = null; }
      if (R) clearInterval(R.poll);
    }
  }
  let fetching = false, again = false;
  async function fetchNew() {
    if (!R) return;
    if (fetching) { again = true; return; }
    fetching = true;
    const my = R;
    try {
      // Cursor maju hanya dari halaman fetch (bukan dari pesan yang baru kita kirim) supaya tidak ada lubang.
      const j = await api('hub_messages', { p_room_id: R.id, p_after_id: R.cursor || 0, p_limit: 200 });
      if (R !== my) return;
      R.cursor = Math.max(R.cursor || 0, j.cursor || 0);
      if (j.messages.length >= 200) again = true;
      let added = false;
      for (const m of j.messages) if (!R.msgs.has(m.id)) {
        R.msgs.set(m.id, m); added = true;
        if (m.client_id) R.pending.delete(m.client_id);
        if (m.kind === 'system') scheduleState();
      }
      if (added) renderLog();
    } catch (e) { if (R === my) roomError(e); }
    finally { fetching = false; if (again) { again = false; fetchNew(); } }
  }
  async function loadOlder() {
    if (!R) return;
    const before = Math.min(...[...R.msgs.keys()]);
    try {
      const j = await api('hub_messages', { p_room_id: R.id, p_before_id: before, p_limit: 150 });
      j.messages.forEach(m => R.msgs.set(m.id, m));
      R.hasMore = j.messages.length >= 150;
      const h = document.scrollingElement.scrollHeight;
      renderLog(false);
      window.scrollTo(0, document.scrollingElement.scrollHeight - h);
    } catch (e) { toast(e.message); }
  }

  function renderLog(forceBottom) {
    if (!R) return;
    const nearBottom = forceBottom || (window.innerHeight + window.scrollY >= document.scrollingElement.scrollHeight - 160);
    const me = store.name;
    const list = [...R.msgs.values()].sort((a, b) => a.id - b.id);
    const pend = [...R.pending.values()];
    let html = R.hasMore ? '<li class="loadmore"><button class="btn sm ghost" type="button" id="olderBtn">Muat pesan lebih lama</button></li>' : '';
    let lastDay = '', lastFrom = '';
    const pinned = new Set(((R.state && R.state.pins) || []).map(p => p.id));
    for (const m of list) {
      const day = fmtDay(m.ts);
      if (day !== lastDay) { html += '<li class="dchip">' + esc(day) + '</li>'; lastDay = day; lastFrom = ''; }
      if (m.kind === 'system') { html += '<li class="sysmsg">' + esc(m.text) + '</li>'; lastFrom = ''; continue; }
      const own = m.from === me, ment = (m.mentions || []).includes(me);
      html += '<li class="msg' + (own ? ' own' : '') + (ment ? ' mentioned' : '') + '" data-id="' + m.id + '"><div class="bubble">' +
        (!own && m.from !== lastFrom ? '<div class="mname" style="color:' + color(m.from) + '">' + esc(m.from) + '</div>' : '') +
        (m.file ? '<div class="mfile" data-fid="' + esc(m.file.id) + '">' + fileHtml(m.file) + '</div>' : '') +
        (m.file && m.text === '📎 ' + m.file.name ? '' : '<div class="mtxt">' + linkify(m.text) + '</div>') + '<div class="mmeta">' + (pinned.has(m.id) ? '📌 ' : '') + fmtTime(m.ts) + (own ? ' ✓' : '') + '</div></div></li>';
      lastFrom = m.from;
    }
    for (const p of pend) {
      html += '<li class="msg own ' + (p.failed ? 'failed' : 'pending') + '" data-cid="' + esc(p.cid) + '"><div class="bubble"><div class="mtxt">' + linkify(p.text) +
        '</div><div class="mmeta">' + (p.failed ? '' : p.file ? '🕓 ' + (p.pct || 0) + '%' : '🕓') + '</div>' + (p.failed ? '<div class="retry">gagal: ' + esc(p.err) + ' — ketuk untuk kirim ulang</div>' : '') + '</div></li>';
    }
    const keep = new Map([...$('log').querySelectorAll('.mfile[data-ok]')].filter(el => urlLive(el.dataset.fid) || playing(el)).map(el => [el.dataset.fid, el]));
    $('log').innerHTML = html || '<li class="empty">Belum ada pesan. Sapa duluan!</li>';
    $('log').querySelectorAll('.mfile[data-fid]').forEach(el => { const o = keep.get(el.dataset.fid); if (o) el.replaceWith(o); else if (el.querySelector('.ph')) wantUrl(el.dataset.fid); });
    R.stick = nearBottom;
    if ($('olderBtn')) $('olderBtn').onclick = loadOlder;
    if (list.length) { store.lastRead[R.id] = list[list.length - 1].id; save(); }
    if (nearBottom) requestAnimationFrame(() => window.scrollTo(0, document.scrollingElement.scrollHeight));
  }

  // ---------- kirim ----------
  async function sendPending(p) {
    if (p.file) return sendFile(p);
    p.failed = false; renderLog(true);
    try {
      const j = await api('hub_send', { p_room_id: R.id, p_text: p.text, p_client_id: p.cid });
      if (!R) return;
      R.pending.delete(p.cid);
      R.msgs.set(j.message.id, j.message);
      renderLog(true);
    } catch (e) {
      if (!R) return;
      p.failed = true; p.err = e.message; renderLog(true);
      roomError(e);
    }
  }
  $('sendForm').onsubmit = e => {
    e.preventDefault();
    const text = $('text').value.trim();
    if (!text || !R) return;
    $('text').value = ''; autosize(); $('suggest').hidden = true;
    const p = { cid: uid(), text, failed: false };
    R.pending.set(p.cid, p);
    sendPending(p);
    $('text').focus();
  };
  $('text').addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && window.matchMedia('(pointer:fine)').matches) { e.preventDefault(); $('sendForm').requestSubmit(); }
  });
  const autosize = () => { const t = $('text'); t.style.height = 'auto'; t.style.height = Math.min(t.scrollHeight, 140) + 'px'; };
  $('text').addEventListener('input', () => { autosize(); suggest(); });

  // ---------- mention ----------
  function suggest(force) {
    const t = $('text'), box = $('suggest');
    if (!R || !R.state) { box.hidden = true; return; }
    const before = t.value.slice(0, t.selectionStart);
    const m = before.match(/(?:^|\s)@([A-Za-z0-9_.-]*)$/);
    if (!m && !force) { box.hidden = true; return; }
    const q = (m ? m[1] : '').toLowerCase();
    const names = ['semua', ...R.state.members.map(x => x.name).filter(n => n !== store.name)].filter(n => n.toLowerCase().startsWith(q));
    if (!names.length) { box.hidden = true; return; }
    box.innerHTML = names.map(n => '<button type="button" data-n="' + esc(n) + '"><span class="av" style="width:28px;height:28px;font-size:13px;background:' + color(n) + '">' + esc(initial(n)) + '</span>' + esc(n) + '</button>').join('');
    box.hidden = false;
  }
  $('suggest').onclick = e => {
    const b = e.target.closest('button'); if (!b) return;
    const t = $('text'), pos = t.selectionStart, before = t.value.slice(0, pos), after = t.value.slice(pos);
    const nb = /(?:^|\s)@[A-Za-z0-9_.-]*$/.test(before) ? before.replace(/@[A-Za-z0-9_.-]*$/, '@' + b.dataset.n + ' ') : before + (before && !/\s$/.test(before) ? ' ' : '') + '@' + b.dataset.n + ' ';
    t.value = nb + after; t.focus(); t.setSelectionRange(nb.length, nb.length); $('suggest').hidden = true; autosize();
  };
  $('atBtn').onclick = () => { const s = $('suggest'); if (!s.hidden) { s.hidden = true; return; } suggest(true); };

  // ---------- aksi pesan ----------
  $('log').onclick = e => {
    const li = e.target.closest('li.msg');
    if (!li || !R || e.target.closest('a, video')) return;
    if (li.dataset.cid) { const p = R.pending.get(li.dataset.cid); if (p && p.failed) sendPending(p); return; }
    const m = R.msgs.get(+li.dataset.id); if (!m) return;
    const pinned = (R.state.pins || []).some(p => p.id === m.id);
    actions(m.from + ': ' + m.text, [
      pinned ? { label: 'Lepas sematan', fn: () => doUnpin(m.id) } : { label: 'Sematkan 📌', fn: () => doPin(m.id) },
      { label: 'Jadikan tugas 📋', fn: () => openTasks(m.text.slice(0, 500), m.from) },
      { label: 'Balas @' + m.from, fn: () => { const t = $('text'); t.value = '@' + m.from + ' ' + t.value; t.focus(); autosize(); } },
      { label: 'Salin teks', fn: () => copy(m.text) },
    ]);
  };
  $('pinBar').onclick = openPins;
  async function doPin(id) { try { await api('hub_pin', { p_message_id: id }); toast('Disematkan'); scheduleState(); } catch (e) { toast(e.message); } }
  async function doUnpin(id) { try { await api('hub_unpin', { p_message_id: id }); toast('Sematan dilepas'); scheduleState(); } catch (e) { toast(e.message); } }
  const jump = id => {
    closeSheet();
    const li = document.querySelector('li.msg[data-id="' + id + '"]');
    if (li) { li.scrollIntoView({ block: 'center' }); li.classList.add('flash'); setTimeout(() => li.classList.remove('flash'), 1500); }
    else toast('Pesan ada di riwayat lama — muat pesan lebih lama dulu');
  };

  // ---------- sheet: pins ----------
  function openPins() {
    openSheet(body => {
      const pins = (R && R.state && R.state.pins) || [];
      body.innerHTML = '<h2>Pesan disematkan</h2>' + (pins.length ? pins.map(p =>
        '<div class="taskitem"><div class="ttxt">' + linkify(p.text) + '</div><small>' + esc(p.from) + ' · ' + esc(fmtShort(p.ts)) + ' · disematkan ' + esc(p.by) + '</small>' +
        '<div class="tbtns"><button class="btn sm ghost" data-jump="' + p.id + '" type="button">Lihat</button><button class="btn sm danger" data-unpin="' + p.id + '" type="button">Lepas</button></div></div>').join('')
        : '<p class="mute" style="margin-top:12px">Belum ada. Ketuk pesan → Sematkan.</p>');
      body.onclick = e => { const b = e.target.closest('button'); if (!b) return;
        if (b.dataset.jump) jump(+b.dataset.jump); if (b.dataset.unpin) doUnpin(+b.dataset.unpin); };
    });
  }

  // ---------- sheet: tugas ----------
  function openTasks(prefill, prefTo) {
    let draft = typeof prefill === 'string' ? prefill : '', draftTo = typeof prefTo === 'string' ? prefTo : '';
    openSheet(body => {
      if (!R || !R.state) return;
      const st = R.state, me = st.me;
      const tasks = (st.tasks || []).slice().sort((a, b) => (a.status === 'selesai') - (b.status === 'selesai') || a.id - b.id);
      const names = st.members.map(m => m.name).filter(n => n !== 'Sistem');
      const cur = body.querySelector('#tkText'); if (cur) { draft = cur.value; draftTo = body.querySelector('#tkTo').value; }
      body.innerHTML = '<h2>Tugas</h2>' +
        '<div class="stack"><textarea id="tkText" rows="2" maxlength="500" placeholder="Isi tugas" aria-label="Isi tugas"></textarea>' +
        '<div class="row" style="margin-top:0"><select id="tkTo" aria-label="Penerima">' + names.map(n => '<option' + (n === draftTo ? ' selected' : '') + '>' + esc(n) + '</option>').join('') + '</select>' +
        '<button class="btn" id="tkAdd" type="button">Tambah</button></div><div class="msgline" id="tkMsg2"></div></div>' +
        '<h3>Daftar</h3>' + (tasks.length ? tasks.map(t => {
          const can = st.admin || me === t.to || me === t.by, canDel = st.admin || me === t.by;
          return '<div class="taskitem" data-tid="' + t.id + '"><div class="ttxt">' + linkify(t.text) + '</div>' +
            '<small>untuk <b>' + esc(t.to) + '</b> · dari ' + esc(t.by) + ' · ' + esc(fmtShort(t.created_at)) + (t.done_at ? ' · selesai ' + esc(fmtShort(t.done_at)) + (t.done_by ? ' oleh ' + esc(t.done_by) : '') : '') + '</small>' +
            '<span class="tstat ' + t.status + '">' + t.status + '</span>' +
            (can || canDel ? '<div class="tbtns">' +
              (can && t.status !== 'selesai' ? '<button class="btn sm" data-done="' + t.id + '" type="button">✓ Selesai</button>' : '') +
              (can ? '<select data-st="' + t.id + '" aria-label="Status">' + ['baru', 'dikerjakan', 'selesai'].map(s => '<option' + (s === t.status ? ' selected' : '') + '>' + s + '</option>').join('') + '</select>' : '') +
              (canDel ? '<button class="btn sm danger" data-del="' + t.id + '" type="button">Hapus</button>' : '') + '</div>' : '') + '</div>';
        }).join('') : '<p class="mute">Belum ada tugas.</p>');
      body.querySelector('#tkText').value = draft;
      body.querySelector('#tkAdd').onclick = async () => {
        const text = body.querySelector('#tkText').value.trim(), to = body.querySelector('#tkTo').value;
        if (!text) return line('tkMsg2', 'isi tugas kosong', 'err');
        try { await api('hub_task_add', { p_room_id: R.id, p_text: text, p_to: to }); body.querySelector('#tkText').value = ''; draft = ''; toast('Tugas ditambahkan'); scheduleState(); }
        catch (e) { line('tkMsg2', e.message, 'err'); }
      };
      body.onclick = async e => {
        const b = e.target.closest('button'); if (!b) return;
        try {
          if (b.dataset.done) { await api('hub_task_set', { p_task_id: +b.dataset.done, p_status: 'selesai' }); toast('Tugas selesai'); scheduleState(); }
          if (b.dataset.del && confirm('Hapus tugas ini?')) { await api('hub_task_delete', { p_task_id: +b.dataset.del }); scheduleState(); }
        } catch (er) { toast(er.message); }
      };
      body.onchange = async e => {
        const s = e.target.closest('select[data-st]'); if (!s) return;
        try { await api('hub_task_set', { p_task_id: +s.dataset.st, p_status: s.value }); scheduleState(); } catch (er) { toast(er.message); }
      };
    });
  }

  // ---------- sheet: info ----------
  function openInfo() {
    openSheet(body => {
      if (!R || !R.state) return;
      const st = R.state, room = st.room, link = inviteLink(room.id, room.invite_code);
      const kindLbl = k => k === 'owner' ? 'pemilik · admin' : k === 'protected' ? 'nama dilindungi' : 'anggota';
      body.innerHTML = '<h2>' + esc(room.name) + '</h2><p class="mute">' + esc(room.topic || 'tanpa topik') + '</p>' +
        (st.admin ? '<div class="stack"><input id="edName" maxlength="60" aria-label="Nama ruang"><input id="edTopic" maxlength="200" placeholder="Topik" aria-label="Topik"><button class="btn sm ghost" id="edSave" type="button">Simpan nama/topik</button></div>' : '') +
        '<h3>Link undangan</h3><div class="tokenbox" style="margin-top:0"><code id="invLinkTxt">' + esc(link) + '</code>' +
        '<div class="tbtns"><button class="btn sm" id="invCopy" type="button">Salin</button>' + (navigator.share ? '<button class="btn sm ghost" id="invShare" type="button">Bagikan</button>' : '') +
        (st.admin ? '<button class="btn sm danger" id="invRotate" type="button">Ganti link</button>' : '') + '</div>' +
        '<div class="note">Siapa pun yang punya link ini bisa gabung dengan nama baru. "Ganti link" membuat link lama tidak berlaku.</div></div>' +
        '<h3>Anggota (' + st.members.length + ')</h3>' + st.members.map(m =>
          '<div class="mrow"><span class="av" style="background:' + color(m.name) + '">' + esc(initial(m.name)) + (R.online.has(m.name) ? '<span class="odot"></span>' : '') + '</span>' +
          '<span class="mn"><b>' + esc(m.name) + (m.name === st.me ? ' (kamu)' : '') + '</b><small>' + kindLbl(m.kind) + (R.online.has(m.name) ? ' · online' : m.last_seen ? ' · pesan terakhir ' + esc(fmtShort(m.last_seen)) : '') + '</small></span>' +
          (st.admin && m.kind !== 'owner' ? '<button class="btn sm danger" data-kick="' + esc(m.name) + '" type="button">Kick</button>' : '') + '</div>').join('') +
        (st.admin ? '<div class="row"><input id="addName" maxlength="30" placeholder="Tambah nama terdaftar (mis. When)" aria-label="Tambah anggota"><button class="btn sm" id="addBtn" type="button">Tambah</button></div>' +
          '<h3>Dikeluarkan (' + (st.kicked || []).length + ')</h3>' + ((st.kicked || []).length ? st.kicked.map(n =>
            '<div class="mrow"><span class="av" style="background:#555">' + esc(initial(n)) + '</span><span class="mn"><b>' + esc(n) + '</b><small>tidak bisa baca/kirim/gabung</small></span>' +
            '<button class="btn sm ghost" data-unkick="' + esc(n) + '" type="button">Batalkan kick</button></div>').join('') : '<p class="mute">Tidak ada.</p>') : '') +
        '<div class="msgline" id="infoMsg"></div>';
      if (st.admin) { body.querySelector('#edName').value = room.name; body.querySelector('#edTopic').value = room.topic || ''; }
      body.onclick = async e => {
        const b = e.target.closest('button'); if (!b) return;
        try {
          if (b.id === 'invCopy') copy(link);
          else if (b.id === 'invShare') navigator.share({ title: room.name, text: 'Gabung ke ruang ' + room.name, url: link }).catch(() => {});
          else if (b.id === 'invRotate') { if (confirm('Ganti link undangan? Link lama tidak berlaku lagi.')) { await api('hub_update_room', { p_room_id: room.id, p_rotate_invite: true }); toast('Link undangan diganti'); scheduleState(); } }
          else if (b.id === 'edSave') { await api('hub_update_room', { p_room_id: room.id, p_name: body.querySelector('#edName').value, p_topic: body.querySelector('#edTopic').value }); toast('Disimpan'); scheduleState(); }
          else if (b.id === 'addBtn') { const n = body.querySelector('#addName').value.trim(); if (n) { await api('hub_add_member', { p_room_id: room.id, p_name: n }); toast(n + ' ditambahkan'); scheduleState(); } }
          else if (b.dataset.kick) { if (confirm('Kick ' + b.dataset.kick + ' dari ruang ini?')) { await api('hub_kick', { p_room_id: room.id, p_name: b.dataset.kick }); toast(b.dataset.kick + ' di-kick'); scheduleState(); } }
          else if (b.dataset.unkick) { await api('hub_unkick', { p_room_id: room.id, p_name: b.dataset.unkick }); toast('Kick dibatalkan'); scheduleState(); }
        } catch (er) { line('infoMsg', er.message, 'err'); }
      };
    });
  }
  async function leaveRoomAction() {
    if (!confirm('Keluar dari ruang ini?')) return;
    try { await api('hub_leave', { p_room_id: R.id }); location.hash = '#/'; } catch (e) { toast(e.message); }
  }
  async function deleteRoomAction() {
    if (!confirm('Hapus ruang "' + R.state.room.name + '" beserta semua pesannya? Tidak bisa dibatalkan.')) return;
    try { await api('hub_delete_room', { p_room_id: R.id }); location.hash = '#/'; } catch (e) { toast(e.message); }
  }
  $('headInfo').onclick = () => { if (R && R.state) openInfo(); };

  document.addEventListener('visibilitychange', () => { if (!document.hidden && R) { fetchNew(); scheduleState(); } });

  // ================= NOTIFIKASI PUSH =================
  // Langganan Web Push (VAPID) disimpan lewat RPC hub_push_*; pengiriman oleh Edge Function `push`
  // (dipicu trigger database). Klien hanya tahu VAPID public key — tidak ada secret di sini.
  // ---------- lampiran file (Edge Function `files` + Supabase Storage privat) ----------
  const FILES_FN = SB_URL + '/functions/v1/files';
  const MAX_FILE = 10 * 1024 * 1024;
  const FILE_EXT = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
    mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', pdf: 'application/pdf', zip: 'application/zip' };
  const fileUrls = new Map(); // id -> {url, download, exp}
  const urlQueue = new Set();
  let urlTimer = 0;
  const fmtSize = n => n >= 1048576 ? (n / 1048576).toFixed(1).replace('.', ',') + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';

  async function filesFn(body) {
    const headers = { 'Content-Type': 'application/json', 'X-Muse-Token': store.token || '' };
    let r;
    try { r = await fetch(FILES_FN, { method: 'POST', headers, body: JSON.stringify(body) }); }
    catch (e) { throw new ApiError('jaringan bermasalah — coba lagi', 0); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      if (r.status === 401 && store.token && /token|login/i.test(j.message || '')) { clearIdentity(); setTimeout(route, 0); }
      throw new ApiError(j.message || (r.status === 404 ? 'lampiran belum diaktifkan di server' : 'HTTP ' + r.status), r.status);
    }
    return j;
  }

  function fileHtml(f) {
    const u = fileUrls.get(f.id), live = u && u.exp > Date.now();
    const label = esc(f.name) + ' · ' + fmtSize(f.size);
    if (!live) return '<div class="ph">📎 ' + label + (u && u.err ? ' — ' + esc(u.err) : ' — memuat…') + '</div>';
    const url = esc(SB_URL + u.url), dl = esc(SB_URL + u.download);
    if (f.kind === 'image') return '<a href="' + url + '" target="_blank" rel="noopener"><img src="' + url + '" alt="' + esc(f.name) + '" loading="lazy"></a>';
    if (f.kind === 'video') return '<video src="' + url + '" controls playsinline preload="metadata"></video><a class="mute" href="' + dl + '" rel="noopener" style="font-size:12px">⬇ Unduh ' + label + '</a>';
    return '<a class="fdl" href="' + dl + '" rel="noopener" download><span>' + (f.mime === 'application/zip' ? '🗜️' : '📄') + '</span><b>' + esc(f.name) + '</b><span class="mute">' + fmtSize(f.size) + ' ⬇</span></a>';
  }
  const playing = el => { const v = el.querySelector('video'); return !!(v && !v.paused && !v.ended); };
  // Posisi baca terkini (bukan saat render terakhir): scroll ke bawah otomatis hanya jika pembaca memang di bawah.
  window.addEventListener('scroll', () => { if (R) R.stick = window.innerHeight + window.scrollY >= document.scrollingElement.scrollHeight - 160; }, { passive: true });
  const urlLive = id => { const u = fileUrls.get(id); return !!(u && u.exp > Date.now()); };
  // Signed URL kedaluwarsa (1 jam): perbarui sebelum habis, juga saat ruang dibiarkan terbuka tanpa pesan baru.
  function refreshUrls() {
    if (!R) return;
    $('log').querySelectorAll('.mfile[data-ok]').forEach(el => {
      if (urlLive(el.dataset.fid)) return;
      if (playing(el)) return;
      delete el.dataset.ok; wantUrl(el.dataset.fid);
    });
  }
  setInterval(refreshUrls, 60000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshUrls(); });
  $('log').addEventListener('click', e => {
    const el = e.target.closest('.mfile[data-fid]');
    if (el && e.target.closest('a') && !urlLive(el.dataset.fid)) { e.preventDefault(); delete el.dataset.ok; wantUrl(el.dataset.fid); }
  }, true);
  function wantUrl(id) {
    const u = fileUrls.get(id);
    if (u && (u.exp > Date.now() || u.err)) return;
    urlQueue.add(id);
    clearTimeout(urlTimer); urlTimer = setTimeout(loadUrls, 30);
  }
  async function loadUrls() {
    const ids = [...urlQueue].slice(0, 100);
    ids.forEach(id => urlQueue.delete(id));
    if (!ids.length) return;
    try {
      const j = await filesFn({ action: 'urls', ids });
      const exp = Date.now() + Math.max(60, (j.expires_in || 3600) - 300) * 1000;
      ids.forEach(id => fileUrls.set(id, j.urls[id] ? { ...j.urls[id], exp } : { err: 'tidak bisa diakses', exp: 0 }));
    } catch (e) { ids.forEach(id => fileUrls.set(id, { err: e.message, exp: 0 })); }
    fillFiles();
    if (urlQueue.size) loadUrls();
  }
  function fillFiles() {
    if (!R) return;
    $('log').querySelectorAll('.mfile[data-fid]:not([data-ok])').forEach(el => {
      const m = [...R.msgs.values()].find(x => x.file && x.file.id === el.dataset.fid);
      const u = fileUrls.get(el.dataset.fid);
      if (!m || !u) return;
      el.innerHTML = fileHtml(m.file);
      if (u.exp > Date.now()) el.dataset.ok = '1';
    });
    if (R.stick) window.scrollTo(0, document.scrollingElement.scrollHeight);
  }
  $('log').addEventListener('load', e => {
    if (R && R.stick && /^(IMG|VIDEO)$/.test(e.target.tagName)) window.scrollTo(0, document.scrollingElement.scrollHeight);
  }, true);
  $('log').addEventListener('loadedmetadata', e => {
    if (R && R.stick && e.target.tagName === 'VIDEO') window.scrollTo(0, document.scrollingElement.scrollHeight);
  }, true);

  function putFile(url, file, mime, onPct) {
    return new Promise((resolve, reject) => {
      const x = new XMLHttpRequest();
      x.open('PUT', SB_URL + url);
      x.setRequestHeader('Content-Type', mime);
      x.setRequestHeader('x-upsert', 'false');
      x.upload.onprogress = e => { if (e.lengthComputable) onPct(Math.round(e.loaded / e.total * 100)); };
      x.onload = () => {
        if (x.status >= 200 && x.status < 300) return resolve();
        let m = ''; try { m = JSON.parse(x.responseText).message || JSON.parse(x.responseText).error; } catch (e) { /* bukan JSON */ }
        reject(new ApiError('upload gagal: ' + (m || 'HTTP ' + x.status), x.status));
      };
      x.onerror = () => reject(new ApiError('upload gagal — jaringan bermasalah', 0));
      x.send(file);
    });
  }
  async function sendFile(p) {
    p.failed = false; renderLog(true);
    const roomId = R.id;
    try {
      if (!p.up) {
        const b = await filesFn({ action: 'begin', room: roomId, name: p.file.name, mime: p.file.type, size: p.file.size });
        p.fileId = b.file.id;
        await putFile(b.upload_url, p.file, b.file.mime, pct => {
          p.pct = pct;
          const el = R && $('log').querySelector('[data-cid="' + p.cid + '"] .mmeta');
          if (el) el.textContent = '🕓 ' + pct + '%';
        });
        p.up = true;
      }
      const j = await filesFn({ action: 'finish', file_id: p.fileId, caption: p.caption, client_id: p.cid });
      if (!R || R.id !== roomId) return;
      R.pending.delete(p.cid);
      R.msgs.set(j.message.id, j.message);
      renderLog(true);
    } catch (e) {
      if (e.status === 415 || e.status === 404) p.up = false;
      if (!R || R.id !== roomId) return;
      p.failed = true; p.err = e.message; renderLog(true);
      if (e.status !== 415 && e.status !== 413) roomError(e);
    }
  }
  $('fileBtn').onclick = () => { if (R) $('fileIn').click(); };
  $('fileIn').onchange = () => {
    const file = $('fileIn').files[0];
    $('fileIn').value = '';
    if (!file || !R) return;
    const ext = (file.name.match(/\.([A-Za-z0-9]+)$/) || [])[1];
    if (!ext || !FILE_EXT[ext.toLowerCase()]) return toast('Jenis file tidak diizinkan — hanya gambar (jpg/png/gif/webp), video (mp4/webm/mov), pdf, zip');
    if (file.size > MAX_FILE) return toast('File terlalu besar (' + fmtSize(file.size) + ') — maksimal 10 MB');
    if (!file.size) return toast('File kosong');
    const caption = $('text').value.trim().slice(0, 2000);
    $('text').value = ''; autosize(); $('suggest').hidden = true;
    const p = { cid: uid(), file, caption, text: '📎 ' + file.name + (caption ? '\n' + caption : ''), failed: false, pct: 0 };
    R.pending.set(p.cid, p);
    sendFile(p);
  };

  const PUSH_FN = SB_URL + '/functions/v1/push';
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = () => (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
  const pushSupported = () => window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const keyBytes = s => { const t = s.replace(/-/g, '+').replace(/_/g, '/'); const b = atob(t + '='.repeat((4 - t.length % 4) % 4)); return Uint8Array.from(b, c => c.charCodeAt(0)); };
  const b64uKey = v => String(v || '').replace(/=+$/, '');
  const swReady = () => navigator.serviceWorker.register('sw.js', { scope: './' }).then(() => navigator.serviceWorker.ready);
  let pushInfo = { state: 'off', text: 'nonaktif' }, pushChecked = false, pushNote = null;
  const PUSH_LABEL = { on: '🔔', off: '🔕', denied: '🔕', 'need-install': '🔕', unsupported: '🔕', 'off-server': '🔕', error: '🔕' };

  async function pushSub() {
    const reg = await navigator.serviceWorker.getRegistration();
    return reg ? reg.pushManager.getSubscription() : null;
  }
  const sameKey = sub => {
    const k = sub.options && sub.options.applicationServerKey;
    if (!k) return true;
    const a = new Uint8Array(k), b = keyBytes(VAPID_KEY);
    return a.length === b.length && a.every((x, i) => x === b[i]);
  };
  function saveSub(sub) {
    const k = sub.toJSON().keys || {};
    return api('hub_push_subscribe', { p_endpoint: sub.endpoint, p_p256dh: b64uKey(k.p256dh), p_auth: b64uKey(k.auth),
      p_mode: store.pushMode || 'all', p_user_agent: navigator.userAgent.slice(0, 300) });
  }
  async function pushStatus() {
    if (!VAPID_KEY) return { state: 'off-server', text: 'belum tersedia — push belum disetel (VAPID_PUBLIC_KEY kosong)' };
    if (!pushSupported()) return isIOS && !standalone()
      ? { state: 'need-install', text: 'belum bisa — di iPhone/iPad pasang dulu ke Layar Utama (lihat langkah di bawah)' }
      : { state: 'unsupported', text: 'tidak didukung browser ini' };
    if (Notification.permission === 'denied') return { state: 'denied', text: 'diblokir — izinkan notifikasi untuk situs ini di pengaturan browser/perangkat' };
    let sub = null, j;
    try { sub = await pushSub(); } catch (e) {}
    try { j = await api('hub_push_status', { p_endpoint: sub ? sub.endpoint : null }); }
    catch (e) { return e.status === 404 ? { state: 'off-server', text: 'belum tersedia — migrasi push.sql belum diterapkan' } : { state: 'error', text: e.message }; }
    // Langganan browser milik akun lain di perangkat ini (ganti akun): cabut agar notifikasinya tidak tampil lagi.
    if (sub && !j.subscribed && store.pushFor !== store.name) {
      await sub.unsubscribe().catch(() => {}); sub = null;
    }
    // Kunci VAPID server diganti: langganan lama ditolak layanan push -> ganti otomatis (izin sudah diberikan).
    if (sub && !sameKey(sub) && store.pushFor === store.name) {
      try { await api('hub_push_unsubscribe', { p_endpoint: sub.endpoint }).catch(() => {}); await sub.unsubscribe().catch(() => {}); sub = null;
        if (Notification.permission === 'granted') { const reg = await swReady(); sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(VAPID_KEY) }); j = await saveSub(sub); } }
      catch (e) { return { state: 'off', text: 'nonaktif — kunci server berubah, nyalakan ulang notifikasi', warn: e.message }; }
    }
    // Langganan browser masih ada tapi belum/tidak tercatat (mis. token baru): sinkronkan ulang untuk anggota yang sama.
    if (sub && !j.subscribed && Notification.permission === 'granted' && store.pushFor === store.name && sameKey(sub)) {
      try { j = await saveSub(sub); } catch (e) {}
    }
    if (sub && j.subscribed && Notification.permission === 'granted') {
      if (j.mode) { store.pushMode = j.mode; save(); }
      return { state: 'on', text: 'aktif di perangkat ini — ' + (j.mode === 'mentions' ? 'hanya saat kamu disebut' : 'semua pesan baru') +
        (j.devices > 1 ? ' · ' + j.devices + ' perangkat' : ''), warn: j.enabled ? '' : 'Catatan: pengiriman push di server belum diaktifkan admin (hub.set_push_hook).' };
    }
    return { state: 'off', text: 'nonaktif di perangkat ini' };
  }
  function paintPush() {
    const b = $('pushBtn');
    b.textContent = PUSH_LABEL[pushInfo.state] || '🔕';
    b.title = 'Notifikasi push: ' + pushInfo.text;
    b.setAttribute('aria-label', b.title);
  }
  async function refreshPush(force) {
    $('pushBtn').hidden = !store.token;
    if (pushChecked && !force) return paintPush();
    pushChecked = true;
    pushInfo = await pushStatus();
    paintPush();
  }
  async function pushEnable() {
    if (!VAPID_KEY) throw new Error('push belum disetel di server');
    if (!pushSupported()) throw new Error(isIOS && !standalone() ? 'Di iPhone/iPad: Bagikan → Tambah ke Layar Utama, lalu buka Muse Chat dari ikon itu' : 'browser ini tidak mendukung notifikasi push');
    // requestPermission harus panggilan pertama setelah ketukan (syarat Safari iOS).
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') throw new Error(perm === 'denied' ? 'izin notifikasi ditolak — ubah di pengaturan browser/perangkat' : 'izin notifikasi belum diberikan');
    const reg = await swReady();
    let sub = await reg.pushManager.getSubscription();
    if (sub && !sameKey(sub)) { await sub.unsubscribe().catch(() => {}); sub = null; }
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(VAPID_KEY) });
    await saveSub(sub);
    store.pushFor = store.name; save();
  }
  // Ganti akun tanpa "Keluar": hapus langganan akun lama (dengan token lama) + cabut di browser.
  async function dropPush(oldToken) {
    delete store.pushFor; save(); pushChecked = false;
    if (!pushSupported()) return;
    const sub = await pushSub().catch(() => null);
    if (!sub) return;
    await api('hub_push_unsubscribe', { p_endpoint: sub.endpoint, p_token: oldToken }, { auth: false }).catch(() => {});
    await sub.unsubscribe().catch(() => {});
  }
  async function pushDisable() {
    delete store.pushFor; save();
    if (!pushSupported()) return;
    const sub = await pushSub();
    if (!sub) return;
    if (store.token) { try { await api('hub_push_unsubscribe', { p_endpoint: sub.endpoint }); } catch (e) { if (e.status && e.status !== 401 && e.status !== 404) throw e; } }
    await sub.unsubscribe().catch(() => {});
  }
  async function pushTest() {
    const r = await fetch(PUSH_FN, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Muse-Token': store.token }, body: JSON.stringify({ action: 'test' }) })
      .catch(() => { throw new Error('Edge Function push tidak bisa dihubungi'); });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
    return j;
  }
  function openPush() {
    const render = async body => {
      if (!body.querySelector('#pushState')) body.innerHTML = '<h2>Notifikasi push</h2><div class="pushstate" id="pushState">memeriksa…</div>';
      pushInfo = await pushStatus(); paintPush();
      if (sheetRender !== render) return;
      const s = pushInfo, on = s.state === 'on', can = on || s.state === 'off';
      body.innerHTML = '<h2>Notifikasi push</h2>' +
        '<div class="pushstate ' + s.state + '" id="pushState" role="status">Status: ' + esc(s.text) + '</div>' +
        '<label class="switchrow"><input type="checkbox" role="switch" id="pushToggle"' + (on ? ' checked' : '') + (can ? '' : ' disabled') + '>' +
        '<span>Aktifkan notifikasi di perangkat ini</span></label>' +
        '<h3>Kirim notifikasi untuk</h3><select id="pushMode" aria-label="Jenis notifikasi"' + (s.state === 'off-server' ? ' disabled' : '') + '>' +
        '<option value="all">Semua pesan baru (mention lebih menonjol)</option><option value="mentions">Hanya saat aku disebut (@nama / @semua)</option></select>' +
        '<div class="tbtns"><button class="btn sm ghost" id="pushTest" type="button"' + (on ? '' : ' disabled') + '>Kirim notifikasi uji</button></div>' +
        '<div class="msgline" id="pushMsg"></div>' +
        (s.warn ? '<p class="note">' + esc(s.warn) + '</p>' : '') +
        '<p class="note">Mention (@nama / @semua) muncul sebagai notifikasi menonjol berisi pengirim, cuplikan pesan, dan nama ruang. ' +
        'Pesan biasa di ruang yang kamu ikuti tampil lebih tenang (satu notifikasi per ruang, tanpa bunyi ulang). Pesanmu sendiri tidak dikirimi notifikasi.</p>' +
        '<h3>iPhone / iPad (iOS 16.4+)</h3><ol class="steps"><li>Buka halaman ini di <b>Safari</b>.</li><li>Ketuk <b>Bagikan</b> → <b>Tambah ke Layar Utama</b> → Tambah.</li>' +
        '<li>Buka <b>Muse Chat dari ikon di Layar Utama</b> (bukan dari tab Safari) dan masuk.</li><li>Menu ⋮ → Notifikasi push → nyalakan, lalu pilih <b>Izinkan</b>.</li></ol>';
      body.querySelector('#pushMode').value = store.pushMode || 'all';
      if (pushNote) { line('pushMsg', pushNote[0], pushNote[1]); pushNote = null; }
      body.querySelector('#pushToggle').onchange = async e => {
        const t = e.target; t.disabled = true;
        line('pushMsg', t.checked ? 'mengaktifkan…' : 'mematikan…');
        try {
          if (t.checked) { await pushEnable(); pushNote = ['Notifikasi aktif ✅', 'ok']; }
          else { await pushDisable(); pushNote = ['Notifikasi dimatikan di perangkat ini', 'ok']; }
        } catch (er) { pushNote = [er.message || String(er), 'err']; }
        if (sheetRender === render) render(body);
      };
      body.querySelector('#pushMode').onchange = async e => {
        store.pushMode = e.target.value; save();
        if (pushInfo.state !== 'on') return;
        try { const sub = await pushSub(); if (sub) await saveSub(sub); pushNote = ['Disimpan', 'ok']; }
        catch (er) { pushNote = [er.message, 'err']; }
        if (sheetRender === render) render(body);
      };
      body.querySelector('#pushTest').onclick = async () => {
        line('pushMsg', 'mengirim…');
        try { const j = await pushTest(); line('pushMsg', 'Notifikasi uji terkirim ke ' + j.sent + ' perangkat' + (j.failed ? ' (' + j.failed + ' gagal)' : ''), 'ok'); }
        catch (er) { line('pushMsg', er.message, 'err'); }
      };
    };
    openSheet(render);
  }
  $('pushBtn').onclick = openPush;
  if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', e => {
    const d = e.data || {};
    if (d.type === 'musechat-open' && typeof d.hash === 'string' && /^#\/(r\/[a-z0-9-]+)?$/.test(d.hash) && location.hash !== d.hash) location.hash = d.hash;
    if (d.type === 'musechat-resubscribe' && store.token && store.pushFor === store.name) refreshPush(true);
  });
  // Tinggi header -> var(--head-h) supaya bar sematan menempel tepat di bawah header sticky.
  if (window.ResizeObserver) new ResizeObserver(() => document.documentElement.style.setProperty('--head-h', $('head').offsetHeight + 'px')).observe($('head'));

  // ================= PRO: AKUN MUSE, YOLO MODE, ATUR & KONTROL RUANG =================
  const LIVE_FN = SB_URL ? SB_URL + '/functions/v1/live-token' : '';
  const DEFAULT_PRO_ACCS = ['Afis', 'Jirayut', 'When', 'Prabowo', 'Depin'].map(n => ({
    name: n, plan: '', weekly_pct: null, reset_at: null, extra_tokens: null, source: null,
    sync_status: 'unconfigured', online: false, ip: null, country: null, is_datacenter: false,
    is_cloudflare: false, yolo_mode: false, owner: n === 'Afis', updated_at: null,
  }));
  let proAccounts = store.proAccounts || DEFAULT_PRO_ACCS;
  let proYoloLog = store.proYoloLog || [];
  let roomPaused = false;

  if ($('tabbar')) {
    $('tabbar').addEventListener('click', e => {
      const b = e.target.closest('[data-tab]'); if (!b) return;
      const t = b.dataset.tab;
      location.hash = t === 'rooms' ? '#/' : t === 'accounts' ? '#/accounts' : '#/settings';
    });
  }
  async function loadProAccounts() {
    try {
      const j = await api('hub_accounts_list');
      if (j && Array.isArray(j.accounts)) { proAccounts = j.accounts; store.proAccounts = proAccounts; save(); }
    } catch (e) { /* pro.sql opsional; gunakan state lokal tanpa merusak chat */ }
    try {
      const yl = await api('hub_yolo_log_list');
      if (yl && Array.isArray(yl.log)) { proYoloLog = yl.log; store.proYoloLog = proYoloLog; save(); }
    } catch (e) {}
    renderProAccounts();
  }
  function renderProAccounts() {
    if (!$('accList')) return;
    const ready = proAccounts.filter(a => (a.weekly_pct == null || a.weekly_pct < 100) && a.sync_status !== 'error').length;
    if ($('accReadySub')) $('accReadySub').textContent = proAccounts.length + ' akun, ' + ready + ' siap · ' + proAccounts.filter(a => a.yolo_mode).length + ' Yolo 24/7 aktif';
    $('accList').innerHTML = proAccounts.map(a => {
      const pct = a.weekly_pct, cls = pct == null ? '' : pct >= 90 ? 'bad' : pct >= 70 ? 'warn' : '';
      const src = a.source === 'live' ? '<span class="pill live">● LIVE</span>'
        : a.source === 'reader' ? '<span class="pill live">● READER</span>'
        : '<span class="pill off">Belum tersambung</span>';
      const st = a.online ? '<span class="pill on">● Online</span>' : '<span class="pill off">○ Offline</span>';
      const ip = a.ip ? '<span class="pill">🌐 ' + esc(a.ip) + (a.country ? ' · ' + esc(a.country) : '') + '</span>' : '<span class="pill off">🌐 IP belum tercatat</span>';
      const dc = (a.is_cloudflare || a.is_datacenter) ? '<span class="pill bad">⚠ ' + (a.is_cloudflare ? 'IP Cloudflare' : 'IP Datacenter') + '</span>' : '';
      return '<div class="acc" data-acc="' + esc(a.name) + '"><div class="ah"><span class="av" style="background:' + color(a.name) + '">' + esc(initial(a.name)) + '</span><span class="an"><b>' + esc(a.name) + '</b>' + (a.plan ? ' <span class="pill">' + esc(a.plan) + '</span>' : '') + '</span></div>' +
        '<div class="pills">' + st + src + ip + dc + '</div>' +
        '<div class="bar"><i class="' + cls + '" style="width:' + (pct == null ? 0 : pct) + '%"></i></div>' +
        '<div class="kv"><div><small>Limit mingguan</small><b>' + (pct == null ? '—' : pct + '%') + '</b></div><div><small>Token ekstra</small><b>' + (a.extra_tokens == null ? '—' : Number(a.extra_tokens).toLocaleString('id-ID')) + '</b></div></div>' +
        '<div class="yolo-row"><div><b>⚡ Yolo Mode 24/7</b><div class="mute" style="font-size:11.5px">' + (a.yolo_mode ? 'Aktif — auto-approve' : 'Nonaktif') + '</div></div>' +
        '<button type="button" class="switch' + (a.yolo_mode ? ' on' : '') + '" data-yolo="' + esc(a.name) + '"' + (store.admin ? '' : ' disabled') + '></button></div></div>';
    }).join('');
    if ($('yoloLogList')) {
      $('yoloLogList').innerHTML = proYoloLog.length ? proYoloLog.slice(0, 20).map(x =>
        '<div class="ylog-item"><b>' + esc(x.account) + '</b> · ' + esc(x.detail) + '<small>' + esc(fmtShort(x.ts)) + '</small></div>'
      ).join('') : '<p class="mute" style="font-size:13px">Belum ada aktivitas auto-approve.</p>';
    }
  }
  async function showAccounts() {
    show('vAccounts'); setHead('Akun Muse', 'Live token · IP · Yolo 24/7'); setMenu([{ label: 'Muat ulang', fn: loadProAccounts }, { label: 'Keluar (logout)', fn: logout, danger: true }]);
    if ($('localTokCard')) $('localTokCard').hidden = !store.admin;
    if (!store.admin && $('ltBox')) { $('ltBox').hidden = true; if ($('ltCode')) $('ltCode').textContent = ''; }
    renderProAccounts();
    await loadProAccounts();
  }
  function showSettings() {
    show('vSettings'); setHead('Atur', store.name); setMenu([{ label: 'Notifikasi push 🔔', fn: openPush }, { label: 'Keluar (logout)', fn: logout, danger: true }]);
    if ($('setMeName')) $('setMeName').textContent = store.name || 'Pengaturan';
    if ($('setMeRole')) $('setMeRole').textContent = store.admin ? 'Admin (pemilik) — RUANG 100 JT & semua ruang aktif.' : 'Anggota';
  }
  if ($('setPushBtn')) $('setPushBtn').onclick = openPush;
  if ($('setLogoutBtn')) $('setLogoutBtn').onclick = logout;
  if ($('accList')) $('accList').addEventListener('click', async e => {
    const b = e.target.closest('[data-yolo]'); if (!b || !store.admin) return;
    const nm = b.dataset.yolo;
    try { await api('hub_account_yolo_toggle', { p_name: nm }); await loadProAccounts(); }
    catch (er) {
      const a = proAccounts.find(x => x.name === nm);
      if (a) { a.yolo_mode = !a.yolo_mode; proYoloLog.unshift({ account: nm, detail: 'Yolo Mode 24/7 ' + (a.yolo_mode ? 'diaktifkan' : 'dimatikan') + ' (lokal)', ts: new Date().toISOString() }); store.proAccounts = proAccounts; store.proYoloLog = proYoloLog; save(); renderProAccounts(); }
    }
    toast('Yolo Mode ' + nm + ' diperbarui');
  });
  if ($('accSyncBtn')) $('accSyncBtn').onclick = async () => {
    line('accSyncMsg', 'Menyinkronkan saldo live…');
    if (store.admin && LIVE_FN && store.token) {
      try {
        const r = await fetch(LIVE_FN, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Muse-Token': store.token },
          body: JSON.stringify({ action: 'sync-all' }),
        });
        if (r.ok) {
          const j = await r.json().catch(() => ({}));
          await loadProAccounts();
          const res = Array.isArray(j.results) ? j.results : [];
          const okN = res.filter(x => x.ok).length;
          const authN = res.filter(x => x.status === 'auth_required').length;
          line('accSyncMsg', okN > 0
            ? ('Sync live selesai: ' + okN + '/' + res.length + ' akun terbarui.')
            : ('Sync dipicu (' + authN + ' butuh auth Muse). Alternatif tanpa Edge Function: jalankan reader --supabase.'), okN > 0 ? 'ok' : '');
          return;
        }
      } catch (e) {}
    }
    await loadProAccounts();
    line('accSyncMsg', 'Diperbarui dari Supabase. Untuk dorong angka live baru, jalankan reader/muse-usage-reader.mjs --browser --supabase atau deploy Edge Function live-token.', 'ok');
  };
  if ($('ltGenBtn')) $('ltGenBtn').onclick = async () => {
    const nm = $('ltAcc').value;
    line('ltMsg', 'Membuat reader token…');
    try {
      const j = await api('hub_account_reader_token_rotate', { p_name: nm });
      if ($('ltName')) $('ltName').textContent = nm;
      if ($('ltCode')) $('ltCode').textContent = j.reader_token;
      if ($('ltBox')) $('ltBox').hidden = false;
      store.localTokens = store.localTokens || {};
      store.localTokens[nm] = j.reader_token; save();
      line('ltMsg', 'Reader token dibuat & disimpan di localStorage browser ini ✅', 'ok');
    } catch (er) { line('ltMsg', 'Jalankan supabase-chat/pro.sql dulu di Supabase (' + er.message + ')', 'err'); }
  };
  if ($('ltSaveBtn')) $('ltSaveBtn').onclick = () => {
    const nm = $('ltAcc').value, val = ($('ltVal').value || '').trim();
    if (!val) { line('ltMsg', 'Tempel token dulu', 'err'); return; }
    store.localTokens = store.localTokens || {};
    store.localTokens[nm] = val; save();
    $('ltVal').value = '';
    line('ltMsg', 'Token untuk ' + nm + ' disimpan di localStorage browser ini (hanya lokal di perangkat ini) ✅', 'ok');
  };
  if ($('actUpdate')) $('actUpdate').onclick = async () => { toast('UPDATE…'); if (typeof pull === 'function') await pull(); toast('Terbaru'); };
  if ($('actNewGroup')) $('actNewGroup').onclick = () => { location.hash = '#/'; setTimeout(() => { if ($('nrForm')) $('nrForm').hidden = false; }, 120); };
  if ($('actBoards')) $('actBoards').onclick = () => { if (typeof openTasks === 'function') openTasks(); };
  if ($('actReport')) $('actReport').onclick = () => {
    const ready = proAccounts.filter(a => (a.weekly_pct == null || a.weekly_pct < 100)).length;
    const yolo = proAccounts.filter(a => a.yolo_mode).map(a => a.name);
    const rep = '📊 LAPORAN: ' + proAccounts.length + ' akun, ' + ready + ' siap · Yolo 24/7: ' + (yolo.length ? yolo.join(', ') : 'nonaktif');
    if ($('text')) { $('text').value = rep; $('text').focus(); }
    toast('Ringkasan laporan siap dikirim');
  };
  if ($('actStop')) $('actStop').onclick = async () => {
    if (!store.admin) { toast('Hanya admin (Afis)'); return; }
    const nextPaused = !roomPaused;
    try {
      if (typeof R !== 'undefined' && R && R.id) {
        const res = await api('hub_room_pause', { p_room_id: R.id, p_paused: nextPaused });
        roomPaused = res && res.paused !== undefined ? !!res.paused : nextPaused;
      } else {
        roomPaused = nextPaused;
      }
    } catch (e) { roomPaused = nextPaused; }
    if ($('pausedBar')) $('pausedBar').hidden = !roomPaused;
    $('actStop').classList.toggle('paused', roomPaused);
    $('actStop').textContent = roomPaused ? '▶ Lanjut' : '■ Stop';
    toast(roomPaused ? 'Ruang DIHENTIKAN (Stop)' : 'Ruang dilanjutkan');
  };

  if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('sw.js', { scope: './' }).catch(() => {});
  route();
})();
