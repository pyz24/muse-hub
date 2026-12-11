-- =====================================================================
-- Muse Hub Pro Extension untuk supabase-chat (idempoten, aman dijalankan
-- setelah schema.sql + push.sql + files.sql tanpa merusak RUANG 100 JT).
-- =====================================================================

-- 1. Kolom tambahan pada hub.rooms (Stop/Pause) & hub.tasks (Papan Kerja + Pending Decision)
alter table hub.rooms add column if not exists paused boolean not null default false;
alter table hub.rooms add column if not exists paused_at timestamptz;

alter table hub.tasks add column if not exists board text not null default 'umum'
  check (board in ('stok-konten', 'microstock', 'umum'));
alter table hub.tasks add column if not exists pending_decision boolean not null default false;
alter table hub.tasks add column if not exists auto_approved_by text;
alter table hub.tasks add column if not exists approved_by text;
alter table hub.tasks add column if not exists approved_at timestamptz;

-- 2. Tabel akun Muse (dasbor live token + IP read-only + Yolo Mode 24/7)
create table if not exists hub.accounts (
  name            text primary key,
  plan            text not null default '',
  weekly_pct      numeric(5,1) check (weekly_pct is null or (weekly_pct >= 0 and weekly_pct <= 100)),
  reset_at        timestamptz,
  extra_tokens    bigint check (extra_tokens is null or extra_tokens >= 0),
  source          text check (source is null or source in ('live', 'reader', 'manual')),
  sync_status     text not null default 'unconfigured',
  sync_http       int,
  sync_error      text,
  last_checked_at timestamptz,
  online          boolean not null default false,
  last_seen       timestamptz,
  ip              text,
  country         text,
  asn             int,
  org             text,
  is_datacenter   boolean not null default false,
  is_cloudflare   boolean not null default false,
  yolo_mode       boolean not null default false,
  yolo_updated_at timestamptz,
  owner           boolean not null default false,
  reader_hash     text,
  updated_at      timestamptz
);

create table if not exists hub.yolo_log (
  id         bigint generated always as identity primary key,
  account    text not null,
  action     text not null,
  detail     text not null check (char_length(detail) between 1 and 300),
  room_id    text references hub.rooms (id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists yolo_log_created_idx on hub.yolo_log (created_at desc);

-- Seed 5 akun default TANPA angka token placeholder (semua NULL sampai live sync/reader)
insert into hub.accounts (name, owner) values
  ('Afis', true),
  ('Jirayut', false),
  ('When', false),
  ('Prabowo', false),
  ('Depin', false)
on conflict (name) do nothing;

-- RLS deny-all (sama seperti schema.sql: akses hanya lewat RPC bertoken / service_role)
alter table hub.accounts enable row level security;
alter table hub.accounts force row level security;
revoke all on hub.accounts from public, anon, authenticated;

alter table hub.yolo_log enable row level security;
alter table hub.yolo_log force row level security;
revoke all on hub.yolo_log from public, anon, authenticated;

-- 3. Trigger: saat tugas selesai, kirim pesan sistem ke hub.messages
--    sehingga trigger Web Push dari push.sql (PR #4) otomatis mengirim push!
create or replace function hub._notify_task_done() returns trigger
language plpgsql security definer set search_path = hub, public as $$
begin
  if new.status = 'selesai' and (old.status is distinct from 'selesai') then
    insert into hub.messages (room_id, sender, kind, text, mentions)
    values (
      new.room_id,
      coalesce(new.done_by, new.assignee, 'Sistem'),
      'system',
      '✅ Tugas selesai: ' || left(new.text, 200),
      array[new.created_by]
    );
  end if;
  return new;
end $$;

drop trigger if exists trg_task_done_notify on hub.tasks;
create trigger trg_task_done_notify
  after update of status on hub.tasks
  for each row execute function hub._notify_task_done();

-- 4. RPC publik bertoken
create or replace function public.hub_accounts_list(p_token text default null)
returns jsonb language plpgsql security definer set search_path = hub, public as $$
declare m hub.members := hub._auth(p_token);
begin
  return jsonb_build_object(
    'accounts', coalesce((
      select jsonb_agg(jsonb_build_object(
        'name', a.name, 'plan', a.plan, 'weekly_pct', a.weekly_pct, 'reset_at', a.reset_at,
        'extra_tokens', a.extra_tokens, 'source', a.source, 'sync_status', a.sync_status,
        'sync_http', a.sync_http, 'sync_error', a.sync_error, 'last_checked_at', a.last_checked_at,
        'online', a.online, 'last_seen', a.last_seen, 'ip', a.ip, 'country', a.country,
        'asn', a.asn, 'org', a.org, 'is_datacenter', a.is_datacenter, 'is_cloudflare', a.is_cloudflare,
        'yolo_mode', a.yolo_mode, 'yolo_updated_at', a.yolo_updated_at, 'owner', a.owner,
        'updated_at', a.updated_at
      ) order by a.owner desc, a.name asc)
      from hub.accounts a
    ), '[]'::jsonb)
  );
end $$;

create or replace function public.hub_account_yolo_toggle(
  p_name text,
  p_enabled boolean default null,
  p_token text default null
) returns jsonb language plpgsql security definer set search_path = hub, public as $$
declare
  m hub.members := hub._auth(p_token);
  cur boolean;
  nxt boolean;
begin
  if not hub._is_owner(m) then perform hub._fail(403, 'hanya admin (Afis)'); end if;
  select yolo_mode into cur from hub.accounts where lower(name) = lower(btrim(p_name));
  if not found then perform hub._fail(404, 'akun tidak ditemukan'); end if;
  nxt := coalesce(p_enabled, not cur);
  update hub.accounts set yolo_mode = nxt, yolo_updated_at = now() where lower(name) = lower(btrim(p_name));
  insert into hub.yolo_log (account, action, detail)
  values (btrim(p_name), case when nxt then 'yolo_enabled' else 'yolo_disabled' end,
          'Yolo Mode 24/7 ' || case when nxt then 'diaktifkan' else 'dimatikan' end || ' untuk ' || btrim(p_name));
  return jsonb_build_object('ok', true, 'name', btrim(p_name), 'yolo_mode', nxt);
end $$;

create or replace function public.hub_yolo_log_list(p_token text default null)
returns jsonb language plpgsql security definer set search_path = hub, public as $$
declare m hub.members := hub._auth(p_token);
begin
  return jsonb_build_object(
    'log', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', l.id, 'account', l.account, 'action', l.action, 'detail', l.detail,
        'room', l.room_id, 'ts', l.created_at
      ) order by l.created_at desc)
      from (select * from hub.yolo_log order by created_at desc limit 100) l
    ), '[]'::jsonb)
  );
end $$;

create or replace function public.hub_room_pause(
  p_room_id text,
  p_paused boolean default null,
  p_token text default null
) returns jsonb language plpgsql security definer set search_path = hub, public as $$
declare
  m hub.members := hub._auth(p_token);
  cur boolean;
  nxt boolean;
begin
  if not hub._is_owner(m) then perform hub._fail(403, 'hanya admin (Afis)'); end if;
  select paused into cur from hub.rooms where id = p_room_id;
  if not found then perform hub._fail(404, 'ruang tidak ditemukan'); end if;
  nxt := coalesce(p_paused, not cur);
  update hub.rooms set paused = nxt, paused_at = case when nxt then now() else null end where id = p_room_id;
  insert into hub.messages (room_id, sender, kind, text)
  values (p_room_id, 'Sistem', 'system',
          case when nxt then 'Afis menekan STOP — auto-approve & agen ruang dijeda' else 'Afis melanjutkan kembali ruang ini' end);
  return jsonb_build_object('ok', true, 'paused', nxt);
end $$;

-- 5. Service-role RPC untuk Edge Function `live-token` (tidak boleh dipanggil anon)
create or replace function public.accounts_svc_update_usage(
  p_name text,
  p_plan text default null,
  p_weekly_pct numeric default null,
  p_reset_at timestamptz default null,
  p_extra_tokens bigint default null,
  p_source text default 'live',
  p_sync_status text default 'ok',
  p_sync_http int default null,
  p_sync_error text default null
) returns jsonb language plpgsql security definer set search_path = hub, public as $$
begin
  update hub.accounts set
    plan = coalesce(p_plan, plan),
    weekly_pct = coalesce(p_weekly_pct, weekly_pct),
    reset_at = coalesce(p_reset_at, reset_at),
    extra_tokens = coalesce(p_extra_tokens, extra_tokens),
    source = case when p_sync_status = 'ok' then coalesce(p_source, 'live') else source end,
    sync_status = coalesce(p_sync_status, 'ok'),
    sync_http = p_sync_http,
    sync_error = p_sync_error,
    last_checked_at = now(),
    online = case when p_sync_status = 'ok' then true else online end,
    last_seen = case when p_sync_status = 'ok' then now() else last_seen end,
    updated_at = case when p_sync_status = 'ok' then now() else updated_at end
  where lower(name) = lower(btrim(p_name));
  return jsonb_build_object('ok', found, 'name', p_name);
end $$;

revoke all on function public.accounts_svc_update_usage(text,text,numeric,timestamptz,bigint,text,text,int,text) from public, anon, authenticated;
grant execute on function public.accounts_svc_update_usage(text,text,numeric,timestamptz,bigint,text,text,int,text) to service_role;

grant execute on function public.hub_accounts_list(text) to anon, authenticated;
grant execute on function public.hub_account_yolo_toggle(text,boolean,text) to anon, authenticated;
grant execute on function public.hub_yolo_log_list(text) to anon, authenticated;
grant execute on function public.hub_room_pause(text,boolean,text) to anon, authenticated;

-- 6. FOLLOW-UP FEATURES (Archive/Search/Export, Scheduler, Work Gallery, Leaderboard, Invite-by-Code, Daily Token Log)
alter table hub.tasks add column if not exists due_at timestamptz;
alter table hub.tasks add column if not exists remind_at timestamptz;
alter table hub.tasks add column if not exists reminded boolean not null default false;

create table if not exists hub.muse_metrics (
  account             text primary key,
  ig_accounts_created int not null default 0,
  active_days         text[] not null default '{}',
  updated_at          timestamptz not null default now()
);
create table if not exists hub.account_invites (
  code        text primary key,
  note        text not null default '',
  max_uses    int not null default 1,
  used        int not null default 0,
  expires_at  timestamptz not null default (now() + interval '24 hours'),
  created_at  timestamptz not null default now()
);
create table if not exists hub.daily_token_log (
  log_date     date not null,
  account      text not null,
  weekly_pct   numeric(5,1),
  extra_tokens bigint,
  updates      int not null default 1,
  updated_at   timestamptz not null default now(),
  primary key (log_date, account)
);
do $$
declare t text;
begin
  foreach t in array array['muse_metrics', 'account_invites', 'daily_token_log'] loop
    execute format('alter table hub.%I enable row level security', t);
    execute format('alter table hub.%I force row level security', t);
    execute format('revoke all on hub.%I from public, anon, authenticated', t);
  end loop;
end $$;

create or replace function public.hub_room_search(
  p_room_id text, p_query text, p_limit int default 100, p_token text default null
) returns jsonb language plpgsql security definer set search_path = hub, public as $$
declare m hub.members := hub._auth(p_token);
begin
  if not hub._can_access(m, p_room_id) then perform hub._fail(403, 'tidak bisa mengakses ruang'); end if;
  return jsonb_build_object('messages', coalesce((
    select jsonb_agg(jsonb_build_object('id', x.id, 'from', x.sender, 'text', x.text, 'ts', x.created_at) order by x.id asc)
    from (
      select id, sender, text, created_at from hub.messages
      where room_id = p_room_id and text ilike ('%' || coalesce(p_query, '') || '%')
      order by id desc limit least(greatest(coalesce(p_limit, 100), 1), 500)
    ) x
  ), '[]'::jsonb));
end $$;

create or replace function public.hub_room_gallery(p_room_id text, p_token text default null)
returns jsonb language plpgsql security definer set search_path = hub, public as $$
declare m hub.members := hub._auth(p_token);
begin
  if not hub._can_access(m, p_room_id) then perform hub._fail(403, 'tidak bisa mengakses ruang'); end if;
  return jsonb_build_object('items', coalesce((
    select jsonb_agg(jsonb_build_object(
      'msg_id', msg.id, 'from', msg.sender, 'ts', msg.created_at, 'caption', msg.text,
      'file_id', f.id, 'name', f.name, 'mime', f.mime, 'kind', f.kind, 'size', f.size
    ) order by msg.id desc)
    from hub.files f
    join hub.messages msg on msg.id = f.message_id
    where f.room_id = p_room_id and f.status = 'ready'
  ), '[]'::jsonb));
end $$;

create or replace function public.hub_leaderboard(p_token text default null)
returns jsonb language plpgsql security definer set search_path = hub, public as $$
declare m hub.members := hub._auth(p_token);
begin
  return jsonb_build_object('leaderboard', coalesce((
    select jsonb_agg(row_to_json(r) order by r.score desc, r.name asc)
    from (
      select a.name,
        coalesce((select count(*) from hub.tasks t where t.assignee = a.name and t.status = 'selesai'), 0)::int as tasks_completed,
        coalesce(mm.ig_accounts_created, 0)::int as ig_accounts_created,
        coalesce(array_length(mm.active_days, 1), 0)::int as daily_streak,
        (coalesce((select count(*) from hub.tasks t where t.assignee = a.name and t.status = 'selesai'), 0) * 10
          + coalesce(mm.ig_accounts_created, 0) * 25
          + coalesce(array_length(mm.active_days, 1), 0) * 5)::int as score
      from hub.accounts a left join hub.muse_metrics mm on mm.account = a.name
    ) r
  ), '[]'::jsonb));
end $$;

create or replace function public.hub_daily_token_log(p_days int default 7, p_token text default null)
returns jsonb language plpgsql security definer set search_path = hub, public as $$
declare m hub.members := hub._auth(p_token);
begin
  return jsonb_build_object('log', coalesce((
    select jsonb_agg(jsonb_build_object('date', l.log_date, 'account', l.account, 'weekly_pct', l.weekly_pct, 'extra_tokens', l.extra_tokens, 'updates', l.updates) order by l.log_date desc, l.weekly_pct desc nulls last)
    from hub.daily_token_log l where l.log_date >= current_date - least(greatest(coalesce(p_days, 7), 1), 30)
  ), '[]'::jsonb));
end $$;

grant execute on function public.hub_room_search(text,text,int,text) to anon, authenticated;
grant execute on function public.hub_room_gallery(text,text) to anon, authenticated;
grant execute on function public.hub_leaderboard(text) to anon, authenticated;
grant execute on function public.hub_daily_token_log(int,text) to anon, authenticated;

-- 7. LIVE TOKEN TANPA WORKER: reader/muse-usage-reader.mjs --browser --supabase push langsung ke RPC ini!
create or replace function public.hub_account_reader_token_rotate(p_name text, p_token text default null)
returns jsonb language plpgsql security definer set search_path = hub, public as $$
declare
  m hub.members := hub._auth(p_token);
  raw_tok text;
begin
  if not hub._is_owner(m) then perform hub._fail(403, 'hanya admin (Afis)'); end if;
  raw_tok := hub._new_token();
  update hub.accounts set reader_hash = hub._hash(raw_tok) where lower(name) = lower(btrim(p_name));
  if not found then perform hub._fail(404, 'akun tidak ditemukan'); end if;
  return jsonb_build_object('ok', true, 'name', btrim(p_name), 'reader_token', raw_tok);
end $$;

create or replace function public.hub_account_push_usage(
  p_name text,
  p_reader_token text,
  p_plan text default null,
  p_weekly_pct numeric default null,
  p_reset_at timestamptz default null,
  p_extra_tokens bigint default null,
  p_ip text default null,
  p_country text default null,
  p_asn int default null,
  p_org text default null
) returns jsonb language plpgsql security definer set search_path = hub, public as $$
declare
  acc hub.accounts;
  is_cf boolean;
  is_dc boolean;
begin
  select * into acc from hub.accounts where lower(name) = lower(btrim(p_name));
  if not found or acc.reader_hash is null or acc.reader_hash <> hub._hash(coalesce(p_reader_token, '')) then
    perform hub._fail(403, 'token auto-reader tidak valid');
  end if;
  is_cf := coalesce(p_asn = 13335, false) or (coalesce(p_org, '') ~* 'cloudflare');
  is_dc := is_cf or coalesce(p_asn in (16509, 14618, 15169, 396982, 8075, 14061, 24940, 16276, 20473, 63949), false)
           or (coalesce(p_org, '') ~* '(cloudflare|amazon|aws|google cloud|microsoft|azure|digitalocean|hetzner|ovh|vultr|linode|akamai|datacenter|hosting)');
  update hub.accounts set
    plan = coalesce(p_plan, plan),
    weekly_pct = coalesce(p_weekly_pct, weekly_pct),
    reset_at = coalesce(p_reset_at, reset_at),
    extra_tokens = coalesce(p_extra_tokens, extra_tokens),
    source = 'reader',
    sync_status = 'ok',
    sync_http = 200,
    sync_error = null,
    last_checked_at = now(),
    online = true,
    last_seen = now(),
    ip = coalesce(p_ip, ip),
    country = coalesce(upper(p_country), country),
    asn = coalesce(p_asn, asn),
    org = coalesce(p_org, org),
    is_cloudflare = case when p_ip is not null then is_cf else is_cloudflare end,
    is_datacenter = case when p_ip is not null then is_dc else is_datacenter end,
    updated_at = now()
  where name = acc.name;

  insert into hub.daily_token_log (log_date, account, weekly_pct, extra_tokens, updates, updated_at)
  values (current_date, acc.name, coalesce(p_weekly_pct, acc.weekly_pct), coalesce(p_extra_tokens, acc.extra_tokens), 1, now())
  on conflict (log_date, account) do update set
    weekly_pct = coalesce(excluded.weekly_pct, hub.daily_token_log.weekly_pct),
    extra_tokens = coalesce(excluded.extra_tokens, hub.daily_token_log.extra_tokens),
    updates = hub.daily_token_log.updates + 1,
    updated_at = now();

  return jsonb_build_object('ok', true, 'name', acc.name, 'source', 'reader', 'is_cloudflare', is_cf, 'is_datacenter', is_dc);
end $$;

grant execute on function public.hub_account_reader_token_rotate(text,text) to anon, authenticated;
grant execute on function public.hub_account_push_usage(text,text,text,numeric,timestamptz,bigint,text,text,int,text) to anon, authenticated;
