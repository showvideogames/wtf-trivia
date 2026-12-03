# Live cutover package: local rehearsal, 2026-12-03

LOCAL ONLY, fictional content and people. No hosted access, no live-site request, no Vercel/WorkOS/Auth change.
Old project = source fixture (read only); shared project = destination fixture (shared auth, anonymous OFF,
synthetic Rainbow/Cluevoyance sentinels, synthetic preview installed at the start); site = local Vercel stand-in
applying vercel.json's rewrites with the real api/ handlers.

## Baseline (read-only, GitHub deployment records)

Live Production: deployment 8219962693, commit 5f6fa1ce82ce43cca0f09c474e9a8f16f9f5be2b (success 2026-12-02T07:55Z),
= origin/main. The candidate is a fast-forward of it (`release.mjs baseline`).

## Release package (MANIFEST.json sha256 0e4bb76be313fcc33bb0d0f13e1f50f23f51212a833e8df10dd65ad386cfc80d)

- R0001_wtf_release_schema.down.sql: 4965 bytes, sha256 b345ca81d62c2b0bbe3a76a27936eb30f1acfccac1acb4dcd5f9e898502a15a9
- R0001_wtf_release_schema.sql: 48269 bytes, sha256 d0db97e3c717ba2324dabfc38f639e23d1e9a24cd936316a99b4f8060976cec4

## npm run test:staging-move:release: 10 passed, 0 failed

```
ok 1 - package: pinned bytes; the release SQL names no auth table, Storage or account deletion
ok 2 - gates: incomplete, stale or fixture-signed (for a hosted target) gates are refused
ok 3 - check (read-only): the shared project is identified, the preview is seen, nothing is written
ok 4 - retire the preview (its tested down path), then the shared project is ready for R0001
ok 5 - old project, read-only: export and image download at cutover time
ok 6 - R0001: dry run creates nothing; applied with its receipt; a second run is refused; nothing outside wtf moved
ok 7 - files and content: bucket via the Storage API, images once, games once (receipted, metadata-checked), rebase
ok 8 - cutover gate: a fresh browser on the release (device guests, sign-in handoff, Studio) with the old storage blocked → GO
ok 9 - smoke: the switched site passes; a site still built for the old project fails
ok 10 - rollback: the plan names the baseline deployment; the shared copy comes out only with approval; the old project never moved
```

## Same tree, other checks

- `npm run test:staging-move` (migration rehearsal; exercises the refactored rebase): 40 passed, 0 failed
- `npm run test:staging-move:preview`: 10 passed; `npm run test:staging-move:signin`: 8 passed
- `npm run test:unit`: 63 files, 846 tests passed
- `npm run lint`: 28 problems (24 errors, 4 warnings), the documented baseline, none new
- `npm run build`: OK; `npm run test:db`: 64 passed, 0 failed
- `release.mjs build --check`, `preview.mjs build --check`, `build-namespace.mjs --check`: up to date
