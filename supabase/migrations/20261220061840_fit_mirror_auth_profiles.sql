begin;

-- Fit Mirror already stores member data in public.profiles.
alter table public.profiles add column if not exists avatar_path text;
alter table public.profiles enable row level security;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('fit-mirror-avatars', 'fit-mirror-avatars', false, 5242880,
        array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do nothing;

create table if not exists public.auth_session_purposes (
  session_id uuid primary key,
  purpose text not null check (purpose in ('standard', 'recovery')),
  created_at timestamptz not null default now()
);

create table if not exists public.auth_recovery_intents (
  user_id uuid primary key references auth.users(id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

alter table public.auth_session_purposes enable row level security;
alter table public.auth_recovery_intents enable row level security;
revoke all on public.auth_session_purposes, public.auth_recovery_intents from anon, authenticated;
grant insert, update, select on public.auth_recovery_intents to service_role;


create or replace function public.fit_mirror_access_token_hook(event jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  claims jsonb := event->'claims';
  session_purpose text := 'standard';
  session_uuid uuid;
  recovery_user_id uuid;
begin
  if claims ? 'session_id' then
    session_uuid := (claims->>'session_id')::uuid;
  end if;

  if event->>'authentication_method' = 'otp' then
    delete from public.auth_recovery_intents
      where user_id = (event->>'user_id')::uuid
        and expires_at > now()
      returning user_id into recovery_user_id;

    session_purpose := case
      when recovery_user_id is null then 'standard'
      else 'recovery'
    end;
    insert into public.auth_session_purposes (session_id, purpose)
    values (session_uuid, session_purpose)
    on conflict (session_id) do update set purpose = excluded.purpose;
  elsif event->>'authentication_method' = 'token_refresh' then
    select purpose into session_purpose
      from public.auth_session_purposes
      where session_id = session_uuid;

    -- OTP sessions minted before this hook started persisting purposes cannot
    -- be safely classified. Do not upgrade them to ordinary sessions.
    if session_purpose is null and claims @> '{"amr":[{"method":"otp"}]}' then
      session_purpose := 'unclassified_otp';
    end if;
  end if;

  claims := jsonb_set(
    claims,
    '{session_purpose}',
    to_jsonb(coalesce(session_purpose, 'standard'))
  );
  return jsonb_build_object('claims', claims);
end;
$$;

grant usage on schema public to supabase_auth_admin;
grant execute on function public.fit_mirror_access_token_hook(jsonb)
  to supabase_auth_admin;
revoke execute on function public.fit_mirror_access_token_hook(jsonb)
  from anon, authenticated, public;



-- Seed a profile when an API signup is confirmed and the app has not created one.
create function public.fit_mirror_seed_confirmed_profile()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.email_confirmed_at is not null
     and new.raw_user_meta_data @> '{"fit_mirror_api_signup":true}'::jsonb then
    insert into public.profiles (id, full_name)
    values (new.id, left(new.raw_user_meta_data->>'full_name', 101))
    on conflict (id) do nothing;
  end if;
  return new;
end;
$$;

revoke execute on function public.fit_mirror_seed_confirmed_profile()
  from public, anon, authenticated;

create trigger zz_fit_mirror_seed_confirmed_profile
after insert or update of email_confirmed_at on auth.users
for each row execute function public.fit_mirror_seed_confirmed_profile();

commit;
