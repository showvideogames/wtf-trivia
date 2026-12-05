# Sign-in rehearsal (isolated, local), 2026-12-03

LOCAL ONLY, fictional identities and sample fixtures. Builds on 07830cc3. No hosted access, no WorkOS access, no
change to the shared project, the live project, the guest-only preview deployment, Vercel or WorkOS.

Stacks: isolated auth fixture `wtf-staging-iso` (559xx, serves WTF alone, anonymous sign-ins OFF) and the
shared-shaped destination fixture `wtf-staging-dest` (557xx, synthetic Rainbow/Cluevoyance sentinels).
Supabase Auth's real custom-OIDC flow (`custom:platform`) against a local HTTPS stand-in for WorkOS
(`tools/staging-move/mock-idp.mjs`).

## npm run test:staging-move:signin: 8 passed, 0 failed (two consecutive runs)

```
ok 1 - shared project: the sign-in layer refuses it (other applications' tables), nothing changed
ok 2 - shared project: without an allow-list change, a WTF sign-in lands on the other game's Site URL and creates a shared identity
ok 3 - isolated project: 0003 needs the preview first; then 0001 + bucket + images + 0002 + 0003 apply with receipts and nothing outside wtf moves
ok 4 - browser: a device guest finishes today's puzzle, signs in through Supabase Auth's real OIDC callback, and adds the progress (re-scored by the server)
ok 5 - member: no Studio writes, Delete account held, sign-out returns to a device guest without an anonymous sign-in
ok 6 - admin: a fixture admin signs in, the operator's one-line grant takes effect, Studio shows the hidden draft and saves an edit through the UI
ok 7 - traffic: no anonymous sign-in anywhere, only the local stack and the stand-in were contacted
ok 8 - rollback: 0003 down restores the guest-only preview exactly; then the preview goes too; the stand-in is removed
```

## Package bytes (`supabase/staging-move/preview/MANIFEST.json`, sha256 b7494dccc3bb0e69d8561dcb7958e2b8f900c032bfb2bc56744fb3141895f18d)

| File | sha256 |
|---|---|
| 0001_wtf_preview_schema.sql (unchanged from 07830cc3) | d5d15a49f266b75b456455587c928dbfb122b0697cf1a927579a1d3f49fcf16b |
| 0002_wtf_preview_content.template.sql (unchanged) | 9dec0f9bd7a5ffb526a0d2f4035d3b69089a72958b2db2883132dbc378cee6bb |
| 0001_wtf_preview_schema.down.sql (unchanged) | b66f277a7b886640a8d0f9efa8f37363f90cefb1831fba27509aaeb8f1626e4d |
| 0003_wtf_signin_layer.sql | e947a232e3e8f375c907684145941034b0a70cd90d20780e37d87ff786daf477 |
| 0003_wtf_signin_layer.down.sql | 67f0f90920306a0a2270b596977e42875607e2cc5431b009b5dc2fa2256cf80f |

## Same tree, other checks

- `npm run test:staging-move` (migration rehearsal): 39 passed, 0 failed
- `npm run test:staging-move:preview` (guest-only package): 10 passed, 0 failed
- `npm run test:unit`: 63 files, 846 tests passed
- `npm run lint`: 28 problems (24 errors, 4 warnings), the documented baseline, none new
- `npm run build`: OK (the usual chunk-size warning)
- `npm run test:db` (repo dev stack): 64 passed, 0 failed
- `build-namespace.mjs --check` and `preview.mjs build --check`: up to date
