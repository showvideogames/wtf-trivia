# Preview-only approval scope: WTF on the shared project, without anonymous sign-ins

> **Superseded for the approved SYNTHETIC preview:** use the corrective package and procedure in
> [`preview/README.md`](preview/README.md). It covers schema `wtf` only, fixture rows only, the bucket
> via the Storage API, bounded single-transaction SQL and catalog-only checks. The stock installer and the
> real-content import below are **not** part of the synthetic preview. They remain for a later,
> separately approved real move after the defensive review's findings are resolved.

**What this approves:** one Vercel **preview** of WTF reading WTF's own `wtf` schema in the shared studio
project.
- **Guests are device guests:** no anonymous sign-ins, so the project-wide auth setting stays as it is.
- **Not included:** production, the source project, other games, and any account deletion.

Everything below was rehearsed on local fixtures only (fictional rows and identities). See the evidence in
`supabase/ops/evidence/staging-move/`.

## How WTF plays without anonymous sign-ins (`VITE_GUEST_MODE=device`)

| | Device guest (preview) | Signed-in account |
|---|---|---|
| Daily, archive, quiz/puzzle/share links, Results | as today; puzzles, crowd stats and favorite totals read with the public key | as today |
| Own plays, resume after refresh, streak, Stats, favorites | in this browser (`wtf-device-progress:v1`); Stats shows the existing line "All stored on this device. Play every day!" | on the account, as today |
| Crowd numbers ("You beat N%") | the server's numbers plus the guest's own finish, in its own Results only | the server's numbers, as today |
| Server writes | **none**; the public key can write nothing personal (tested) | as today, own rows only |
| After signing in | the existing "Bring your progress with you?" prompt, once per account. **Add my progress** sends puzzle ids and chosen categories only to `wtf.import_device_history`, which accepts only released, published puzzles, **re-scores every answer from the puzzle**, keeps the better play, recomputes counters and crowd stats, and is idempotent. **Start fresh** sends nothing | |

Not synced until the guest adds its progress:
- other players' crowd numbers;
- Archive play counts and Hardest/Easiest;
- the server's favorite totals.

Another browser, or cleared site data, is a different guest; that is also true of today's anonymous
guests. Studio and the admin gate are unchanged: writes still need a WTF admin account.

## Studio-wide account handling stays gated (isolation first)

- Rainbow's current deletion (reviewed independently at `972c1d5`) deletes the shared auth identity.
  - **The cascade is removed:** the candidate no longer ties any WTF row to the identity's lifetime (the two
    `ON DELETE CASCADE` foreign keys are dropped). Another game's deletion can't delete WTF data. That
    person's WTF rows stay, unreachable, until a **separately reviewed studio-wide deletion procedure**
    removes them on purpose (`wtf.delete_local_account`, service role only).
  - **What it still means for that person:** a Rainbow deletion still ends their sign-in everywhere. That is
    part of the studio review, not of this preview.
- **WTF's own Delete account is held.** `wtf.delete_my_account` refuses and deletes nothing while
  `wtf_flags.account_deletion` is off, which is the default. Turning it on is not part of this approval.
- **Nothing was exercised against shared identities.** Neither this work nor its tests deletes an auth
  identity or exercises cross-game deletion. The isolation is proven by catalog checks and by WTF-only flows.

## Exactly what this approval allows (hosted; each run with `WTF_MOVE_HOSTED_TARGET` + `--confirm-target`)

1. **Shared project, `wtf` schema only:**
   - `move.mjs install --apply` with `wtf_namespace.generated.sql` (sha256
     `2b8fa38618824caf75e598944a87c319a7ff42bf6088339875d340d6f79332aa`). Outside `wtf` it touches only the
     `wtf-images` bucket row and its four `wtf_images_*` storage policies. It creates no foreign key to
     `auth.users` and no `auth` writes.
   - `import --apply`, `assets-upload --apply` and `rebase --apply` from the verified backup's run directory.
   - `verify` and `cutover-check`.
2. **Data API:** add `wtf` to the exposed schemas, **after** step 1.
3. **Auth:** add **one** redirect URL, the preview origin's `/auth/callback`, only if sign-in is tested on
   the preview. **Anonymous sign-ins stay OFF.** The Site URL, providers, WorkOS and rate limits are unchanged.
4. **Vercel, Preview scope of one branch only:**
   - `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` → shared project;
   - `VITE_SUPABASE_DB_SCHEMA=wtf` and `VITE_GUEST_MODE=device`;
   - `SUPABASE_DB_SCHEMA=wtf` for `api/`.

**Not allowed by this approval:**
- the production env or deployment;
- any change to the source project (it stays live and untouched);
- turning on anonymous sign-ins or `account_deletion`;
- any Rainbow or Cluevoyance object;
- pausing or deleting anything;
- spend.

## Checks on the preview (by a person)

1. **Fresh incognito window, old storage blocked:** in DevTools, block `<source-ref>.supabase.co`, then
   play today's puzzle.
   - Refresh mid-game: it resumes.
   - Finish: Results, share and the finished Home; refresh keeps it all.
   - Stats shows "All stored on this device."
   - In the Network tab: no request to `/auth/v1/signup` and no failed image.
2. **Sign in (WorkOS, preview only)** and choose "Add my progress". Then:
   - the score shown equals the one played;
   - a second sign-in on the same browser doesn't ask again;
   - the person's Rainbow progress is unchanged.
3. **Studio:** the owner's admin account lists every quiz and saves a test draft, deleted afterwards. A
   non-admin can't save.
4. **Rainbow (neighbor game):** an ordinary sign-in and play still work, and its leaderboard and scores
   still show.

## Rollback (all reversible; production never involved)

1. Remove the preview env vars and redeploy the preview; remove the preview redirect URL.
2. Remove `wtf` from the exposed schemas. Then, if abandoning, `move.mjs undo` the receipts last-first, or
   `move.mjs rollback --apply`. Rollback refuses while WTF player rows exist unless discarding them is
   approved, and leaves an empty `wtf` schema.

The source project is untouched throughout, so there is nothing to restore there.

## Wording for the owner to approve

Device mode adds **no new player-facing copy**: it reuses the existing guest Stats line, the existing
"Bring your progress with you?" prompt, and the existing handoff toasts and errors. The **one** new
sentence appears only if someone presses Delete account while deletion is held (shown as the error
toast):

> Deleting a WTF Trivia account is paused while studio-wide account handling is reviewed. Nothing was deleted.

## Sign-off

- [ ] Device guests on one preview (no anonymous sign-ins)
- [ ] Steps 1–4 above on the shared project, `wtf` schema only
- [ ] The held-deletion sentence (or replacement wording)
- [ ] Studio-wide account deletion stays out of scope until its own review
