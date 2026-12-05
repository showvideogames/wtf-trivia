# WTF staging move: WTF Trivia into the shared studio project

**Status: hosted-ready candidate, rehearsed on local fixtures only.** No hosted project, live site, real
content or real person has been read or changed by this work. The decision packet is
[`GO-NO-GO.md`](GO-NO-GO.md). Every hosted step in it needs the owner's separate approval.

**Device guests (no anonymous sign-ins):** `VITE_GUEST_MODE=device` keeps a guest's progress in the browser
and hands it to the account after a real sign-in, with server-side re-scoring
(`src/account/deviceProgress.js`, `deviceHandoff.js`, `wtf.import_device_history`). The candidate also
drops WTF's cascade from the shared identity and holds Delete account. Preview scope:
[`PREVIEW-APPROVAL.md`](PREVIEW-APPROVAL.md).

## Why

WTF Trivia occupies one of the studio's free Supabase project slots on its own. Moving it into the shared
studio project (which already hosts Rainbow Categories and the shared sign-in) frees that slot for studio
staging. That happens only **after** a verified cutover and a separate approval. The source is never
deleted by this work.

## What moves, and what never does

| Moves (explicit allow-lists) | Never moves |
|---|---|
| `public.games`: the 25 columns in `GAMES_COLUMNS` (`tools/staging-move/lib.mjs`): ids, slugs, dates, statuses, drafts, retired/archive rows, questions with their answers, timestamps exactly | auth users, identities, sessions (beta email users included) |
| The objects of the `wtf-images` bucket whose names pass `assetNameProblem` (images under safe paths) | players, plays, counters, favorites, accounts, admins, guest handoffs (personal scores and identifiers) |
| | `puzzle_stats`, `puzzle_favorite_counts` (derived from personal plays; rebuilt from plays, start at zero) |
| | `wtf_flags` (re-seeded off by the install) |

If the source has a column the allow-list doesn't know, the export stops: a new column can never be
dropped silently. At the destination, the import writes only `insert into wtf.games` (it never updates or
deletes rows); the upload writes only new `wtf-images` objects (`x-upsert: false`); the rebase updates only
the image fields.

## Targets: explicit, fail-closed

Every command names its target with a JSON file (`tools/staging-move/target.mjs` documents the format).
There is no default target.

- **Not on this machine = refused**, unless all of these hold:
  - `WTF_MOVE_HOSTED_TARGET=<label>` is exported **and** `--confirm-target <label>` is passed;
  - the target names its 20-letter `project_ref`, and its database host/user and storage origin
    (`https://<ref>.supabase.co`) belong to that project;
  - TLS is on (`sslmode` require/verify-ca/verify-full).
- **Secrets** (`password_file`, `service_key_file`): absolute paths, mode 0600, outside git or under
  `.runtime/`. They reach psql only through its environment (never argv) and are redacted from every error.
  No command prints a credential, a title, a clue or an answer: counts and fingerprints only.
- **The source is read-only twice over:** each export runs in **one** `REPEATABLE READ, READ ONLY`
  transaction, proven with `current_setting('transaction_read_only')` before any query, and only
  `SELECT`/`WITH` statements built by the tool are accepted. A source target may not carry a service key.
  Images come from the source by unauthenticated `GET` on public URLs only: no redirects, size-capped,
  each file checked against the listed size and ETag (MD5), then SHA-256'd.
- **The destination is checked before any step.** It is refused when it has `public.games` (WTF's own
  shape, i.e. the source), when it lacks the target's `expect_tables` (required for a hosted destination;
  proof that it is the shared project), or when it shares a label, storage origin or project with the
  export's source.
- **Writes need `--apply`.** Without it, `install`/`import`/`assets-upload`/`rebase`/`undo`/`rollback` are
  dry runs. Run directories must be new or empty (mode 0700, files 0600; inside the repository only under
  `.runtime/`). Nothing is ever overwritten.

## Commands (`node tools/staging-move/move.mjs …`)

| Command | Side | What it does |
|---|---|---|
| `export --source S.json --out DIR` | source, read-only | `games.jsonl`, `storage-objects.jsonl`, `manifest.json` (column plan, per-row and table fingerprints incl. hosted.mjs-compatible `legacy_md5`, referenced images) |
| `download-assets --source S.json --in DIR` | source, read-only GET | `assets/wtf-images/…` + `assets.json` (size, sha256 per file) |
| `install --dest D.json --in DIR [--apply]` | destination | the `wtf` schema (`wtf_namespace.generated.sql`); other games fingerprinted before and after |
| `import --dest D.json --in DIR [--apply]` | destination | the rows; repeatable; a differing existing row stops everything |
| `assets-upload --dest D.json --in DIR [--apply]` | destination | the files; repeatable; a differing existing file stops everything |
| `rebase --dest D.json --in DIR [--apply]` | destination | **mandatory before cutover**; see below |
| `verify --dest D.json --in DIR` | destination | content (modulo the recorded rebase) and files, byte for byte |
| `cutover-check --dest D.json --in DIR --browser-report R.json` | destination | **GO / NO-GO** (exit 0 / 2) |
| `undo --dest D.json --in DIR --receipt F [--apply]` | destination | reverses one receipt; strictly last first |
| `rollback --dest D.json [--apply] [--discard-destination-players]` | destination | removes everything WTF added; leaves an empty `wtf` schema |
| `audit-shared-auth --dest D.json` | destination, read-only | other games' policies/grants an anonymous WTF guest would also satisfy |

**Receipts.** Every applied write leaves `DIR/receipts/NNN-<op>.json`:
- what it wrote: rows with their md5, files with their sha256, or the rows a rebase changed;
- the destination's content fingerprint before and after;
- its undo.

`undo` reverses exactly that: deleted rows must still match, and deleted files must still match. Undo is
strictly LIFO: an import can't be undone while a rebase is on top of it, and files can't be removed while
content refers to them. An import whose puzzles have plays is not undone; that is `rollback`, with approval.

## The rebase is mandatory

Studio-uploaded images are stored as `<source>/storage/v1/object/public/wtf-images/<name>`. Until they are
rewritten, the moved game would still load images from the source, and the source could never be
repurposed. `rebase` rewrites only values that **start with** the source's storage prefix, in exactly the
app's image fields (`src/admin/publishImages.js` `listPuzzleImages`; a unit test keeps the two lists equal):

- `header_image` (home and archived-puzzle poster), `wide_image`, `silhouette_image` (Tomorrow teaser),
  `category_a_image`, `category_b_image`;
- `questions[].questionImage` (the prompt, **including dormant prompts kept while Picture Quiz is off**) and
  `questions[].imageUrl` (the reveal).

It never touches anything else:
- **external references:** any value not under the source prefix, e.g. an intentional outside reveal image;
- **provenance:** `questions[].originalImageUrl`, `imageSource`;
- **any other text.**

Inside the same transaction, it proves that undoing the rewrite reproduces every exported row's md5. If
not, it rolls back. Triggers are off, so `updated_at` and slugs stay. `cutover-check` is **NO-GO** until all
of these hold:
- a rebase receipt exists;
- no destination row mentions the source's storage origin anywhere;
- every rebased reference resolves at the destination to bytes whose SHA-256 equals the source's;
- external references are unchanged;
- every transferred file is present and byte-identical;
- a fresh-browser report (below) is clean.

## Fresh-browser evidence (`tools/staging-move/browser-check.mjs`)

Local destinations only. It builds the game against the destination, opens a **new** Chromium (new
context, no cache) and blocks the **source's storage origin in that browser alone**. It then plays as a
player:

- Home: the poster;
- Archive: wide art, or both category images when there is no wide art;
- an archived puzzle's page: its poster;
- today's puzzle to the score: category images and every reveal;
- the finished Home: wide art and the Tomorrow silhouette;
- a picture quiz: the prompt;
- Studio, with a made-up admin's local session.

Every slot in the destination content must arrive from the destination with HTTP 200 and render. **Any**
request to the old origin fails the check. A dormant prompt must not be shown. External images show up as
blocked non-local hosts, not as failures. Before the rebase, the same check fails (rehearsed as the
negative control).

**On-device Studio drafts (no-touch guard).** Drafts live only in the Studio device's browser, under
`wtf-editor-draft:<id>` (`src/admin/editorDraft.js`):
- **Not affected by the switch:** their keys don't depend on the project URL or schema, and the app's only
  bulk local-storage sweep removes `sb-*auth-token` keys alone (unit test).
- **Proven in the browser:** the check starts with made-up drafts in place and fails unless they are
  byte-identical at the end.
- **Not touched by any tool:** nothing in this tooling reads or writes a device.
- **Never cleared by the cutover plan:** see GO-NO-GO.md (same site origin, don't clear site data, the
  owner saves or copies drafts first).

## Rehearse it (local fixtures, synthetic content)

Needs Docker. Both stacks are disposable and separate from the repo's dev stack (556xx).

```bash
npm ci
node tools/staging-move/fixture.mjs src-start      # SOURCE fixture (558xx): WTF's shape, Storage on
node tools/staging-move/fixture.mjs dest-start     # DESTINATION fixture (557xx): shared auth + sentinels
npm run test:staging-move                          # 15 unit + 22 rehearsal checks (about 6 minutes)
node tools/staging-move/fixture.mjs src-stop
node tools/staging-move/fixture.mjs dest-stop
```

The rehearsal resets both stacks, loads synthetic content, image files and made-up people
(`tools/staging-move/synthetic.mjs`), writes local target files under `.runtime/staging-move/targets/`
(0600), then runs every command above in order. That includes the negative browser control before the
rebase, the GO gate after it, a full LIFO undo and redo, the game's own flows (guest, member, Studio
admin, guest-to-account, Delete account, link previews), the shared-auth audit and rollback. It ends by
proving the source's content, personal rows and stored files never changed.

## Files

| File | Role |
|---|---|
| `GO-NO-GO.md` | the decision packet: gates, exact shared-production changes, auth alternatives, rollback, WorkOS preview checklist |
| `wtf_namespace.generated.sql` | GENERATED (`tools/staging-move/build-namespace.mjs [--check]`, on a freshly reset dev stack): migrations 0001–0008 moved into `wtf` + the overlay |
| `wtf_shared_auth.sql` | overlay: schema grants, loose-file columns, flags row, namespaced `wtf_images_*` storage policies |
| `source-fixture/config.toml`, `dest-fixture/` | the two fixture stacks (destination: SYNTHETIC Rainbow/Cluevoyance sentinels, empty `wtf` placeholder) |
| `tools/staging-move/target.mjs` | targets, the hosted gate, secret handling, the read-only source transaction |
| `tools/staging-move/move.mjs` | the commands above |
| `tools/staging-move/browser-check.mjs` | the fresh-browser evidence |
| `tools/staging-move/fixture.mjs`, `synthetic.mjs` | fixture stacks, made-up content and people |
| `tests/staging-move/` | `unit.test.mjs` (no database) and `rehearsal.test.mjs` (both stacks) |
| `src/game/dbSchema.js` | the app's one change: `VITE_SUPABASE_DB_SCHEMA` (default `public`: requests unchanged) |

## What the shared-auth audit found

1. **Game-local code deleted the shared auth user.** Two functions delete the person's auth user:
   `import_guest_history()` (the emptied guest) and `delete_local_account()` (Delete account). In a shared
   project, that cascades into other games' rows. In `wtf` they remove WTF rows only, and the generator
   asserts that no function writes to `auth`. These are WTF's own functions in WTF's own schema: nothing in
   `auth` or in another game changes. Removing a studio identity stays the studio's separate, governed
   operation, and the rehearsal shows that it cascades cleanly through WTF's tables.
2. **Name collisions:** `public.accounts` and the RPC names exist in Rainbow. Everything WTF owns lives in
   `wtf`. No Rainbow object is reused, merged, repointed or altered.
3. **Storage policy names** are namespaced (`wtf_images_*`), so they neither collide with nor defer to
   another game's policies.
4. **Exposed schemas:** add `wtf` to the Data API only after the install. An exposed schema that doesn't
   exist breaks PostgREST for every game. Rollback leaves an empty `wtf` schema for this reason.
5. **Anonymous sign-ins are project-wide.** A WTF guest is an anonymous auth user, i.e. role
   `authenticated`. `audit-shared-auth` lists every other-game policy such a guest would also satisfy
   (the fixture's Rainbow leaderboard is the example). Device guests avoid it entirely; the destination
   fixture runs with anonymous sign-ins OFF.
8. **Identity cascade.** Another game's deletion of the shared identity (Rainbow's current behaviour) would
   have cascaded into WTF's rows. The candidate drops both foreign keys; WTF data of a removed identity is
   removed only by the studio's separately reviewed procedure. WTF's own Delete account is held
   (`wtf_flags.account_deletion`, off).
6. **Personal history does not move:** at cutover every browser starts as a new guest. This is a product
   decision.
7. **Pre-existing, unchanged:** `games` is readable by anyone, drafts included (`games_read_all`).

Rainbow's own migration conventions and Delete account were **not reviewed**: no Rainbow repository is
attached to or listed for this session, and none was added.
