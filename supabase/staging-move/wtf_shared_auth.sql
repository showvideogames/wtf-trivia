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
