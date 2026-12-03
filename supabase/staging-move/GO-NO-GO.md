# WTF move to the shared studio project: go/no-go packet

> **Update (device guests):** the preview no longer needs anonymous sign-ins. Option B in §4 is now built
> (`VITE_GUEST_MODE=device`), the WTF↔identity cascade is removed, and Delete account is held. The small,
> preview-only scope to sign off is [`PREVIEW-APPROVAL.md`](PREVIEW-APPROVAL.md).

> **Synthetic protected preview:** approved by the founder. Its package and exact procedure are in
> [`preview/README.md`](preview/README.md). The stock installer stays blocked by the defensive review.

> **Sign-in (member, Studio admin, guest handoff):** not isolatable in the shared project (evidence and the
> isolated alternative: [`signin/README.md`](signin/README.md)); nothing was opened there.

**Decision today: NO-GO for any hosted step outside that synthetic preview.** The tooling is ready and rehearsed on local fixtures; the
hosted run needs the approvals and decisions below. Nothing hosted has been read or changed.

## 1. Gates

| # | Gate | Status |
|---|---|---|
| G1 | Tooling: read-only export, GET-only image download, install/import/upload/rebase with receipts, verify, cutover-check, undo, rollback | ✅ rehearsed locally (14 unit + 20 rehearsal checks) |
| G2 | Owner decisions in §3 (anonymous sign-ins, fresh start for players, sign-in provider, mandatory rebase) | ⛔ needed |
| G3 | Rainbow's owner reviews `audit-shared-auth` output and Rainbow's own Delete account | ⛔ needed (no Rainbow repo in this session) |
| G4 | Approved read-only source run: `export` + `download-assets`; counts and `id_fingerprint` match a fresh `tools/hosted.mjs counts` snapshot; `assets_excluded` empty or accepted | ⏳ hosted |
| G5 | Approved destination run: `install`, `import`, `assets-upload`, `verify` all clean; isolation unchanged at each step | ⏳ hosted |
| G6 | `rebase --apply` (mandatory), then `cutover-check` **GO**, with browser evidence from a Vercel **preview** (§6) | ⏳ hosted |
| G7 | Studio drafts on the owner's device saved or copied (§7) | ⏳ owner |
| G8 | Rollback verified before the switch (§8) | ⏳ hosted |

**NO-GO if any of these is true:**
- any gate is not ✅;
- source counts or fingerprints move during the freeze;
- `cutover-check` says NO-GO;
- the audit lists an other-game policy open to any signed-in user that its owner hasn't accepted;
- any destination row still names the source's storage origin.

## 2. Exact changes to shared production (all need approval; none made)

**Destination (shared) project:**
1. **SQL:** `supabase/staging-move/wtf_namespace.generated.sql`
   (sha256 `2b8fa38618824caf75e598944a87c319a7ff42bf6088339875d340d6f79332aa`), one transaction, through
   `move.mjs install`. It creates schema `wtf` and inside it 11 tables, 36 functions, 18 policies and
   8 triggers. Outside `wtf` it does only this:
   - one `storage.buckets` row, `wtf-images` (public);
   - four `storage.objects` policies named `wtf_images_read`, `wtf_images_admin_insert`,
     `wtf_images_admin_update`, `wtf_images_admin_delete`;
   - **no** foreign key to `auth.users`: the overlay drops the two cascades the migrations create, so
     another game's deletion of the shared identity never deletes WTF rows (PREVIEW-APPROVAL.md).

   No change to `auth`, to `public`, or to any other game's object. No `auth` writes anywhere (asserted
   by the generator and unit tests).
2. **Data:** `wtf.games` rows (insert only) and the `wtf-images` files (new objects only).
3. **Rebase:** updates image fields of `wtf.games` at the destination only.
4. **Data API:** add `wtf` to the exposed schemas, **after** step 1. Never before: an exposed schema that
   doesn't exist breaks the API for every game.
5. **Auth (project-wide; see §4):** anonymous sign-ins ON. Plus additive redirect allow-list entries:
   `https://whatthefudge.gg/auth/callback` and `https://wtf-trivia.vercel.app/auth/callback`, and the
   preview origin's while testing. The Site URL stays Rainbow's.
6. **One row:** the owner's admin grant in `wtf.admins`, after their first sign-in there.

**Vercel (WTF project):** `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` → destination;
`VITE_SUPABASE_DB_SCHEMA=wtf` (the `api/` functions read the same name, or `SUPABASE_DB_SCHEMA`). Preview
scope first, production at the switch.

**WorkOS:** none if WTF uses the destination's existing `custom:platform` provider (§3c); otherwise only an
additive redirect URI.

**Source project:** nothing. It is only read, in a read-only transaction. Pausing it is a later, separate
decision (§9).

## 3. Decisions for the owner

a. **Anonymous sign-ins on the shared project**: choose from §4.

b. **Players start fresh.** Personal plays, streaks, favorites and accounts don't move (they are excluded by
   design), and crowd stats restart at zero. Announce it, or approve a separate, opt-in per-person transfer
   later.

c. **Sign-in provider.** The project has one `custom:platform` provider configuration. Reusing the
   destination's means WTF signs in through the application Rainbow already uses. The WorkOS user id is
   the same, so the accounts link; but the sign-in screen's branding is that application's. A separate WTF
   provider would be a further project-level auth change.

d. **Rebase approval.** It rewrites stored image addresses (only the origin, only image fields). It is
   mandatory for freeing the slot and proven reversible.

## 4. Anonymous sign-ins: alternatives to a blind project-wide change

A WTF guest is an anonymous auth user. In the shared project that means role `authenticated`, which other
games' policies may treat as "a signed-in player".

| Option | Shared change | Trade-off |
|---|---|---|
| A. Turn anonymous sign-ins on only after `audit-shared-auth` is reviewed. Each other-game policy marked "ANY signed-in user" is accepted as harmless, or tightened by **its owner** (e.g. adding `not coalesce((auth.jwt()->>'is_anonymous')::boolean, false)`). | One project-wide toggle; other games change only by their owners' choice | Shared anonymous rate limit and monthly-active-user count (check the plan's limits) |
| **B (built; recommended for the preview).** Keep anonymous sign-ins off. Device guests keep their progress in the browser; after a real sign-in, `wtf.import_device_history` adds it with server-side re-scoring | None in auth | Guests' finishes reach other players' crowd numbers only after they sign in and add them |
| C. Don't move WTF | None | No slot freed |

## 5. Run order (each line a separate approval; hosted runs export `WTF_MOVE_HOSTED_TARGET=<label>` and pass `--confirm-target <label>`)

1. Freeze Studio edits. Take `tools/hosted.mjs counts --out <dir>` (read-only, existing).
2. Write `source.json`: role `source`, the project's ref, `sslmode: require`, a 0600 password file. A
   dedicated read-only database role is better still, but creating it is itself a hosted change and is
   optional, since the tool enforces read-only.
3. `export --source source.json --out .runtime/move-<date>`, then `download-assets` into the same directory.
   Compare the counts with step 1.
4. **Hand off the run directory securely** (it holds real content, unreleased answers included):
   - It never goes into git, a pull request, an issue, a chat or an artifact.
   - Feed the directory as-is to the studio's existing encrypted backup tooling. That tooling is not in
     this repository, and this tool never creates, reads or stores encryption keys.
   - Verify the backup by restoring it and checking `games_jsonl_sha256`, `assets.json` sha256s and
     `assets_fingerprint` against the manifest.
   - Then the operator may remove the local plaintext copy.
5. Write `destination.json`: role `destination`, `expect_tables` naming two or more Rainbow tables, 0600 password and
   service-key files. Run `audit-shared-auth` and share the output with Rainbow's owner (G3).
6. `install --apply`, then add `wtf` to the exposed schemas.
7. `import --apply`, `assets-upload --apply`, `verify`.
8. `rebase --apply`, then the preview check (§6), then `cutover-check --browser-report …` → **GO** required.
9. Switch the production env vars; keep the previous deployment for instant rollback; smoke test.

## 6. Preview-only checks (sign-in included), and their rollback

Browser checks against hosted services are done **by a person**, never by automation from this repository.

**Images, on a Vercel preview pointed at the destination:**
1. Open a fresh incognito window.
2. In DevTools → Network, block the request domain `<source-ref>.supabase.co`.
3. Visit, in order:
   - Home: the poster;
   - Archive: cards;
   - an archived puzzle's page: its poster;
   - today's puzzle, played to the score: category images and every reveal;
   - the finished Home: wide art and the Tomorrow silhouette;
   - a picture quiz: the prompt;
   - Studio.
4. Expect: no failed image, and zero requests to the blocked domain. Record the result in the
   `--browser-report` format, or attach it to the decision.

**WorkOS sign-in, on the same preview only:**
1. Add the preview origin's `/auth/callback` to the destination's redirect allow-list (additive).
2. Sign in. Expect `ensure_account` ok, a new `wtf.accounts` row for the same WorkOS id, and no change to
   that person's Rainbow rows.
3. Sign out (local only). Sign in again.
4. As a guest, play, then sign in and choose "Add my progress": the guest's rows move, and the auth user
   remains.
5. After the admin grant, the owner sees the Admin gear and saves a **draft** in Studio. Delete that test
   draft afterwards.

**Rollback of the preview checks:**
1. Remove the preview redirect URL.
2. Remove the preview env vars.
3. If a WorkOS redirect URI was added, remove it.
4. Use `move.mjs rollback` if the destination copy is abandoned.

Production is untouched throughout.

## 7. On-device Studio drafts (no-touch guard)

Drafts exist only in the owner's Studio browser (`wtf-editor-draft:<id>`).
- **Unchanged by the move:** the move tools never touch a device. The new build keeps them (their keys
  don't depend on the project, and the browser check proves byte-identical drafts survive).
- **Same origin:** the switch keeps the same site origin (`whatthefudge.gg`), so drafts stay visible there.
  A preview is a different origin and simply doesn't see them.
- **Before the switch:**
  - the owner saves (or copies) every draft they want kept;
  - **don't clear site data** on that device;
  - don't use "Discard device copy" during the cutover window.

## 8. Rollback, and verifying it before any switch

- **Before the switch:** the source is untouched. Undo receipts last-first, or `rollback --apply`. Either
  way, other games are fingerprinted before and after.
- **After the switch:** restore the previous Vercel deployment (instant rollback) or the env vars. Plays
  and edits made on the destination after the switch don't carry back; list them with `verify` first.
- **Verify before switching:**
  1. Record the production deployment id and a `hosted.mjs counts` snapshot.
  2. After steps 3–8, take a second snapshot. `hosted.mjs compare` must report identical (the source didn't move).
  3. On a preview, flip the env vars to the destination and back. Confirm each time which project is read.
  4. Run the destination undo chain once and redo it (rehearsed locally) before the real switch.

## 9. Freeing the slot (later; separate approvals)

Only after G1–G8 pass, the switch has held for an agreed period, and the owner approves:
1. Take a final read-only snapshot and export, stored through the encrypted backup.
2. **Pause** (don't delete) the source; it can be resumed if a rollback is ever needed.
3. Create or resume studio staging in the freed slot.

Deleting the source is a further decision.

## 10. Not verified

**Not verified here:** anything hosted. Specifically:
- the real content's size, shape and column order;
- real image downloads;
- the real destination's other games (only synthetic sentinels with the colliding names);
- hosted Postgres, PostgREST and Storage versions;
- hosted auth and WorkOS settings and the real sign-in round trip;
- Vercel functions as deployed;
- Rainbow's code and migration conventions;
- the studio's encrypted backup tooling.
