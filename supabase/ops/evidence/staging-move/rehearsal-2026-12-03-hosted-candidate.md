# Staging-move rehearsal: hosted-ready candidate, 2026-12-03 (LOCAL ONLY, synthetic content)

Builds on 8339281. No hosted project, live site, real puzzle or real person was involved. SOURCE =
`supabase/staging-move/source-fixture` (WTF's shape, Storage on); DESTINATION = `supabase/staging-move/dest-fixture`
(shared auth, synthetic Rainbow/Cluevoyance sentinels). Content, images and people from
`tools/staging-move/synthetic.mjs`. Targets were local files under `.runtime/staging-move/targets/` (0600).

Stack: Supabase CLI 2.119.0, PostgreSQL 17.11, GoTrue v2.197.0, PostgREST v16.4, storage-api v1.79.28, Node 22.23.

## npm run test:staging-move: 34 passed, 0 failed (14 unit, then 20 rehearsal)

```
ok 1 - export: one read-only snapshot of games only; no personal data in any file
ok 2 - the source connection cannot write: the tool refuses, and so does the server
ok 3 - export refuses: a non-empty directory, an unknown column, a source passed as a destination
ok 4 - download: unauthenticated GETs only, every file size- and etag-checked; reruns never overwrite
ok 5 - destination identity: WTF's own project and a project without the expected tables are refused
ok 6 - install: dry run writes nothing; applied, other games are untouched; a second install is refused
ok 7 - import: dry run, then exact rows with a receipt; repeat is a no-op; conflicts and tampering write nothing
ok 8 - files: dry run uploads nothing; applied, a receipt; repeat is a no-op; bytes identical through the public URL
ok 9 - before the rebase it is NO-GO, and a fresh browser with the old storage blocked shows why
ok 10 - rebase: dry run writes nothing; applied, every image slot moves and nothing else does
ok 11 - GO: a fresh browser with the old storage blocked sees every image slot from the destination; drafts untouched
ok 12 - undo: strictly last first, each step proven, then the whole move is redone
ok 13 - links: puzzle, quiz and share previews resolve with the preserved ids and slugs and the destination's images
ok 14 - guest: plays, finishes, favorites and sees only its own rows
ok 15 - member: a person who already plays Rainbow and Cluevoyance gets a WTF account without touching theirs
ok 16 - Studio: an admin writes; members, guests and anon cannot; images follow the same gate
ok 17 - guest → account and Delete account stay game-local: the shared auth user and other games' rows remain
ok 18 - audit-shared-auth lists, read-only, what an anonymous WTF guest would also satisfy in other games
ok 19 - rollback: refuses while WTF player rows exist; with approval removes everything WTF added and nothing else
ok 20 - the source never moved: content, every personal row and every stored file are identical
ok 21 - targets: anything not on this machine is refused by default
ok 22 - targets: an approved hosted target must be one project, over TLS, with matching parts
ok 23 - targets: roles, labels and the source never carrying a service key
ok 24 - secret files: absolute, 0600, and never tracked by git
ok 25 - the source accepts SELECT/WITH only (the server's READ ONLY transaction is the second lock)
ok 26 - run directories: new or empty, under .runtime/ inside the repository
ok 27 - only loopback URLs pass the old helper; identifiers must be plain
ok 28 - the column plan: unknown source columns stop the export, absent ones are reported
ok 29 - the exporter reads games and nothing else
ok 30 - the import never overwrites, never deletes and re-enables triggers before commit
ok 31 - the rebase covers exactly the app's image fields, and never provenance
ok 32 - on-device Studio drafts: their keys do not depend on the project and are not auth caches
ok 33 - asset names and references
ok 34 - the generated namespace: everything in wtf, no auth writes, namespaced storage policies
```

## Fresh-browser evidence (rehearsal run, old source storage origin blocked in that browser only)

| | Before rebase (negative control) | After rebase |
|---|---|---|
| Requests to the old storage origin | 34 (blocked) | **0** |
| Image slots not served by the destination | 12 of 12 | **0 of 12** |
| Broken images | n/a | 0 |
| Dormant prompt (Picture Quiz off) shown | n/a | no |
| On-device Studio drafts byte-identical | n/a | yes |
| Data API calls / without `wtf` profile | n/a | 56 / 0 |

Slots served by the destination with HTTP 200: home poster, wide artwork (finished Home), category A, category B,
reveals q1 and q3, Tomorrow silhouette, archive wide art, archive category A and B, archived puzzle poster
(its quiz page), picture-quiz prompt. Blocked non-local hosts: `fonts.googleapis.com` (web font) and
`images.example.org` (the fixture's intentional external reveal, unchanged by the rebase).

`cutover-check`: NO-GO before the rebase (`rebase_recorded`, `no_source_storage_origin_anywhere`); **GO** after it,
and again after a full last-first undo and redo.

## Repository checks on the same tree

- `npm run test:unit`: 62 files, 833 tests passed
- `npm run lint`: 28 problems (24 errors, 4 warnings), the documented baseline, none new
- `npm run build`: OK (the usual chunk-size warning)
- `npm run test:db` (repo dev stack): 64 passed, 0 failed
- `node tools/staging-move/build-namespace.mjs --check`: up to date
  (sha256 19f73b842195870ffbf37d69c0081b40b68681ac4497fc1638d5cbb16c6b6595)
