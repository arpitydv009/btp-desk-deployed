create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- Profiles (one per Supabase Auth user) and roles
-- ---------------------------------------------------------------------------
create table public.profiles (
  user_id      uuid primary key references auth.users(id) on delete cascade,
  display_name text not null,
  role         text not null default 'operator' check (role in ('operator', 'admin')),
  created_at   timestamptz not null default now()
);

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (user_id, display_name)
  values (new.id, split_part(coalesce(new.email, 'user'), '@', 1))
  on conflict do nothing;
  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles where user_id = auth.uid() and role = 'admin'
  );
$$;

-- ---------------------------------------------------------------------------
-- Photographers
-- ---------------------------------------------------------------------------
create table public.photographers (
  photographer_id   uuid primary key default gen_random_uuid(),
  photographer_name text not null,
  camera_code       text,
  is_default        boolean not null default false,
  created_at        timestamptz not null default now()
);
-- At most one default photographer.
create unique index photographers_one_default on public.photographers (is_default) where is_default;

-- ---------------------------------------------------------------------------
-- Students (populated by scripts/import-students.mjs)
-- ---------------------------------------------------------------------------
create table public.students (
  student_id  uuid primary key default gen_random_uuid(),
  roll_number text not null unique,
  last4       text generated always as (right(roll_number, 4)) stored,
  name        text not null,
  branch      text,
  extra       jsonb not null default '{}'::jsonb,   -- any other Excel columns, e.g. email
  created_at  timestamptz not null default now(),
  constraint roll_number_ends_with_4_digits check (roll_number ~ '[0-9]{4}$')
);
-- Not unique on purpose: the real 2023 list has 15 pairs that share their last 4 digits
-- (e.g. 2023UAR8001 and 2023UCI8001). The desk asks the operator to pick when that happens.
create index students_last4_idx on public.students (last4);

-- ---------------------------------------------------------------------------
-- Devices (one per browser profile / desk)
-- ---------------------------------------------------------------------------
create table public.devices (
  device_id     text primary key,                 -- generated in the browser
  user_id       uuid references public.profiles(user_id),
  label         text,
  pending_count int not null default 0,           -- reported by the desk's heartbeat
  failed_count  int not null default 0,
  last_sync_at  timestamptz,
  last_seen_at  timestamptz not null default now(),
  created_at    timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Entries. Never updated except to mark an old entry as superseded by a retake.
-- ---------------------------------------------------------------------------
create table public.entries (
  entry_id          uuid primary key,             -- generated on the device => idempotent uploads
  student_id        uuid not null references public.students(student_id),
  photographer_id   uuid not null references public.photographers(photographer_id),
  user_id           uuid not null references public.profiles(user_id),
  device_id         text not null references public.devices(device_id),
  branch            text,                         -- branch as confirmed at the desk (may differ from import)
  photo_ids         int[] not null check (cardinality(photo_ids) > 0),
  photo_ids_raw     text not null,                -- exactly what the operator typed, e.g. "48-56, 60"
  kind              text not null default 'entry' check (kind in ('entry', 'retake')),
  status            text not null default 'active' check (status in ('active', 'superseded')),
  superseded_by     uuid references public.entries(entry_id),
  created_at_client timestamptz not null,
  created_at        timestamptz not null default now()
);
create index entries_student_idx    on public.entries (student_id);
create index entries_user_idx       on public.entries (user_id);
create index entries_device_idx     on public.entries (device_id);
create index entries_created_at_idx on public.entries (created_at desc);

-- ---------------------------------------------------------------------------
-- Row Level Security
-- Operators can read only their own entries/devices. Admins can read everything.
-- Nobody writes to entries/devices directly: all writes go through the functions below.
-- ---------------------------------------------------------------------------
alter table public.profiles      enable row level security;
alter table public.photographers enable row level security;
alter table public.students      enable row level security;
alter table public.devices       enable row level security;
alter table public.entries       enable row level security;

create policy profiles_select on public.profiles
  for select to authenticated using (user_id = auth.uid() or public.is_admin());

create policy photographers_select on public.photographers
  for select to authenticated using (true);
create policy photographers_admin_write on public.photographers
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

create policy students_select on public.students
  for select to authenticated using (true);

create policy devices_select on public.devices
  for select to authenticated using (user_id = auth.uid() or public.is_admin());

create policy entries_select on public.entries
  for select to authenticated using (user_id = auth.uid() or public.is_admin());

create or replace function public.lookup_student(p_last4 text)
returns table (
  student_id uuid,
  roll_number text,
  last4 text,
  student_name text,
  email text,
  branch text,
  local_only boolean
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select s.student_id,
         s.roll_number,
         s.last4,
         s.name,
         s.extra->>'email',
         s.branch,
         false
  from public.students s
  where s.last4 = p_last4
  order by s.roll_number;
$$;

create or replace function public.get_photographers()
returns table (
  photographer_id uuid,
  photographer_name text
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select p.photographer_id, p.photographer_name
  from public.photographers p
  order by p.photographer_name;
$$;

revoke all on function public.lookup_student(text) from public, anon, authenticated;
grant execute on function public.lookup_student(text) to authenticated;
revoke all on function public.get_photographers() from public, anon, authenticated;
grant execute on function public.get_photographers() to authenticated;

-- ---------------------------------------------------------------------------
-- submit_entry: atomic and idempotent.
--  * Same entry_id sent twice (retries, repeated sync) => stored once.
--  * A per-student advisory lock serialises simultaneous submissions for one student,
--    so two desks can never lose or overwrite each other's entry.
--  * 'entry'  => appended to the student's history (nothing is touched).
--  * 'retake' => stored, and older active entries for that student become 'superseded'.
--    Nothing is deleted; every original photo ID stays in the table.
-- No photo-ID clash checking is done anywhere, by design.
-- ---------------------------------------------------------------------------
create or replace function public.submit_entry(
  p_entry_id          uuid,
  p_student_id        uuid,
  p_photographer_id   uuid,
  p_device_id         text,
  p_device_label      text,
  p_branch            text,
  p_photo_ids         int[],
  p_photo_ids_raw     text,
  p_kind              text,
  p_created_at_client timestamptz
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid     uuid := auth.uid();
begin
  if v_uid is null or not exists (select 1 from public.profiles where user_id = v_uid) then
    raise exception 'not authenticated';
  end if;
  if p_kind not in ('entry', 'retake') then
    raise exception 'invalid kind %', p_kind;
  end if;

    perform pg_advisory_xact_lock(hashtext(p_student_id::text));

  -- Idempotency: already stored => nothing to do.
  if exists (select 1 from public.entries where entry_id = p_entry_id) then
    return p_entry_id;
  end if;

  insert into public.devices (device_id, user_id, label, last_seen_at)
  values (p_device_id, v_uid, p_device_label, now())
  on conflict (device_id) do update
    set user_id      = excluded.user_id,
        label        = coalesce(excluded.label, public.devices.label),
        last_seen_at = now();

  insert into public.entries (
    entry_id, student_id, photographer_id, user_id, device_id, branch,
    photo_ids, photo_ids_raw, kind, status, created_at_client
  ) values (
    p_entry_id, p_student_id, p_photographer_id, v_uid, p_device_id, p_branch,
    p_photo_ids, p_photo_ids_raw, p_kind, 'active', p_created_at_client
  );

  if p_kind = 'retake' then
    update public.entries
       set status = 'superseded', superseded_by = p_entry_id
     where student_id = p_student_id
       and status = 'active'
       and entry_id <> p_entry_id
       and created_at_client <= p_created_at_client;
  end if;

  return p_entry_id;
end;
$$;

-- heartbeat: each desk reports how many entries it is still holding, so the admin
-- page can show pending/failed counts for desks that have not synced yet.
create or replace function public.heartbeat(
  p_device_id text,
  p_label     text,
  p_pending   int,
  p_failed    int,
  p_last_sync timestamptz
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null or not exists (select 1 from public.profiles where user_id = v_uid) then
    raise exception 'not authenticated';
  end if;

  insert into public.devices (device_id, user_id, label, pending_count, failed_count, last_sync_at, last_seen_at)
  values (p_device_id, v_uid, p_label, p_pending, p_failed, p_last_sync, now())
  on conflict (device_id) do update
    set user_id       = excluded.user_id,
        label         = coalesce(excluded.label, public.devices.label),
        pending_count = excluded.pending_count,
        failed_count  = excluded.failed_count,
        last_sync_at  = coalesce(excluded.last_sync_at, public.devices.last_sync_at),
        last_seen_at  = now();
end;
$$;

-- get_student_entries: lets any operator see what is already recorded for a student
-- (from any desk), so they can choose between "Add photos" and "Retake".
create or replace function public.get_student_entries(p_student_id uuid)
returns table (
  entry_id          uuid,
  photo_ids_raw     text,
  kind              text,
  status            text,
  photographer_name text,
  created_at        timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  select e.entry_id, e.photo_ids_raw, e.kind, e.status, p.photographer_name, e.created_at
    from public.entries e
    join public.photographers p using (photographer_id)
   where e.student_id = p_student_id
     and auth.uid() is not null
   order by e.created_at;
$$;

revoke all on function public.heartbeat(text, text, int, int, timestamptz) from public, anon;
revoke all on function public.get_student_entries(uuid) from public, anon;
revoke all on function public.submit_entry(uuid, uuid, uuid, text, text, text, int[], text, text, timestamptz) from public, anon;
grant execute on function public.heartbeat(text, text, int, int, timestamptz) to authenticated;
grant execute on function public.get_student_entries(uuid) to authenticated;
grant execute on function public.submit_entry(uuid, uuid, uuid, text, text, text, int[], text, text, timestamptz) to authenticated;

-- ---------------------------------------------------------------------------
-- Output for the matching team: one row per student, active entries only.
-- Re-entries are appended, retakes replace what they superseded.
-- Query it as an admin (RLS applies), e.g. select * from student_photo_summary;
-- ---------------------------------------------------------------------------
create or replace view public.student_photo_summary
with (security_invoker = true) as
select
  s.roll_number,
  s.name,
  coalesce((array_agg(e.branch order by e.created_at desc) filter (where e.entry_id is not null))[1], s.branch) as branch,
  coalesce((
    select string_agg(id::text, ', ' order by id)
    from (
      select distinct unnest(e2.photo_ids) as id
      from public.entries e2
      where e2.student_id = s.student_id
        and e2.status = 'active'
    ) unique_ids
  ), '') as photo_ids,
  coalesce((
    select string_agg(distinct p2.photographer_name, ', ' order by p2.photographer_name)
    from public.entries e2
    join public.photographers p2 on p2.photographer_id = e2.photographer_id
    where e2.student_id = s.student_id
      and e2.status = 'active'
  ), '') as photographers,
  count(e.entry_id) as active_entries
from public.students s
left join public.entries e on e.student_id = s.student_id and e.status = 'active'
left join public.photographers p on p.photographer_id = e.photographer_id
group by s.student_id;

-- ---------------------------------------------------------------------------
-- After running this file:
--  1. Dashboard -> Authentication -> Providers -> Email: turn OFF "Allow new users to sign up",
--     then create each operator under Authentication -> Users.
--  2. Make yourself admin (replace the email):
--       update public.profiles set role = 'admin'
--        where user_id = (select id from auth.users where email = 'you@example.com');
--  3. Add photographers, e.g.:
-- ---------------------------------------------------------------------------
