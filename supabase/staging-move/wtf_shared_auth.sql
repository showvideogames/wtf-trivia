-- ----------------------------------------------------------------------------
--  wtf_shared_auth.sql: the hand-written overlay that follows the generated
--  `wtf` schema (tools/staging-move/build-namespace.mjs appends it).
--
--  The destination is a Supabase project other studio games already use. Its
--  `public` schema and its auth users are theirs as much as ours, so:
--    * everything WTF owns lives in `wtf`; nothing here creates, alters or
--      drops an object outside `wtf`, except WTF's own storage bucket and its
--      four policies, whose names start with wtf_ so they cannot collide with
--      (or silently defer to) another game's policy of the same name;
--    * game-local operations never delete an auth user (the generator removed
--      the two deletes; this overlay adds none).
--  CANDIDATE ONLY; see supabase/staging-move/README.md.
-- ----------------------------------------------------------------------------

-- The Data API reaches `wtf` only with usage (the generated grants already
-- give it to postgres, anon, authenticated, service_role); PUBLIC never.
revoke all on schema wtf from public;

-- Columns the hosted project got from loose files rather than migrations
-- (supabase/wide_artwork.sql, supabase/silhouette_artwork.sql). The content
-- allow-list carries them, so the destination must have them.
alter table wtf.games add column if not exists wide_image text;
alter table wtf.games add column if not exists silhouette_image text;

-- The beta editing switch (0006): off at the destination; turning it on is the
-- owner's own decision there, as it was at the source.
insert into wtf.wtf_flags (name, enabled, note)
values ('beta_editing', false, 'Temporary beta override of the played question lock (0005). Turn off before launch.')
on conflict (name) do nothing;

-- WTF's image bucket and its policies (0001 A7 + 0003), namespaced. Reading
-- stays public; uploading, replacing and deleting need a WTF admin account.
do $$
begin
  if to_regclass('storage.buckets') is not null then
    insert into storage.buckets (id, name, public) values ('wtf-images', 'wtf-images', true)
    on conflict (id) do nothing;
  end if;
  if to_regclass('storage.objects') is not null then
    drop policy if exists wtf_images_read on storage.objects;
    drop policy if exists wtf_images_admin_insert on storage.objects;
    drop policy if exists wtf_images_admin_update on storage.objects;
    drop policy if exists wtf_images_admin_delete on storage.objects;
    create policy wtf_images_read on storage.objects for select
      using (bucket_id = 'wtf-images');
    create policy wtf_images_admin_insert on storage.objects for insert to authenticated
      with check (bucket_id = 'wtf-images' and wtf.is_wtf_admin());
    create policy wtf_images_admin_update on storage.objects for update to authenticated
      using (bucket_id = 'wtf-images' and wtf.is_wtf_admin())
      with check (bucket_id = 'wtf-images' and wtf.is_wtf_admin());
    create policy wtf_images_admin_delete on storage.objects for delete to authenticated
      using (bucket_id = 'wtf-images' and wtf.is_wtf_admin());
  end if;
end $$;

comment on schema wtf is 'What The Fudge Trivia. Owned by WTF alone: content (games), players, plays, counters, favorites, WTF accounts and admins. Shares only auth users with the other studio games; never deletes one.';

-- ----------------------------------------------------------------------------
-- ISOLATION FROM OTHER GAMES' ACCOUNT HANDLING
-- In a shared project another game's own Delete account can remove the shared
-- auth identity (Rainbow's current deletion does). With these foreign keys,
-- that would silently delete the person's WTF rows too. WTF does not tie its
-- rows to the identity's lifetime: another game's operation never changes WTF
-- data. WTF rows of a removed identity stay unreachable (every policy needs
-- auth.uid() = owner) until the studio's separately reviewed deletion
-- procedure removes them explicitly with wtf.delete_local_account (service
-- role only). Inserts still need auth.uid() = id, so rows can only ever be
-- created for real signed-in identities.
alter table wtf.players drop constraint if exists players_id_fkey;
alter table wtf.accounts drop constraint if exists accounts_user_id_fkey;

-- ----------------------------------------------------------------------------
-- DESTRUCTIVE ACCOUNT HANDLING IS HELD FOR STUDIO-WIDE REVIEW
-- "Delete account" removes the person's WTF account and every WTF row. In a
-- shared project, what "delete my account" should mean (one game, or the
-- studio identity) is a studio-wide decision, so it is held: the RPC refuses,
-- deleting nothing, until the owner switches on wtf_flags 'account_deletion'
-- (temporary, like beta_editing) after that review.
alter table wtf.wtf_flags drop constraint if exists wtf_flags_name_check;
alter table wtf.wtf_flags add constraint wtf_flags_name_check check (name in ('beta_editing', 'account_deletion'));
insert into wtf.wtf_flags (name, enabled, note)
values ('account_deletion', false, 'Held for the studio-wide review of account handling. Turn on only after that review approves it.')
on conflict (name) do nothing;

create or replace function wtf.delete_my_account() returns boolean
language plpgsql security definer set search_path to 'wtf' as $$
declare
  _uid uuid := wtf.wtf_uid();
begin
  if _uid is null then
    return false;
  end if;
  if not exists (select 1 from wtf.wtf_flags f where f.name = 'account_deletion' and f.enabled and f.expires_at > now()) then
    raise exception 'Deleting a WTF Trivia account is paused while studio-wide account handling is reviewed. Nothing was deleted.' using errcode = 'P0001';
  end if;
  perform wtf.delete_local_account(_uid);
  return true;
end;
$$;

-- ----------------------------------------------------------------------------
-- DEVICE GUESTS: the handoff after a real sign-in (src/account/deviceHandoff.js)
-- Without anonymous sign-ins a guest's progress lives in its browser. After a
-- real sign-in the account may add it once. Nothing the device says about
-- correctness is trusted:
--   * only released, published puzzles (dated on or before the latest calendar
--     day on Earth, matching the app's local-midnight release);
--   * answers must be a prefix of the puzzle's questions, in order, choosing A
--     or B; every answer is RE-SCORED from the puzzle's own correctCategory;
--     a play is finished only when every question is answered;
--   * one play per account and puzzle (the existing unique key); where the
--     account already has one, the better play is kept (finished beats
--     unfinished, then the higher score), as import_guest_history does;
--   * favorites only for published puzzles; at most 2000 of each;
--   * counters and community stats are recomputed from the stored plays.
-- Repeating the same import changes nothing.
create or replace function wtf.import_device_history(_records jsonb, _favorites jsonb)
returns table(outcome text, plays_added integer, plays_kept integer, plays_rejected integer, favorites_added integer)
language plpgsql security definer set search_path to '' as $$
#variable_conflict use_column
declare
  _uid uuid := wtf.wtf_uid();
  _released text := to_char((now() at time zone 'Pacific/Kiritimati')::date, 'YYYY-MM-DD');
  _r jsonb;
  _pid text;
  _answers jsonb;
  _g record;
  _existing record;
  _total integer;
  _n integer;
  _i integer;
  _a jsonb;
  _choice text;
  _correct boolean;
  _norm jsonb;
  _score integer;
  _completed boolean;
  _added integer := 0;
  _kept integer := 0;
  _rejected integer := 0;
  _favs integer := 0;
  _seen text[] := '{}';
  _touched text[] := '{}';
begin
  if _uid is null then
    return query select 'not_signed_in'::text, 0, 0, 0, 0;
    return;
  end if;
  if jsonb_typeof(coalesce(_records, 'null'::jsonb)) <> 'array' or jsonb_typeof(coalesce(_favorites, 'null'::jsonb)) <> 'array'
     or jsonb_array_length(_records) > 2000 or jsonb_array_length(_favorites) > 2000 then
    return query select 'invalid'::text, 0, 0, 0, 0;
    return;
  end if;
  -- The same per-owner lock completion and the guest import take.
  perform 1 from wtf.players where id = _uid for no key update;
  if not found then
    return query select 'not_signed_in'::text, 0, 0, 0, 0;
    return;
  end if;
  perform set_config('wtf.defer_stats', 'on', true);

  for _r in select e.value from jsonb_array_elements(_records) e loop
    _pid := case when jsonb_typeof(_r) = 'object' and jsonb_typeof(_r->'puzzleId') = 'string' then _r->>'puzzleId' end;
    _answers := case when jsonb_typeof(_r) = 'object' then _r->'answers' end;
    if _pid is null or _pid = any(_seen) or jsonb_typeof(coalesce(_answers, 'null'::jsonb)) <> 'array' then
      _rejected := _rejected + 1;
      continue;
    end if;
    _seen := _seen || _pid;
    select g.id, g.date, g.theme_title, g.questions into _g from wtf.games g
     where g.id = _pid and g.status = 'published' and g.date ~ '^\d{4}-\d{2}-\d{2}$' and g.date <= _released;
    if not found or jsonb_typeof(_g.questions) <> 'array' then
      _rejected := _rejected + 1;
      continue;
    end if;
    _total := jsonb_array_length(_g.questions);
    _n := jsonb_array_length(_answers);
    if _n = 0 or _n > _total then
      _rejected := _rejected + 1;
      continue;
    end if;
    _norm := '[]'::jsonb;
    _score := 0;
    for _i in 0 .. _n - 1 loop
      _a := _answers->_i;
      _choice := case when jsonb_typeof(_a) = 'object' and jsonb_typeof(_a->'chosenCategory') = 'string' then _a->>'chosenCategory' end;
      if _choice is null or _choice not in ('A', 'B') or coalesce(_a->>'questionIndex', '') <> _i::text then
        _norm := null;
        exit;
      end if;
      _correct := _choice = (_g.questions->_i->>'correctCategory');
      if _correct then _score := _score + 1; end if;
      _norm := _norm || jsonb_build_array(jsonb_build_object('questionIndex', _i, 'chosenCategory', _choice, 'correct', _correct));
    end loop;
    if _norm is null then
      _rejected := _rejected + 1;
      continue;
    end if;
    _completed := _n = _total;
    select r.id, r.completed, r.score, jsonb_array_length(r.answers) as answered into _existing
      from wtf.game_records r where r.player_id = _uid and r.puzzle_id = _pid for update;
    if not found then
      insert into wtf.game_records (player_id, puzzle_id, game_date, theme_title, score, total_questions, answers, completed, completed_at)
      values (_uid, _pid, _g.date, _g.theme_title, _score, _total, _norm, _completed, case when _completed then now() end);
      _added := _added + 1;
      _touched := _touched || _pid;
    elsif (_completed and not _existing.completed)
       or (_completed = _existing.completed and (_score > _existing.score or (not _completed and _n > _existing.answered))) then
      update wtf.game_records
         set answers = _norm, score = _score, total_questions = _total, completed = _completed,
             completed_at = case when _completed then now() end
       where id = _existing.id;
      _added := _added + 1;
      _touched := _touched || _pid;
    else
      _kept := _kept + 1;
    end if;
  end loop;

  insert into wtf.puzzle_favorites (player_id, puzzle_id)
  select distinct _uid, g.id
    from jsonb_array_elements(_favorites) f
    join wtf.games g on jsonb_typeof(f.value) = 'string' and g.id = f.value #>> '{}' and g.status = 'published'
  on conflict do nothing;
  get diagnostics _favs = row_count;

  perform wtf.recompute_player_stats(_uid);
  foreach _pid in array _touched loop
    perform wtf.rebuild_puzzle_stats_for(_pid);
  end loop;
  return query select 'imported'::text, _added, _kept, _rejected, _favs;
end;
$$;
revoke all on function wtf.import_device_history(jsonb, jsonb) from public, anon, authenticated;
grant execute on function wtf.import_device_history(jsonb, jsonb) to authenticated, service_role;
