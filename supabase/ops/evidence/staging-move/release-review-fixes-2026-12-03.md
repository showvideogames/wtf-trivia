# Release package: independent review and fixes (2026-12-03)

**Scope.** An independent, read-only review of the cutover package at `91c669938fb7`, covering isolation,
switch-back and preservation of the old project. It found 13 issues. They are fixed here, locally only:
- no hosted project, production or Preview environment was touched;
- no secret was used;
- all content is fictional fixtures.

## What the review found, and what changed

| # | Finding | Disposition |
|---|---|---|
| 1 | Switching the env before the new code is live, or a partial env revert, lets code read the other game's same-named `public` tables. A malformed schema value silently became `public` | **Fixed.** `dbSchema()` fails closed (throws), and the build refuses a malformed `VITE_SUPABASE_DB_SCHEMA`. `api/` falls back to the site's ordinary preview and makes no database read. The runbook switches in two phases: 10a merges with the old env, 10b changes all env in one edit and redeploys 10a. It adds a production freeze (a new operator gate), forbids "Redeploy", and gives an exact, complete env revert |
| 2 | `drop schema wtf cascade` in the down script could remove objects outside `wtf`, and the proof missed constraints, triggers, defaults and more | **Fixed.** The down script refuses while any object outside `wtf` depends on a `wtf` object (counting distinct objects; unknown kinds count as outside). The release proof now also covers columns, defaults, constraints, triggers, indexes, owners, schema and default privileges, function security settings, roles, memberships, role settings, event triggers and publications. `check` reports `outside_dependents_on_wtf`, and runbook step 5 requires 0 before the preview's own down script |
| 3 | Down could destroy Studio edits made after the switch | **Fixed.** Each receipt stores a digest of `wtf.games`, and down refuses when it differs unless `--discard-content` is signed. New read-only `export-shared` writes a 0600 copy. Studio stays frozen until the switch has held |
| 4 | Runbook rules not enforced | **Fixed:**<ul><li>`--discard-players` and `--discard-content` need signed `rollback_discard` entries;</li><li>hosted dry runs need the gates file;</li><li>hosted steps refuse uncommitted changes;</li><li>the baseline must be an ancestor of the candidate;</li><li>`rollback-plan` validates the gates file.</li></ul>**Documented:** person-filled attestations and signatures are bound to the commit, package and text, but cannot prove who typed them |
| 5 | The rollback smoke in `rollback-plan` could not work | **Fixed.** New `smoke-site` checks the site only, with no target file: it scans the build and its lazy chunks for the expected and forbidden origins |
| 6 | Instant Rollback caveats | **Fixed** by the 10a deployment being the immediately previous production deployment. The runbook notes that auto-assignment stops after a rollback, and that GitHub records miss Vercel promotes |
| 7 | Storage listing not paginated; any 400 treated as absent; cleanup without a byte check | **Fixed** (also in `preview.mjs`): pagination, only a real "not found" counts as absent, and cleanup deletes only objects whose sha256 still matches |
| 8 | A function-exposure leak through default privileges was possible | **Fixed.** R0001 asserts in its transaction the exact functions anon and signed-in players may run (pinned in MANIFEST). A project-wide default privilege fails the install, and the rehearsal shows the failure. The trigger selector requires `ON wtf.` (preview bytes unchanged) |
| 9 | False STOP after commit; the rebase receipt was written after the commit | **Fixed.** The rebase receipt is written before the commit from an identical dry run, and removed if the step fails. A post-commit drift message now says the step committed |
| 10 | Puzzle content could reach the logs | **Fixed.** Logged and thrown errors drop DETAIL, CONTEXT and QUERY lines and mask key values |
| 11 | Preview storage steps had no identity check | **Fixed** (`checkDestination`) |
| 12 | Smoke gaps | **Fixed:** lazy chunks are scanned, "a released puzzle exists" is now an explicit check, and the Data API is read page by page |
| 13 | `hosted.mjs counts` output permissions | **Documented** (`umask 077`). The tool already sends read-only queries |

## Exact bytes after the fixes

| File | sha256 |
|---|---|
| `R0001_wtf_release_schema.sql` | `b92084bfa84c18543ca0ae2ed5eb2bafa55495d39bd855a97bb5154414052e6f` |
| `R0001_wtf_release_schema.down.sql` | `fbbdb597aa55af4a8f899a9ea163f22888ea08741fc26f10dde21f38eae17655` |
| `MANIFEST.json` (format `wtf-release-package/2`) | `a28b7fa57c3faa4194a2e79587afc315effdc7b0f4bbe8098541fa7e4600008a` |
| Founder approval block (`release.mjs approval-hash`) | `1f52a5b45383c58cc776d0df64117c8020f627d3b916d59a01836344ec9b9f16` |
| Preview package MANIFEST (unchanged) | `b7494dccc3bb0e69d8561dcb7958e2b8f900c032bfb2bc56744fb3141895f18d` |

The approval hash and MANIFEST replace those at `91c66993` (`345406f3…` and `0e4bb76b…`). Nothing was
signed against the old ones.

## Checks run on this tree (local; Node 22, Docker fixtures)

| Check | Result |
|---|---|
| `npm run test:unit` | 63 files, 848 tests, pass |
| `npm run lint` | 28 problems (24 errors, 4 warnings), equal to the documented baseline |
| `npm run build` | OK. A malformed `VITE_SUPABASE_DB_SCHEMA=WTF` build is refused |
| `npm run test:staging-move:unit` | 20/20 |
| `npm run test:staging-move` (migration rehearsal) | 42/42 |
| `npm run test:staging-move:preview` | 10/10 |
| `npm run test:staging-move:release` | 11/11. New cases:<ul><li>a default privilege widening is refused in the transaction;</li><li>down is refused for a dependent outside `wtf`, for changed content, and for an unsigned discard;</li><li>`export-shared` writes a 0600 file;</li><li>`smoke-site` passes on the old build and fails on the switched build;</li><li>the malformed-schema build is refused.</li></ul>At the end, the shared fixture's catalog outside `wtf` is identical, the other games' sentinels are unchanged, and the old project is unchanged |
| `release.mjs build --check`, `preview.mjs build --check` | bytes match |
| `npm run test:staging-move:signin` | not run again: its package bytes are unchanged (preview MANIFEST above), and the user asked not to repeat it |
| `npm run test:db`, `build-namespace --check` | not run: they need the dev stack (`npm run db:start`). No migration and no `wtf_namespace.generated.sql` change is in this diff |
