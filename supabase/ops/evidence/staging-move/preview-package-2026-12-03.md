# Synthetic protected-preview package: local rehearsal of the exact bytes, 2026-12-03

LOCAL ONLY. Destination fixture (`supabase/staging-move/dest-fixture`, anonymous sign-ins OFF, synthetic
Rainbow/Cluevoyance sentinels). Newly invented sample fixtures only (`pv-0001`…`pv-0010`). No hosted target,
no real data, no auth identity created or deleted by the package, no Vercel/WorkOS change.

## Exact bytes (MANIFEST.json sha256 04d441cc618c816a558329e9c69581089cb46db37472639625d66cf25860fc7b)

| File | sha256 |
|---|---|
| 0001_wtf_preview_schema.sql | d5d15a49f266b75b456455587c928dbfb122b0697cf1a927579a1d3f49fcf16b |
| 0002_wtf_preview_content.template.sql | 9dec0f9bd7a5ffb526a0d2f4035d3b69089a72958b2db2883132dbc378cee6bb |
| 0001_wtf_preview_schema.down.sql | b66f277a7b886640a8d0f9efa8f37363f90cefb1831fba27509aaeb8f1626e4d |
| 0002 rendered for the local fixture origin (http://127.0.0.1:55721) | 41d0d321970bbe538286e51520291a83dc7fc13b718ec0a7bd5e89db3bbadcd2 |

## npm run test:staging-move:preview: 10 passed, 0 failed (two consecutive runs)

```
ok 1 - package: committed bytes equal the generator and MANIFEST.json; the SQL touches nothing outside wtf
ok 2 - schema: dry run creates nothing; applied, four tables, three named read policies, no code, no links out; a second run is refused
ok 3 - bounded locks: content waits at most 3 s behind a held lock, then fails with nothing written and no receipt
ok 4 - storage: the bucket comes from the Storage API (no SQL), images upload once and are never overwritten
ok 5 - content: dry run writes nothing; applied, ten fixtures with a receipt in the same transaction; a second run is refused
ok 6 - verify: receipts, the Data API shows ONLY published fixtures and accepts no writes, image bytes match
ok 7 - links: quiz and share previews resolve; a hidden draft never previews
ok 8 - browser: a device guest plays the preview end to end; no anonymous sign-in, no server writes, every image from the preview bucket
ok 9 - cleanup: the down script refuses anything that is not exactly this preview; storage cleanup deletes only manifest objects
ok 10 - repeatable: the whole package applies again after cleanup, from the same bytes
```

## Tool log excerpt (`.runtime/staging-move/preview-rehearsal/preview-log.jsonl`, abbreviated fields)

`meta_before` / `meta_after` are the first 12 hex digits of the catalog-metadata fingerprint outside `wtf`
(no table rows or auth data read). Every applied step logs `intent` before `done`.

```
{"at":"2026-12-03T03:45:11.514Z","event":"intent","step":"schema","file":"0001_wtf_preview_schema.sql","mode":"apply","sha256":"d5d15a49f266b75b456455587c928dbfb122b0697cf1a927579a1d3f49fcf16b","meta_before":"a614a16095a2"}
{"at":"2026-12-03T03:45:11.727Z","event":"done","step":"schema","file":"0001_wtf_preview_schema.sql","mode":"apply","sha256":"d5d15a49f266b75b456455587c928dbfb122b0697cf1a927579a1d3f49fcf16b","unchanged":true,"receipts":["wtf-preview-0001"],"meta_after":"a614a16095a2"}
{"at":"2026-12-03T03:45:12.046Z","event":"intent","step":"schema","file":"0001_wtf_preview_schema.sql","mode":"apply","sha256":"d5d15a49f266b75b456455587c928dbfb122b0697cf1a927579a1d3f49fcf16b","meta_before":"a614a16095a2"}
{"at":"2026-12-03T03:45:12.112Z","event":"failed","step":"schema","file":"0001_wtf_preview_schema.sql","error":"[fixture-destination] ERROR:  wtf-preview-0001: schema wtf already holds objects; nothing was changed | CONTEX"}
{"at":"2026-12-03T03:45:12.316Z","event":"intent","step":"content","file":"0002_wtf_preview_content.template.sql","mode":"apply","sha256":"41d0d321970bbe538286e51520291a83dc7fc13b718ec0a7bd5e89db3bbadcd2","template_sha256":"9dec0f9bd7a5ffb526a0d2f4035d3b69089a72958b2db2883132dbc378cee6bb","meta_before":"a614a16095a2"}
{"at":"2026-12-03T03:45:15.376Z","event":"failed","step":"content","file":"0002_wtf_preview_content.template.sql","error":"[fixture-destination] ERROR:  canceling statement due to lock timeout | QUERY:  exists (select 1 from wtf.prev"}
{"at":"2026-12-03T03:45:15.459Z","event":"intent","step":"bucket","mode":"dry-run"}
{"at":"2026-12-03T03:45:15.499Z","event":"intent","step":"bucket","mode":"apply"}
{"at":"2026-12-03T03:45:15.509Z","event":"done","step":"bucket","result":"created"}
{"at":"2026-12-03T03:45:15.525Z","event":"done","step":"bucket","mode":"apply","result":"already present (public, fixtures only)"}
{"at":"2026-12-03T03:45:15.808Z","event":"done","step":"upload","mode":"apply","uploaded":15}
{"at":"2026-12-03T03:45:15.877Z","event":"done","step":"upload","mode":"apply","uploaded":0}
{"at":"2026-12-03T03:45:16.316Z","event":"intent","step":"content","file":"0002_wtf_preview_content.template.sql","mode":"apply","sha256":"41d0d321970bbe538286e51520291a83dc7fc13b718ec0a7bd5e89db3bbadcd2","template_sha256":"9dec0f9bd7a5ffb526a0d2f4035d3b69089a72958b2db2883132dbc378cee6bb","meta_before":"a614a16095a2"}
{"at":"2026-12-03T03:45:16.520Z","event":"done","step":"content","file":"0002_wtf_preview_content.template.sql","mode":"apply","sha256":"41d0d321970bbe538286e51520291a83dc7fc13b718ec0a7bd5e89db3bbadcd2","unchanged":true,"receipts":["wtf-preview-0001","wtf-preview-0002-content"],"meta_after":"a614a16095a2"}
{"at":"2026-12-03T03:45:16.696Z","event":"intent","step":"content","file":"0002_wtf_preview_content.template.sql","mode":"apply","sha256":"41d0d321970bbe538286e51520291a83dc7fc13b718ec0a7bd5e89db3bbadcd2","template_sha256":"9dec0f9bd7a5ffb526a0d2f4035d3b69089a72958b2db2883132dbc378cee6bb","meta_before":"a614a16095a2"}
{"at":"2026-12-03T03:45:16.763Z","event":"failed","step":"content","file":"0002_wtf_preview_content.template.sql","error":"[fixture-destination] ERROR:  wtf-preview-0002-content: content is already present; nothing was changed | CONT"}
{"at":"2026-12-03T03:45:32.077Z","event":"intent","step":"down","file":"0001_wtf_preview_schema.down.sql","mode":"apply","sha256":"b66f277a7b886640a8d0f9efa8f37363f90cefb1831fba27509aaeb8f1626e4d","meta_before":"a614a16095a2"}
{"at":"2026-12-03T03:45:32.135Z","event":"failed","step":"down","file":"0001_wtf_preview_schema.down.sql","error":"[fixture-destination] ERROR:  wtf-preview-0001 down: schema wtf holds objects that are not the preview's; noth"}
{"at":"2026-12-03T03:45:32.279Z","event":"intent","step":"cleanup-storage","mode":"apply"}
{"at":"2026-12-03T03:45:32.380Z","event":"done","step":"cleanup-storage","mode":"apply","deleted":15,"bucket_removed":false}
{"at":"2026-12-03T03:45:32.392Z","event":"intent","step":"cleanup-storage","mode":"apply"}
{"at":"2026-12-03T03:45:32.402Z","event":"done","step":"cleanup-storage","mode":"apply","deleted":0,"bucket_removed":true}
{"at":"2026-12-03T03:45:32.503Z","event":"intent","step":"down","file":"0001_wtf_preview_schema.down.sql","mode":"apply","sha256":"b66f277a7b886640a8d0f9efa8f37363f90cefb1831fba27509aaeb8f1626e4d","meta_before":"a614a16095a2"}
{"at":"2026-12-03T03:45:32.682Z","event":"done","step":"down","file":"0001_wtf_preview_schema.down.sql","mode":"apply","sha256":"b66f277a7b886640a8d0f9efa8f37363f90cefb1831fba27509aaeb8f1626e4d","unchanged":true,"receipts":[],"meta_after":"a614a16095a2"}
{"at":"2026-12-03T03:45:32.864Z","event":"intent","step":"down","file":"0001_wtf_preview_schema.down.sql","mode":"apply","sha256":"b66f277a7b886640a8d0f9efa8f37363f90cefb1831fba27509aaeb8f1626e4d","meta_before":"a614a16095a2"}
{"at":"2026-12-03T03:45:32.942Z","event":"failed","step":"down","file":"0001_wtf_preview_schema.down.sql","error":"[fixture-destination] ERROR:  wtf-preview-0001 down: no wtf-preview-0001 receipt in schema wtf; nothing was ch"}
{"at":"2026-12-03T03:45:33.366Z","event":"intent","step":"schema","file":"0001_wtf_preview_schema.sql","mode":"apply","sha256":"d5d15a49f266b75b456455587c928dbfb122b0697cf1a927579a1d3f49fcf16b","meta_before":"a614a16095a2"}
{"at":"2026-12-03T03:45:33.622Z","event":"done","step":"schema","file":"0001_wtf_preview_schema.sql","mode":"apply","sha256":"d5d15a49f266b75b456455587c928dbfb122b0697cf1a927579a1d3f49fcf16b","unchanged":true,"receipts":["wtf-preview-0001"],"meta_after":"a614a16095a2"}
{"at":"2026-12-03T03:45:33.630Z","event":"intent","step":"bucket","mode":"apply"}
{"at":"2026-12-03T03:45:33.638Z","event":"done","step":"bucket","result":"created"}
{"at":"2026-12-03T03:45:33.914Z","event":"done","step":"upload","mode":"apply","uploaded":15}
{"at":"2026-12-03T03:45:34.023Z","event":"intent","step":"content","file":"0002_wtf_preview_content.template.sql","mode":"apply","sha256":"41d0d321970bbe538286e51520291a83dc7fc13b718ec0a7bd5e89db3bbadcd2","template_sha256":"9dec0f9bd7a5ffb526a0d2f4035d3b69089a72958b2db2883132dbc378cee6bb","meta_before":"a614a16095a2"}
{"at":"2026-12-03T03:45:34.269Z","event":"done","step":"content","file":"0002_wtf_preview_content.template.sql","mode":"apply","sha256":"41d0d321970bbe538286e51520291a83dc7fc13b718ec0a7bd5e89db3bbadcd2","unchanged":true,"receipts":["wtf-preview-0001","wtf-preview-0002-content"],"meta_after":"a614a16095a2"}
```

## Same tree, other checks

- `npm run test:staging-move` (migration rehearsal, unit + both fixture stacks): 38 passed, 0 failed
- `npm run test:unit`: 63 files, 846 tests passed
- `npm run lint`: 28 problems (24 errors, 4 warnings), the documented baseline, none new
- `npm run build`: OK (the usual chunk-size warning)
- `npm run test:db` (repo dev stack): 64 passed, 0 failed
- `node tools/staging-move/preview.mjs build --check`: package up to date
