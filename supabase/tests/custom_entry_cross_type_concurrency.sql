-- Run only against a disposable test database after migration 004 and with
-- the existing five-parameter submit_entry RPC installed.
--
-- This test uses dblink and deliberately leaves the single winning test
-- submission committed; the losing submission must raise a cross-type error.
-- Set btp.test.dblink_connstr before running if the local default connection
-- string is not sufficient for the test server.

drop function if exists public.test_try_normal_submission(uuid, text, uuid, text, integer[]);
create function public.test_try_normal_submission(
  p_submission_id uuid,
  p_last4 text,
  p_photographer_id uuid,
  p_branch text,
  p_photo_ids integer[]
)
returns text
language plpgsql
as $$
declare
  v_entry_id uuid;
begin
  v_entry_id := public.submit_entry(
    p_submission_id, p_last4, p_photographer_id, p_branch, p_photo_ids
  );
  return case when v_entry_id is null then 'OK:<NULL>' else 'OK:' || v_entry_id::text end;
exception when others then
  return 'ERROR:' || sqlerrm;
end;
$$;

drop function if exists public.test_try_custom_submission(uuid, text, text, text, uuid, integer[]);
create function public.test_try_custom_submission(
  p_submission_id uuid,
  p_student_name text,
  p_roll_number text,
  p_branch text,
  p_photographer_id uuid,
  p_photo_ids integer[]
)
returns text
language plpgsql
as $$
declare
  v_entry_id uuid;
begin
  v_entry_id := public.submit_custom_entry(
    p_submission_id, p_student_name, p_roll_number, p_branch,
    p_photographer_id, p_photo_ids
  );
  return case when v_entry_id is null then 'OK:<NULL>' else 'OK:' || v_entry_id::text end;
exception when others then
  return 'ERROR:' || sqlerrm;
end;
$$;

do $$
declare
  v_submission_id uuid := gen_random_uuid();
  v_photographer_id uuid;
  v_last4 text;
  v_connstr text := current_setting('btp.test.dblink_connstr', true);
  v_normal_pid integer;
  v_custom_pid integer;
  v_waiters integer;
  v_normal_query text;
  v_custom_query text;
  v_normal_result text;
  v_custom_result text;
  v_normal_sent integer;
  v_custom_sent integer;
  v_both_waited boolean := false;
  i integer;
begin
  if to_regprocedure('dblink_connect(text,text)') is null
     or to_regprocedure('dblink_send_query(text,text)') is null then
    raise exception 'dblink is required for the concurrency regression test';
  end if;

  select photographer_id into v_photographer_id
  from public.photographers
  order by photographer_id
  limit 1;
  select last4 into v_last4
  from public.students
  group by last4
  having count(*) = 1
  order by last4
  limit 1;
  if v_photographer_id is null or v_last4 is null then
    raise exception 'concurrency test requires at least one photographer and one unambiguous student last4';
  end if;
  if v_connstr is null or btrim(v_connstr) = '' then
    v_connstr := format('dbname=%L user=%L', current_database(), current_user);
  end if;

  perform dblink_connect('btp_normal_writer', v_connstr);
  perform dblink_connect('btp_custom_writer', v_connstr);
  perform dblink_connect('btp_lock_holder', v_connstr);

  select pid into v_normal_pid
  from dblink('btp_normal_writer', 'select pg_backend_pid()') as t(pid integer);
  select pid into v_custom_pid
  from dblink('btp_custom_writer', 'select pg_backend_pid()') as t(pid integer);

  perform dblink_exec('btp_lock_holder', 'begin');
  perform result
  from dblink(
    'btp_lock_holder',
    format('select public.lock_processed_submission(%L::uuid)::text', v_submission_id)
  ) as t(result text);

  v_normal_query := format(
    'select public.test_try_normal_submission(%L::uuid, %L::text, %L::uuid, %L::text, ARRAY[9701,9702]::integer[])',
    v_submission_id, v_last4, v_photographer_id, 'CONCURRENCY TEST'
  );
  v_custom_query := format(
    'select public.test_try_custom_submission(%L::uuid, %L::text, %L::text, %L::text, %L::uuid, ARRAY[9701,9702]::integer[])',
    v_submission_id, 'Concurrency Test Custom', 'CONCURRENT9001',
    'CONCURRENCY TEST', v_photographer_id
  );

  v_normal_sent := dblink_send_query('btp_normal_writer', v_normal_query);
  v_custom_sent := dblink_send_query('btp_custom_writer', v_custom_query);
  if v_normal_sent <> 1 or v_custom_sent <> 1 then
    perform dblink_exec('btp_lock_holder', 'rollback');
    raise exception 'could not start both concurrent submission RPCs';
  end if;

  for i in 1..500 loop
    select count(*) into v_waiters
    from pg_stat_activity
    where pid in (v_normal_pid, v_custom_pid)
      and wait_event_type = 'Lock'
      and wait_event = 'advisory';
    if v_waiters = 2 then
      v_both_waited := true;
      exit;
    end if;
    perform pg_sleep(0.01);
  end loop;

  perform dblink_exec('btp_lock_holder', 'commit');
  select result into v_normal_result
  from dblink_get_result('btp_normal_writer') as t(result text);
  select result into v_custom_result
  from dblink_get_result('btp_custom_writer') as t(result text);

  if v_normal_result = ('OK:' || v_submission_id::text)
     and v_custom_result like 'ERROR:%already used by a normal entry%' then
    null;
  elsif v_custom_result = ('OK:' || v_submission_id::text)
     and v_normal_result like 'ERROR:%already claimed by a custom entry%' then
    null;
  else
    raise exception 'expected exactly one successful type and one collision error; normal=%, custom=%',
      v_normal_result, v_custom_result;
  end if;

  perform dblink_disconnect('btp_normal_writer');
  perform dblink_disconnect('btp_custom_writer');
  perform dblink_disconnect('btp_lock_holder');

  if not v_both_waited then
    raise exception 'both RPCs did not concurrently wait on the shared submission lock';
  end if;
end;
$$;

drop function public.test_try_normal_submission(uuid, text, uuid, text, integer[]);
drop function public.test_try_custom_submission(uuid, text, text, text, uuid, integer[]);
