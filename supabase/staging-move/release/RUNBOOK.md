# What The Fudge live cutover onto the shared studio database, and its rollback

**What this is:** the runnable, guarded package that moves the **live site** (`whatthefudge.gg`) from
WTF's own Supabase project ("old project") to schema `wtf` in the shared studio project ("shared
project").
- **Rehearsed locally, end to end:** fictional content, `npm run test:staging-move:release`, 11 of 11 (after
  the independent review's fixes; evidence note `supabase/ops/evidence/staging-move/release-review-fixes-2026-12-03.md`).
- **Not yet run anywhere hosted.**
- **The old project is only ever read.** It stays untouched and available; nothing here deletes it,
  pauses it or frees its slot.

| | Exact |
|---|---|
| Live baseline | Vercel Production deployment of **`5f6fa1ce82ce43cca0f09c474e9a8f16f9f5be2b`** (GitHub deployment `8219962693`, success 2026-12-02T07:55Z; = `origin/main`). `release.mjs baseline` re-reads it |
| Candidate | the commit that contains this runbook; a **fast-forward** of the baseline (no conflicts). App changes: device guests (`VITE_GUEST_MODE`), schema header (`VITE_SUPABASE_DB_SCHEMA`), validated handoff, with their tests |
| Release SQL | `R0001_wtf_release_schema.sql` + `.down.sql`, pinned in `MANIFEST.json` (sha256 in the commit's evidence note) |
| Tools | `tools/staging-move/release.mjs` (this package), reusing `move.mjs` (export, download, import body, rebase body, upload, verify, cutover gate) and `preview.mjs` (retiring the synthetic preview) |
| Already passed | migration rehearsal, preview package, isolated sign-in (mock identity), device-guest journey, cutover gate. The operator's real WorkOS rehearsal is running separately |

## Guards built into every write

- **Gates file** (`gates.template.json`, format 2):
  - the three **recorded decisions**;
  - **the one founder approval**, bound by SHA-256 to the exact text in `FOUNDER-APPROVAL.md`;
  - the three **operator gates** (Studio freeze, Rainbow owner's review, production freeze);
  - the binding to **this commit**, **this release package** and the baseline deployment (which must be an
    ancestor of this commit);
  - `rollback_discard`: the founder's **separate** approvals to discard players' rows or post-switch Studio
    edits in a switch-back (`false` until signed; `--discard-players` / `--discard-content` refuse without
    them).

  Fixture-signed gates are refused for hosted targets. Hosted steps need the gates file **for dry runs
  too**, and refuse a checkout with uncommitted changes (they run the committed tools and package only).
- **Hosted confirmation:** a target file (0600 secrets, `project_ref`, TLS, `expect_tables` naming Rainbow
  tables), plus `WTF_MOVE_HOSTED_TARGET=<label>` and `--confirm-target <label>`.
- **Dry run by default:** without `--apply`, each step runs the exact bytes inside a rolled-back
  transaction.
- **SQL bounds:** one transaction per step, `lock_timeout 3s`, a statement timeout, an in-transaction proof
  that **catalog metadata outside `wtf` did not change** (no other game's rows and no auth rows are ever
  read), and the **receipt row** (`wtf.release_receipt`, with a digest of `wtf.games`) in the same
  transaction. The proof covers schemas, relations, columns, defaults, constraints, triggers, indexes,
  policies, functions (source, security settings, owner, grants), owners, schema and default privileges,
  roles, memberships, role settings, event triggers and publications. Intent is logged before each step and
  the result after (`release-log.jsonl`). Errors are logged without DETAIL/CONTEXT lines or key values, which
  can quote puzzle content.
- **Who may run what:** R0001 asserts, inside its transaction, the exact wtf functions the public and
  signed-in roles may run (`MANIFEST.json`: `anon_execute`, `authenticated_execute`). A project-wide default
  privilege that would widen that (for example letting the public look up a shared user's email) fails the
  install.
- **R0001 refuses unless:** schema `wtf` is empty (the synthetic preview must be retired first), and the
  target is not WTF's own project (`public.games` absent).
- **R0001 down refuses while:** anything **outside** `wtf` depends on a `wtf` object (so `DROP SCHEMA …
  CASCADE` can only remove WTF's own objects); WTF player rows exist (unless `--discard-players`, signed);
  `wtf.games` differs from the last receipt, i.e. Studio edits after the switch (unless
  `--discard-content`, signed, after `export-shared`).
- **Content and files:** the import never overwrites; files are never overwritten; the bucket is created
  through the Storage API (no Storage SQL).
- **What R0001 never creates:** a foreign key to `auth.users`, an account-deleting function, the
  anonymous-guest handoff, or Auth/Storage DDL. Delete account is held (approved sentence). The public reads
  published games only; admins read and write everything.

## Who does what

| Step | Who | Writes? |
|---|---|---|
| 0. The founder approval (`FOUNDER-APPROVAL.md`) | **Deb** | — |
| 1–3. Freeze, snapshot, read-only checks | **Operator**, with Deb's freeze | no |
| 4. Export from the old project | **Operator** | no (read-only transaction + GET) |
| 5. Retire the synthetic preview | **Operator** | shared project, `wtf` only |
| 6–7. Install, files, content, rebase, verify | **Operator** | shared project, `wtf` + `wtf-images` only |
| 8. Preview check of the candidate | **Operator / Deb**, by hand | Vercel **Preview** env |
| 9. Auth redirect entry | **Operator** (dashboard) | shared Auth config (approved gate) |
| 10a. New code live on the **old** database | **Deb** (merge) | Vercel Production (nothing visible changes) |
| 10b. Production switch | **Deb** (approves) + operator (env, one redeploy of 10a) | Vercel Production |
| 11. Smoke | **Operator** | no |
| R. Rollback | **Operator** | Vercel Instant Rollback (the 10a deployment) |

## Procedure (exact commands; `<label>` is the shared project's target label)

```bash
export WTF_MOVE_HOSTED_TARGET=<label>; R="node tools/staging-move/release.mjs"; M="node tools/staging-move/move.mjs"
```

```bash
RUN=.runtime/release-$(date -u +%Y%m%d); LOG=$RUN-log; T=shared.json; S=old.json; G=gates.json
```

**0. The founder approval (Deb).** Read `FOUNDER-APPROVAL.md`; it is the only approval. Copy
`gates.template.json` and fill in:
- `candidate_commit` (`git rev-parse HEAD`);
- `founder_approval`, with `approval_sha256` from `$R approval-hash`;
- the three operator gates, when they are true;
- `rollback_discard`: leave both `false`. Only a switch-back that removes the shared copy needs them, and
  then only with Deb's separate signature.

Then check the file:

```bash
$R gates --gates $G
```

**1. Freeze** Studio edits on the live site (Deb). **2. Snapshot the old project** (read-only, existing tool):

```bash
(umask 077 && node tools/hosted.mjs counts --out $RUN-pre)
```

`counts.json` names puzzle titles: `umask 077` keeps it private to the operator. `hosted.mjs` uses a
Management API token that can write; it only sends `read_only: true` queries.

**3. Read-only checks** of the shared project and the baseline. Expect:
- `baseline`: `candidate_is_fast_forward_of_live: true`;
- `check`: `auth_anonymous_signins: false`, `data_api_exposes_wtf: true`, `wtf_state` = "synthetic preview
  present" (until step 5), `outside_dependents_on_wtf: 0` and `default_privileges_for_api_roles: []`.

```bash
$R baseline
```

```bash
$R check --dest $T --confirm-target <label>
```

If only non-secret metadata is at hand (the shared project's URL and anon key, in a `role: "public"`
target), `check-public` gives the same readiness answers without a database password: anonymous sign-ins,
exposed schemas, and what the public sees in `wtf` (empty, the synthetic preview, or the release).

```bash
$R check-public --public shared-public.json --confirm-target <label>
```

**4. Export from the old project** (read-only). Expect counts equal to step 2.

```bash
$M export --source $S --out $RUN --confirm-target <old-label>
```

```bash
$M download-assets --source $S --in $RUN --confirm-target <old-label>
```

**5. Retire the synthetic preview** (its tested down path; fixtures only). **First** `check` must show
`outside_dependents_on_wtf: 0`: the preview's down script drops `wtf` with CASCADE and has only the
preview's narrower proof. Afterwards `check` must say "empty (ready for R0001)" and `ready_for_schema: true`.

```bash
node tools/staging-move/preview.mjs cleanup-storage --dest $T --log $LOG --confirm-target <label> --apply
```

```bash
node tools/staging-move/preview.mjs sql --dest $T --step down --log $LOG --confirm-target <label> --apply
```

**6. Install, files, content, rebase.** Each step is first run without `--apply` (dry run), then with it.
A dry run runs the exact SQL against the shared project and rolls it back, so it also needs the gates file.

```bash
$R sql --dest $T --step schema --log $LOG --gates $G --confirm-target <label> --apply
```

```bash
$R bucket --dest $T --in $RUN --log $LOG --gates $G --confirm-target <label> --apply
```

```bash
$R upload --dest $T --in $RUN --gates $G --confirm-target <label> --apply
```

```bash
$R import --dest $T --in $RUN --log $LOG --gates $G --confirm-target <label> --apply
```

```bash
$R rebase --dest $T --in $RUN --log $LOG --gates $G --confirm-target <label> --apply
```

**7. Verify** (read-only). Expect `ok: true` and receipts `schema, import, rebase`; the public sees exactly
the published games.

```bash
$R verify --dest $T --in $RUN --confirm-target <label>
```

**8. Preview check, by a person.** Build a Vercel **Preview** of the candidate with the production-to-be
env (step 10b's values), open it in a fresh private window, and block `<old-ref>.supabase.co` in DevTools.
Walk the list in `browser-attestation.template.json`, save the filled copy, then:

```bash
$R cutover-check --dest $T --in $RUN --browser-report attestation.json --confirm-target <label>
```

**GO is required.**

**9. Auth (shared project, dashboard; gate `redirect_allow_list`):**
- **Add:** `https://whatthefudge.gg/auth/callback` to the redirect allow-list.
- **Leave unchanged:** the Site URL (Rainbow's), the `custom:platform` provider, and anonymous sign-ins
  (OFF).
- **Discovery URL:** `VITE_PLATFORM_DISCOVERY_URL` must be the discovery document of the **shared**
  provider's issuer. The operator's WorkOS rehearsal settles that value.

**10a. New code first, on the old database (Deb merges the draft PR).** Production env stays as it is
today. The candidate then serves production against the **old** project and nothing visible changes (its
new settings default to today's behaviour). Check it with `smoke-site`:

```bash
$R smoke-site --site https://whatthefudge.gg --expect-origin https://<old-ref>.supabase.co --forbid-origin https://<shared-ref>.supabase.co
```

**Note this deployment:** it is the switch-back target. From now on the **production freeze** holds: no
other merge to `main`, no "Redeploy" of an older deployment and no promote other than the runbook's own,
until Deb decides the switch has held. A build of the **old code** (5f6fa1ce) with the shared env would
send WTF's requests to the other game's same-named `public` tables.

**10b. Production switch.** Set **all** Production env values below in one edit (env only acts at the next
build), then **Redeploy the 10a deployment** (same commit, new env) and promote it:

| Variable | Value |
|---|---|
| `VITE_SUPABASE_URL` | `https://<shared-ref>.supabase.co` |
| `VITE_SUPABASE_ANON_KEY` | the shared project's anon (publishable) key |
| `VITE_SUPABASE_DB_SCHEMA`, `SUPABASE_DB_SCHEMA` | `wtf` |
| `VITE_GUEST_MODE` | `device` |
| `VITE_PLATFORM_DISCOVERY_URL` | the shared provider's discovery URL (step 9) |
| `SUPABASE_URL` / `SUPABASE_ANON_KEY` (api/, if set) | the shared project's values |

A malformed `VITE_SUPABASE_DB_SCHEMA` (for example `WTF`) fails the build instead of falling back to
`public`.

**11. Post-cutover smoke** (read-only GETs; about 20 s). Expect `pass: true`:
- the build (every JavaScript chunk) points at the shared project and no longer names the old one;
- a released puzzle exists to preview;
- quiz and result links preview, with images from the shared project;
- the public sees exactly the published games;
- personal tables are not public;
- anonymous sign-ins are off;
- images serve the source's bytes.

```bash
$R smoke --site https://whatthefudge.gg --dest $T --in $RUN --old-origin https://<old-ref>.supabase.co --confirm-target <label>
```

Then prove the old project never moved. Expect identical:

```bash
(umask 077 && node tools/hosted.mjs counts --out $RUN-post) && node tools/hosted.mjs compare $RUN-pre/counts.json $RUN-post/counts.json
```

Keep Studio frozen until Deb decides the switch has held: a Studio edit made in the shared project does not
come back with a switch-back. Then unfreeze Studio and lift the production freeze (Deb).

## Rollback (tested locally; the old project is never touched)

```bash
$R rollback-plan --gates $G
```

1. **Vercel:** in Deployments, open the **10a** Production deployment (the candidate built with the old
   env, live just before the switch) and choose **Instant Rollback**. If it is not offered, use the
   deployment of **`5f6fa1ce82ce`**. **Never "Redeploy"**: a rebuild takes the **current** (shared) env.
   Deployments keep the env they were built with, so the site and its `api/` functions are back on the old
   project at once.
   - Check in the Vercel dashboard which deployment is Current: `release.mjs baseline` reads GitHub's
     deployment records, and a Vercel rollback or promote creates none.
   - After an Instant Rollback, Vercel stops auto-assigning production: later merges don't go live until
     production is promoted again on purpose.
2. **Revert ALL Production env vars in one edit:** URL and anon key (both the `VITE_` and the `api/`
   names) back to the old project. **Delete** `VITE_SUPABASE_DB_SCHEMA`, `SUPABASE_DB_SCHEMA`,
   `VITE_GUEST_MODE` and the shared `VITE_PLATFORM_DISCOVERY_URL`. A partial revert (shared URL without
   the schema) would read another game's `public` tables at the next build.
3. **Confirm the old project is served again,** without a target file. Then play today's puzzle in a fresh
   private window, and confirm the old project still equals the step-2 snapshot:

   ```bash
   $R smoke-site --site https://whatthefudge.gg --expect-origin https://<old-ref>.supabase.co --forbid-origin https://<shared-ref>.supabase.co
   ```

   ```bash
   (umask 077 && node tools/hosted.mjs counts --out $RUN-rollback) && node tools/hosted.mjs compare $RUN-pre/counts.json $RUN-rollback/counts.json
   ```
4. **Keep what exists only in the shared project:** Studio edits made there since the switch. Copy
   `wtf.games` as it is now (read-only, 0600 file):

   ```bash
   $R export-shared --dest $T --out $RUN-shared --confirm-target <label>
   ```
5. **Only if the shared copy is abandoned** (owner's call), `$R cleanup-storage … --apply`, then `$R sql
   --step down … --apply`:
   - cleanup deletes only objects whose bytes are still exactly the run's;
   - down refuses while anything outside `wtf` depends on it;
   - `--discard-players` (players who signed up after the switch) and `--discard-content` (Studio edits
     after the switch) each need Deb's signed `rollback_discard` entry in the gates file.
6. **Never** delete or pause the old project, or free its slot, as part of a rollback. Freeing the slot
   is a separate, later decision after the switch has held.

## Not covered by this package (and why)

- **Real WorkOS sign-in through the shared provider:** the operator's own rehearsal; the result decides
  `VITE_PLATFORM_DISCOVERY_URL`.
- **Players' personal history:** not copied, by approved design (`players_start_fresh`).
- **Studio's share-card preview:** without artwork it requests `https://whatthefudge.gg/icon-512.png`.
  That is existing behaviour, harmless once live.
- **What a person attests:** the browser attestation (step 8) and the gates file's signatures are files a
  person fills in. The tools bind them to the exact commit, package and approval text; they cannot prove
  who typed them.
- **`move.mjs install/import/rebase/rollback`:** the older rehearsal commands still exist and read wider
  (auth and other games' tables in the fixture rehearsal). This runbook never uses them against the shared
  project.
