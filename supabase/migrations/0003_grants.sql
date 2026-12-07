-- Explicit table privileges. Newer Supabase projects don't auto-grant new tables to the API
-- roles, so 0001/0002 left every table unreachable ("permission denied"). Grants say which
-- operations a role may attempt at all; the RLS policies in 0001 still decide which rows.
-- Kept minimal on purpose: anon gets nothing, nobody can DELETE a workout (tombstones only),
-- and only the coach function (service_role) writes reviews.

grant select, update on public.profiles to authenticated;
grant select, insert, update on public.workouts to authenticated;
grant select, insert, update, delete on public.friendships to authenticated;
grant select on public.coach_reviews to authenticated;

grant select, insert, update, delete on public.profiles, public.workouts, public.friendships, public.coach_reviews to service_role;
grant usage, select on all sequences in schema public to service_role;
