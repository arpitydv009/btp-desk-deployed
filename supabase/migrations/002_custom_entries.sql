-- BTP Desk migration 002: "Custom +" entries.
-- Run this after supabase/schema.sql for the authenticated custom-entry workflow.
-- Public desk deployments should use migration 003 instead; custom entries stay
-- local until the student is present in the roster.
--
-- Adds custom-student support to the authenticated workflow. The public desk
-- workflow intentionally keeps custom entries local until the student is rostered.

alter table public.students
  add column if not exists is_custom boolean not null default false;

-- Replace submit_entry with a version that accepts the custom student's details.
drop function if exists public.submit_entry(uuid, uuid, uuid, text, text, text, int[], text, text, timestamptz);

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
  p_created_at_client timestamptz,
  p_custom_name       text default null,
  p_custom_roll       text default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid     uuid := auth.uid();
  v_student uuid := p_student_id;
  v_roll    text;
begin
  if v_uid is null or not exists (select 1 from public.profiles where user_id = v_uid) then
    raise exception 'not authenticated';
  end if;
  if p_kind not in ('entry', 'retake') then
    raise exception 'invalid kind %', p_kind;
  end if;

  if p_custom_roll is not null then
    v_roll := upper(regexp_replace(btrim(p_custom_roll), '\s+', '', 'g'));
    if v_roll !~ '^[A-Z0-9]{5,20}$' or v_roll !~ '[0-9]{4}$' then
      raise exception 'invalid custom roll number';
    end if;
    if btrim(coalesce(p_custom_name, '')) = '' then
      raise exception 'custom entry needs a name';
    end if;
    -- Serialises two desks creating the same custom student at the same moment.
    perform pg_advisory_xact_lock(hashtext('custom:' || v_roll));
  else
    perform pg_advisory_xact_lock(hashtext(p_student_id::text));
  end if;

  -- Idempotency: already stored => nothing to do.
  if exists (select 1 from public.entries where entry_id = p_entry_id) then
    return p_entry_id;
  end if;

  if p_custom_roll is not null then
    -- Create the student if this roll number is new; otherwise use the existing record.
    insert into public.students (student_id, roll_number, name, branch, is_custom)
    values (p_student_id, v_roll, btrim(p_custom_name), nullif(btrim(coalesce(p_branch, '')), ''), true)
    on conflict (roll_number) do nothing;
    select student_id into v_student from public.students where roll_number = v_roll;
    perform pg_advisory_xact_lock(hashtext(v_student::text));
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
    p_entry_id, v_student, p_photographer_id, v_uid, p_device_id, p_branch,
    p_photo_ids, p_photo_ids_raw, p_kind, 'active', p_created_at_client
  );

  if p_kind = 'retake' then
    update public.entries
       set status = 'superseded', superseded_by = p_entry_id
     where student_id = v_student
       and status = 'active'
       and entry_id <> p_entry_id
       and created_at_client <= p_created_at_client;
  end if;

  return p_entry_id;
end;
$$;

revoke all on function public.submit_entry(uuid, uuid, uuid, text, text, text, int[], text, text, timestamptz, text, text) from public, anon;
grant execute on function public.submit_entry(uuid, uuid, uuid, text, text, text, int[], text, text, timestamptz, text, text) to authenticated;

-- Matching-team view: same as before plus an is_custom column at the end.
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
  count(e.entry_id) as active_entries,
  s.is_custom
from public.students s
left join public.entries e on e.student_id = s.student_id and e.status = 'active'
left join public.photographers p on p.photographer_id = e.photographer_id
group by s.student_id;
