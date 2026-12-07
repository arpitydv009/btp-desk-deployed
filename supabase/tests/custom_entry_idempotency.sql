-- Run against an isolated test database after migration 004 and with the
-- existing five-parameter submit_entry RPC installed. Every change rolls back.
begin;

do $$
declare
  v_normal_submission_id uuid := gen_random_uuid();
  v_custom_submission_id uuid := gen_random_uuid();
  v_invalid_submission_id uuid := gen_random_uuid();
  v_unfinished_submission_id uuid := gen_random_uuid();
  v_photographer_id uuid := gen_random_uuid();
  v_last4 text;
  v_normal_entry_id uuid;
  v_normal_retry_id uuid;
  v_custom_entry_id uuid;
  v_retry_entry_id uuid;
  v_failed boolean;
  v_error text;
  v_entry_count integer;
  v_normal_count integer;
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
  ) or not exists (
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
    raise exception 'processed submission target foreign keys are missing';
  end if;
  if not (select relrowsecurity from pg_class where oid = 'public.custom_entries'::regclass)
     or not (select relrowsecurity from pg_class where oid = 'public.processed_submissions'::regclass)
     or has_table_privilege('anon', 'public.custom_entries', 'INSERT')
     or has_table_privilege('anon', 'public.processed_submissions', 'INSERT') then
    raise exception 'custom submission RLS or grants are not restrictive';
  end if;

  insert into public.photographers (photographer_id, photographer_name)
  values (v_photographer_id, 'Custom entry migration test');
  perform set_config('btp.test_photographer_id', v_photographer_id::text, true);

  loop
    v_last4 := lpad(floor(random() * 10000)::integer::text, 4, '0');
    exit when not exists (select 1 from public.students where last4 = v_last4);
  end loop;

  insert into public.students (roll_number, name, branch)
  values ('MIGRATIONTEST' || v_last4, 'Migration Test Student', 'TEST');

  -- The existing RPC first claims the submission with entry_id NULL, then
  -- inserts its entries row and finalizes entry_id before transaction commit.
  select public.submit_entry(
    p_submission_id => v_normal_submission_id,
    p_last4 => v_last4,
    p_photographer_id => v_photographer_id,
    p_branch => 'TEST',
    p_photo_ids => array[9101, 9102]
  ) into v_normal_entry_id;
  if v_normal_entry_id is null or v_normal_entry_id <> v_normal_submission_id then
    raise exception 'first normal submission did not return its entry UUID';
  end if;
  if not exists (
    select 1 from public.entries where entry_id = v_normal_entry_id
  ) or not exists (
    select 1 from public.processed_submissions
    where submission_id = v_normal_submission_id
      and entry_id = v_normal_entry_id
      and custom_entry_id is null
      and entry_type = 'normal'
  ) then
    raise exception 'normal submission did not finalize its ledger row and entries record';
  end if;

  select count(*) into v_normal_count from public.entries;
  select public.submit_entry(
    p_submission_id => v_normal_submission_id,
    p_last4 => v_last4,
    p_photographer_id => v_photographer_id,
    p_branch => 'TEST',
    p_photo_ids => array[9101, 9102]
  ) into v_normal_retry_id;
  if v_normal_retry_id is distinct from v_normal_entry_id then
    raise exception 'normal retry did not return the original normal entry UUID';
  end if;
  if not exists (
    select 1 from public.processed_submissions
    where submission_id = v_normal_submission_id
      and entry_id = v_normal_entry_id
      and custom_entry_id is null
      and entry_type = 'normal'
  ) then
    raise exception 'normal retry did not retain the original normal entry';
  end if;
  select count(*) into v_entry_count from public.entries;
  if v_entry_count <> v_normal_count then
    raise exception 'normal retry created an additional entries row';
  end if;

  -- The CHECK permits the RPC's temporary normal claim; the deferred trigger
  -- rejects it if the RPC fails to finalize entry_id before commit.
  v_failed := false;
  begin
    insert into public.processed_submissions (
      submission_id, entry_id, custom_entry_id, entry_type
    ) values (
      v_unfinished_submission_id, null, null, 'normal'
    );
    set constraints processed_submissions_validate_final_state immediate;
  exception when others then
    if position('was not finalized before commit' in sqlerrm) = 0 then
      raise;
    end if;
    v_failed := true;
  end;
  if not v_failed then
    raise exception 'an unfinished normal claim passed the deferred integrity check';
  end if;
  if exists (
    select 1 from public.processed_submissions
    where submission_id = v_unfinished_submission_id
  ) then
    raise exception 'failed deferred integrity check left an unfinished claim';
  end if;
  set constraints processed_submissions_validate_final_state deferred;

  -- Normal and custom workflows cannot claim the same submission UUID.
  v_failed := false;
  v_error := null;
  begin
    perform public.submit_custom_entry(
      v_normal_submission_id, 'Wrong Type', 'WRONGTYPE9001', 'TEST',
      v_photographer_id, array[9201]
    );
  exception when others then
    v_failed := true;
    v_error := sqlerrm;
  end;
  if not v_failed or position('already used by a normal entry' in v_error) = 0 then
    raise exception 'custom submission unexpectedly reused a normal submission UUID';
  end if;
  if exists (
    select 1 from public.custom_entries where entry_id = v_normal_submission_id
  ) then
    raise exception 'normal/custom UUID collision left a custom row behind';
  end if;
  if not exists (
    select 1 from public.processed_submissions
    where submission_id = v_normal_submission_id
      and entry_id = v_normal_entry_id
      and custom_entry_id is null
      and entry_type = 'normal'
  ) then
    raise exception 'normal ledger claim changed after custom UUID collision';
  end if;

  v_custom_entry_id := public.submit_custom_entry(
    v_custom_submission_id,
    'Custom Migration Test',
    'CUSTOMTEST9002',
    'TEST',
    v_photographer_id,
    array[9301, 9302]
  );
  v_retry_entry_id := public.submit_custom_entry(
    v_custom_submission_id,
    'Different retry payload',
    'DIFFERENT9003',
    'OTHER',
    v_photographer_id,
    array[9399]
  );

  if v_custom_entry_id <> v_custom_submission_id
     or v_retry_entry_id <> v_custom_entry_id then
    raise exception 'custom retry did not return the original custom entry UUID';
  end if;
  select count(*) into v_entry_count
  from public.custom_entries
  where entry_id = v_custom_submission_id;
  if v_entry_count <> 1 then
    raise exception 'custom retry created % custom entry rows, expected 1', v_entry_count;
  end if;
  if not exists (
    select 1 from public.processed_submissions
    where submission_id = v_custom_submission_id
      and entry_id is null
      and custom_entry_id = v_custom_entry_id
      and entry_type = 'custom'
  ) then
    raise exception 'custom submission did not create its typed ledger row';
  end if;

  select count(*) into v_normal_count from public.entries;
  v_failed := false;
  v_error := null;
  begin
    perform public.submit_entry(
      p_submission_id => v_custom_submission_id,
      p_last4 => v_last4,
      p_photographer_id => v_photographer_id,
      p_branch => 'TEST',
      p_photo_ids => array[9301]
    );
  exception when others then
    v_failed := true;
    v_error := sqlerrm;
  end;
  if not v_failed or position('already claimed by a custom entry' in v_error) = 0 then
    raise exception 'normal RPC did not reject a UUID owned by a custom submission';
  end if;
  if v_error = 'submit_entry returned NULL' then
    raise exception 'normal RPC returned NULL instead of raising a collision error';
  end if;
  select count(*) into v_entry_count from public.entries;
  if v_entry_count <> v_normal_count then
    raise exception 'normal RPC created an entry using an existing custom submission UUID';
  end if;
  if not exists (
    select 1 from public.processed_submissions
    where submission_id = v_custom_submission_id
      and entry_id is null
      and custom_entry_id = v_custom_entry_id
      and entry_type = 'custom'
  ) then
    raise exception 'normal/custom UUID collision changed the custom ledger claim';
  end if;

  -- Zero is invalid; the RPC must leave neither an entry nor a ledger claim.
  v_failed := false;
  begin
    perform public.submit_custom_entry(
      v_invalid_submission_id, 'Zero Test', 'ZEROTEST9004', 'TEST',
      v_photographer_id, array[0]
    );
  exception when others then
    v_failed := true;
  end;
  if not v_failed then
    raise exception 'custom RPC accepted photo ID zero';
  end if;
  if exists (select 1 from public.custom_entries where entry_id = v_invalid_submission_id)
     or exists (select 1 from public.processed_submissions where submission_id = v_invalid_submission_id) then
    raise exception 'invalid custom submission left database changes behind';
  end if;

end;
$$;

create function public.test_reject_custom_submission()
returns trigger
language plpgsql
as $$
begin
  if new.entry_type = 'custom'
     and new.submission_id::text = current_setting('btp.test_submission_id', true) then
    raise exception 'forced custom ledger failure';
  end if;
  return new;
end;
$$;

create trigger test_reject_custom_submission
before insert on public.processed_submissions
for each row execute function public.test_reject_custom_submission();

do $$
declare
  v_submission_id uuid := gen_random_uuid();
  v_photographer_id uuid := current_setting('btp.test_photographer_id')::uuid;
  v_failed boolean := false;
begin
  perform set_config('btp.test_submission_id', v_submission_id::text, true);

  begin
    perform public.submit_custom_entry(
      v_submission_id, 'Atomic Rollback Test', 'ROLLBACK9006', 'TEST',
      v_photographer_id, array[9501]
    );
  exception when others then
    if position('forced custom ledger failure' in sqlerrm) = 0 then
      raise;
    end if;
    v_failed := true;
  end;

  if not v_failed then
    raise exception 'the forced custom ledger failure did not occur';
  end if;
  if exists (select 1 from public.custom_entries where entry_id = v_submission_id)
     or exists (select 1 from public.processed_submissions where submission_id = v_submission_id) then
    raise exception 'custom_entries insert survived a failed idempotency-ledger insert';
  end if;
end;
$$;

drop trigger test_reject_custom_submission on public.processed_submissions;
drop function public.test_reject_custom_submission();

rollback;
