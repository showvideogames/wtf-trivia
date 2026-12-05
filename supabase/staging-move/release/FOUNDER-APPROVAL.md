# What The Fudge: moving the live site onto the studio's shared database

One page for Deb.

## Already decided (recorded; nothing to sign)

1. **Prepare the hosted move:** WTF moves into its own schema (`wtf`) in the studio's shared database.
2. **Beta players restart:** personal plays, streaks, favorites and beta accounts are not copied. Puzzles
   and images are.
3. **Keep the old project:** WTF's current Supabase project stays as it is and stays available. This work
   never deletes it, pauses it or frees its slot. That is a later, separate decision.

## The one approval (pending)

The gates file records the SHA-256 of the text between the markers below; the tools refuse to write
until it matches.

<!-- approval:start -->
I approve switching whatthefudge.gg from WTF's own database to schema `wtf` in the studio's shared database, on a day I choose, using release package wtf-release-r0001 (MANIFEST sha256 a28b7fa57c3faa4194a2e79587afc315effdc7b0f4bbe8098541fa7e4600008a), with the live baseline 5f6fa1ce82ce43cca0f09c474e9a8f16f9f5be2b as the last-resort version to switch back to. The new code goes live first on the old database, where nothing visible changes, and the database switch follows. I understand that, from the switch:

- Sign-in uses the studio's shared account system (the same login as the other games). A WTF account is created at a player's first sign-in; nobody's old beta account carries over.
- Guests play without an account. Their progress stays in their own browser until they sign in and choose "Add my progress". Anonymous sign-ins stay off for the whole shared database.
- Every puzzle and image is copied. The copied puzzles point to the copied images. The old database keeps its own copy unchanged.
- The public can read published puzzles only. Drafts and retired puzzles are visible to Studio admins only, and I must sign in once on the new site to be made an admin.
- "Delete account" is paused, with the message "Deleting a WTF Trivia account is paused while studio-wide account handling is reviewed. Nothing was deleted.", until the studio decides what deleting an account means across games.
- The shared database's sign-in settings gain one allowed return address, https://whatthefudge.gg/auth/callback. Nothing else in its sign-in settings changes.
- The synthetic test preview is removed from the shared database during the switch.
- Switching back is one Vercel action: back to the deployment that was live just before the switch (or to 5f6fa1ce), which still uses the untouched old database. Anything players do on the new database before a switch back (new accounts, plays, favorites) stays in the shared database and does not come back with it.
- Studio stays frozen until I decide the switch has held, because Studio edits made on the new database would not come back with a switch back. Removing the shared copy after a switch back would discard any such edits or new players' rows. That needs my separate, explicit approval, and the edits are exported first.
- Nobody merges, redeploys or promotes anything else to production from the moment the new code goes live until I decide the switch has held.
<!-- approval:end -->

**Signing:** put this file's approval-block SHA-256 (`node tools/staging-move/release.mjs approval-hash`),
`approved_by` and `approved_at` into the gates file (`gates.template.json`).

## Operator gates (checked at run time; not approvals)

| Gate | Checked by | When |
|---|---|---|
| Studio edits frozen | Deb confirms in the gates file (`operator_gates.studio_freeze`) | before any database write |
| Rainbow's owner has seen the shared-auth audit | recorded in the gates file (`operator_gates.rainbow_owner_reviewed`) | before any database write |
| Shared database ready (anonymous off, `wtf` exposed, preview state known) | `release.mjs check` (read-only) | before and after retiring the preview |
| Install, files, content, rebase applied exactly once | in-transaction receipts + `release.mjs verify` | step by step |
| Fresh-browser preview check GO | `release.mjs cutover-check` | before the switch |
| No other production merge, redeploy or promote | recorded in the gates file (`operator_gates.production_freeze`) | from step 10a until the switch has held |
| Site really switched | `release.mjs smoke` | right after the switch |
| Site really switched back (if ever) | `release.mjs smoke-site --expect-origin <old> --forbid-origin <shared>` | right after a switch back |
| Old database never touched | `tools/hosted.mjs counts` + `compare` (before vs after) | after the switch, and after any switch back |
