# What The Fudge live cutover onto the shared studio database, and its rollback

**What this is:** the runnable, guarded package that moves the **live site** (`whatthefudge.gg`) from
WTF's own Supabase project ("old project") to schema `wtf` in the shared studio project ("shared
project").
- **Rehearsed locally, end to end:** fictional content, `npm run test:staging-move:release`, 10 of 10.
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

- **Signed gates file** (`gates.template.json`): all 11 approvals true, signed for **this commit** and
  **this release package**, naming the baseline deployment. Fixture-signed gates are refused for hosted
  targets.
- **Hosted confirmation:** a target file (0600 secrets, `project_ref`, TLS, `expect_tables` naming Rainbow
  tables), plus `WTF_MOVE_HOSTED_TARGET=<label>` and `--confirm-target <label>`.
- **Dry run by default:** without `--apply`, each step runs the exact bytes inside a rolled-back
  transaction.
- **SQL bounds:** one transaction per step, `lock_timeout 3s`, a statement timeout, an in-transaction proof
  that **catalog metadata outside `wtf` did not change** (no other game's rows and no auth rows are ever
  read), and the **receipt row** (`wtf.release_receipt`) in the same transaction. Intent is logged before
  each step and the result after (`release-log.jsonl`).
- **R0001 refuses unless:** schema `wtf` is empty (the synthetic preview must be retired first), and the
  target is not WTF's own project (`public.games` absent).
- **Content and files:** the import never overwrites; files are never overwritten; the bucket is created
  through the Storage API (no Storage SQL).
- **What R0001 never creates:** a foreign key to `auth.users`, an account-deleting function, the
  anonymous-guest handoff, or Auth/Storage DDL. Delete account is held (approved sentence). The public reads
  published games only; admins read and write everything.

## Who does what

| Step | Who | Writes? |
|---|---|---|
| 0. Sign the gates | **Deb** | — |
| 1–3. Freeze, snapshot, read-only checks | **Operator**, with Deb's freeze | no |
| 4. Export from the old project | **Operator** | no (read-only transaction + GET) |
| 5. Retire the synthetic preview | **Operator** | shared project, `wtf` only |
| 6–7. Install, files, content, rebase, verify | **Operator** | shared project, `wtf` + `wtf-images` only |
| 8. Preview check of the candidate | **Operator / Deb**, by hand | Vercel **Preview** env |
| 9. Auth redirect entry | **Operator** (dashboard) | shared Auth config (approved gate) |
| 10. Production switch | **Deb** (merge/promote) + operator (env) | Vercel Production |
| 11. Smoke | **Operator** | no |
| R. Rollback | **Operator** | Vercel promote (old build) |

## Procedure (exact commands; `<label>` is the shared project's target label)

```bash
export WTF_MOVE_HOSTED_TARGET=<label>; R="node tools/staging-move/release.mjs"; M="node tools/staging-move/move.mjs"
```

```bash
RUN=.runtime/release-$(date -u +%Y%m%d); LOG=$RUN-log; T=shared.json; S=old.json; G=gates.json
```

**0. Gates (Deb).** Copy `gates.template.json`, fill in `approved_by`, `approved_at`, `candidate_commit`
(`git rev-parse HEAD`) and `release_manifest_sha256` (`sha256sum supabase/staging-move/release/MANIFEST.json`),
and set each approval to `true` only when its decision is made. Then check it:

```bash
$R gates --gates $G
```

**1. Freeze** Studio edits on the live site (Deb). **2. Snapshot the old project** (read-only, existing tool):

```bash
node tools/hosted.mjs counts --out $RUN-pre
```

**3. Read-only checks** of the shared project and the baseline. Expect:
- `baseline`: `candidate_is_fast_forward_of_live: true`;
- `check`: `auth_anonymous_signins: false`, `data_api_exposes_wtf: true`, `wtf_state` = "synthetic preview
  present" (until step 5).

```bash
$R baseline
```

```bash
$R check --dest $T --confirm-target <label>
```

**4. Export from the old project** (read-only). Expect counts equal to step 2.

```bash
$M export --source $S --out $RUN --confirm-target <old-label>
```

```bash
$M download-assets --source $S --in $RUN --confirm-target <old-label>
```

**5. Retire the synthetic preview** (its tested down path; fixtures only). Then `check` must say "empty
(ready for R0001)" and `ready_for_schema: true`.

```bash
node tools/staging-move/preview.mjs cleanup-storage --dest $T --log $LOG --confirm-target <label> --apply
```

```bash
node tools/staging-move/preview.mjs sql --dest $T --step down --log $LOG --confirm-target <label> --apply
```

**6. Install, files, content, rebase.** Each step is first run without `--apply` (dry run), then with it.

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
env (step 10's values), open it in a fresh private window, and block `<old-ref>.supabase.co` in DevTools.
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

**10. Production switch (Deb):** set Vercel **Production** env, then deploy the candidate (merge the draft
PR, or promote the checked Preview **after** a rebuild with Production env):

| Variable | Value |
|---|---|
| `VITE_SUPABASE_URL` | `https://<shared-ref>.supabase.co` |
| `VITE_SUPABASE_ANON_KEY` | the shared project's anon (publishable) key |
| `VITE_SUPABASE_DB_SCHEMA`, `SUPABASE_DB_SCHEMA` | `wtf` |
| `VITE_GUEST_MODE` | `device` |
| `VITE_PLATFORM_DISCOVERY_URL` | the shared provider's discovery URL (step 9) |
| `SUPABASE_URL` / `SUPABASE_ANON_KEY` (api/, if set) | the shared project's values |

**11. Post-cutover smoke** (read-only GETs; about 20 s). Expect `pass: true` (11 checks):
- the build points at the shared project and no longer names the old one;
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
node tools/hosted.mjs counts --out $RUN-post && node tools/hosted.mjs compare $RUN-pre/counts.json $RUN-post/counts.json
```

Unfreeze Studio (Deb).

## Rollback (tested locally; the old project is never touched)

```bash
$R rollback-plan --gates $G
```

1. **Vercel:** in Deployments, open the Production deployment of **`5f6fa1ce82ce`** and choose **Instant
   Rollback / Promote**. Deployments keep the env they were built with, so the site and its `api/`
   functions are back on the old project at once.
2. **Revert the Production env vars** to the old values, so the next production build doesn't point at the
   shared project.
3. **Confirm the old project is served again:** open the site in a fresh private window and play today's
   puzzle. Then confirm the old project still equals the step-2 snapshot:
   `node tools/hosted.mjs counts --out $RUN-rollback && node tools/hosted.mjs compare $RUN-pre/counts.json $RUN-rollback/counts.json`.
4. **Only if the shared copy is abandoned** (owner's call):
   - `$R cleanup-storage … --apply`, then `$R sql --step down … --apply`;
   - add `--discard-players` only with approval if players signed up after the switch, since their rows
     don't carry back.
5. **Never** delete or pause the old project, or free its slot, as part of a rollback. Freeing the slot
   is a separate, later decision after the switch has held.

## Not covered by this package (and why)

- **Real WorkOS sign-in through the shared provider:** the operator's own rehearsal; the result decides
  `VITE_PLATFORM_DISCOVERY_URL`.
- **Players' personal history:** not copied, by approved design (`players_start_fresh`).
- **Studio's share-card preview:** without artwork it requests `https://whatthefudge.gg/icon-512.png`.
  That is existing behaviour, harmless once live.
