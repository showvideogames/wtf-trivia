# WTF staging move: WTF Trivia into the shared studio project

**Status: candidate, rehearsed locally only.** Nothing here has been run against
a hosted project, the live site or real content. Every tool refuses non-loopback
addresses. Each hosted step below needs the owner's separate approval.

## Why

WTF Trivia occupies one of the studio's free Supabase project slots on its own.
Moving it into the studio's shared project (which already hosts Rainbow
Categories and uses the same shared sign-in) would free that slot for studio
staging. The slot is freed **only after** a verified cutover and a separate
approval. The source project is **never deleted** as part of this work.

## What moves, and what does not

| Moves (explicit allow-list) | Never moves |
|---|---|
| `games`: 25 columns (`tools/staging-move/lib.mjs` `GAMES_COLUMNS`), ids, slugs, dates, statuses, drafts, retired/archive rows, `created_at`/`updated_at` exactly | auth users, identities, sessions (beta email users included) |
| `wtf-images` files listed in the bucket (sha256-checked) | `players`, `game_records`, `player_stats`, `puzzle_favorites` (personal scores and history) |
| | `accounts`, `admins`, `guest_handoffs` |
| | `puzzle_stats`, `puzzle_favorite_counts` (derived from personal plays; they are rebuilt from plays and start at zero) |
| | `wtf_flags` (the destination install re-seeds it, switched off) |

If the source has a column the allow-list doesn't know, the export stops. A new
column can never be dropped silently. The list includes `wide_image` and
`silhouette_image`, which the hosted project got from the loose files
`supabase/wide_artwork.sql` and `supabase/silhouette_artwork.sql`, not from a
migration.

## Files

| File | Role |
|---|---|
| `supabase/staging-move/wtf_namespace.generated.sql` | GENERATED: the schema migrations 0001–0008 leave, moved into its own schema `wtf`, plus the overlay. `node tools/staging-move/build-namespace.mjs [--check]` (needs the local stack freshly reset with `npm run db:reset`) |
| `supabase/staging-move/wtf_shared_auth.sql` | hand-written overlay: schema grants, optional columns, flags row, namespaced `wtf_images_*` storage policies |
| `supabase/staging-move/dest-fixture/` | the destination fixture stack: `config.toml` (ports 557xx, `wtf` exposed, storage on) and `studio_shared_fixture.sql` (SYNTHETIC Rainbow/Cluevoyance sentinels with the colliding names, plus an empty `wtf` placeholder) |
| `tools/staging-move/move.mjs` | `export`, `assets`, `install`, `plan` (dry run), `import --apply`, `verify`, `assets-upload`, `rebase`, `rollback` |
| `tools/staging-move/fixture.mjs` | starts/resets the destination stack; turns the repo's local stack into the synthetic source |
| `tools/staging-move/synthetic.mjs` | the made-up `fx-` content, people and image files (not the repo seed, not real content) |
| `tools/staging-move/browser-check.mjs` | a local production build pointed at the destination, driven in Chromium; every non-loopback request is blocked |
| `tests/staging-move/` | `unit.test.mjs` (no database) and `rehearsal.test.mjs` (both stacks) |
| `src/game/dbSchema.js` | the app's one change: `VITE_SUPABASE_DB_SCHEMA` (default `public`, so requests are byte-identical) adds PostgREST `Accept-Profile`/`Content-Profile`; `api/puzzle.js` reads `SUPABASE_DB_SCHEMA` |

## Rehearse it

Needs Docker. Both stacks are local and disposable.

```bash
npm ci
npm run db:start                                   # SOURCE stack (556xx)
node tools/staging-move/fixture.mjs dest-start     # DESTINATION fixture stack (557xx)
npm run test:staging-move                          # unit + full rehearsal (about 1 minute)
node tools/staging-move/browser-check.mjs          # daily, archive, quiz/share links, Studio, in Chromium
npm run db:reset                                   # give the source stack its seed back
node tools/staging-move/fixture.mjs dest-stop
```

The rehearsal replaces the source stack's seed with the synthetic fixture and
adds made-up people with personal rows (a beta email user, a guest, a member, an
admin). It resets the destination stack to the bare shared fixture and adds made-up
Rainbow-only, Cluevoyance-only and shared people. Then it runs, in order: export,
asset checks, install, dry run, import, repeat import, tamper/conflict refusals,
asset upload and byte checks, isolation, personal-data exclusion, Data API reads,
link previews, guest/member/admin flows, guest handoff, Delete account, studio-level
deletion, URL rebase, rollback, and a full repeat after the rollback.

## What the shared-auth audit found (and what the candidate does about it)

1. **Game-local code deleted the shared auth user.** `import_guest_history()`
   deletes the emptied guest's auth user, and `delete_local_account()` (Delete
   account) deletes the person's auth user. In a shared project, that one
   statement cascades into Rainbow's `accounts`/scores and Cluevoyance's rows. The
   control test shows it inside BEGIN…ROLLBACK on the synthetic sentinels. In `wtf`,
   both functions remove only WTF's rows. The generator asserts that no function
   writes to `auth`. Removing a studio identity is the studio's **separate,
   governed operation**: the rehearsal shows that deleting an auth user cascades
   cleanly through every WTF table and rebuilds community stats.
   *Trade-off:* emptied anonymous guests now stay in auth until that studio cleanup runs.
2. **Name collisions.** `public.accounts` and the RPC names (`ensure_account`,
   `delete_my_account`, …) exist in Rainbow. Everything WTF owns lives in `wtf`.
   Rainbow's tables are not reused, merged or repointed.
3. **Storage policy names.** WTF's old policies ("Anyone can read images",
   "Admins can upload images") were created `if not exists`. In a shared project,
   another game's policy with the same name would make WTF silently skip its own.
   The candidate's policies are `wtf_images_read/admin_insert/admin_update/admin_delete`.
4. **The Data API's exposed schemas can take every game down.** PostgREST
   refuses to load its schema cache (for the whole project) while an exposed
   schema does not exist. Seen on the fixture stack. **Order:** install `wtf` first,
   then expose it. On rollback, the empty `wtf` schema stays until `wtf` has been
   removed from the exposed list.
5. **Personal history does not move** (as required). At cutover, every browser
   becomes a new guest on the new project: streaks, plays, favorites and accounts
   start empty, and crowd stats start at zero. This is a product decision for the
   owner (announce it, or plan a separately approved, per-person opt-in transfer
   later).
6. **Image addresses embed the source host.** Uploaded images are stored in
   content as `<source>/storage/v1/object/public/wtf-images/…`. Until those are
   rewritten, the moved game still loads its images from the source project, so
   the source **cannot be repurposed**. `move.mjs rebase` rewrites only that
   origin (columns and `questions[].questionImage`), with triggers off. It is
   proven reversible: undoing it in a query must reproduce the export's fingerprint.
   It changes stored content strings, so it needs the owner's approval.
7. **Pre-existing, not changed:** `games` is readable by anyone, drafts and
   future-dated quizzes included (`games_read_all`, 0003). The candidate keeps that
   behaviour exactly. Flagged for a separate decision.
8. **Not auditable from this repository:** Rainbow's own Delete account. If it
   deletes the auth user, deleting a Rainbow account would also remove that
   person's WTF rows (through the cascade from `auth.users`). Check this in
   Rainbow's code before cutover.

## The real move (each step a separate approval; none of this has been run)

1. **Freeze**: no Studio edits during the window.
2. **Source snapshot** (read-only, already exists): `node tools/hosted.mjs counts --out <dir>`, `inventory --out <dir>`.
3. **Source export** (read-only): needs a small approved addition to `tools/hosted.mjs`: run the SQL of
   `exportSql()` and `fingerprintSql()` from `tools/staging-move/` through its read-only `query()`, and write
   `games.jsonl` + `manifest.json` in this tool's format. Image **bytes** are not downloaded by any tool yet:
   an approved read-only download of the listed `wtf-images` objects is needed, then `move.mjs assets`.
   Keep the export in `.runtime/` (git-ignored); it holds unreleased answers and never goes into git,
   a pull request or a chat.
4. **Destination install**: `move.mjs` is loopback-only by design. Applying
   `wtf_namespace.generated.sql` to the shared project needs an approved remote mode
   (or the SQL editor) with the isolation snapshot taken before and after.
5. **Import / verify / assets-upload** against the destination, the same way. `verify` also checks the
   per-row `legacy_md5` against the step-2 `counts.json` (equal to hosted.mjs's `row_md5` when the column
   order matches the inventory).
6. **Preview deployment** pointed at the destination (Vercel preview env only); browser-check equivalent by hand.
7. **Switch** production env vars (below), redeploy, smoke test.

### Remaining hosted configuration (destination project)

- Data API → exposed schemas: add `wtf` **after** step 4 (finding 4). Keep `extra_search_path` as is.
- Auth → anonymous sign-ins **on**. This is a project-wide setting, so confirm it is acceptable for Rainbow.
- Auth → Site URL / redirect allow-list: add `https://whatthefudge.gg/auth/callback` (and the preview origins).
  The Site URL is shared; leave Rainbow's.
- The `custom:platform` provider is already there (shared). The WorkOS application must allow the
  destination project's `/auth/v1/callback`.
- Storage: `wtf-images` and its 4 `wtf_images_*` policies come from the install. Check that the per-file size
  limit allows Studio's uploads.
- Admin grant (after the owner's first sign-in to WTF on the destination):
  `insert into wtf.admins (user_id) select user_id from wtf.accounts where global_user_id = 'user_…';`
- Vercel (Production, then Preview): `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` → destination;
  `VITE_SUPABASE_DB_SCHEMA=wtf`; `SUPABASE_DB_SCHEMA=wtf` (or rely on the VITE name) for `api/`.
- `wtf_flags.beta_editing` starts off at the destination; switching it on is the owner's call.

## Rollback

- **Before the switch:** the source is untouched (the rehearsal proves the source content and every personal
  row are byte-identical before and after). Remove the destination copy with `move.mjs rollback`: it deletes
  the `wtf-images` files, bucket and policies and every object in `wtf`, leaves an empty `wtf` schema, and
  checks that every other game's rows, auth users, buckets, policies and functions are identical. It refuses
  while WTF player rows exist unless `--discard-destination-players` is given with approval.
- **After the switch:** put the Vercel env vars back to the source values (or use Vercel's instant rollback to
  the recorded production deployment). The source still holds everything as of the freeze. Plays and Studio
  edits made on the destination after the switch are not carried back: list them first
  (`move.mjs verify` against the pre-switch manifest shows changed and extra ids) and decide.

### How to verify the old rollback before any switch

1. Record the current production deployment id and the source's `hosted.mjs counts --out pre/` snapshot.
2. Do steps 3–6 against the destination with production untouched. Production must still read the source,
   and `hosted.mjs counts --out mid/` + `compare pre/counts.json mid/counts.json` must report identical.
3. On a Vercel **preview**, flip the env vars to the destination and back. Each time, confirm which project the
   preview reads (Network tab: host and `Accept-Profile: wtf`).
4. Rehearse the destination `rollback` on the destination itself, then re-install and re-import (the
   rehearsal's last two tests do this locally), so both directions have been exercised before the real switch.

## Freeing the slot for studio staging (later, separate approvals)

Only after: the cutover is verified (`verify` ok, images rebased with approval or otherwise not served by the
source), the game has run on the destination for an agreed period with no rollback, and the owner approves.
Then:

1. Take a final read-only snapshot and export of the source (`hosted.mjs counts/export/inventory`) and store it
   off-project.
2. **Pause** the source project (do not delete it). A paused free project can be resumed if a rollback is ever
   needed.
3. Create or resume the studio staging project in the freed slot. It is a separate project with its own keys;
   nothing in this repository points at it.
4. Deleting the source is a further decision, outside this work.

## Verified here vs. not verified

Verified on local stacks (Supabase CLI images, Postgres 17, GoTrue, PostgREST, Storage): everything in
`tests/staging-move/rehearsal.test.mjs` and the browser check (daily, archive, `/quiz/<slug>`, `/s/<code>`,
Studio dashboard with a made-up admin session, every Data API call carrying `Accept-Profile: wtf`).

**Not verified:** anything hosted. That includes the real content's size, shape and column order, the real
destination's other games (only synthetic sentinels with the colliding names), hosted Postgres or PostgREST
versions, hosted auth/WorkOS settings, real image byte downloads, the `custom:platform` round trip in a browser
(not automatable; the admin session came from the local GoTrue password grant), Vercel functions as deployed
(the handlers were called directly), and Rainbow's own deletion code.
