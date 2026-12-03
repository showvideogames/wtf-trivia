-- ============================================================================
--  DESTINATION FIXTURE: the shared studio project as WTF would find it.
--  SYNTHETIC SENTINELS ONLY. These are stand-ins with the colliding shapes,
--  not copies of any other game's real schema or data:
--
--    public.accounts          Rainbow Categories' account table: the SAME NAME and
--                             shape as WTF's old public.accounts (user_id → auth.users
--                             ON DELETE CASCADE, global_user_id unique). WTF must not
--                             touch, reuse or merge it.
--    public.rainbow_scores    a Rainbow player's personal results.
--    public.ensure_account()  / public.delete_my_account()
--                             Rainbow functions with the SAME NAMES as WTF's RPCs.
--    cluevoyance.*            a game already separated into its own schema (the
--                             model the `wtf` schema follows).
--    rainbow-images           another game's storage bucket, with policy names that
--                             would have collided with WTF's old generic ones.
--
--  Applied as the fixture stack's only migration. The WTF install comes later,
--  through tools/staging-move/move.mjs install, exactly as it would arrive on a
--  project that already exists.
-- ============================================================================

create table public.accounts (
  user_id uuid primary key references auth.users(id) on delete cascade,
  global_user_id text not null unique,
  display_name text,
  created_at timestamptz not null default now()
);
comment on table public.accounts is 'SENTINEL: Rainbow Categories accounts (synthetic stand-in).';

create table public.rainbow_scores (
  id bigint generated always as identity primary key,
  user_id uuid not null references public.accounts(user_id) on delete cascade,
  puzzle_date text not null,
  score integer not null
);
comment on table public.rainbow_scores is 'SENTINEL: Rainbow Categories personal results (synthetic stand-in).';

alter table public.accounts enable row level security;
alter table public.rainbow_scores enable row level security;
create policy rainbow_accounts_own on public.accounts for select to authenticated using (auth.uid() = user_id);
create policy rainbow_scores_own on public.rainbow_scores for select to authenticated using (auth.uid() = user_id);
revoke all on public.accounts, public.rainbow_scores from anon, authenticated;
grant select on public.accounts, public.rainbow_scores to authenticated;

-- A leaderboard any signed-in Rainbow player may read. Once anonymous sign-ins
-- are on for the shared project, an anonymous WTF guest is "signed in" too:
-- `move.mjs audit-shared-auth` lists policies like this one for the owning
-- game to review (it does not exercise them).
create table public.rainbow_leaderboard (puzzle_date text not null, top_score integer not null);
comment on table public.rainbow_leaderboard is 'SENTINEL: Rainbow Categories leaderboard readable by any signed-in user (synthetic stand-in).';
alter table public.rainbow_leaderboard enable row level security;
create policy rainbow_leaderboard_signed_in on public.rainbow_leaderboard for select to authenticated using (true);
revoke all on public.rainbow_leaderboard from anon, authenticated;
grant select on public.rainbow_leaderboard to authenticated;
insert into public.rainbow_leaderboard values ('2026-11-01', 9);

create function public.ensure_account() returns text
language sql security definer set search_path = '' as $$ select 'rainbow-sentinel'::text $$;
create function public.delete_my_account() returns text
language sql security definer set search_path = '' as $$ select 'rainbow-sentinel'::text $$;
revoke all on function public.ensure_account(), public.delete_my_account() from public, anon;
grant execute on function public.ensure_account(), public.delete_my_account() to authenticated;

create schema cluevoyance;
create table cluevoyance.accounts (
  user_id uuid primary key references auth.users(id) on delete cascade,
  global_user_id text not null unique,
  created_at timestamptz not null default now()
);
create table cluevoyance.scores (
  id bigint generated always as identity primary key,
  user_id uuid not null references cluevoyance.accounts(user_id) on delete cascade,
  puzzle_date text not null,
  score integer not null
);
comment on schema cluevoyance is 'SENTINEL: a studio game in its own schema (synthetic stand-in).';
alter table cluevoyance.accounts enable row level security;
alter table cluevoyance.scores enable row level security;

do $$
begin
  if to_regclass('storage.buckets') is not null then
    insert into storage.buckets (id, name, public) values ('rainbow-images', 'rainbow-images', true) on conflict (id) do nothing;
  end if;
  if to_regclass('storage.objects') is not null then
    -- The generic names WTF's old migrations used; a WTF install must neither
    -- skip its own policy because of these nor change them.
    create policy "Anyone can read images" on storage.objects for select using (bucket_id = 'rainbow-images');
    create policy "Admins can upload images" on storage.objects for insert to authenticated with check (bucket_id = 'rainbow-images' and false);
  end if;
end $$;

-- An EMPTY placeholder for WTF's schema. The Data API lists `wtf` among its
-- exposed schemas (config.toml), and PostgREST refuses to load its schema cache
-- (for EVERY game in the project) while an exposed schema does not exist. The
-- WTF install accepts this empty schema; the rollback leaves it empty again.
create schema wtf;
revoke all on schema wtf from public;
comment on schema wtf is 'EMPTY placeholder until the WTF install.';
