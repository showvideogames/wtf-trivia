# WTF sign-in rehearsal: member, Studio admin and guest handoff, isolated

**Decision: a real WorkOS sign-in for WTF can't be isolated safely in the current shared project.**
Nothing was opened there:
- no Auth setting changed;
- no grant added;
- no identity created;
- the guest-only preview's deployment and settings untouched.

The sign-in path was instead built and rehearsed in an **isolated** auth fixture (local), exercising
Supabase Auth's real custom-OIDC callback end to end. The one hop that needs real WorkOS credentials
is a ready, operator-run procedure against the same isolated stack (§3).

## 1. Why the shared project can't host this rehearsal (evidence)

| Blocker in the shared studio project | Evidence |
|---|---|
| **Redirects are project-wide.** A sign-in from the WTF preview origin goes to the shared project's Site URL (Rainbow's site) with a live code, unless the project-wide redirect allow-list is changed. That change is a production Auth change | `signin.test.mjs` test 2, on the shared-shaped fixture: the code lands on the other game's Site URL (`127.0.0.1:5173`), not on WTF's origin |
| **Every sign-in writes an identity into the shared `auth.users`.** That is the identity space Rainbow's current deletion removes from | Same test: `auth.users` +1 in the shared fixture |
| **One `custom:platform` provider per project.** WTF would sign in through Rainbow's provider and WorkOS application; giving WTF its own would be a shared login change | Supabase Auth's custom-provider model (`tools/workos.mjs installProvider` replaces the single `custom:platform`) |
| **Member and admin flows need identity, progress and role tables plus an admin grant.** The protected four-table schema deliberately has none, and adding them is a permission change in a shared production database | `signin.test.mjs` test 1: the sign-in layer **refuses** the shared-shaped project ("also holds other applications' tables …; nothing was changed") |

The sign-in layer (`0003`) enforces this itself: it runs only in an auth project that serves WTF alone
(a catalog check, with no row reads). On the shared project it refuses before changing anything.

## 2. Built and rehearsed here: the isolated alternative (local, fictional only)

`npm run test:staging-move:signin` passes 8 of 8, in about 2 minutes.

| | What ran |
|---|---|
| Isolated auth fixture | `supabase/staging-move/isolated-fixture/`: a local stack serving WTF alone. Anonymous sign-ins OFF; `wtf` exposed; Storage on; the app's origin as the only redirect |
| Packages, exact bytes | the guest-only preview, unchanged from `07830cc3` (0001, bucket via the Storage API, 15 images, 0002), then **0003 sign-in layer** (below). Receipts in the same transaction; catalog outside `wtf` unchanged |
| Real callback path | the app's Sign In → GoTrue `/authorize` → identity provider → GoTrue `/callback` (code exchange, ID token verified against JWKS) → app `/auth/callback` (PKCE) → `ensure_account` from the `custom:platform` identity. The identity provider is a **local HTTPS stand-in for WorkOS** (`tools/staging-move/mock-idp.mjs`) issuing WorkOS-shaped fixture users; everything else is the real GoTrue and the real app |
| Existing guest progress | a device guest finishes today's sample puzzle (zero server writes) → signs in → "Bring your progress with you?" → **Add my progress** → the server re-scores and stores it (equal to the device's) → the device copy is cleared |
| Fake member | can't edit content (RLS). Delete account is **held** (approved sentence, nothing deleted). Sign-out returns to a device guest; **zero anonymous sign-ins** throughout |
| Fake Studio admin | signs in → the operator's one-line grant (by WorkOS-shaped id; no auth table read) → Studio shows the hidden draft and **saves an edit through the UI**. The public still sees published fixtures only |
| Media | only the preview bucket's sample images; the source project isn't involved |
| Rollback | 0003 down → the guest-only preview verifies again unchanged. Then storage cleanup + 0001 down → the isolated project's catalog is exactly as before. Provider, throwaway CA and test network removed |

Fixture-only plumbing (local test harness, never shipped):
- **The stand-in's address:** it listens on a TEST-NET-2 address (`198.51.100.1`, a dedicated Docker
  network) because GoTrue refuses private-network issuers. WorkOS is a public HTTPS issuer, so hosted needs
  no equivalent.
- **Trust and proxy:** its throwaway CA is trusted only by the local GoTrue container and the test browser.
  The test browser bypasses this sandbox's outbound proxy.

**Not proven here:** the WorkOS hop itself (AuthKit login page, WorkOS's own token endpoint), because
this session has no WorkOS access or secrets by design. §3 covers it with the operator's own credentials,
still fully isolated.

## 3. Operator-run: the real WorkOS Staging round trip, still isolated

This runs on the operator's machine, where the browser and the local stack share `127.0.0.1`. It needs the
operator's **WorkOS Staging** API key and creates a **disposable** WorkOS Staging application whose only
redirect is the local GoTrue callback. Nothing in the shared project, the live project or the existing
WorkOS applications changes. It is a separate approval because it creates a WorkOS Staging object.

```bash
git checkout <this commit>
```

```bash
npm ci
```

```bash
node tools/staging-move/fixture.mjs iso-start
```

```bash
node -e 'import("./tools/staging-move/fixture.mjs").then(f=>console.log(f.writeIsoTarget()))'
```

```bash
P="node tools/staging-move/preview.mjs"; T=.runtime/staging-move/targets/isolated.json; L=.runtime/signin-$(date -u +%Y%m%d)
```

```bash
$P sql --dest $T --step schema --log $L --apply
```

```bash
$P bucket --dest $T --log $L --apply && $P upload --dest $T --log $L --apply
```

```bash
$P sql --dest $T --step content --log $L --apply && $P sql --dest $T --step signin --log $L --apply
```

```bash
$P verify --dest $T --layer signin
```

The disposable WorkOS Staging application and provider, on the isolated stack only (the staging domain
must contain "staging"):

```bash
export WORKOS_STAGING_API_KEY=… WTF_WORKOS_WRITE=yes WTF_LOCAL_WORKDIR=.runtime/staging-move/iso
```

```bash
npm run workos -- local register --authkit-domain <name>-staging.authkit.app
```

```bash
npm run workos -- local wire
```

Build and serve the app against the isolated stack (`VITE_SUPABASE_URL`/`ANON_KEY` from
`npx supabase status --workdir .runtime/staging-move/iso`):

```bash
VITE_SUPABASE_URL=http://127.0.0.1:55921 VITE_SUPABASE_ANON_KEY=<local anon key> VITE_SUPABASE_DB_SCHEMA=wtf VITE_GUEST_MODE=device VITE_PLATFORM_DISCOVERY_URL=https://<name>-staging.authkit.app/.well-known/openid-configuration npx vite build --outDir /tmp/wtf-signin && npx vite preview --outDir /tmp/wtf-signin --port 5176 --host 127.0.0.1
```

Then, in a browser at `http://127.0.0.1:5176`:
1. **Guest first:** play today's sample puzzle as a guest, then **Sign In** with a WorkOS Staging **test
   user**, an invented address created in WorkOS Staging (not a personal identity).
2. **Add my progress.** Expect the stored score to equal the played one, and the same in the isolated DB.
3. **Admin:** sign in as a second test user, then grant it (isolated stack only):

```bash
psql postgresql://postgres:postgres@127.0.0.1:55922/postgres -c "insert into wtf.admins (user_id) select user_id from wtf.accounts where global_user_id = 'user_…';"
```

   Open `/admin` and save an edit to the retired sample fixture.

**Rollback:**
- `npm run workos -- local remove` deletes the disposable WorkOS application and the provider.
- `$P sql --dest $T --step signin-down --log $L --apply`, then `cleanup-storage --apply` and `--step down --apply`.
- `node tools/staging-move/fixture.mjs iso-stop`. The test users exist only in WorkOS Staging (delete them
  there) and in the local stack.

## 4. If an isolated hosted auth project becomes available (settings to pass through)

A hosted rehearsal needs a project that serves **WTF alone**. That rules out the shared studio project,
and rules out the live Trivia project, which must stay unchanged. With such a project, the exact settings
are, all scoped to it:

| Setting | Value |
|---|---|
| Auth, anonymous sign-ins | OFF (device guests) |
| Auth, Site URL | the protected preview origin |
| Auth, redirect allow-list | `https://<preview-origin>/auth/callback` |
| Auth, provider | `custom:platform` (OIDC, PKCE): issuer `https://<name>-staging.authkit.app`; client id/secret of a **dedicated** WorkOS Staging application whose only redirect is `https://<that-ref>.supabase.co/auth/v1/callback` (`tools/workos.mjs hosted register/wire`, with that project's ref) |
| Data API, exposed schemas | add `wtf` after 0001 |
| SQL, in order | 0001 → bucket (Storage API) → images → 0002 → 0003 (`preview.mjs sql/bucket/upload`, each with `--confirm-target`) |
| Admin | `insert into wtf.admins (user_id) select user_id from wtf.accounts where global_user_id = 'user_…';` |
| Vercel, preview env of a **new** preview, not the guest-only one | that project's URL/key, `VITE_SUPABASE_DB_SCHEMA=wtf`, `SUPABASE_DB_SCHEMA=wtf`, `VITE_GUEST_MODE=device`, `VITE_PLATFORM_DISCOVERY_URL=https://<name>-staging.authkit.app/.well-known/openid-configuration` |

**Blockers today:**
- **No isolated hosted project.** Both free slots are in use (the live Trivia project and the shared studio
  project), and no purchase is allowed.
- **WorkOS Staging access** is held by the operator.

## Package (`supabase/staging-move/preview/`, MANIFEST.json sha256 `b7494dccc3bb0e69d8561dcb7958e2b8f900c032bfb2bc56744fb3141895f18d`)

| File | sha256 | Note |
|---|---|---|
| 0001 / 0002 / 0001 down | unchanged from `07830cc3` | the deployed guest-only preview's exact bytes |
| `0003_wtf_signin_layer.sql` | `e947a232e3e8f375c907684145941034b0a70cd90d20780e37d87ff786daf477` | 159 statements allow-listed **verbatim** from the reviewed candidate. The only change: PostgreSQL 17's `MAINTAIN` is dropped from grant lists |
| `0003_wtf_signin_layer.down.sql` | `67f0f90920306a0a2270b596977e42875607e2cc5431b009b5dc2fa2256cf80f` | drops exactly the 0003 objects; 0001/0002 stay |

**0003 adds:**
- **Tables (7):** players, plays, counters, favorites, WTF accounts, admins, flags.
- **Functions (25) and triggers (8):**
  - account: `ensure_account`, `wtf_uid`, `is_wtf_admin`;
  - play: `complete_my_game`, favorites, stats;
  - Studio's slug, updated-at and played-question lock;
  - `import_device_history`.
- **Policies:** Studio admin read and write on `wtf.games`.
- **A held Delete-account stub:** refuses with the approved sentence.

**0003 never adds:**
- a foreign key to `auth.users`;
- any function that deletes accounts, players, admins or auth rows;
- the anonymous-guest handoff;
- Auth or Storage DDL.

No function runs for PUBLIC: only the reviewed role grants apply, and the public key can't call any
account function or read any personal table (`verify --layer signin`).

**Existing Studio behaviour noted during the rehearsal:** with no artwork, Studio's share-card preview
requests the live site's brand image (`https://whatthefudge.gg/icon-512.png`, a static file). The test
browser aborted it, so the live site was not contacted. This is unchanged app behaviour, worth knowing for
a protected preview.
