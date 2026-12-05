# WTF synthetic protected preview: corrective package and exact procedure

**Scope (founder-approved):** a protected Vercel preview of WTF reading newly invented sample fixtures from
schema `wtf` in the shared studio project.
- **Not included:** real quiz data, production site changes, project-wide Auth toggles, shared login
  changes, access or secrets.
- **Not run against hosted from this session:** every byte here was rehearsed on the local destination
  fixture (anonymous sign-ins off, other games' sentinels present). This session ran no hosted SQL,
  writes or releases.

This package **replaces the stock installer** (`wtf_namespace.generated.sql` + `move.mjs install`) for the
preview. It addresses each point of the defensive review:

| Review finding on the stock installer | This package |
|---|---|
| Inserts Storage metadata directly | No SQL touches `storage`. The bucket is created with the supported Storage API (`POST /storage/v1/bucket`) or the dashboard. Files go through the Storage API too |
| Lacks bounded locks | Each file is ONE transaction with `lock_timeout 3s`, `statement_timeout 30s`, `idle_in_transaction_session_timeout 60s` (rehearsed: a held lock makes it fail in about 3 s with nothing written) |
| Temporarily adds Auth FKs | Nothing references `auth`. No foreign key leaves `wtf`; no function, trigger or `security definer` |
| Reads neighboring tables / live identity fields | Pre/post checks read **catalog metadata only** (schema, relation, policy and function definitions outside `wtf`). They read no table rows, no auth rows and no Storage rows |
| May commit before recording receipt | The receipt row (`wtf.preview_install_receipt`) is written **inside the same transaction** as the change, so a committed change always has its receipt. The tool also logs its intent before running and its result after |

Further limits:
- **Fail-closed collision guard:** 0001 refuses if `wtf` holds any object; 0002 refuses if content or its
  receipt exists; the down script refuses unless `wtf` holds exactly the preview's four tables, fixture
  rows and its receipt.
- **Self-check:** inside every transaction, the SQL aborts if catalog metadata outside `wtf` changed.
- **Fixtures only:** `wtf.games` has `check (id ~ '^pv-[0-9]{4}$')`, so a real puzzle id can't be stored
  even by the owner.
- **Data API exposure:**
  - `wtf.games` is readable **only where `status = 'published'`**;
  - the two community tables are readable and empty;
  - nothing is writable;
  - the receipt table is not readable.

  Device guests (`VITE_GUEST_MODE=device`) write nothing to the server (rehearsed: zero non-GET Data API
  requests, zero anonymous sign-ins).

## Package (pinned in `MANIFEST.json`, sha256 `04d441cc618c816a558329e9c69581089cb46db37472639625d66cf25860fc7b`)

| File | Bytes | sha256 |
|---|---|---|
| `0001_wtf_preview_schema.sql` | 8032 | `d5d15a49f266b75b456455587c928dbfb122b0697cf1a927579a1d3f49fcf16b` |
| `0002_wtf_preview_content.template.sql` | 11861 | `9dec0f9bd7a5ffb526a0d2f4035d3b69089a72958b2db2883132dbc378cee6bb` |
| `0001_wtf_preview_schema.down.sql` | 5048 | `b66f277a7b886640a8d0f9efa8f37363f90cefb1831fba27509aaeb8f1626e4d` |
| `assets/wtf-images/pv/*` | 15 sample images | per file in `MANIFEST.json` |

**Content:** 10 invented quizzes, `pv-0001`…`pv-0010`: 8 published (dated −5…+2 days from the database's
`current_date` at apply time), 1 draft and 1 retired, both hidden from the Data API. Together they cover
poster, wide, Tomorrow silhouette, both category images, picture-quiz prompts, a dormant prompt and
reveals.

**The content template:** it contains `__WTF_STORAGE_ORIGIN__`. `preview.mjs render` (or `sql --step
content`) fills in the target's storage origin and logs the rendered file's sha256.

Regenerate or check: `node tools/staging-move/preview.mjs build [--check]` (deterministic; no timestamps).

## Exact procedure (owner-run; each hosted step is an approved run)

**Before anything:** run `git rev-parse HEAD` and `node tools/staging-move/preview.mjs build --check` on
the approved commit. Each command below refuses on its own if a file's sha256 differs from `MANIFEST.json`.

Target file `destination.json` (format in `tools/staging-move/target.mjs`):
- `role: "destination"`;
- the shared project's `project_ref`, database host, `sslmode: "require"`;
- `storage_origin: "https://<ref>.supabase.co"`;
- `anon_key` (public), `expect_tables` naming two or more known Rainbow tables;
- `password_file` and `service_key_file` paths (0600, outside git).

The tool never prints them. For every hosted command, export `WTF_MOVE_HOSTED_TARGET=<label>` and add
`--confirm-target <label>`.

```bash
L=.runtime/preview-$(date -u +%Y%m%d)        # logs (git-ignored)
P="node tools/staging-move/preview.mjs"
T=destination.json
```

1. **Schema.** Dry run (the exact bytes, rolled back), then apply. Expect `"metadata_outside_wtf_unchanged": true` and receipt `wtf-preview-0001`.

```bash
$P sql --dest $T --step schema --log $L --confirm-target <label>
```

```bash
$P sql --dest $T --step schema --log $L --confirm-target <label> --apply
```

2. **Data API:** in the dashboard (API settings, Exposed schemas), add `wtf`, **after** step 1. A listed
   schema that doesn't exist breaks the API for every game. This is the only project-level setting
   involved; Auth is not touched.
3. **Bucket**, through the Storage API (or create a **public** bucket `wtf-images` in the dashboard). It
   refuses an existing bucket that holds non-fixture files.

```bash
$P bucket --dest $T --log $L --confirm-target <label> --apply
```

4. **Images:** the 15 sample files. They never overwrite: an existing different file stops the run.

```bash
$P upload --dest $T --log $L --confirm-target <label> --apply
```

5. **Content.** Dry run, then apply. Expect receipt `wtf-preview-0002-content`.

```bash
$P sql --dest $T --step content --log $L --confirm-target <label>
```

```bash
$P sql --dest $T --step content --log $L --confirm-target <label> --apply
```

6. **Verify** (read-only). Expect `"ok": true`, 8 published fixtures visible, drafts hidden, no public
   write, image bytes equal.

```bash
$P verify --dest $T --confirm-target <label>
```

7. **The protected preview** (founder, on the existing preview branch; this session changed no Vercel or
   WorkOS setting). Preview-scope env:
   - `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` → shared project;
   - `VITE_SUPABASE_DB_SCHEMA=wtf`, `SUPABASE_DB_SCHEMA=wtf`, `VITE_GUEST_MODE=device`;
   - **no** `VITE_PLATFORM_DISCOVERY_URL`, so sign-in stays off and no shared login change is needed.

**SQL editor instead of the tool.** Paste each file's exact bytes: 0001, then 0002 rendered with `$P
render --origin https://<ref>.supabase.co --out FILE`. Each file is self-contained (transaction, timeouts,
guard, self-check, receipt). Check the file's sha256 against the table above first, and do the
bucket/images steps through the dashboard or the tool.

## Cleanup / rollback (synthetic fixtures only)

1. Remove the preview env vars (or redeploy the preview without them).
2. **Storage:** this deletes only the 15 manifest objects (each checked against its sha256 first), then the
   bucket, and only if it is then empty. Files that are not fixtures are kept, and so is their bucket.

```bash
$P cleanup-storage --dest $T --log $L --confirm-target <label> --apply
```

3. **Schema objects:** this drops the four preview tables. It refuses unless the 0001 receipt is there and
   nothing else lives in `wtf`.

```bash
$P sql --dest $T --step down --log $L --confirm-target <label> --apply
```

4. In the dashboard, remove `wtf` from the exposed schemas, then run `drop schema wtf;`.

Nothing else in the project is touched at any step. The source project is never involved.

## Rehearsal (local, exact bytes)

```bash
node tools/staging-move/fixture.mjs dest-start
```

```bash
npm run test:staging-move:preview
```

The suite runs 10 checks, about 1.5 minutes. They cover:
- the pinned bytes;
- schema dry run, apply and refusal on a second run;
- the bounded lock;
- bucket and images through the API;
- content dry run, apply and refusal on a second run, plus the fixture-only constraint;
- verify;
- quiz, puzzle and share previews;
- a device guest playing in Chromium with zero writes and zero anonymous sign-ins;
- the guarded cleanup;
- a full re-apply.

Evidence: `supabase/ops/evidence/staging-move/preview-package-2026-12-03.md`.
