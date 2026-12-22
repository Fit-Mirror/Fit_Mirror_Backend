alter table public.attempts enable row level security;
alter table public.challenges enable row level security;

alter policy "Users create own attempts" on public.attempts to authenticated;
alter policy "Users see own attempts" on public.attempts to authenticated;
alter policy "Users create own challenges" on public.challenges to authenticated;
alter policy "Users see own challenges" on public.challenges to authenticated;
alter policy "Users update own challenges" on public.challenges to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists "Anyone can insert workouts" on public.workouts;
create policy "Members publish their own workouts" on public.workouts for insert to authenticated
  with check (created_by = (select auth.uid()) and user_id = (select auth.uid()));
revoke insert, update, delete on public.workouts from anon;
alter policy "Users can update own workouts" on public.workouts to authenticated
  using ((select auth.uid()) = coalesce(created_by, user_id))
  with check ((select auth.uid()) = coalesce(created_by, user_id)
    and (created_by is null or created_by = (select auth.uid()))
    and (user_id is null or user_id = (select auth.uid())));

drop policy if exists "Authenticated users can read all profiles" on public.profiles;
alter policy "Users can upsert own profile" on public.profiles to authenticated;
alter policy "Users can insert own profile" on public.profiles to authenticated;
alter policy "Users can update own profile" on public.profiles to authenticated
  using ((select auth.uid()) = id) with check ((select auth.uid()) = id);

-- Intentional public-facing projection for signed-in users tipping published creators.
-- Leave the private owner-only profile table out of the client lookup.
create view public.creator_wallets with (security_barrier = true) as
select p.id, p.wallet_address from public.profiles p
where p.wallet_address is not null
  and exists (select 1 from public.workouts w where coalesce(w.created_by, w.user_id) = p.id);
revoke all on public.creator_wallets from public, anon, authenticated;
grant select on public.creator_wallets to authenticated;

alter policy "Users manage own likes" on public.workout_likes to authenticated;
grant select, insert, delete on public.workout_likes to authenticated;

create unique index if not exists saved_workouts_owner_workout_idx
  on public.saved_workouts (user_id, workout_id);
