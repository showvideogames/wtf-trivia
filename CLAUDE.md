# WTF Trivia — instructions for AI sessions

This file is the single starting context for any AI session in this repository.
`AGENTS.md` points here. The `README.md` has the longer history and setup notes.

## What the game is

What The Fudge Trivia is a daily trivia game: players assign each clue to one of
two categories, reveal the answer, then compare and share their results.
It is a React + Vite web app backed by Supabase, with an archive of past games
and an admin editor (Puzzle Studio) the founder uses to create and publish games.

## Studio rules (not negotiable)

- **The founder is the game designer and puzzle author.** Do not write, alter,
  select, schedule or publish puzzles, clues, answers, categories or scoring.
- **Never reveal unreleased answers** in a pull request, issue, commit message,
  log, screenshot or test fixture. Use obviously fictional fixtures.
- **Draft pull requests only.** Never commit to `main`. No merge and no deploy or
  production promotion without the founder's approval.
- **Do not change player-facing wording or visual design** unless the founder
  approved the exact wording or design.
- **No hosted or player data.** Never point a script, test or browser at the live
  site (`whatthefudge.gg`) or the hosted Supabase project. Local stack or the
  offline preview only.
- **Never weaken a test to get green.** No deleting, skipping or loosening
  assertions.
- Published and played content must stay stable: edits can invalidate saved
  picks, results and share links. Studio editing access is not permission to
  change approved content.

## Commands

Use the **root** app. Every result below was observed on `main` at `5c50109`
(2026-11-29, Node 22.23, npm 10.9, clean checkout, no `.env`).

| Purpose | Command | Result on `main` |
| --- | --- | --- |
| Install | `npm ci` | OK |
| Typecheck | none | There is no typecheck: the project is plain JavaScript/JSX with no TypeScript and no `typecheck` script |
| Unit tests | `npm run test:unit` | PASS — 59 files, 815 tests, about 30 s |
| Lint | `npm run lint` | **FAILS** — 28 problems (24 errors, 4 warnings); see below |
| Build | `npm run build` | OK — output in `dist/`; prints a "chunks are larger than 500 kB" warning |
| Local app | `npm run dev` | OK — with no Supabase values it serves an offline preview with a built-in demo puzzle |
| Database tests | `npm run test:db` | Not verified — needs the local Supabase stack, which needs Docker. Without it all 47 tests fail at setup |
| Everything | `npm test` | Runs `test:unit` then `test:db`, so it also needs the local stack |

Local database stack (local only, needs a Docker daemon; **not run** when this
file was written because the environment had none): `npm run db:start`,
`npm run db:reset`, `npm run db:status`, `npm run db:stop`. The database tests
refuse to run against anything but a loopback address.

### Known lint failures on `main` (do not "fix" these in unrelated work)

- `wtf-trivia/src/App.jsx` (the old nested scaffold): 17 errors, 3 warnings —
  `no-unused-vars` ×9, `no-empty` ×3, `react-hooks/set-state-in-effect` ×3,
  `react-hooks/rules-of-hooks` ×1, `no-undef` ×1, `react-hooks/exhaustive-deps` ×3 (warnings).
- `src/App.jsx`: 5 errors (`no-unused-vars`), 1 warning (`react-hooks/exhaustive-deps`).
- `src/HowToPlay.jsx`: 1 error (`react-hooks/refs`).
- `src/admin/adminCleanup.test.jsx`: 1 error (`no-unused-vars`).

Until these are cleared, "lint passes" means **no new problems**: compare your
count with the baseline above.

## Never run these

They need credentials and reach hosted services:

- `npm run hosted` / `node tools/hosted.mjs …` — reads and can change the
  **hosted** Supabase project through the Management API.
- `npm run workos` / `node tools/workos.mjs …` — creates or removes sign-in
  applications in WorkOS and rewires Supabase Auth (its `local` commands also
  need a WorkOS API key).
- Any Vercel deploy or promote command, and any command using
  `SUPABASE_ACCESS_TOKEN`, `WTF_PROJECT_REF`, `WTF_HOSTED_WRITE`,
  `WTF_WORKOS_WRITE` or a service-role key.
- Do not apply anything in `supabase/` (migrations or the loose `.sql` files) to
  a hosted project. Do not add or edit migrations unless the task explicitly
  asks for it.

Never commit `.env`, `.runtime/` or any key. `.env.example` lists the variable
names; real values live in Vercel settings.

## Where things live

- `src/App.jsx` — the main app (about 6,100 lines): routing, gameplay, archive, results.
- `src/*.jsx`, `src/*.js`, `src/*.css` — player-facing screens and helpers
  (home, how to play, results, share, streaks, archive, schedule). Unit tests
  sit next to the code as `*.test.js` / `*.test.jsx`.
- `src/admin/` — Puzzle Studio, the admin editor.
- `src/account/` — guest sessions, shared Sting Ray sign-in, Supabase client.
- `src/game/config.js` — runtime configuration read from environment variables. `src/dev/` — offline preview backend and demo art.
- `api/` — Vercel functions for share links (`/s/:code`) and puzzle links (`/quiz/:slug`, `/puzzle/:id`).
- `supabase/migrations/` — the database schema; `supabase/schema.sql` is an old snapshot for reference.
- `tests/db/` — database tests (`node:test`, local stack only).
- `tools/` — hosted-project tooling (see "Never run these").
- `docs/` — `SHARED-ACCOUNTS.md` (accounts design) and `pre-launch-checklist.md`.
- `public/`, `design/` — brand icons and approved source artwork.
- `vercel.json` — hosting routes. Vercel builds a preview for each pull request.
- `wtf-trivia/` — an old nested scaffold. **Not the app**; do not work there.

## Definition of done

1. The change does only what the task asked, on a branch, in a draft pull request.
2. `npm run test:unit` passes and `npm run build` succeeds.
3. `npm run lint` shows no problems beyond the baseline listed above.
4. If the change touches the database or accounts, `npm test` passes against the
   local stack — or the pull request says plainly that it could not be run.
5. Interface changes were checked in a browser against a local build, not the live site.
6. No puzzle content, unreleased answer, secret or hosted value appears anywhere in the change.
7. The pull request explains, in plain language, what changed, how to check it,
   the risks, and how to roll it back.
