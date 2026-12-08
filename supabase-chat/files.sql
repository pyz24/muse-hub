-- =====================================================================
-- Muse Chat — migrasi lampiran file (Supabase Storage)
-- =====================================================================
-- Jalankan SETELAH schema.sql (dan push.sql bila dipakai): SQL Editor -> tempel SELURUH berkas -> Run.
-- Idempoten. Jika schema.sql dijalankan ulang, jalankan ulang berkas ini juga (hub._msg_json ditimpa).
-- Langkah lengkap (Edge Function `files`) ada di README.md bagian "Lampiran file".
--
-- Model keamanan:
--   * Bucket `chat-files` PRIVAT, batas 10 MB dan daftar MIME diizinkan dipaksa oleh Storage sendiri.
--   * Policy RESTRICTIVE: anon/authenticated tidak bisa baca/tulis/hapus objek bucket ini sama sekali
--     (juga kalau nanti ada policy permissive lain). Hanya service_role (Edge Function `files`).
--   * Edge Function memeriksa token anggota + keanggotaan ruang lewat RPC `files_svc_*` (service_role saja),
--     lalu memberi signed URL berumur pendek: upload ke path yang ditentukan server, unduh hanya file ruang
--     yang boleh diakses. Sebelum pesan dibuat, isi file dicek ulang di server (ukuran nyata, tipe, magic bytes).
-- =====================================================================

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('chat-files', 'chat-files', false, 10485760,
        array['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'video/mp4', 'video/webm', 'video/quicktime',
              'application/pdf', 'application/zip'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "chat_files_no_client_access" on storage.objects;
create policy "chat_files_no_client_access" on storage.objects as restrictive for all to anon, authenticated
  using (bucket_id <> 'chat-files') with check (bucket_id <> 'chat-files');

-- ---------------------------------------------------------------- tabel
create table if not exists hub.files (
  id          uuid primary key default gen_random_uuid(),
  room_id     text not null references hub.rooms (id) on delete cascade,
  uploader    text not null references hub.members (name) on delete cascade on update cascade,
  name        text not null check (char_length(name) between 1 and 120),
  ext         text not null,
  mime        text not null,
  kind        text not null check (kind in ('image', 'video', 'file')),
  size        int not null check (size between 1 and 10485760),
  path        text not null unique,
  status      text not null default 'pending' check (status in ('pending', 'ready')),
  message_id  bigint unique references hub.messages (id) on delete cascade,
  created_at  timestamptz not null default now()
);
create index if not exists files_uploader_time_idx on hub.files (uploader, created_at);
alter table hub.files enable row level security;
alter table hub.files force row level security;
revoke all on hub.files from public, anon, authenticated;

-- --------------------------------------------------------------- helper
-- Satu-satunya daftar tipe yang diizinkan (ekstensi -> MIME kanonik + jenis tampilan). Lainnya ditolak.
create or replace function hub._file_type(p_ext text, out mime text, out kind text)
language sql immutable as $$
  select t.mime, t.kind from (values
    ('jpg', 'image/jpeg', 'image'), ('jpeg', 'image/jpeg', 'image'), ('png', 'image/png', 'image'),
    ('gif', 'image/gif', 'image'), ('webp', 'image/webp', 'image'),
    ('mp4', 'video/mp4', 'video'), ('webm', 'video/webm', 'video'), ('mov', 'video/quicktime', 'video'),
    ('pdf', 'application/pdf', 'file'), ('zip', 'application/zip', 'file')
  ) t(ext, mime, kind) where t.ext = lower(p_ext)
$$;

create or replace function hub._file_json(f hub.files) returns jsonb
language sql immutable as $$
  select jsonb_build_object('id', f.id, 'name', f.name, 'mime', f.mime, 'kind', f.kind, 'size', f.size)
$$;

-- Pesan + lampiran (bila ada). Menimpa versi schema.sql.
create or replace function hub._msg_json(x hub.messages) returns jsonb
language sql stable as $$
  select jsonb_build_object('id', x.id, 'room_id', x.room_id, 'from', x.sender, 'kind', x.kind, 'text', x.text,
    'mentions', to_jsonb(x.mentions), 'client_id', x.client_id, 'ts', x.created_at)
    || coalesce((select jsonb_build_object('file', hub._file_json(f)) from hub.files f where f.message_id = x.id), '{}'::jsonb)
$$;

create or replace function hub._files_svc_only() returns void
language plpgsql stable as $$
declare r text;
begin
  r := nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role';
  if r is not null and r <> 'service_role' then perform hub._fail(403, 'khusus Edge Function files (service role)'); end if;
end $$;

-- ============================== RPC khusus Edge Function `files` (service_role saja)
-- Nama sengaja TIDAK berawalan hub_ agar loop grant di schema.sql tidak membukanya untuk anon.

-- 1) Minta izin upload: cek token + anggota ruang + tipe + ukuran; server menentukan path objek.
create or replace function public.files_svc_begin(p_token text, p_room_id text, p_name text, p_mime text, p_size bigint) returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare m hub.members; r hub.rooms; nm text; e text; ft record; f hub.files;
begin
  perform hub._files_svc_only();
  m := hub._auth(p_token);
  r := hub._room_for(m, p_room_id);
  nm := btrim(regexp_replace(coalesce(p_name, ''), '[\/\\[:cntrl:]]+', '_', 'g'));
  e := lower(substring(nm from '\.([A-Za-z0-9]{1,5})$'));
  -- Ekstensi diambil dari nama lengkap; hanya nama dasarnya yang dipendekkan (maks 120 karakter total).
  if e is not null and char_length(nm) > 120 then
    nm := btrim(left(left(nm, char_length(nm) - char_length(e) - 1), 119 - char_length(e))) || '.' || e;
  end if;
  select * into ft from hub._file_type(e);
  if nm = '' or ft.mime is null then
    perform hub._fail(415, 'jenis file tidak diizinkan — hanya gambar (jpg/png/gif/webp), video (mp4/webm/mov), pdf, zip');
  end if;
  if coalesce(p_mime, '') not in ('', 'application/octet-stream', ft.mime)
     and not (ft.mime = 'application/zip' and p_mime in ('application/x-zip-compressed', 'application/x-zip')) then
    perform hub._fail(415, 'tipe file (' || left(p_mime, 60) || ') tidak cocok dengan ekstensi .' || e);
  end if;
  if p_size is null or p_size < 1 then perform hub._fail(400, 'file kosong'); end if;
  if p_size > 10485760 then perform hub._fail(413, 'file maksimal 10 MB'); end if;
  if (select count(*) from hub.files where uploader = m.name and created_at > now() - interval '10 minutes') >= 20 then
    perform hub._fail(429, 'terlalu banyak upload (maks 20 per 10 menit) — coba lagi sebentar');
  end if;
  insert into hub.files (room_id, uploader, name, ext, mime, kind, size, path)
  values (r.id, m.name, nm, e, ft.mime, ft.kind, p_size, r.id || '/' || gen_random_uuid()::text || '.' || e)
  returning * into f;
  return jsonb_build_object('ok', true, 'file', hub._file_json(f), 'path', f.path);
end $$;

-- 2) Info file milik pengunggah yang masih pending (untuk verifikasi isi oleh Edge Function).
create or replace function public.files_svc_pending(p_token text, p_file_id uuid) returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare m hub.members; f hub.files;
begin
  perform hub._files_svc_only();
  m := hub._auth(p_token);
  select * into f from hub.files where id = p_file_id and uploader = m.name and status = 'pending';
  if not found then perform hub._fail(404, 'upload tidak ditemukan atau sudah dikirim'); end if;
  perform hub._room_for(m, f.room_id);
  return jsonb_build_object('ok', true, 'file', hub._file_json(f), 'path', f.path, 'ext', f.ext);
end $$;

-- 3) Setelah isi terverifikasi (p_size/p_mime = hasil cek Storage): buat pesan berlampiran.
--    Lewat hub_send -> rate limit, mention, realtime, push ikut berlaku.
create or replace function public.files_svc_send(p_token text, p_file_id uuid, p_size bigint, p_mime text,
  p_caption text default null, p_client_id text default null) returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare m hub.members; f hub.files; j jsonb; x hub.messages;
begin
  perform hub._files_svc_only();
  m := hub._auth(p_token);
  select * into f from hub.files where id = p_file_id and uploader = m.name and status = 'pending' for update;
  if not found then perform hub._fail(404, 'upload tidak ditemukan atau sudah dikirim'); end if;
  if p_size is null or p_size < 1 or p_size > 10485760 then perform hub._fail(413, 'file maksimal 10 MB'); end if;
  if p_mime is distinct from f.mime then perform hub._fail(415, 'tipe file di storage tidak cocok'); end if;
  -- Mention hanya dari caption yang diketik; tanpa caption nama file dipasang setelah insert (tidak diparse mention).
  j := public.hub_send(f.room_id, coalesce(nullif(btrim(coalesce(p_caption, '')), ''), '📎'), null, p_client_id, p_token);
  select * into x from hub.messages where id = (j -> 'message' ->> 'id')::bigint;
  if nullif(btrim(coalesce(p_caption, '')), '') is null and not coalesce((j ->> 'duplicate')::boolean, false) then
    update hub.messages set text = '📎 ' || f.name, mentions = '{}' where id = x.id returning * into x;
  end if;
  if exists (select 1 from hub.files where message_id = x.id) then
    perform hub._fail(409, 'client_id sudah dipakai pesan lain');
  end if;
  update hub.files set status = 'ready', size = p_size, message_id = x.id where id = f.id;
  return jsonb_build_object('ok', true, 'message', hub._msg_json(x));
end $$;

-- Upload ditolak (isi tidak cocok) -> hapus barisnya; Edge Function menghapus objeknya.
create or replace function public.files_svc_discard(p_token text, p_file_id uuid) returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare m hub.members; p text;
begin
  perform hub._files_svc_only();
  m := hub._auth(p_token);
  delete from hub.files where id = p_file_id and uploader = m.name and status = 'pending' returning path into p;
  return jsonb_build_object('ok', true, 'path', p);
end $$;

-- Upload yang tak pernah diselesaikan (signed upload URL Storage berlaku 2 jam): baris > 3 jam dihapus,
-- path-nya dikembalikan agar Edge Function menghapus objeknya (juga milik anggota yang sudah di-kick).
create or replace function public.files_svc_gc() returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare ps jsonb;
begin
  perform hub._files_svc_only();
  with d as (
    delete from hub.files where status = 'pending' and id in (
      select id from hub.files where status = 'pending' and created_at < now() - interval '3 hours' limit 100)
    returning path)
  select coalesce(jsonb_agg(path), '[]'::jsonb) into ps from d;
  return jsonb_build_object('ok', true, 'paths', ps);
end $$;

-- 4) Path file (siap) yang boleh diunduh pemilik token: hanya ruang tempat ia anggota aktif (pemilik: semua).
create or replace function public.files_svc_paths(p_token text, p_ids uuid[]) returns jsonb
language plpgsql security definer set search_path = hub, extensions, pg_temp as $$
declare m hub.members;
begin
  perform hub._files_svc_only();
  m := hub._auth(p_token);
  if cardinality(p_ids) > 100 then perform hub._fail(400, 'maksimal 100 file per permintaan'); end if;
  return jsonb_build_object('ok', true, 'files', coalesce((
    select jsonb_agg(jsonb_build_object('id', f.id, 'path', f.path, 'name', f.name, 'kind', f.kind))
      from hub.files f
     where f.id = any(p_ids) and f.status = 'ready' and hub._can_access(m, f.room_id)), '[]'::jsonb));
end $$;

-- ------------------------------------------------------ hak eksekusi
revoke all on all functions in schema hub from public, anon, authenticated;
do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname like 'files\_svc\_%' loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;

notify pgrst, 'reload schema';
