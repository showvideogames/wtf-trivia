# Device guests and preview isolation: rehearsal, 2026-12-03 (LOCAL ONLY, fictional rows and identities)

Builds on d10ac64. No hosted project, live site, real puzzle, real person or the real backup was accessed.
Destination fixture runs with **anonymous sign-ins OFF** (`supabase/staging-move/dest-fixture/config.toml`).
No test deletes an auth identity or exercises cross-game deletion.

## npm run test:staging-move: 37 passed, 0 failed (15 unit, then 22 rehearsal)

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
ok 14 - device guests: anonymous sign-ins are OFF on the shared project; the public key reads what the game needs and writes nothing
ok 15 - device handoff: only a WTF account may add progress; the server re-scores every answer and rejects the rest
ok 16 - Delete account is held for the studio-wide review: the RPC refuses and deletes nothing
ok 17 - isolation: no WTF table is tied to the shared identity's lifetime (catalog check; nothing is deleted)
ok 18 - member: a person who already plays Rainbow and Cluevoyance gets a WTF account without touching theirs
ok 19 - Studio: an admin writes; members and the public key cannot; images follow the same gate
ok 20 - audit-shared-auth lists, read-only, what an anonymous WTF guest would also satisfy in other games
ok 21 - rollback: refuses while WTF player rows exist; with approval removes everything WTF added and nothing else
ok 22 - the source never moved: content, every personal row and every stored file are identical
ok 23 - targets: anything not on this machine is refused by default
ok 24 - targets: an approved hosted target must be one project, over TLS, with matching parts
ok 25 - targets: roles, labels and the source never carrying a service key
ok 26 - secret files: absolute, 0600, and never tracked by git
ok 27 - the source accepts SELECT/WITH only (the server's READ ONLY transaction is the second lock)
ok 28 - run directories: new or empty, under .runtime/ inside the repository
ok 29 - only loopback URLs pass the old helper; identifiers must be plain
ok 30 - the column plan: unknown source columns stop the export, absent ones are reported
ok 31 - the exporter reads games and nothing else
ok 32 - the import never overwrites, never deletes and re-enables triggers before commit
ok 33 - the rebase covers exactly the app's image fields, and never provenance
ok 34 - on-device Studio drafts: their keys do not depend on the project and are not auth caches
ok 35 - asset names and references
ok 36 - the generated namespace: everything in wtf, no auth writes, namespaced storage policies
ok 37 - the candidate isolates WTF from other games' account handling and holds its own deletion
```

## Device-guest journey in a fresh browser (local build, `VITE_GUEST_MODE=device`, old storage origin blocked)

| Step | Result |
|---|---|
| Anonymous sign-in requests (`POST /auth/v1/signup`) | **0** |
| One answer, refresh, resume at question 2 | yes |
| Finish, refresh, finished Home shown from the device | yes |
| Stats shows the existing "All stored on this device." | yes |
| Made-up member signs in → existing "Bring your progress with you?" prompt | yes |
| Add my progress → server play (re-scored) equals the device's (2 of 3, finished) | yes |
| Device copy cleared after the add | yes |
| Studio (made-up admin) lists every quiz; on-device drafts byte-identical | yes |
| Image slots from the destination / requests to the old origin | 12 of 12 / 0 |
| Data API calls / without the `wtf` profile | 41 / 0 |

## Repository checks on the same tree

- `npm run test:unit`: 63 files, 846 tests passed (13 new in `src/account/deviceProgress.test.js`)
- `npm run lint`: 28 problems (24 errors, 4 warnings), the documented baseline, none new
- `npm run build`: OK (the usual chunk-size warning)
- `npm run test:db` (repo dev stack, today's anonymous guests): 64 passed, 0 failed
- `node tools/staging-move/build-namespace.mjs --check`: up to date
  (sha256 2b8fa38618824caf75e598944a87c319a7ff42bf6088339875d340d6f79332aa)
