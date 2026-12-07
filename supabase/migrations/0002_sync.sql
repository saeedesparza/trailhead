-- M2 sync. See PLAN.md "Sync rule".
--
-- 1. Workout ids are made on devices, and old Gym Log ids are short timestamps, so two
--    people can have the same id. The key becomes (user_id, id).
-- 2. `synced_at` is set by the SERVER on every write. Devices pull "rows with synced_at after
--    my cursor". Pulling by `updated_at` (a device clock) would miss an edit made offline
--    yesterday and pushed today, because its updated_at is older than the cursor.
-- 3. push_workouts() does last-write-wins on the server, so a stale device can't overwrite
--    a newer edit, and returns the rows where the server copy won, so that device catches up.

alter table public.workouts drop constraint workouts_pkey;
alter table public.workouts add primary key (user_id, id);

alter table public.workouts add column synced_at timestamptz not null default clock_timestamp();
create index workouts_user_synced on public.workouts (user_id, synced_at);
drop index if exists public.workouts_user_updated;

create function public.set_synced_at() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.synced_at := clock_timestamp();
  return new;
end $$;
create trigger workouts_set_synced_at before insert or update on public.workouts
  for each row execute function public.set_synced_at();

-- Runs as the caller (security invoker), so the RLS policies from 0001 still apply:
-- you can only insert or update rows where user_id = auth.uid().
create function public.push_workouts(rows jsonb)
returns setof public.workouts
language plpgsql security invoker set search_path = '' as $$
begin
  if auth.uid() is null then
    raise exception 'not signed in' using errcode = '28000';
  end if;
  if jsonb_typeof(rows) <> 'array' or jsonb_array_length(rows) > 500 then
    raise exception 'rows must be an array of at most 500 workouts' using errcode = '22023';
  end if;

  return query
  with input as (
    select r.*
    from jsonb_to_recordset(rows) as r (
      id text, date timestamptz, finished boolean, notes text,
      exercises jsonb, updated_at timestamptz, deleted boolean
    )
  ),
  written as (
    insert into public.workouts as w (id, user_id, date, finished, notes, exercises, updated_at, deleted)
    select i.id, auth.uid(), i.date, coalesce(i.finished, false), coalesce(i.notes, ''),
           coalesce(i.exercises, '[]'::jsonb), i.updated_at, coalesce(i.deleted, false)
    from input i
    on conflict (user_id, id) do update
      set date = excluded.date,
          finished = excluded.finished,
          notes = excluded.notes,
          exercises = excluded.exercises,
          updated_at = excluded.updated_at,
          deleted = excluded.deleted
      where w.updated_at < excluded.updated_at
    returning w.id
  )
  -- Rows the server kept because its copy is newer (or the same). This SELECT sees the table as
  -- it was before this statement, which for rows that weren't written is their current state.
  select w.*
  from public.workouts w
  join input i on i.id = w.id
  where w.user_id = auth.uid()
    and w.id not in (select id from written);
end $$;

revoke execute on function public.push_workouts(jsonb) from public, anon;
grant execute on function public.push_workouts(jsonb) to authenticated;
