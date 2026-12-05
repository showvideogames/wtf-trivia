# Staging-move rehearsal, 2026-12-03 (LOCAL ONLY, synthetic content)

No hosted project, live site, real puzzle or real person was involved. The source was the repo's local
stack loaded with `tools/staging-move/synthetic.mjs` (`fx-` rows, made-up people); the destination was the
fixture stack from `supabase/staging-move/dest-fixture/` (synthetic Rainbow/Cluevoyance sentinels).

Stack: Supabase CLI 2.119.0, PostgreSQL 17.11, GoTrue v2.197.0, PostgREST v16.4, storage-api v1.79.28,
Node 22.23. Branch claude/loving-johnson-t15vlo.

## npm run test:staging-move: 32 passed, 0 failed

```
ok 1 - export: only the allow-listed games columns, and a column the allow-list does not know stops it
ok 2 - export files hold no personal data: no fixture email, no auth user id
ok 3 - assets: the manifest checks every file and refuses unlisted, missing and badly named ones
ok 4 - install: adds wtf, leaves every other game, auth user and policy as it was, and refuses to run twice
ok 5 - dry run: reports the plan and writes nothing
ok 6 - import: ids, slugs, dates, statuses, drafts, archive and timestamps arrive exactly
ok 7 - repeat import: identical rows are skipped and nothing changes
ok 8 - a differing destination row, a tampered file or an unknown key stops the import and writes nothing
ok 9 - assets: upload, byte-for-byte check through the public URL, repeat upload is a no-op
ok 10 - isolation: after install, import and assets every other game's rows, auth users, buckets and policies are unchanged
ok 11 - control: why game-local code must not delete the auth user (the old behaviour, inside BEGIN … ROLLBACK)
ok 12 - no personal data reached the destination, and the source still has all of it
ok 13 - daily, archive and the Data API: anonymous reads through the wtf schema
ok 14 - puzzle, quiz and share links resolve against the destination with the preserved ids and slugs
ok 15 - guest: plays, finishes, favorites and sees only its own rows
ok 16 - member: a person who already plays Rainbow and Cluevoyance gets a WTF account without touching theirs
ok 17 - Studio: an admin reads every quiz and writes a draft; members, guests and anon cannot; images follow the same gate
ok 18 - guest → account: 'Add my progress' moves WTF rows and keeps the shared auth user
ok 19 - delete account (game-local): WTF rows go; the auth user, Rainbow and Cluevoyance rows stay
ok 20 - studio-level deletion of an auth user (the separate governed operation) leaves no WTF rows behind
ok 21 - optional URL rebase: dry run writes nothing; applied, it is exactly reversible
ok 22 - rollback: refuses while WTF player rows exist; with approval it removes everything WTF added and nothing else
ok 23 - the whole move repeats cleanly after a rollback, and the source never moved
ok 24 - only loopback databases and APIs are accepted
ok 25 - identifiers interpolated into SQL must be plain
ok 26 - the column plan: unknown source columns stop the export, absent ones are reported
ok 27 - the exporter reads games and nothing else: no denied table appears in its SQL
ok 28 - the import script never overwrites, never deletes and re-enables triggers before commit
ok 29 - asset names: images under safe paths only
ok 30 - referenced images are found in columns and inside questions, on any origin
ok 31 - the generated namespace: everything in wtf, no auth deletes, no public references, namespaced storage policies
ok 32 - the namespace transformation refuses a dump it cannot fully move
```

## node tools/staging-move/browser-check.mjs: exit 0

Local production build, `VITE_SUPABASE_DB_SCHEMA=wtf`, pointed at the destination fixture; every
non-loopback request blocked.

| Page | Expected fixture text found |
|---|---|
| `/` (daily) | 1/1, tomorrow's quiz not shown |
| `/archive` | 3/3, unreleased, draft not shown |
| `/quiz/fixture-zorblax-or-fjord` | 1/1 |
| `/s/fx-001.101` | 1/1 |
| `/admin` (made-up admin, local session) | 3/3 incl. the draft |

Data API calls: 32, all with `Accept-Profile`/`Content-Profile: wtf`. Blocked hosts: `fonts.googleapis.com`
only (the page's web font).

## Repository checks on the same tree

- `npm run test:unit`: 62 files, 833 tests passed
- `npm run lint`: 28 problems (24 errors, 4 warnings), the documented baseline, none new
- `npm run build`: OK (the usual chunk-size warning)
- `npm run test:db` after `npm run db:reset`: 64 passed, 0 failed
- `node tools/staging-move/build-namespace.mjs --check`: up to date
