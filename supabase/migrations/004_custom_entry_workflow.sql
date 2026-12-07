-- Separate custom-student entries from roster-backed entries while retaining
-- one idempotency ledger and a real target FK for each entry type.

create table if not exists public.custom_entries (
  entry_id uuid primary key,
  student_name text not null,
  roll_number text not null,
  branch text not null,
  photographer_id uuid not null references public.photographers(photographer_id),
  photo_ids integer[] not null,
  created_at timestamptz not null default now()
);

alter table public.custom_entries enable row level security;
revoke all on public.custom_entries from public, anon, authenticated;

do $$
begin
  if to_regclass('public.processed_submissions') is null then
    create table public.processed_submissions (
      submission_id uuid primary key,
      entry_id uuid references public.entries(entry_id),
      custom_entry_id uuid references public.custom_entries(entry_id),
      entry_type text not null default 'normal',
      created_at timestamptz not null default now()
    );
  else
    if not exists (
      select 1
      from information_schema.columns
      where table_schema = 'public'
        and table_name = 'processed_submissions'
        and column_name = 'submission_id'
        and udt_name = 'uuid'
    ) or not exists (
      select 1
      from information_schema.columns
      where table_schema = 'public'
        and table_name = 'processed_submissions'
        and column_name = 'entry_id'
        and udt_name = 'uuid'
    ) then
      raise exception 'processed_submissions must have UUID submission_id and entry_id columns; inspect and migrate its existing shape manually';
    end if;
  end if;
end;
$$;

alter table public.processed_submissions enable row level security;
revoke all on public.processed_submissions from public, anon, authenticated;

alter table public.processed_submissions
  add column if not exists custom_entry_id uuid,
  add column if not exists entry_type text;

update public.processed_submissions
   set entry_type = 'normal'
 where entry_type is null;

alter table public.processed_submissions
  alter column entry_type set default 'normal',
  alter column entry_type set not null;

do $$
declare
  submission_id_type text;
  entry_id_type text;
  fk record;
  entry_id_attnum smallint;
  custom_entry_id_attnum smallint;
  entries_id_attnum smallint;
  custom_entries_id_attnum smallint;
begin
  select udt_name into submission_id_type
    from information_schema.columns
   where table_schema = 'public'
     and table_name = 'processed_submissions'
     and column_name = 'submission_id';
  select udt_name into entry_id_type
    from information_schema.columns
   where table_schema = 'public'
     and table_name = 'processed_submissions'
     and column_name = 'entry_id';

  if submission_id_type <> 'uuid' or entry_id_type <> 'uuid' then
    raise exception 'processed_submissions submission_id and entry_id must both be UUIDs';
  end if;
  if exists (select 1 from public.processed_submissions where submission_id is null) then
    raise exception 'processed_submissions contains null submission IDs; resolve them before applying this migration';
  end if;
  if exists (
    select 1
    from public.processed_submissions
    group by submission_id
    having count(*) > 1
  ) then
    raise exception 'processed_submissions contains duplicate submission IDs; resolve them before applying this migration';
  end if;
  if exists (
    select 1
    from pg_constraint c
    join pg_attribute a
      on a.attrelid = c.conrelid
     and a.attname = 'entry_id'
    where c.conrelid = 'public.processed_submissions'::regclass
      and c.contype = 'p'
      and a.attnum = any(c.conkey)
  ) then
    raise exception 'processed_submissions.entry_id is part of its primary key; inspect its dependent constraints and migrate it to a submission_id key before applying this migration';
  end if;
  if exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'processed_submissions'
      and is_nullable = 'NO'
      and column_default is null
      and is_generated = 'NEVER'
      and column_name not in ('submission_id', 'entry_id', 'custom_entry_id', 'entry_type')
  ) then
    raise exception 'processed_submissions has additional required columns without defaults; inspect and adapt this migration before applying it';
  end if;

  select attnum into entry_id_attnum
    from pg_attribute
   where attrelid = 'public.processed_submissions'::regclass
     and attname = 'entry_id';
  select attnum into custom_entry_id_attnum
    from pg_attribute
   where attrelid = 'public.processed_submissions'::regclass
     and attname = 'custom_entry_id';
  select attnum into entries_id_attnum
    from pg_attribute
   where attrelid = 'public.entries'::regclass
     and attname = 'entry_id';
  select attnum into custom_entries_id_attnum
    from pg_attribute
   where attrelid = 'public.custom_entries'::regclass
     and attname = 'entry_id';

  for fk in
    select c.conname, c.conkey, c.confkey, c.confrelid
      from pg_constraint c
     where c.contype = 'f'
       and c.conrelid = 'public.processed_submissions'::regclass
  loop
    if entry_id_attnum = any(fk.conkey)
       and (fk.confrelid <> 'public.entries'::regclass
         or array_length(fk.conkey, 1) <> 1
         or array_length(fk.confkey, 1) <> 1
         or fk.conkey[1] <> entry_id_attnum
         or fk.confkey[1] <> entries_id_attnum) then
      raise exception 'processed_submissions has an unexpected foreign key involving entry_id (%); inspect it before migration', fk.conname;
    end if;
    if custom_entry_id_attnum = any(fk.conkey)
       and (fk.confrelid <> 'public.custom_entries'::regclass
         or array_length(fk.conkey, 1) <> 1
         or array_length(fk.confkey, 1) <> 1
         or fk.conkey[1] <> custom_entry_id_attnum
         or fk.confkey[1] <> custom_entries_id_attnum) then
      raise exception 'processed_submissions has an unexpected foreign key involving custom_entry_id (%); inspect it before migration', fk.conname;
    end if;
  end loop;

  alter table public.processed_submissions alter column submission_id set not null;
  alter table public.processed_submissions alter column entry_id drop not null;
end;
$$;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.processed_submissions'::regclass
      and conname = 'processed_submissions_entry_type_check'
  ) then
    alter table public.processed_submissions
      add constraint processed_submissions_entry_type_check
      check (entry_type in ('normal', 'custom')) not valid;
  end if;
end;
$$;

alter table public.processed_submissions
  drop constraint if exists processed_submissions_target_check;

alter table public.processed_submissions
  add constraint processed_submissions_target_check
  check (
    (entry_type = 'normal' and custom_entry_id is null)
    or (entry_type = 'custom' and entry_id is null and custom_entry_id is not null)
  ) not valid;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.processed_submissions'::regclass
      and contype = 'f'
      and conkey = array[(
        select attnum from pg_attribute
        where attrelid = 'public.processed_submissions'::regclass
          and attname = 'entry_id'
      )]::smallint[]
      and confrelid = 'public.entries'::regclass
  ) then
    alter table public.processed_submissions
      add constraint processed_submissions_entry_id_fkey
      foreign key (entry_id) references public.entries(entry_id) not valid;
  end if;

  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.processed_submissions'::regclass
      and contype = 'f'
      and conkey = array[(
        select attnum from pg_attribute
        where attrelid = 'public.processed_submissions'::regclass
          and attname = 'custom_entry_id'
      )]::smallint[]
      and confrelid = 'public.custom_entries'::regclass
  ) then
    alter table public.processed_submissions
      add constraint processed_submissions_custom_entry_id_fkey
      foreign key (custom_entry_id) references public.custom_entries(entry_id) not valid;
  end if;

  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.processed_submissions'::regclass
      and conname = 'processed_submissions_submission_id_key'
  ) and not exists (
    select 1
    from pg_index i
    where i.indrelid = 'public.processed_submissions'::regclass
      and i.indisunique
      and i.indisvalid
      and i.indpred is null
      and i.indnkeyatts = 1
      and i.indkey[0] = (
        select a.attnum
        from pg_attribute a
        where a.attrelid = 'public.processed_submissions'::regclass
          and a.attname = 'submission_id'
      )
  ) then
    create unique index processed_submissions_submission_id_key
      on public.processed_submissions (submission_id);
  end if;
end;
$$;

create or replace function public.lock_processed_submission(p_submission_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if p_submission_id is null then
    raise exception 'submission ID is required';
  end if;
  perform pg_advisory_xact_lock(hashtext(p_submission_id::text));
end;
$$;
revoke all on function public.lock_processed_submission(uuid)
  from public, anon, authenticated;

create or replace function public.reject_normal_claim_for_custom_submission()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  perform public.lock_processed_submission(new.submission_id);

  if new.entry_type = 'normal'
     and exists (
       select 1
       from public.processed_submissions p
       where p.submission_id = new.submission_id
         and (p.entry_type = 'custom' or p.custom_entry_id is not null)
     ) then
    raise exception using
      errcode = '23505',
      message = format(
        'submission UUID %s is already claimed by a custom entry',
        new.submission_id
      );
  end if;

  return new;
end;
$$;
revoke all on function public.reject_normal_claim_for_custom_submission()
  from public, anon, authenticated;

drop trigger if exists processed_submissions_reject_normal_custom_collision
  on public.processed_submissions;
create trigger processed_submissions_reject_normal_custom_collision
before insert on public.processed_submissions
for each row execute function public.reject_normal_claim_for_custom_submission();

create or replace function public.validate_processed_submission_final_state()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  current_submission public.processed_submissions%rowtype;
  submission_uuid uuid;
begin
  if tg_op = 'DELETE' then
    submission_uuid := old.submission_id;
  else
    submission_uuid := new.submission_id;
  end if;

  select * into current_submission
  from public.processed_submissions
  where submission_id = submission_uuid;

  if not found then
    raise exception 'processed submission % was removed before commit', submission_uuid;
  end if;
  if current_submission.entry_type = 'normal' then
    if current_submission.entry_id is null or current_submission.custom_entry_id is not null then
      raise exception 'normal processed submission % was not finalized before commit', submission_uuid;
    end if;
  elsif current_submission.entry_type = 'custom' then
    if current_submission.custom_entry_id is null or current_submission.entry_id is not null then
      raise exception 'custom processed submission % has an invalid final target', submission_uuid;
    end if;
  else
    raise exception 'processed submission % has invalid entry type %',
      submission_uuid, current_submission.entry_type;
  end if;
  return null;
end;
$$;

drop trigger if exists processed_submissions_validate_final_state on public.processed_submissions;
create constraint trigger processed_submissions_validate_final_state
after insert or update or delete on public.processed_submissions
deferrable initially deferred
for each row execute function public.validate_processed_submission_final_state();
revoke all on function public.validate_processed_submission_final_state()
  from public, anon, authenticated;

insert into public.processed_submissions (submission_id, entry_id, custom_entry_id, entry_type)
select e.entry_id, e.entry_id, null, 'normal'
from public.entries e
on conflict (submission_id) do nothing;

do $$
begin
  if exists (
    select 1
    from public.processed_submissions p
    left join public.entries e
      on p.entry_type = 'normal' and e.entry_id = p.entry_id
    left join public.custom_entries c
      on p.entry_type = 'custom' and c.entry_id = p.custom_entry_id
    where (p.entry_type = 'normal' and (e.entry_id is null or p.custom_entry_id is not null))
       or (p.entry_type = 'custom' and (p.entry_id is not null or c.entry_id is null))
       or p.entry_type not in ('normal', 'custom')
  ) then
    raise exception 'processed_submissions contains a record without a matching typed entry';
  end if;
end;
$$;

set constraints processed_submissions_validate_final_state immediate;

alter table public.processed_submissions
  validate constraint processed_submissions_entry_type_check;
alter table public.processed_submissions
  validate constraint processed_submissions_target_check;

do $$
declare
  fk_name text;
begin
  for fk_name in
    select c.conname
    from pg_constraint c
    where c.conrelid = 'public.processed_submissions'::regclass
      and c.contype = 'f'
      and (
        (c.confrelid = 'public.entries'::regclass and c.conkey = array[(
          select attnum from pg_attribute
          where attrelid = 'public.processed_submissions'::regclass
            and attname = 'entry_id'
        )]::smallint[])
        or (c.confrelid = 'public.custom_entries'::regclass and c.conkey = array[(
          select attnum from pg_attribute
          where attrelid = 'public.processed_submissions'::regclass
            and attname = 'custom_entry_id'
        )]::smallint[])
      )
  loop
    execute format('alter table public.processed_submissions validate constraint %I', fk_name);
  end loop;
end;
$$;

create or replace function public.submit_custom_entry(
  p_submission_id uuid,
  p_student_name text,
  p_roll_number text,
  p_branch text,
  p_photographer_id uuid,
  p_photo_ids integer[]
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_existing public.processed_submissions%rowtype;
begin
  if p_submission_id is null then
    raise exception 'submission ID is required';
  end if;
  if p_student_name is null or length(btrim(p_student_name)) not between 1 and 200 then
    raise exception 'student name must contain 1 to 200 characters';
  end if;
  if p_roll_number is null or length(btrim(p_roll_number)) not between 1 and 100 then
    raise exception 'roll number must contain 1 to 100 characters';
  end if;
  if p_branch is null or length(btrim(p_branch)) not between 1 and 200 then
    raise exception 'branch must contain 1 to 200 characters';
  end if;
  if p_photographer_id is null then
    raise exception 'photographer ID is required';
  end if;
  if p_photo_ids is null or cardinality(p_photo_ids) not between 1 and 5000
     or array_position(p_photo_ids, null) is not null or 1 > any(p_photo_ids) then
    raise exception 'invalid photo IDs';
  end if;
  if not exists (
    select 1 from public.photographers where photographer_id = p_photographer_id
  ) then
    raise exception 'photographer does not exist';
  end if;

  perform public.lock_processed_submission(p_submission_id);

  select * into v_existing
  from public.processed_submissions
  where submission_id = p_submission_id;
  if found then
    if v_existing.entry_type <> 'custom' then
      raise exception 'submission ID is already used by a normal entry';
    end if;
    return v_existing.custom_entry_id;
  end if;

  if exists (select 1 from public.entries where entry_id = p_submission_id)
     or exists (select 1 from public.custom_entries where entry_id = p_submission_id) then
    raise exception 'submission ID already exists without a matching processed_submissions record';
  end if;

  insert into public.custom_entries (
    entry_id, student_name, roll_number, branch, photographer_id, photo_ids
  ) values (
    p_submission_id, btrim(p_student_name), btrim(p_roll_number), btrim(p_branch),
    p_photographer_id, p_photo_ids
  );

  insert into public.processed_submissions (
    submission_id, entry_id, custom_entry_id, entry_type
  ) values (
    p_submission_id, null, p_submission_id, 'custom'
  );

  return p_submission_id;
end;
$$;

revoke all on function public.submit_custom_entry(uuid, text, text, text, uuid, integer[])
  from public, anon, authenticated;
grant execute on function public.submit_custom_entry(uuid, text, text, text, uuid, integer[])
  to anon, authenticated;
