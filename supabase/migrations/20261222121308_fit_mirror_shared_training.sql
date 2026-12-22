alter table public.workouts add column if not exists exercise_label text;
alter table public.workouts add column if not exists allow_video_export boolean not null default false;

create table public.workout_plan_entries (
  user_id uuid not null references auth.users(id) on delete cascade,
  day_key text not null check (day_key ~ '^(sunday|monday|tuesday|wednesday|thursday|friday|saturday|[0-9]{4}-[0-9]{2}-[0-9]{2})$'),
  workout_id text not null,
  workout jsonb not null,
  primary key (user_id, day_key, workout_id)
);

create table public.training_sessions (
  user_id uuid not null references auth.users(id) on delete cascade,
  id text not null,
  workout_id text not null,
  title text not null,
  day date not null,
  recorded_at timestamptz not null,
  mode text not null check (mode in ('camera', 'manual')),
  sets integer check (sets between 1 and 100),
  primary key (user_id, id)
);
create index training_sessions_user_recorded_idx on public.training_sessions (user_id, recorded_at desc, id);

alter table public.workout_plan_entries enable row level security;
alter table public.training_sessions enable row level security;
revoke all on public.workout_plan_entries, public.training_sessions from public, anon, authenticated;
grant select, insert, delete on public.workout_plan_entries to authenticated;
grant select, insert on public.training_sessions to authenticated;

create policy "Members manage their own workout plan" on public.workout_plan_entries to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "Members read their own training sessions" on public.training_sessions for select to authenticated
  using ((select auth.uid()) = user_id);
create policy "Members record their own training sessions" on public.training_sessions for insert to authenticated
  with check ((select auth.uid()) = user_id);

-- This registry lets API-issued signup sessions be recognized before the
-- hosted project enables the optional access-token hook.
create table if not exists public.auth_session_purposes (
  session_id uuid primary key,
  purpose text not null check (purpose in ('standard', 'recovery')),
  created_at timestamptz not null default now()
);
alter table public.auth_session_purposes enable row level security;
revoke all on public.auth_session_purposes from public, anon, authenticated;
grant select, insert, update on public.auth_session_purposes to service_role;
