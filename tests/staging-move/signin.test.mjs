// The sign-in rehearsal, fully ISOLATED and local (supabase/staging-move/signin/README.md):
//
//   * an isolated auth fixture (wtf-staging-iso, 559xx) that serves WTF alone, anonymous sign-ins OFF;
//   * the guest-only preview package (0001 + bucket + images + 0002), then the sign-in layer 0003;
//   * Supabase Auth's REAL custom OIDC flow for `custom:platform`, with a LOCAL HTTPS stand-in for
//     WorkOS (tools/staging-move/mock-idp.mjs) issuing WorkOS-shaped fixture users;
//   * the real app, built locally in device-guest mode, driven in Chromium: guest progress, sign-in
//     through the callback, "Add my progress", member limits, held deletion, sign-out, a fixture
//     admin editing a draft in Studio;
//   * the shared-shaped destination fixture (557xx) as evidence of why this cannot run in the shared
//     project: 0003 refuses it, and without an allow-list change the sign-in lands on the other game's
//     Site URL.
//
// Start both stacks first: node tools/staging-move/fixture.mjs iso-start && … dest-start
// Then: npm run test:staging-move:signin. Fictional identities only; nothing hosted.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { rmSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";
import { addDestSentinels, destStack, isoStack, resetDest, resetIso, writeDestTarget, writeIsoTarget, ROOT, RUNTIME } from "../../tools/staging-move/fixture.mjs";
import { loadTargetFile } from "../../tools/staging-move/target.mjs";
import { psql } from "../../tools/staging-move/lib.mjs";
import { bucket, cleanupStorage, metadataFingerprint, runSql, upload, verify } from "../../tools/staging-move/preview.mjs";
import { ensureIdpNetwork, removeIdpNetwork, startMockIdp, trustInContainer, untrustInContainer } from "../../tools/staging-move/mock-idp.mjs";

const ISO_AUTH = "supabase_auth_wtf-staging-iso";
const DEST_AUTH = "supabase_auth_wtf-staging-dest";
const APP_PORT = 5176;
const APP = `http://127.0.0.1:${APP_PORT}`;
const CLIENT = { id: "wtf-fixture-client", secret: "fixture-only-not-a-secret" };
const MEMBER = { sub: "user_FIXTUREMEMBERSIGNIN0001", email: "member.signin@example.test" };
const ADMIN = { sub: "user_FIXTUREADMINSIGNIN00001", email: "admin.signin@example.test" };
const LOG = path.join(RUNTIME, "signin-rehearsal");

let I, D, iso, dest, idp, M0, browser, context, page, server;
const seen = { signups: 0, foreign: new Set(), idp: [] };
const qi = (sql) => psql(I.dbUrl, sql);

async function providerOn(stack) {
  const admin = createClient(stack.apiUrl, stack.serviceKey, { auth: { persistSession: false } });
  await admin.auth.admin.customProviders.deleteProvider("custom:platform").catch(() => {});
  const r = await admin.auth.admin.customProviders.createProvider({ provider_type: "oidc", identifier: "custom:platform", name: "Shared account (local fixture)", client_id: CLIENT.id, client_secret: CLIENT.secret, issuer: idp.issuer, scopes: ["openid", "email", "profile"], pkce_enabled: true });
  if (r.error) throw new Error(`provider: ${r.error.message}`);
}
async function healthy(stack) {
  for (let i = 0; i < 80; i++) { try { if ((await fetch(`${stack.apiUrl}/auth/v1/health`, { headers: { apikey: stack.anonKey } })).ok) return; } catch { /* restarting */ } await new Promise((r) => setTimeout(r, 500)); }
  throw new Error("auth did not come back");
}
const body = async () => page.locator("body").innerText();
const go = async (p) => { await page.goto(`${APP}${p}`, { waitUntil: "networkidle" }); await page.waitForTimeout(500); };
const deviceRecord = async (id) => page.evaluate((pid) => { try { return JSON.parse(localStorage.getItem("wtf-device-progress:v1") || "{}").records?.[pid] ?? null; } catch { return null; } }, id);
const session = async () => page.evaluate(() => { const k = Object.keys(localStorage).find((x) => x.startsWith("sb-") && x.endsWith("-auth-token")); return k ? JSON.parse(localStorage.getItem(k)) : null; });

async function signInThroughTheApp(identity) {
  idp.next(identity);
  await go("/");
  await page.getByRole("button", { name: "Sign in" }).first().click({ force: true });
  await page.locator("[data-testid=platform-sign-in]").click({ force: true });
  // App → GoTrue /authorize → stand-in /authorize → GoTrue /callback → app /auth/callback → back.
  await page.waitForURL((u) => u.origin === APP && u.pathname === "/auth/callback", { timeout: 30000 });
  await page.waitForURL((u) => u.origin === APP && u.pathname !== "/auth/callback", { timeout: 30000 });
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(1000);
}

before(async () => {
  resetIso();
  resetDest();
  await addDestSentinels();
  I = isoStack();
  D = destStack();
  iso = loadTargetFile(writeIsoTarget(), "destination");
  dest = loadTargetFile(writeDestTarget(), "destination");
  rmSync(LOG, { recursive: true, force: true });
  M0 = metadataFingerprint(iso);
  idp = await startMockIdp({ ip: ensureIdpNetwork(ISO_AUTH), clientId: CLIENT.id, clientSecret: CLIENT.secret });
  ensureIdpNetwork(DEST_AUTH);
  idp.allowRedirect(`${I.apiUrl}/auth/v1/callback`);
  idp.allowRedirect(`${D.apiUrl}/auth/v1/callback`);
  trustInContainer(ISO_AUTH, idp.ca);
  trustInContainer(DEST_AUTH, idp.ca);
  await healthy(I);
  await healthy(D);
});

after(async () => {
  try { await context?.close(); await browser?.close(); } catch { /* closed */ }
  try { process.kill(-server?.pid, "SIGTERM"); } catch { /* gone */ }
  await idp?.close();
});

// ------------------------------------------------------------ why not the shared project

test("shared project: the sign-in layer refuses it (other applications' tables), nothing changed", () => {
  const before = metadataFingerprint(dest);
  assert.throws(() => runSql({ dest, step: "signin", logTo: LOG, apply: true }), /also holds other applications' tables \(cluevoyance\.accounts, cluevoyance\.scores, public\.accounts/);
  assert.equal(metadataFingerprint(dest), before);
});

test("shared project: without an allow-list change, a WTF sign-in lands on the other game's Site URL and creates a shared identity", async () => {
  await providerOn(D);
  const usersBefore = Number(psql(D.dbUrl, "select count(*) from auth.users")); // test-side, local fixture
  idp.next({ sub: "user_FIXTURESHAREDPROBE00001", email: "shared.probe@example.test" });
  const verifier = randomBytes(32).toString("base64url");
  const u = new URL(`${D.apiUrl}/auth/v1/authorize`);
  u.searchParams.set("provider", "custom:platform");
  // WTF's preview origin on ANOTHER host than the shared project's Site URL (GoTrue accepts any redirect on
  // the Site URL's own hostname, so a different hostname models a Vercel preview vs Rainbow's site).
  u.searchParams.set("redirect_to", `http://localhost:${APP_PORT}/auth/callback`);
  u.searchParams.set("code_challenge", createHash("sha256").update(verifier).digest("base64url"));
  u.searchParams.set("code_challenge_method", "s256");
  let loc = (await fetch(u, { redirect: "manual" })).headers.get("location");
  const prev = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"; // this probe's own requests to the throwaway-CA stand-in only
  try { loc = (await fetch(loc, { redirect: "manual" })).headers.get("location"); } finally { if (prev === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED; else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prev; }
  loc = (await fetch(loc, { redirect: "manual" })).headers.get("location");
  const landed = new URL(loc);
  assert.equal(landed.origin, "http://127.0.0.1:5173", "the code is delivered to the shared project's Site URL (the other game), not to WTF");
  assert.ok(landed.searchParams.get("code"), "with a live sign-in code");
  assert.equal(Number(psql(D.dbUrl, "select count(*) from auth.users")), usersBefore + 1, "the sign-in created an identity in the shared auth space");
  const admin = createClient(D.apiUrl, D.serviceKey, { auth: { persistSession: false } });
  await admin.auth.admin.customProviders.deleteProvider("custom:platform");
});

// ------------------------------------------------------------ the isolated project: packages

test("isolated project: 0003 needs the preview first; then 0001 + bucket + images + 0002 + 0003 apply with receipts and nothing outside wtf moves", async () => {
  assert.throws(() => runSql({ dest: iso, step: "signin", logTo: LOG, apply: true }), /preview schema is not installed; nothing was changed/);
  runSql({ dest: iso, step: "schema", logTo: LOG, apply: true });
  await bucket({ dest: iso, logTo: LOG, apply: true });
  await upload({ dest: iso, logTo: LOG, apply: true });
  runSql({ dest: iso, step: "content", logTo: LOG, apply: true });
  assert.deepEqual((await verify({ dest: iso })).failures, []);
  runSql({ dest: iso, step: "signin", logTo: LOG, apply: false });
  assert.equal(qi("select to_regclass('wtf.accounts') is null"), "t", "dry run created nothing");
  const r = runSql({ dest: iso, step: "signin", logTo: LOG, apply: true });
  assert.deepEqual(r.receipts.map((x) => x.version), ["wtf-preview-0001", "wtf-preview-0002-content", "wtf-signin-0003"]);
  assert.throws(() => runSql({ dest: iso, step: "signin", logTo: LOG, apply: true }), /already present; nothing was changed/);
  const v = await verify({ dest: iso, layer: "signin" });
  assert.deepEqual(v.failures, []);
  assert.equal(qi("select count(*) from pg_constraint c join pg_class t on t.oid = c.confrelid where c.contype = 'f' and c.connamespace = 'wtf'::regnamespace and t.relnamespace <> 'wtf'::regnamespace"), "0");
  assert.equal(metadataFingerprint(iso), M0, "catalog outside wtf unchanged");
});

// ------------------------------------------------------------ the app: guest → sign-in → handoff → Studio

test("browser: a device guest finishes today's puzzle, signs in through Supabase Auth's real OIDC callback, and adds the progress (re-scored by the server)", async () => {
  await providerOn(I);
  const { chromium } = createRequire(import.meta.url)("playwright");
  const dist = path.join(os.tmpdir(), "wtf-signin-dist");
  const env = { ...process.env, VITE_SUPABASE_URL: I.apiUrl, VITE_SUPABASE_ANON_KEY: I.anonKey, VITE_SUPABASE_DB_SCHEMA: "wtf", VITE_GUEST_MODE: "device",
    VITE_PLATFORM_DISCOVERY_URL: `${idp.issuer}/.well-known/openid-configuration`, VITE_ADMIN_PASSWORD: "fixture-studio-password" };
  execFileSync("npx", ["vite", "build", "--outDir", dist, "--emptyOutDir"], { cwd: ROOT, env, stdio: "ignore" });
  server = spawn(process.execPath, [path.join(ROOT, "node_modules/vite/bin/vite.js"), "preview", "--outDir", dist, "--port", String(APP_PORT), "--strictPort", "--host", "127.0.0.1"], { cwd: ROOT, env, stdio: "ignore", detached: true });
  for (let i = 0; i < 60; i++) { try { if ((await fetch(`${APP}/`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 200)); }
  // Straight to the local stack and the local stand-in, never through the sandbox's outbound proxy.
  browser = await chromium.launch({ args: ["--proxy-server=direct://", "--proxy-bypass-list=*"] });
  // The throwaway CA is trusted by this test browser only (and the local GoTrue container).
  context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce", ignoreHTTPSErrors: true });
  const idpHost = new URL(idp.issuer).hostname;
  await context.route("**/*", (route) => {
    const u = new URL(route.request().url());
    if (u.hostname === idpHost) { seen.idp.push(u.pathname); return route.continue(); }
    if (!/^(127\.0\.0\.1|localhost)$/.test(u.hostname)) { seen.foreign.add(`${u.hostname}${u.pathname}`); return route.abort(); }
    if (u.pathname === "/auth/v1/signup" && route.request().method() === "POST") seen.signups++;
    return route.continue();
  });
  page = await context.newPage();

  // 1. Device guest: today's puzzle to the score (nothing written to the server).
  await go("/");
  await page.getByText(/play today/i).first().click({ force: true });
  for (let i = 0; i < 40; i++) {
    await page.waitForTimeout(400);
    const next = page.locator("button", { hasText: /next question|see my score/i });
    if (await next.count()) { const label = await next.first().innerText(); await next.first().click({ force: true }); if (/score/i.test(label)) break; }
    else { const c = page.locator("button").filter({ hasText: "Unlikely (sample)" }).last(); if (await c.count()) await c.click({ force: true }); }
  }
  let device = null;
  for (let i = 0; i < 50 && !device?.completed; i++) { device = await deviceRecord("pv-0006"); await page.waitForTimeout(200); }
  assert.equal(device?.completed, true);
  assert.equal(qi("select count(*) from wtf.players"), "0", "a device guest writes nothing");

  // 2. Sign in as a fixture member through the real callback path, then Add my progress.
  await signInThroughTheApp(MEMBER);
  const add = page.locator("button", { hasText: "Add my progress" });
  for (let i = 0; i < 30 && !(await add.count()); i++) await page.waitForTimeout(300);
  if (!(await add.count())) await page.screenshot({ path: path.join(LOG, "no-prompt.png") });
  assert.ok(await add.count(), "the existing prompt appears after the sign-in");
  await add.first().click({ force: true });
  await page.waitForTimeout(2000);
  const member = qi(`select user_id from wtf.accounts where global_user_id = '${MEMBER.sub}'`);
  assert.match(member, /^[0-9a-f-]{36}$/, "ensure_account created the WTF account from the custom:platform identity");
  assert.equal(qi(`select score || '|' || case when completed then 't' else 'f' end from wtf.game_records where player_id = '${member}' and puzzle_id = 'pv-0006'`), `${device.score}|t`);
  assert.equal(await deviceRecord("pv-0006"), null, "the device copy is cleared after the add");
  assert.ok(idp.log.some((l) => l.path === "/token") && idp.log.some((l) => l.path === "/jwks"), "GoTrue exchanged the code and verified the ID token");
});

test("member: no Studio writes, Delete account held, sign-out returns to a device guest without an anonymous sign-in", async () => {
  const s = await session();
  assert.ok(s?.access_token, "signed in");
  const api = (p, init = {}) => fetch(`${I.apiUrl}/rest/v1/${p}`, { ...init, headers: { apikey: I.anonKey, Authorization: `Bearer ${s.access_token}`, "Accept-Profile": "wtf", "Content-Profile": "wtf", "Content-Type": "application/json", Prefer: "return=representation", ...(init.headers || {}) } });
  const upd = await api("games?id=eq.pv-0009", { method: "PATCH", body: JSON.stringify({ theme_title: "member edit" }) });
  assert.deepEqual(upd.ok ? await upd.json() : [], [], "a member cannot edit content");
  const del = await api("rpc/delete_my_account", { method: "POST", body: "{}" });
  assert.match(await del.text(), /paused while studio-wide account handling is reviewed\. Nothing was deleted\./);
  assert.equal(qi(`select count(*) from wtf.accounts where global_user_id = '${MEMBER.sub}'`), "1");
  await go("/");
  await page.getByRole("button", { name: "Account" }).first().click({ force: true });
  await page.locator("[data-testid=sign-out]").click({ force: true });
  await page.waitForTimeout(1500);
  assert.equal(await session(), null, "the session is gone locally");
  assert.match(await body(), /PLAY TODAY|PREVIEW SAMPLE/i);
});

test("admin: a fixture admin signs in, the operator's one-line grant takes effect, Studio shows the hidden draft and saves an edit through the UI", async () => {
  await signInThroughTheApp(ADMIN);
  // The operator step (isolated project only): grant by the WorkOS-shaped id; no auth table is read.
  qi(`insert into wtf.admins (user_id) select user_id from wtf.accounts where global_user_id = '${ADMIN.sub}'`);
  assert.equal(qi("select count(*) from wtf.admins"), "1");
  await go("/admin");
  const pw = page.locator("input[type=password]");
  if (await pw.count()) { await pw.first().fill("fixture-studio-password"); await pw.first().press("Enter"); await page.waitForTimeout(1500); }
  assert.match(await body(), /PREVIEW SAMPLE: Hidden Draft/, "the admin sees the draft the public cannot");
  // Studio needs a date to save a draft and 4+ questions to publish; the sample fixtures are small, so the
  // admin edits the dated, retired fixture (pv-0010), which saves as is.
  const row = page.locator("tr, li, div").filter({ hasText: "PREVIEW SAMPLE: Retired" }).filter({ has: page.locator("button", { hasText: /^Edit$/ }) }).last();
  await row.locator("button", { hasText: /^Edit$/ }).first().click({ force: true });
  await page.waitForTimeout(800);
  await page.locator("#ps-theme").fill("PREVIEW SAMPLE: Retired (edited in Studio)");
  await page.locator("button", { hasText: /^Save$/ }).first().click({ force: true });
  await page.waitForTimeout(1200);
  const confirm = page.locator("[role=dialog] button").filter({ hasText: /save|yes|confirm/i });
  if (await confirm.count()) await confirm.last().click({ force: true });
  for (let i = 0; i < 30 && qi("select theme_title from wtf.games where id = 'pv-0010'") !== "PREVIEW SAMPLE: Retired (edited in Studio)"; i++) await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(LOG, "studio-after-save.png") });
  assert.equal(qi("select theme_title || '|' || status from wtf.games where id = 'pv-0010'"), "PREVIEW SAMPLE: Retired (edited in Studio)|retired");
  // The public still sees published fixtures only.
  const pub = await (await fetch(`${I.apiUrl}/rest/v1/games?select=id&id=in.(pv-0009,pv-0010)`, { headers: { apikey: I.anonKey, "Accept-Profile": "wtf" } })).json();
  assert.deepEqual(pub, [], "the public never sees the draft or the retired fixture, edited or not");
});

test("traffic: no anonymous sign-in anywhere, only the local stack and the stand-in were contacted", () => {
  assert.equal(seen.signups, 0);
  // Aborted, never reached: the web font, and Studio's share-card preview falling back to the live site's
  // brand image (src/puzzleMeta.js BRAND_IMAGE; an existing Studio behaviour, unchanged here).
  const unexpected = [...seen.foreign].filter((h) => !h.startsWith("fonts.googleapis.com/") && !/^whatthefudge\.gg\/[\w.-]+\.(png|jpg|webp|svg)$/.test(h));
  assert.deepEqual(unexpected, [], JSON.stringify([...seen.foreign]));
  // The browser follows the redirects itself, so the stand-in's own log is the record of each hop.
  assert.equal(idp.log.filter((l) => l.path === "/authorize").length, 3, "three sign-ins went through the provider (shared probe, member, admin)");
  assert.equal(idp.log.filter((l) => l.path === "/token").length, 3, "and GoTrue exchanged each code itself");
});

// ------------------------------------------------------------ rollback

test("rollback: 0003 down restores the guest-only preview exactly; then the preview goes too; the stand-in is removed", async () => {
  await context.close(); context = null;
  await browser.close(); browser = null;
  try { process.kill(-server.pid, "SIGTERM"); } catch { /* gone */ }
  const down = runSql({ dest: iso, step: "signin-down", logTo: LOG, apply: true });
  assert.deepEqual(down.receipts.map((x) => x.version), ["wtf-preview-0001", "wtf-preview-0002-content"]);
  assert.deepEqual((await verify({ dest: iso })).failures, [], "the guest-only preview verifies again");
  // pv-0009's Studio edit is a fixture change; the package's own content is restored by re-running 0001/0002 after down.
  await cleanupStorage({ dest: iso, logTo: LOG, apply: true });
  runSql({ dest: iso, step: "down", logTo: LOG, apply: true });
  assert.equal(qi("select count(*) from pg_class where relnamespace = 'wtf'::regnamespace"), "0");
  assert.equal(metadataFingerprint(iso), M0, "the isolated project's catalog outside wtf is exactly as before");
  // Fixture identities live in the isolated project's auth only; the local reset removes them.
  const admin = createClient(I.apiUrl, I.serviceKey, { auth: { persistSession: false } });
  await admin.auth.admin.customProviders.deleteProvider("custom:platform");
  assert.equal(untrustInContainer(ISO_AUTH), true);
  assert.equal(untrustInContainer(DEST_AUTH), true);
  removeIdpNetwork(ISO_AUTH);
  removeIdpNetwork(DEST_AUTH);
  await healthy(I);
  assert.doesNotMatch(execFileSync("docker", ["exec", ISO_AUTH, "cat", "/etc/ssl/certs/ca-certificates.crt"], { encoding: "utf8" }), /WTF fixture CA/);
  void readFileSync;
});
