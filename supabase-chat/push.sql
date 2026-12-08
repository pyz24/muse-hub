-- =====================================================================
-- Muse Chat — migrasi notifikasi push (Web Push + VAPID)
-- =====================================================================
-- Jalankan SETELAH schema.sql: Supabase Dashboard -> SQL Editor -> tempel SELURUH
-- berkas ini -> Run. Aman dijalankan ulang (idempoten). Langkah lengkap (Edge Function
-- `push`, secret VAPID, mengaktifkan hook) ada di README.md bagian "Notifikasi push".
--
-- Model keamanan:
--   * Langganan push disimpan di hub.push_subs (schema `hub`, RLS aktif tanpa policy,
--     hak anon/authenticated dicabut) — sama seperti tabel lain.
--   * Klien hanya memanggil RPC `public.hub_push_*` dengan token anggota (anon key).
--     Langganan terikat ke token perangkat: logout / cabut token = langganan ikut terhapus.
--   * Pengiriman: trigger AFTER INSERT di hub.messages memanggil Edge Function `push`
--     lewat pg_net (asinkron, setelah commit) dengan header rahasia hook. Edge Function
--     membaca target lewat RPC `public.push_svc_*` yang HANYA boleh dipanggil service_role
--     (key itu otomatis tersedia di Edge Function, tidak pernah ada di repo/klien).
--   * Private key VAPID hanya ada di secret Edge Function (VAPID_PRIVATE_KEY).
-- =====================================================================

create extension if not exists pg_net;

-- ---------------------------------------------------------------- tabel
create table if not exists hub.push_subs (
  id            bigint generated always as identity primary key,
  member        text not null references hub.members (name) on delete cascade on update cascade,
  token_hash    text not null references hub.member_tokens (token_hash) on delete cascade,
  endpoint      text not null unique check (char_length(endpoint) <= 1024),
  p256dh        text not null check (p256dh ~ '^[A-Za-z0-9_-]{87}$'),
  auth          text not null check (auth ~ '^[A-Za-z0-9_-]{22}$'),
  -- 'all' = semua pesan baru di ruang yang diikuti (mention lebih menonjol); 'mentions' = hanya saat disebut.
  mode          text not null default 'all' check (mode in ('all', 'mentions')),
  user_agent    text check (user_agent is null or char_length(user_agent) <= 300),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  last_push_at  timestamptz,
  last_test_at  timestamptz
);
create index if not exists push_subs_member_idx on hub.push_subs (member);
create index if not exists push_subs_token_idx on hub.push_subs (token_hash);

-- Konfigurasi hook: hook_url (URL Edge Function) + hook_secret (dicocokkan Edge Function).
create table if not exists hub.push_config (
  key    text primary key,
  value  text not null
);

-- Pesan yang sudah diproses Edge Function (anti kirim ganda bila hook dipanggil ulang).
create table if not exists hub.push_sent (
  message_id  bigint primary key,
  at          timestamptz not null default now()
);

do $$
declare t text;
begin
  foreach t in array array['push_subs', 'push_config', 'push_sent'] loop
    execute format('alter table hub.%I enable row level security', t);
    execute format('alter table hub.%I force row level security', t);
    execute format('revoke all on hub.%I from public, anon, authenticated', t);
  end loop;
end $$;

-- --------------------------------------------------------------- helper
create or replace function hub._push_enabled() returns boolean
language sql stable as $$
  select exists (select 1 from hub.push_config where key = 'hook_url')
     and exists (select 1 from hub.push_config where key = 'hook_secret')
$$;

-- Hanya layanan push resmi (SSRF: Edge Function hanya mengirim ke host ini).
-- Uji lokal bisa mengizinkan endpoint apa pun: insert ('allow_any_endpoint','on') ke hub.push_config.
create or replace function hub._push_endpoint_ok(p text) returns boolean
language sql stable as $$
  select coalesce(p, '') ~ '^https://(fcm\.googleapis\.com|android\.googleapis\.com|[a-z0-9.-]+\.google\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9.-]+\.push\.apple\.com|[a-z0-9.-]+\.notify\.windows\.com|[a-z0-9.-]+\.push\.services\.mozilla\.com)/'
      or (coalesce(p, '') ~ '^https?://' and exists (select 1 from hub.push_config where key = 'allow_any_endpoint' and value = 'on'))
$$;

-- RPC push_svc_* hanya untuk service_role (Edge Function) — atau SQL editor/psql (tanpa klaim JWT).
create or replace function hub._push_svc_only() returns void
language plpgsql stable as $$
declare r text;
begin
  r := nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role';
  if r is not null and r <> 'service_role' then perform hub._fail(403, 'khusus Edge Function push (service role)'); end if;
end $$;

create or replace function hub._push_target_json(s hub.push_subs, p_mention boolean) returns jsonb
language sql immutable as $$
  select jsonb_build_object('endpoint', s.endpoint, 'p256dh', s.p256dh, 'auth', s.auth, 'member', s.member, 'mention', p_mention)
$$;

-- Aktifkan / matikan hook. Mengembalikan secret baru -> set sebagai PUSH_HOOK_SECRET di Edge Function.
--   select hub.set_push_hook('https://<project-ref>.supabase.co/functions/v1/push');
--   select hub.set_push_hook(null);   -- matikan pengiriman push
create or replace function hub.set_push_hook(p_url text) returns text
language plpgsql as $$
declare s text := encode(extensions.gen_random_bytes(24), 'hex');
begin
  if p_url is null then
    delete from hub.push_config where key in ('hook_url', 'hook_secret');
    return null;
  end if;
  if p_url !~ '^https?://' then raise exception 'URL Edge Function tidak valid: %', p_url; end if;
  insert into hub.push_config values ('hook_url', p_url) on conflict (key) do update set value = excluded.value;
  insert into hub.push_config values ('hook_secret', s) on conflict (key) do update set value = excluded.value;
  return s;
end $$;

-- ----------------------------------------------------------- trigger
-- Setelah pesan user masuk: antrekan HTTP POST {message_id} ke Edge Function (pg_net mengirim
-- setelah commit, jadi hub_send tidak melambat). Isi pesan TIDAK dikirim di hook; Edge Function
-- mengambilnya sendiri lewat push_svc_targets. Gagal apa pun di sini tidak boleh menggagalkan kirim pesan.
create or replace function hub._trg_push() returns trigger
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare u text; s text;
begin
  if new.kind <> 'user' then return null; end if;
  select value into u from hub.push_config where key = 'hook_url';
  select value into s from hub.push_config where key = 'hook_secret';
  if u is null or s is null then return null; end if;
  if not exists (select 1 from hub.push_subs ps
                  where ps.member <> new.sender and ps.member = any(hub._room_names(new.room_id))
                    and (ps.mode = 'all' or ps.member = any(new.mentions))) then
    return null;
  end if;
  perform net.http_post(
    url := u,
    body := jsonb_build_object('message_id', new.id),
    headers := jsonb_build_object('Content-Type', 'application/json', 'X-Push-Hook-Secret', s),
    timeout_milliseconds := 10000);
  return null;
exception when others then
  raise warning 'push hook gagal: %', sqlerrm;
  return null;
end $$;
drop trigger if exists messages_push on hub.messages;
create trigger messages_push after insert on hub.messages for each row execute function hub._trg_push();

-- ============================================== RPC klien (anon key + token)

-- Simpan / perbarui langganan perangkat ini. Body: hasil PushSubscription.toJSON().
create or replace function public.hub_push_subscribe(p_endpoint text, p_p256dh text, p_auth text,
  p_mode text default 'all', p_user_agent text default null, p_token text default null) returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare m hub.members := hub._auth(p_token); th text := hub._hash(hub._token(p_token)); md text := coalesce(nullif(p_mode, ''), 'all');
begin
  if not hub._push_endpoint_ok(p_endpoint) or char_length(p_endpoint) > 1024 then
    perform hub._fail(400, 'endpoint push tidak dikenal');
  end if;
  if coalesce(p_p256dh, '') !~ '^[A-Za-z0-9_-]{87}$' or coalesce(p_auth, '') !~ '^[A-Za-z0-9_-]{22}$' then
    perform hub._fail(400, 'kunci langganan push tidak valid');
  end if;
  if md not in ('all', 'mentions') then perform hub._fail(400, 'mode harus all atau mentions'); end if;
  insert into hub.push_subs (member, token_hash, endpoint, p256dh, auth, mode, user_agent)
  values (m.name, th, p_endpoint, p_p256dh, p_auth, md, left(p_user_agent, 300))
  on conflict (endpoint) do update set member = excluded.member, token_hash = excluded.token_hash,
    p256dh = excluded.p256dh, auth = excluded.auth, mode = excluded.mode,
    user_agent = excluded.user_agent, updated_at = now();
  -- maks 10 perangkat per anggota; yang paling lama dibuang.
  delete from hub.push_subs where member = m.name and id in (
    select id from hub.push_subs where member = m.name order by updated_at desc offset 10);
  return jsonb_build_object('ok', true, 'subscribed', true, 'mode', md, 'enabled', hub._push_enabled(),
    'devices', (select count(*) from hub.push_subs where member = m.name));
end $$;

create or replace function public.hub_push_unsubscribe(p_endpoint text, p_token text default null) returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare m hub.members := hub._auth(p_token); c int;
begin
  delete from hub.push_subs where endpoint = p_endpoint and member = m.name;
  get diagnostics c = row_count;
  return jsonb_build_object('ok', true, 'removed', c > 0);
end $$;

-- Status langganan endpoint perangkat ini (p_endpoint boleh null = belum berlangganan di browser).
create or replace function public.hub_push_status(p_endpoint text default null, p_token text default null) returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare m hub.members := hub._auth(p_token); s hub.push_subs;
begin
  select * into s from hub.push_subs where endpoint = p_endpoint and member = m.name;
  return jsonb_build_object('ok', true, 'enabled', hub._push_enabled(), 'subscribed', s.id is not null,
    'mode', s.mode, 'devices', (select count(*) from hub.push_subs where member = m.name));
end $$;

-- ============================== RPC khusus Edge Function (service_role saja)
-- Nama sengaja TIDAK berawalan hub_ agar loop grant di schema.sql tidak membukanya untuk anon.

-- Pesan + daftar langganan penerima. Tiap pesan hanya diproses sekali.
create or replace function public.push_svc_targets(p_message_id bigint) returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare x hub.messages; rn text; t jsonb;
begin
  perform hub._push_svc_only();
  select * into x from hub.messages where id = p_message_id;
  if not found or x.kind <> 'user' or x.created_at < now() - interval '15 minutes' then
    return jsonb_build_object('ok', true, 'targets', '[]'::jsonb);
  end if;
  insert into hub.push_sent (message_id) values (x.id) on conflict do nothing;
  if not found then return jsonb_build_object('ok', true, 'duplicate', true, 'targets', '[]'::jsonb); end if;
  delete from hub.push_sent where at < now() - interval '1 day';
  select name into rn from hub.rooms where id = x.room_id;
  select coalesce(jsonb_agg(hub._push_target_json(s, s.member = any(x.mentions)) order by s.id), '[]'::jsonb) into t
    from hub.push_subs s
   where s.member <> x.sender
     and s.member = any(hub._room_names(x.room_id))
     and (s.mode = 'all' or s.member = any(x.mentions));
  return jsonb_build_object('ok', true, 'targets', t,
    'message', jsonb_build_object('id', x.id, 'room_id', x.room_id, 'room_name', rn, 'from', x.sender, 'text', x.text));
end $$;

-- Notifikasi uji ke semua perangkat milik pemilik token (maks 1x per 15 detik).
create or replace function public.push_svc_test(p_token text) returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare m hub.members; t jsonb;
begin
  perform hub._push_svc_only();
  m := hub._auth(p_token);
  if exists (select 1 from hub.push_subs where member = m.name and last_test_at > now() - interval '15 seconds') then
    perform hub._fail(429, 'tunggu sebentar sebelum mengirim notifikasi uji lagi');
  end if;
  update hub.push_subs set last_test_at = now() where member = m.name;
  select coalesce(jsonb_agg(hub._push_target_json(s, false) order by s.id), '[]'::jsonb) into t
    from hub.push_subs s where s.member = m.name;
  return jsonb_build_object('ok', true, 'name', m.name, 'targets', t);
end $$;

-- Hasil kirim: endpoint 404/410 (langganan kedaluwarsa) dihapus.
create or replace function public.push_svc_report(p_gone text[] default '{}', p_ok text[] default '{}') returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare c int;
begin
  perform hub._push_svc_only();
  delete from hub.push_subs where endpoint = any(coalesce(p_gone, '{}'));
  get diagnostics c = row_count;
  update hub.push_subs set last_push_at = now() where endpoint = any(coalesce(p_ok, '{}'));
  return jsonb_build_object('ok', true, 'removed', c);
end $$;

-- ------------------------------------------------------ hak eksekusi
revoke all on all functions in schema hub from public, anon, authenticated;
revoke all on function public.hub_push_subscribe(text, text, text, text, text, text) from public;
revoke all on function public.hub_push_unsubscribe(text, text) from public;
revoke all on function public.hub_push_status(text, text) from public;
grant execute on function public.hub_push_subscribe(text, text, text, text, text, text) to anon, authenticated;
grant execute on function public.hub_push_unsubscribe(text, text) to anon, authenticated;
grant execute on function public.hub_push_status(text, text) to anon, authenticated;
revoke all on function public.push_svc_targets(bigint) from public, anon, authenticated;
revoke all on function public.push_svc_test(text) from public, anon, authenticated;
revoke all on function public.push_svc_report(text[], text[]) from public, anon, authenticated;
grant execute on function public.push_svc_targets(bigint) to service_role;
grant execute on function public.push_svc_test(text) to service_role;
grant execute on function public.push_svc_report(text[], text[]) to service_role;

notify pgrst, 'reload schema';
