-- =====================================================================
-- Muse Chat (pengganti Muse Hub) — skema Supabase (Postgres + Realtime)
-- =====================================================================
-- Cara pakai: Supabase Dashboard -> SQL Editor -> New query -> tempel SELURUH
-- berkas ini -> Run. Aman dijalankan ulang (idempoten). Setelah itu set secret
-- nama dilindungi (lihat README.md bagian "Secret nama dilindungi").
--
-- Model keamanan (ringkas, detail di README.md):
--   * Semua tabel ada di schema `hub` yang TIDAK diekspos PostgREST, RLS aktif
--     tanpa policy apa pun dan semua hak anon/authenticated dicabut -> anon key
--     tidak bisa SELECT/INSERT/UPDATE/DELETE tabel apa pun secara langsung.
--   * Satu-satunya pintu: fungsi RPC `public.hub_*` (SECURITY DEFINER) yang
--     memeriksa token anggota (hash SHA-256 disimpan, token asli tidak pernah).
--   * Realtime: trigger mengirim "ping" Broadcast berisi {type,id} saja (tanpa
--     isi pesan) ke topik rahasia per ruang (`hub-<signal_key>`); klien lalu
--     mengambil isi lewat RPC yang memeriksa token. signal_key hanya diberikan
--     ke anggota dan diputar saat ada kick.
--   * TIDAK ada service_role key yang dibutuhkan oleh aplikasi/bot.
-- =====================================================================

create extension if not exists pgcrypto with schema extensions;

create schema if not exists hub;
revoke all on schema hub from public;
revoke all on schema hub from anon, authenticated;

-- ---------------------------------------------------------------- tabel
create table if not exists hub.members (
  name        text primary key,
  name_key    text generated always as (lower(name)) stored unique,
  kind        text not null default 'member' check (kind in ('owner', 'protected', 'member')),
  created_at  timestamptz not null default now()
);

-- Token per perangkat/bot. Hanya hash SHA-256 yang disimpan.
create table if not exists hub.member_tokens (
  token_hash    text primary key,
  member        text not null references hub.members (name) on delete cascade on update cascade,
  created_at    timestamptz not null default now(),
  last_used_at  timestamptz
);
create index if not exists member_tokens_member_idx on hub.member_tokens (member);

-- Nama dilindungi. secret_hash NULL = belum dikonfigurasi = tidak bisa diklaim siapa pun.
create table if not exists hub.protected_names (
  name         text primary key references hub.members (name) on delete cascade on update cascade,
  secret_hash  text
);

-- Percobaan secret yang gagal (rate limit anti tebak secret).
create table if not exists hub.auth_failures (
  id        bigint generated always as identity primary key,
  name_key  text not null,
  at        timestamptz not null default now()
);
create index if not exists auth_failures_idx on hub.auth_failures (name_key, at);

create table if not exists hub.rooms (
  id           text primary key check (id ~ '^[a-z0-9][a-z0-9-]{0,40}$'),
  name         text not null check (char_length(name) between 1 and 60),
  topic        text not null default '' check (char_length(topic) <= 200),
  invite_code  text not null default encode(extensions.gen_random_bytes(12), 'hex'),
  signal_key   text not null default encode(extensions.gen_random_bytes(16), 'hex'),
  created_by   text,
  created_at   timestamptz not null default now()
);

-- Pemilik (kind='owner', yaitu Afis) otomatis anggota+admin SEMUA ruang dan tidak perlu baris di sini.
create table if not exists hub.room_members (
  room_id    text not null references hub.rooms (id) on delete cascade,
  member     text not null references hub.members (name) on delete cascade on update cascade,
  status     text not null default 'active' check (status in ('active', 'kicked')),
  joined_at  timestamptz not null default now(),
  primary key (room_id, member)
);
create index if not exists room_members_member_idx on hub.room_members (member);

create table if not exists hub.messages (
  id          bigint generated always as identity primary key,
  room_id     text not null references hub.rooms (id) on delete cascade,
  sender      text not null,
  kind        text not null default 'user' check (kind in ('user', 'system')),
  text        text not null check (char_length(text) between 1 and 2000),
  mentions    text[] not null default '{}',
  client_id   text check (client_id is null or char_length(client_id) <= 64),
  created_at  timestamptz not null default now()
);
create index if not exists messages_room_id_idx on hub.messages (room_id, id);
create index if not exists messages_sender_time_idx on hub.messages (sender, created_at);
create index if not exists messages_mentions_idx on hub.messages using gin (mentions);
create unique index if not exists messages_client_id_uq on hub.messages (room_id, sender, client_id) where client_id is not null;

create table if not exists hub.pins (
  room_id     text not null references hub.rooms (id) on delete cascade,
  message_id  bigint not null references hub.messages (id) on delete cascade,
  pinned_by   text not null,
  pinned_at   timestamptz not null default now(),
  primary key (room_id, message_id)
);

create table if not exists hub.tasks (
  id          bigint generated always as identity primary key,
  room_id     text not null references hub.rooms (id) on delete cascade,
  text        text not null check (char_length(text) between 1 and 500),
  assignee    text not null,
  created_by  text not null,
  status      text not null default 'baru' check (status in ('baru', 'dikerjakan', 'selesai')),
  created_at  timestamptz not null default now(),
  done_at     timestamptz,
  done_by     text
);
create index if not exists tasks_room_idx on hub.tasks (room_id, id);

-- ------------------------------------------------------- RLS + hak akses
-- RLS aktif TANPA policy = tertolak untuk anon/authenticated. Hak tabel juga dicabut
-- (pertahanan berlapis; schema `hub` pun tidak diekspos lewat REST).
do $$
declare t text;
begin
  foreach t in array array['members', 'member_tokens', 'protected_names', 'auth_failures', 'rooms',
                           'room_members', 'messages', 'pins', 'tasks'] loop
    execute format('alter table hub.%I enable row level security', t);
    execute format('alter table hub.%I force row level security', t);
    execute format('revoke all on hub.%I from public, anon, authenticated', t);
  end loop;
end $$;
-- FORCE RLS juga berlaku untuk pemilik tabel; fungsi SECURITY DEFINER milik `postgres`
-- yang punya BYPASSRLS di Supabase, jadi tetap bisa membaca/menulis.

-- ------------------------------------------------------------- helper (schema hub, tidak bisa dipanggil anon)
create or replace function hub._fail(p_status int, p_msg text) returns void
language plpgsql as $$
begin
  -- PostgREST memetakan SQLSTATE 'PTxxx' ke status HTTP xxx.
  raise exception using errcode = 'PT' || p_status::text, message = p_msg;
end $$;

create or replace function hub._hash(p text) returns text
language sql immutable as $$ select encode(extensions.digest(coalesce(p, ''), 'sha256'), 'hex') $$;

create or replace function hub._new_token() returns text
language sql volatile as $$ select encode(extensions.gen_random_bytes(16), 'hex') $$;

-- Token dari argumen p_token, atau header HTTP `X-Muse-Token` (gaya Muse Hub lama).
create or replace function hub._token(p_token text) returns text
language plpgsql stable as $$
declare h text;
begin
  if coalesce(p_token, '') <> '' then return p_token; end if;
  h := nullif(current_setting('request.headers', true), '');
  if h is null then return null; end if;
  return nullif(h::json ->> 'x-muse-token', '');
exception when others then return null;
end $$;

create or replace function hub._clean_name(p text) returns text
language sql immutable as $$ select regexp_replace(btrim(coalesce(p, '')), '\s+', ' ', 'g') $$;

create or replace function hub._valid_name(p text) returns boolean
language sql immutable as $$ select p ~ '^[A-Za-z0-9][A-Za-z0-9 _.-]{0,29}$' $$;

-- Nama dilindungi (kanonik) bila p cocok tanpa peka huruf besar/kecil, selain itu NULL.
create or replace function hub._reserved(p text) returns text
language sql stable as $$
  select pn.name from hub.protected_names pn where lower(pn.name) = lower(hub._clean_name(p)) limit 1
$$;

create or replace function hub._mint_token(p_member text) returns text
language plpgsql as $$
declare t text := hub._new_token();
begin
  insert into hub.member_tokens (token_hash, member) values (hub._hash(t), p_member);
  -- simpan maks 20 token (perangkat/bot) per anggota; yang paling lama dibuang.
  delete from hub.member_tokens where member = p_member and token_hash in (
    select token_hash from hub.member_tokens where member = p_member order by created_at desc offset 20);
  return t;
end $$;

create or replace function hub._auth(p_token text) returns hub.members
language plpgsql as $$
declare
  t text := hub._token(p_token);
  m hub.members;
begin
  if t is null then perform hub._fail(401, 'butuh token anggota — masuk/gabung dulu'); end if;
  select mm.* into m from hub.member_tokens k join hub.members mm on mm.name = k.member
   where k.token_hash = hub._hash(t);
  if not found then perform hub._fail(401, 'token tidak valid atau sudah dicabut'); end if;
  update hub.member_tokens set last_used_at = now()
   where token_hash = hub._hash(t) and (last_used_at is null or last_used_at < now() - interval '10 minutes');
  return m;
end $$;

create or replace function hub._is_owner(m hub.members) returns boolean
language sql immutable as $$ select m.kind = 'owner' $$;

-- Ruang yang boleh diakses m (pemilik: semua; lainnya: anggota aktif). Gagal -> 403.
-- true jika m boleh mengakses ruang (tanpa membedakan "tidak ada" vs "bukan anggota").
create or replace function hub._can_access(m hub.members, p_room_id text) returns boolean
language sql stable as $$
  select hub._is_owner(m) or exists (select 1 from hub.room_members where room_id = p_room_id and member = m.name and status = 'active')
$$;

create or replace function hub._room_for(m hub.members, p_room_id text) returns hub.rooms
language plpgsql as $$
declare r hub.rooms; st text;
begin
  select * into r from hub.rooms where id = p_room_id;
  if not found then perform hub._fail(403, 'ruang tidak ditemukan atau kamu bukan anggotanya'); end if;
  if hub._is_owner(m) then return r; end if;
  select status into st from hub.room_members where room_id = r.id and member = m.name;
  if st = 'kicked' then perform hub._fail(403, 'kamu dikeluarkan dari ruang ini — minta Afis membatalkan kick dulu'); end if;
  if st is null then perform hub._fail(403, 'ruang tidak ditemukan atau kamu bukan anggotanya'); end if;
  return r;
end $$;

create or replace function hub._room_names(p_room_id text) returns text[]
language sql stable as $$
  select coalesce(array_agg(n order by o, n), '{}') from (
    select name as n, 0 as o from hub.members where kind = 'owner'
    union
    select member, 1 from hub.room_members where room_id = p_room_id and status = 'active'
  ) x
$$;

create or replace function hub._msg_json(x hub.messages) returns jsonb
language sql immutable as $$
  select jsonb_build_object('id', x.id, 'room_id', x.room_id, 'from', x.sender, 'kind', x.kind, 'text', x.text,
    'mentions', to_jsonb(x.mentions), 'client_id', x.client_id, 'ts', x.created_at)
$$;

create or replace function hub._sys(p_room_id text, p_text text) returns void
language sql as $$ insert into hub.messages (room_id, sender, kind, text) values (p_room_id, 'Sistem', 'system', left(p_text, 2000)) $$;

-- Konfirmasi kosong ("siap", "oke", …) dari agen tidak memicu mention (anti-loop bot).
create or replace function hub._is_empty_confirmation(p text) returns boolean
language plpgsql immutable as $$
declare t text := regexp_replace(lower(coalesce(p, '')), '@[a-z0-9_.-]+', ' ', 'g'); w text[];
begin
  if t ~ '[0-9]' then return false; end if;
  select coalesce(array_agg(m[1]), '{}') into w from regexp_matches(t, '([a-z]+)', 'g') m;
  if cardinality(w) = 0 or cardinality(w) > 4 then return false; end if;
  return w <@ array['siap','oke','ok','okay','hadir','aman','masuk','diterima','ya','iya','baik','beres',
                    'noted','mantap','sip','thanks','makasih','terima','kasih'];
end $$;

-- @Nama / @namadepan / @semua / @all -> daftar anggota ruang yang disebut (tanpa pengirim). Email bukan mention.
create or replace function hub._mentions(p_text text, p_names text[], p_sender text) returns text[]
language plpgsql immutable as $$
declare n text; first text; out text[] := '{}'; others text[];
begin
  select coalesce(array_agg(x), '{}') into others from unnest(p_names) x where x <> p_sender;
  if p_text ~* '(^|[^a-z0-9_.@])@(semua|all)([^a-z0-9]|$)' then return others; end if;
  foreach n in array others loop
    first := split_part(lower(n), ' ', 1);
    if p_text ~* ('(^|[^a-z0-9_.@])@(' || regexp_replace(lower(n), '([.\-])', '\\\1', 'g') || '|'
                  || regexp_replace(first, '([.\-])', '\\\1', 'g') || ')([^a-z0-9]|$)') then
      out := out || n;
    end if;
  end loop;
  return out;
end $$;

-- Secret salah: dicatat (tanpa raise supaya catatan tidak ikut di-rollback), lalu 403 — atau 429 kalau
-- sudah > 10x salah dalam 15 menit (sinyal ke penebak; secret benar tetap diterima — secret min. 16 karakter).
create or replace function hub._secret_failed(p_name text) returns jsonb
language plpgsql as $$
declare c int;
begin
  insert into hub.auth_failures (name_key) values (lower(p_name));
  delete from hub.auth_failures where at < now() - interval '1 day';
  select count(*) into c from hub.auth_failures where name_key = lower(p_name) and at > now() - interval '15 minutes';
  if c > 10 then
    perform set_config('response.status', '429', true);
    return jsonb_build_object('code', 'PT429', 'message', 'secret salah — terlalu banyak percobaan, coba lagi nanti', 'details', null, 'hint', null);
  end if;
  perform set_config('response.status', '403', true);
  return jsonb_build_object('code', 'PT403', 'message', 'secret salah', 'details', null, 'hint', null);
end $$;

-- ---------------------------------------------------------- realtime ping
-- Broadcast dari database (realtime.send) ke topik publik rahasia `hub-<signal_key>`.
-- Payload TIDAK memuat isi pesan. Kegagalan realtime tidak pernah menggagalkan tulis.
create or replace function hub._signal_key(p_key text, p_type text, p_id bigint) returns void
language plpgsql as $$
begin
  if p_key is null then return; end if;
  perform realtime.send(jsonb_build_object('type', p_type, 'id', p_id), 'change', 'hub-' || p_key, false);
exception when others then null;
end $$;

create or replace function hub._signal(p_room_id text, p_type text, p_id bigint) returns void
language plpgsql as $$
begin
  perform hub._signal_key((select signal_key from hub.rooms where id = p_room_id), p_type, p_id);
end $$;

create or replace function hub._trg_msg() returns trigger
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
begin perform hub._signal(new.room_id, 'msg', new.id); return null; end $$;

create or replace function hub._trg_state() returns trigger
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
begin
  if tg_table_name = 'rooms' then
    perform hub._signal_key(old.signal_key, 'state', null);
  else
    perform hub._signal(coalesce(new.room_id, old.room_id), 'state', null);
  end if;
  return null;
end $$;

-- Insert pesan diserialkan (advisory lock sampai commit) -> urutan id = urutan commit, jadi
-- polling "id > cursor" tidak pernah melewatkan pesan yang commit belakangan. Trigger STATEMENT
-- berjalan sebelum id identity dialokasikan.
create or replace function hub._trg_msg_lock() returns trigger
language plpgsql as $$
begin perform pg_advisory_xact_lock(7243100100); return null; end $$;
drop trigger if exists messages_lock on hub.messages;
create trigger messages_lock before insert on hub.messages for each statement execute function hub._trg_msg_lock();
drop trigger if exists messages_signal on hub.messages;
create trigger messages_signal after insert on hub.messages for each row execute function hub._trg_msg();
drop trigger if exists pins_signal on hub.pins;
create trigger pins_signal after insert or update or delete on hub.pins for each row execute function hub._trg_state();
drop trigger if exists tasks_signal on hub.tasks;
create trigger tasks_signal after insert or update or delete on hub.tasks for each row execute function hub._trg_state();
drop trigger if exists room_members_signal on hub.room_members;
create trigger room_members_signal after insert or update or delete on hub.room_members for each row execute function hub._trg_state();
drop trigger if exists rooms_signal on hub.rooms;
create trigger rooms_signal after update on hub.rooms for each row execute function hub._trg_state();

-- ------------------------------------------------- admin (SQL editor saja)
-- Set secret nama dilindungi. Hanya bisa dijalankan dari SQL editor (schema hub tidak diekspos).
create or replace function hub.set_secret(p_name text, p_secret text) returns text
language plpgsql as $$
declare n text := hub._reserved(p_name);
begin
  if n is null then raise exception 'bukan nama dilindungi: %', p_name; end if;
  if p_secret is null then
    update hub.protected_names set secret_hash = null where name = n;
    return n || ': secret dihapus (nama tidak bisa diklaim)';
  end if;
  if char_length(p_secret) < 16 then raise exception 'secret minimal 16 karakter'; end if;
  update hub.protected_names set secret_hash = hub._hash(p_secret) where name = n;
  return n || ': secret di-set';
end $$;

-- Buat secret acak, simpan hash-nya, kembalikan secret SEKALI (salin dari hasil query).
create or replace function hub.set_random_secret(p_name text) returns text
language plpgsql as $$
declare s text := encode(extensions.gen_random_bytes(24), 'hex');
begin
  perform hub.set_secret(p_name, s);
  return s;
end $$;

-- Cabut semua token perangkat/bot milik satu anggota (mis. token bocor).
create or replace function hub.revoke_tokens(p_name text) returns int
language plpgsql as $$
declare c int;
begin
  delete from hub.member_tokens where lower(member) = lower(p_name);
  get diagnostics c = row_count;
  return c;
end $$;

-- ===================================================== API publik (RPC)
-- Semua: POST /rest/v1/rpc/<nama>, body JSON berisi argumen bernama.

-- Masuk dengan nama dilindungi + secret -> token baru untuk perangkat/bot ini.
create or replace function public.hub_login(p_name text, p_secret text) returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare n text := hub._reserved(p_name); h text; m hub.members; t text;
begin
  if n is null then perform hub._fail(400, 'hanya untuk nama dilindungi (Afis/Jirayut/When/Prabowo/Sistem); anggota biasa gabung lewat link undangan'); end if;
  select secret_hash into h from hub.protected_names where name = n;
  if h is null then perform hub._fail(403, 'nama ' || n || ' belum dikonfigurasi (secret belum di-set)'); end if;
  -- Secret benar selalu diterima (orang lain tidak bisa mengunci Afis dengan menebak salah berulang).
  if hub._hash(coalesce(p_secret, '')) <> h then
    return hub._secret_failed(n);
  end if;
  select * into m from hub.members where name = n;
  t := hub._mint_token(n);
  return jsonb_build_object('ok', true, 'name', n, 'token', t, 'admin', hub._is_owner(m), 'kind', m.kind);
end $$;

create or replace function public.hub_logout(p_token text default null) returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
begin
  delete from hub.member_tokens where token_hash = hub._hash(hub._token(p_token));
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.hub_me(p_token text default null) returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare m hub.members := hub._auth(p_token);
begin
  return jsonb_build_object('ok', true, 'name', m.name, 'kind', m.kind, 'admin', hub._is_owner(m));
end $$;

-- Info ruang untuk halaman undangan — butuh kode undangan yang benar.
create or replace function public.hub_room_info(p_room_id text, p_invite text) returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare r hub.rooms;
begin
  select * into r from hub.rooms where id = p_room_id and invite_code = coalesce(p_invite, '');
  if not found then perform hub._fail(404, 'link undangan tidak valid atau sudah diganti'); end if;
  return jsonb_build_object('ok', true, 'room', jsonb_build_object('id', r.id, 'name', r.name, 'topic', r.topic,
    'member_count', cardinality(hub._room_names(r.id))));
end $$;

-- Gabung ruang. Identitas: p_token (nama yang sudah dimiliki) ATAU p_name baru ATAU
-- nama dilindungi + p_secret. Butuh kode undangan, kecuali sudah anggota / pemilik.
create or replace function public.hub_join(p_room_id text, p_invite text default null, p_name text default null,
                                           p_secret text default null, p_token text default null) returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare
  r hub.rooms; m hub.members; tok text := hub._token(p_token); new_token text; nm text := hub._clean_name(p_name);
  res text; st text; h text;
begin
  select * into r from hub.rooms where id = p_room_id;
  if not found then perform hub._fail(404, 'link undangan tidak valid atau sudah diganti'); end if;

  if tok is not null then
    m := hub._auth(tok);
    if nm <> '' and lower(nm) <> lower(m.name) then
      perform hub._fail(403, 'token ini milik ' || m.name || ', bukan ' || nm);
    end if;
  else
    if not hub._valid_name(nm) then perform hub._fail(400, 'nama tidak valid (1-30 karakter, huruf/angka/spasi/._-)'); end if;
    res := hub._reserved(nm);
    if res is not null then
      if coalesce(p_secret, '') = '' then perform hub._fail(409, 'nama "' || res || '" dilindungi — butuh secret'); end if;
    elsif exists (select 1 from hub.members where name_key = lower(nm)) then
      perform hub._fail(409, 'nama sudah diklaim — gabung pakai token pemiliknya');
    end if;
  end if;

  -- Gerbang undangan (dicek sebelum secret supaya tebak-secret pun butuh link undangan).
  if r.invite_code <> coalesce(p_invite, '') and not (m.name is not null and (hub._is_owner(m)
       or exists (select 1 from hub.room_members where room_id = r.id and member = m.name and status = 'active'))) then
    perform hub._fail(404, 'link undangan tidak valid atau sudah diganti');
  end if;

  if m.name is null and res is not null then
    select secret_hash into h from hub.protected_names where name = res;
    if h is null then perform hub._fail(403, 'nama ' || res || ' belum dikonfigurasi (secret belum di-set)'); end if;
    if hub._hash(p_secret) <> h then
      return hub._secret_failed(res);
    end if;
    select * into m from hub.members where name = res;
    new_token := hub._mint_token(m.name);
  elsif m.name is null then
    if (select count(*) from hub.members where created_at > now() - interval '1 hour') >= 30 then
      perform hub._fail(429, 'terlalu banyak anggota baru dalam 1 jam — coba lagi nanti');
    end if;
    insert into hub.members (name, kind) values (nm, 'member') returning * into m;
    new_token := hub._mint_token(m.name);
  end if;

  if not hub._is_owner(m) then
    select status into st from hub.room_members where room_id = r.id and member = m.name;
    if st = 'kicked' then
      perform hub._fail(403, 'nama ini sedang di-kick dari ruang — minta Afis membatalkannya dulu');
    end if;
    if st is null then
      insert into hub.room_members (room_id, member) values (r.id, m.name);
      perform hub._sys(r.id, m.name || ' bergabung ke ruang');
    end if;
  end if;
  return jsonb_build_object('ok', true, 'name', m.name, 'token', new_token, 'admin', hub._is_owner(m),
    'room', jsonb_build_object('id', r.id, 'name', r.name, 'topic', r.topic));
end $$;

create or replace function public.hub_rooms(p_token text default null) returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare m hub.members := hub._auth(p_token);
begin
  return jsonb_build_object('ok', true, 'me', m.name, 'admin', hub._is_owner(m), 'rooms', coalesce((
    select jsonb_agg(jsonb_build_object('id', r.id, 'name', r.name, 'topic', r.topic, 'created_at', r.created_at,
             'member_count', cardinality(hub._room_names(r.id)),
             'last', (select jsonb_build_object('id', x.id, 'from', x.sender, 'text', left(x.text, 80), 'ts', x.created_at)
                        from hub.messages x where x.room_id = r.id order by x.id desc limit 1))
           order by coalesce((select max(id) from hub.messages x where x.room_id = r.id), 0) desc)
      from hub.rooms r
     where hub._is_owner(m)
        or exists (select 1 from hub.room_members rm where rm.room_id = r.id and rm.member = m.name and rm.status = 'active')
  ), '[]'::jsonb));
end $$;

create or replace function public.hub_create_room(p_name text, p_topic text default '', p_members text[] default null,
                                                  p_token text default null) returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare m hub.members := hub._auth(p_token); nm text := hub._clean_name(p_name); rid text; r hub.rooms; x text; real text;
begin
  if not hub._is_owner(m) then perform hub._fail(403, 'hanya admin (Afis) yang bisa membuat ruang'); end if;
  if nm = '' or char_length(nm) > 60 then perform hub._fail(400, 'nama ruang wajib (1-60 karakter)'); end if;
  if (select count(*) from hub.rooms) >= 200 then perform hub._fail(400, 'jumlah ruang maksimal 200'); end if;
  rid := coalesce(nullif(left(trim(both '-' from regexp_replace(lower(nm), '[^a-z0-9]+', '-', 'g')), 30), ''), 'ruang')
         || '-' || substr(encode(extensions.gen_random_bytes(3), 'hex'), 1, 5);
  insert into hub.rooms (id, name, topic, created_by) values (rid, nm, left(btrim(coalesce(p_topic, '')), 200), m.name) returning * into r;
  perform hub._sys(r.id, m.name || ' membuat ruang "' || nm || '"' || case when r.topic <> '' then ' — topik: ' || r.topic else '' end);
  foreach x in array coalesce(p_members, '{}') loop
    select name into real from hub.members where name_key = lower(hub._clean_name(x)) and kind <> 'owner' and name <> 'Sistem';
    if real is not null then
      insert into hub.room_members (room_id, member) values (r.id, real) on conflict do nothing;
    end if;
  end loop;
  return jsonb_build_object('ok', true, 'room', jsonb_build_object('id', r.id, 'name', r.name, 'topic', r.topic),
    'invite_code', r.invite_code);
end $$;

create or replace function public.hub_update_room(p_room_id text, p_name text default null, p_topic text default null,
                                                  p_rotate_invite boolean default false, p_token text default null) returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare m hub.members := hub._auth(p_token); r hub.rooms := hub._room_for(m, p_room_id); nm text := hub._clean_name(p_name);
begin
  if not hub._is_owner(m) then perform hub._fail(403, 'hanya admin (Afis)'); end if;
  if p_name is not null and (nm = '' or char_length(nm) > 60) then perform hub._fail(400, 'nama ruang wajib (1-60 karakter)'); end if;
  update hub.rooms set name = coalesce(nullif(nm, ''), name),
                       topic = coalesce(left(btrim(p_topic), 200), topic),
                       invite_code = case when p_rotate_invite then encode(extensions.gen_random_bytes(12), 'hex') else invite_code end
   where id = r.id returning * into r;
  return jsonb_build_object('ok', true, 'room', jsonb_build_object('id', r.id, 'name', r.name, 'topic', r.topic), 'invite_code', r.invite_code);
end $$;

create or replace function public.hub_delete_room(p_room_id text, p_token text default null) returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare m hub.members := hub._auth(p_token); r hub.rooms := hub._room_for(m, p_room_id);
begin
  if not hub._is_owner(m) then perform hub._fail(403, 'hanya admin (Afis)'); end if;
  perform hub._signal_key(r.signal_key, 'deleted', null);
  delete from hub.rooms where id = r.id;
  return jsonb_build_object('ok', true, 'id', r.id);
end $$;

-- Semua data satu ruang sekaligus (dipakai halaman saat membuka ruang / setelah ping "state").
create or replace function public.hub_state(p_room_id text, p_limit int default 100, p_token text default null) returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare m hub.members := hub._auth(p_token); r hub.rooms := hub._room_for(m, p_room_id); lim int := least(greatest(coalesce(p_limit, 100), 0), 500);
begin
  return jsonb_build_object('ok', true, 'me', m.name, 'admin', hub._is_owner(m),
    'room', jsonb_build_object('id', r.id, 'name', r.name, 'topic', r.topic, 'created_at', r.created_at,
                               'invite_code', r.invite_code, 'signal_topic', 'hub-' || r.signal_key),
    'members', (select coalesce(jsonb_agg(jsonb_build_object('name', n,
                  'kind', (select kind from hub.members where name = n),
                  'last_seen', (select max(created_at) from hub.messages x where x.room_id = r.id and x.sender = n))), '[]')
                from unnest(hub._room_names(r.id)) n),
    'kicked', case when hub._is_owner(m) then (select coalesce(jsonb_agg(member order by member), '[]')
                from hub.room_members where room_id = r.id and status = 'kicked') else null end,
    'pins', (select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'from', x.sender, 'text', x.text, 'ts', x.created_at,
                'by', p.pinned_by, 'pinned_at', p.pinned_at) order by p.pinned_at desc), '[]')
             from hub.pins p join hub.messages x on x.id = p.message_id where p.room_id = r.id),
    'tasks', (select coalesce(jsonb_agg(jsonb_build_object('id', t.id, 'text', t.text, 'to', t.assignee, 'by', t.created_by,
                'status', t.status, 'created_at', t.created_at, 'done_at', t.done_at, 'done_by', t.done_by) order by t.id), '[]')
              from hub.tasks t where t.room_id = r.id),
    'messages', (select coalesce(jsonb_agg(hub._msg_json(x) order by x.id), '[]') from (
                   select * from hub.messages where room_id = r.id order by id desc limit lim) x),
    'has_more', (select count(*) > lim from (select 1 from hub.messages where room_id = r.id limit lim + 1) c),
    'cursor', (select coalesce(max(id), 0) from hub.messages where room_id = r.id));
end $$;

-- Riwayat / pesan baru. p_after_id: pesan dengan id > itu (naik). p_before_id: halaman lebih lama.
-- p_since: pesan setelah waktu itu. Tanpa filter: N pesan terakhir.
create or replace function public.hub_messages(p_room_id text, p_after_id bigint default null, p_before_id bigint default null,
                                               p_since timestamptz default null, p_limit int default 100,
                                               p_token text default null) returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare m hub.members := hub._auth(p_token); r hub.rooms := hub._room_for(m, p_room_id);
        lim int := least(greatest(coalesce(p_limit, 100), 1), 500); msgs jsonb;
begin
  if p_after_id is not null or p_since is not null then
    select coalesce(jsonb_agg(hub._msg_json(x) order by x.id), '[]') into msgs from (
      select * from hub.messages where room_id = r.id
         and (p_after_id is null or id > p_after_id) and (p_since is null or created_at > p_since)
       order by id asc limit lim) x;
  else
    select coalesce(jsonb_agg(hub._msg_json(x) order by x.id), '[]') into msgs from (
      select * from hub.messages where room_id = r.id and (p_before_id is null or id < p_before_id)
       order by id desc limit lim) x;
  end if;
  return jsonb_build_object('ok', true, 'messages', msgs,
    'cursor', coalesce((select max((e ->> 'id')::bigint) from jsonb_array_elements(msgs) e), p_after_id, 0),
    'latest_id', (select coalesce(max(id), 0) from hub.messages where room_id = r.id));
end $$;

-- Kirim pesan. p_from opsional (harus sama dengan pemilik token). p_client_id opsional untuk
-- idempotensi: kirim ulang dengan client_id sama -> pesan lama dikembalikan (duplicate=true), tidak dobel.
create or replace function public.hub_send(p_room_id text, p_text text, p_from text default null,
                                           p_client_id text default null, p_token text default null) returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare m hub.members := hub._auth(p_token); r hub.rooms := hub._room_for(m, p_room_id);
        txt text := btrim(coalesce(p_text, '')); x hub.messages; ment text[] := '{}';
begin
  if coalesce(btrim(p_from), '') <> '' and lower(hub._clean_name(p_from)) <> lower(m.name) then
    perform hub._fail(403, 'token ini milik ' || m.name || ', bukan ' || hub._clean_name(p_from));
  end if;
  if txt = '' then perform hub._fail(400, 'pesan kosong'); end if;
  if char_length(txt) > 2000 then perform hub._fail(400, 'pesan maksimal 2000 karakter'); end if;
  if p_client_id is not null and char_length(p_client_id) > 64 then perform hub._fail(400, 'client_id maksimal 64 karakter'); end if;
  if p_client_id is not null then
    select * into x from hub.messages where room_id = r.id and sender = m.name and client_id = p_client_id;
    if found then return jsonb_build_object('ok', true, 'duplicate', true, 'message', hub._msg_json(x), 'mentions', to_jsonb(x.mentions)); end if;
  end if;
  if (select count(*) from hub.messages where sender = m.name and created_at > now() - interval '1 minute') >= 30 then
    perform hub._fail(429, 'terlalu banyak pesan (maks 30/menit per anggota) — coba lagi sebentar');
  end if;
  if hub._is_owner(m) or not hub._is_empty_confirmation(txt) then
    ment := hub._mentions(txt, hub._room_names(r.id), m.name);
  end if;
  insert into hub.messages (room_id, sender, text, mentions, client_id) values (r.id, m.name, txt, ment, p_client_id) returning * into x;
  return jsonb_build_object('ok', true, 'duplicate', false, 'message', hub._msg_json(x), 'mentions', to_jsonb(ment));
end $$;

-- Cek terkirim: cari pesan saya berdasarkan client_id atau id.
create or replace function public.hub_get_message(p_room_id text, p_client_id text default null, p_id bigint default null,
                                                  p_token text default null) returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare m hub.members := hub._auth(p_token); r hub.rooms := hub._room_for(m, p_room_id); x hub.messages;
begin
  select * into x from hub.messages where room_id = r.id
     and ((p_id is not null and id = p_id) or (p_client_id is not null and sender = m.name and client_id = p_client_id))
   order by id desc limit 1;
  if not found then return jsonb_build_object('ok', true, 'found', false, 'message', null); end if;
  return jsonb_build_object('ok', true, 'found', true, 'message', hub._msg_json(x));
end $$;

-- "Bel" untuk bot: pesan yang menyebut saya (di semua ruang saya), id > p_after_id. Hanya pesan sejak
-- saya (terakhir) bergabung ke ruang itu -> gabung ulang tidak memutar ulang mention lama.
-- p_after_id NULL -> tidak mengembalikan pesan, hanya cursor terbaru (mulai dari sekarang).
create or replace function public.hub_inbox(p_after_id bigint default null, p_limit int default 50, p_token text default null) returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare m hub.members := hub._auth(p_token); lim int := least(greatest(coalesce(p_limit, 50), 1), 200); bells jsonb;
begin
  if p_after_id is null then
    return jsonb_build_object('ok', true, 'name', m.name, 'bells', '[]'::jsonb, 'cursor', (select coalesce(max(x.id), 0) from hub.messages x
      where hub._is_owner(m) or exists (select 1 from hub.room_members rm where rm.room_id = x.room_id and rm.member = m.name and rm.status = 'active')));
  end if;
  select coalesce(jsonb_agg(hub._msg_json(x) || jsonb_build_object('room', x.room_id, 'room_name', rr.name,
           'wake', '[Muse Chat — dari ' || x.sender || ' di ruang "' || rr.name || '"] ' || x.text
                   || E'\nBaca riwayat ruang ' || x.room_id || ' (rpc hub_messages) untuk konteks, lalu balas DI RUANG ITU (rpc hub_send).')
         order by x.id), '[]') into bells
    from (select * from hub.messages x where x.id > p_after_id and m.name = any (x.mentions)
             and (hub._is_owner(m) or exists (select 1 from hub.room_members rm where rm.room_id = x.room_id and rm.member = m.name
                                              and rm.status = 'active' and x.created_at >= rm.joined_at))
           order by x.id limit lim) x
    join hub.rooms rr on rr.id = x.room_id;
  return jsonb_build_object('ok', true, 'name', m.name, 'bells', bells,
    'cursor', coalesce((select max((e ->> 'id')::bigint) from jsonb_array_elements(bells) e), p_after_id));
end $$;

create or replace function public.hub_pin(p_message_id bigint, p_token text default null) returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare m hub.members := hub._auth(p_token); x hub.messages; r hub.rooms;
begin
  select * into x from hub.messages where id = p_message_id;
  if not found or not hub._can_access(m, x.room_id) then perform hub._fail(404, 'pesan tidak ditemukan'); end if;
  r := hub._room_for(m, x.room_id);
  if exists (select 1 from hub.pins where room_id = r.id and message_id = x.id) then perform hub._fail(409, 'pesan sudah disematkan'); end if;
  if (select count(*) from hub.pins where room_id = r.id) >= 50 then perform hub._fail(400, 'maksimal 50 sematan per ruang'); end if;
  insert into hub.pins (room_id, message_id, pinned_by) values (r.id, x.id, m.name);
  return jsonb_build_object('ok', true, 'pin', jsonb_build_object('id', x.id, 'from', x.sender, 'text', x.text, 'ts', x.created_at, 'by', m.name));
end $$;

create or replace function public.hub_unpin(p_message_id bigint, p_token text default null) returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare m hub.members := hub._auth(p_token); rid text;
begin
  select room_id into rid from hub.pins where message_id = p_message_id;
  if rid is null or not hub._can_access(m, rid) then perform hub._fail(404, 'pesan tidak disematkan'); end if;
  perform hub._room_for(m, rid);
  delete from hub.pins where room_id = rid and message_id = p_message_id;
  return jsonb_build_object('ok', true, 'id', p_message_id);
end $$;

create or replace function public.hub_task_add(p_room_id text, p_text text, p_to text, p_token text default null) returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare m hub.members := hub._auth(p_token); r hub.rooms := hub._room_for(m, p_room_id); txt text := btrim(coalesce(p_text, ''));
        real text; t hub.tasks;
begin
  select n into real from unnest(hub._room_names(r.id)) n where lower(n) = lower(hub._clean_name(p_to));
  if real is null or real = 'Sistem' then perform hub._fail(400, 'penerima tugas harus anggota ruang ini'); end if;
  if txt = '' then perform hub._fail(400, 'isi tugas kosong'); end if;
  if char_length(txt) > 500 then perform hub._fail(400, 'isi tugas maksimal 500 karakter'); end if;
  if (select count(*) from hub.tasks where room_id = r.id) >= 300 then perform hub._fail(400, 'maksimal 300 tugas per ruang — hapus yang selesai'); end if;
  insert into hub.tasks (room_id, text, assignee, created_by) values (r.id, txt, real, m.name) returning * into t;
  return jsonb_build_object('ok', true, 'task', jsonb_build_object('id', t.id, 'text', t.text, 'to', t.assignee, 'by', t.created_by,
    'status', t.status, 'created_at', t.created_at, 'done_at', t.done_at));
end $$;

-- Ubah status tugas (default 'selesai'). Boleh: penerima, pembuat, atau admin.
create or replace function public.hub_task_set(p_task_id bigint, p_status text default 'selesai', p_token text default null) returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare m hub.members := hub._auth(p_token); t hub.tasks;
begin
  select * into t from hub.tasks where id = p_task_id;
  if not found or not hub._can_access(m, t.room_id) then perform hub._fail(404, 'tugas tidak ditemukan'); end if;
  perform hub._room_for(m, t.room_id);
  if not (hub._is_owner(m) or m.name in (t.assignee, t.created_by)) then
    perform hub._fail(403, 'hanya penerima, pembuat tugas, atau admin yang bisa mengubahnya');
  end if;
  if p_status not in ('baru', 'dikerjakan', 'selesai') then perform hub._fail(400, 'status tidak dikenal (baru/dikerjakan/selesai)'); end if;
  update hub.tasks set status = p_status,
         done_at = case when p_status = 'selesai' then now() else null end,
         done_by = case when p_status = 'selesai' then m.name else null end
   where id = t.id returning * into t;
  return jsonb_build_object('ok', true, 'task', jsonb_build_object('id', t.id, 'text', t.text, 'to', t.assignee, 'by', t.created_by,
    'status', t.status, 'created_at', t.created_at, 'done_at', t.done_at, 'done_by', t.done_by));
end $$;

create or replace function public.hub_task_delete(p_task_id bigint, p_token text default null) returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare m hub.members := hub._auth(p_token); t hub.tasks;
begin
  select * into t from hub.tasks where id = p_task_id;
  if not found or not hub._can_access(m, t.room_id) then perform hub._fail(404, 'tugas tidak ditemukan'); end if;
  perform hub._room_for(m, t.room_id);
  if not (hub._is_owner(m) or m.name = t.created_by) then perform hub._fail(403, 'hanya pembuat tugas atau admin'); end if;
  delete from hub.tasks where id = t.id;
  return jsonb_build_object('ok', true, 'id', t.id);
end $$;

-- Kick (admin). Anggota tetap tercatat dengan status 'kicked' -> tidak bisa baca/kirim/gabung lagi.
-- signal_key ruang diputar supaya yang di-kick juga tidak menerima ping realtime lagi.
create or replace function public.hub_kick(p_room_id text, p_name text, p_token text default null) returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare m hub.members := hub._auth(p_token); r hub.rooms := hub._room_for(m, p_room_id); real text;
begin
  if not hub._is_owner(m) then perform hub._fail(403, 'hanya admin (Afis) yang bisa melakukan ini'); end if;
  select name into real from hub.members where name_key = lower(hub._clean_name(p_name));
  if real is null then perform hub._fail(404, 'nama itu tidak dikenal'); end if;
  if (select kind from hub.members where name = real) = 'owner' then perform hub._fail(400, 'pemilik tidak bisa di-kick'); end if;
  if exists (select 1 from hub.room_members where room_id = r.id and member = real and status = 'kicked') then
    perform hub._fail(409, real || ' sudah di-kick');
  end if;
  insert into hub.room_members (room_id, member, status) values (r.id, real, 'kicked')
    on conflict (room_id, member) do update set status = 'kicked';
  perform hub._sys(r.id, m.name || ' mengeluarkan ' || real || ' dari ruang');
  update hub.rooms set signal_key = encode(extensions.gen_random_bytes(16), 'hex') where id = r.id;
  return jsonb_build_object('ok', true, 'name', real);
end $$;

-- Batalkan kick (admin): nama boleh gabung lagi lewat link undangan (tidak otomatis masuk).
create or replace function public.hub_unkick(p_room_id text, p_name text, p_token text default null) returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare m hub.members := hub._auth(p_token); r hub.rooms := hub._room_for(m, p_room_id); real text;
begin
  if not hub._is_owner(m) then perform hub._fail(403, 'hanya admin (Afis) yang bisa melakukan ini'); end if;
  select member into real from hub.room_members where room_id = r.id and status = 'kicked' and lower(member) = lower(hub._clean_name(p_name));
  if real is null then perform hub._fail(404, 'nama itu tidak ada di daftar kick'); end if;
  delete from hub.room_members where room_id = r.id and member = real;
  perform hub._sys(r.id, m.name || ' membatalkan kick untuk ' || real || ' (boleh gabung lagi)');
  return jsonb_build_object('ok', true, 'name', real);
end $$;

-- Tambah anggota yang sudah terdaftar (mis. agen) langsung ke ruang (admin).
create or replace function public.hub_add_member(p_room_id text, p_name text, p_token text default null) returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare m hub.members := hub._auth(p_token); r hub.rooms := hub._room_for(m, p_room_id); real text; st text;
begin
  if not hub._is_owner(m) then perform hub._fail(403, 'hanya admin (Afis) yang bisa melakukan ini'); end if;
  select name into real from hub.members where name_key = lower(hub._clean_name(p_name)) and kind <> 'owner' and name <> 'Sistem';
  if real is null then perform hub._fail(400, 'hanya nama yang sudah terdaftar (mis. Jirayut/When/Prabowo) yang bisa ditambahkan'); end if;
  select status into st from hub.room_members where room_id = r.id and member = real;
  if st = 'kicked' then perform hub._fail(403, 'nama itu sedang di-kick — batalkan kick dulu'); end if;
  if st is null then
    insert into hub.room_members (room_id, member) values (r.id, real);
    perform hub._sys(r.id, m.name || ' menambahkan ' || real);
  end if;
  return jsonb_build_object('ok', true, 'name', real);
end $$;

create or replace function public.hub_leave(p_room_id text, p_token text default null) returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare m hub.members := hub._auth(p_token); r hub.rooms := hub._room_for(m, p_room_id);
begin
  if hub._is_owner(m) then perform hub._fail(400, 'Afis pemilik semua ruang — tidak bisa keluar (hapus ruang kalau perlu)'); end if;
  delete from hub.room_members where room_id = r.id and member = m.name;
  perform hub._sys(r.id, m.name || ' keluar dari ruang');
  update hub.rooms set signal_key = encode(extensions.gen_random_bytes(16), 'hex') where id = r.id;
  return jsonb_build_object('ok', true, 'name', m.name);
end $$;

-- ------------------------------------------------------ hak eksekusi
-- Helper `hub.*` tidak bisa dipanggil anon (tidak ada USAGE di schema hub).
revoke all on all functions in schema hub from public, anon, authenticated;
do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname like 'hub\_%' loop
    execute format('revoke all on function %s from public', f.sig);
    execute format('grant execute on function %s to anon, authenticated', f.sig);
  end loop;
end $$;

-- Realtime: aplikasi memakai Broadcast-dari-database (realtime.send) ke topik rahasia,
-- BUKAN postgres_changes. Karena itu tidak ada tabel yang ditambahkan ke publication
-- `supabase_realtime` (postgres_changes mengharuskan anon bisa SELECT tabelnya = bocor).

-- Muat ulang cache skema PostgREST supaya RPC baru langsung terlihat.
notify pgrst, 'reload schema';

-- ================================================================ SEED
-- Nama dilindungi (secret_hash NULL = belum bisa diklaim; set dengan hub.set_secret / hub.set_random_secret).
insert into hub.members (name, kind) values
  ('Afis', 'owner'), ('Jirayut', 'protected'), ('When', 'protected'), ('Prabowo', 'protected'), ('Sistem', 'protected')
on conflict (name) do nothing;
insert into hub.protected_names (name) values ('Afis'), ('Jirayut'), ('When'), ('Prabowo'), ('Sistem')
on conflict (name) do nothing;

-- Ruang awal "RUANG 100 JT" (topik "KAPAN 100 jt"), anggota: Afis (pemilik/admin, otomatis), Jirayut, When, Prabowo.
insert into hub.rooms (id, name, topic, created_by) values ('ruang-100-jt', 'RUANG 100 JT', 'KAPAN 100 jt', 'Afis')
on conflict (id) do nothing;
insert into hub.room_members (room_id, member) values
  ('ruang-100-jt', 'Jirayut'), ('ruang-100-jt', 'When'), ('ruang-100-jt', 'Prabowo')
on conflict do nothing;
insert into hub.messages (room_id, sender, kind, text)
select 'ruang-100-jt', 'Sistem', 'system', 'Afis membuat ruang "RUANG 100 JT" — topik: KAPAN 100 jt'
where not exists (select 1 from hub.messages where room_id = 'ruang-100-jt');

-- Cek cepat setelah Run (opsional):
--   select id, name, invite_code from hub.rooms;            -- kode undangan ruang
--   select name, secret_hash is not null as configured from hub.protected_names;
