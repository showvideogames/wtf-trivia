// The SYNTHETIC protected preview package, rehearsed byte for byte on the LOCAL
// destination fixture (shared auth, anonymous sign-ins OFF, other games'
// sentinels). Start it first: node tools/staging-move/fixture.mjs dest-start
// Then: npm run test:staging-move:preview
//
// No hosted target, no real data, no auth identity is created or deleted.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { destStack, resetDest, addDestSentinels, writeDestTarget, ROOT, RUNTIME } from "../../tools/staging-move/fixture.mjs";
import { loadTargetFile } from "../../tools/staging-move/target.mjs";
import { psql } from "../../tools/staging-move/lib.mjs";
import { build, bucket, cleanupStorage, metadataFingerprint, readManifest, runSql, upload, verify } from "../../tools/staging-move/preview.mjs";
import { METADATA_FINGERPRINT_SQL, PREVIEW_POLICIES, PREVIEW_TABLES, packageFiles } from "../../tools/staging-move/preview-package.mjs";
import puzzleHandler, { clearShellCache } from "../../api/puzzle.js";
import shareHandler from "../../api/share.js";
import { resultCode } from "../../src/shareLink.js";

let D, dest, M0, sentinelCounts;
const LOG = path.join(RUNTIME, "preview-rehearsal");
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const q = (sql) => psql(D.dbUrl, sql);
const SENTINELS = ["public.accounts", "public.rainbow_scores", "public.rainbow_leaderboard", "cluevoyance.accounts", "cluevoyance.scores"];
const counts = () => Object.fromEntries(SENTINELS.map((t) => [t, q(`select count(*) from ${t}`)]));
const STEP = { schema: "schema", content: "content", down: "down" };

before(async () => {
  resetDest();
  await addDestSentinels();
  D = destStack();
  dest = loadTargetFile(writeDestTarget(), "destination");
  rmSync(LOG, { recursive: true, force: true });
  M0 = metadataFingerprint(dest);
  sentinelCounts = counts(); // test-side check on the synthetic fixture only; the package itself never reads them
});

// ------------------------------------------------------------ the bytes

test("package: committed bytes equal the generator and MANIFEST.json; the SQL touches nothing outside wtf", () => {
  assert.equal(build({ check: true }).written, 0);
  const manifest = readManifest();
  for (const f of manifest.files) assert.equal(sha256(readFileSync(path.join(ROOT, "supabase/staging-move/preview", f.path))), f.sha256, f.path);
  for (const [rel, bytes] of packageFiles()) {
    if (!rel.endsWith(".sql") || rel.startsWith("0003_")) continue; // the guest-only files; 0003 has its own checks
    const sql = bytes.toString("utf8");
    const body = sql.split(METADATA_FINGERPRINT_SQL).join(""); // the catalog fingerprint reads pg_catalog only
    assert.doesNotMatch(body, /\bauth\.|\bstorage\./i, `${rel} names auth or storage`);
    assert.doesNotMatch(body, /\bcreate\s+(or\s+replace\s+)?function\b|\bcreate\s+trigger\b|\bsecurity\s+definer\b/i, `${rel} creates code`);
    assert.doesNotMatch(body, /\breferences\s+(?!wtf\.)/i, `${rel} has a foreign key leaving wtf`);
    assert.match(sql, /^begin;\nset local lock_timeout = '3s';\nset local statement_timeout = '30s';/m, `${rel} is not one bounded transaction`);
    assert.equal(sql.split("commit; -- wtf-preview:end").length, 2, `${rel} must end with exactly one commit`);
    for (const m of body.matchAll(/create policy (\w+) on (\S+)/gi)) {
      assert.ok(PREVIEW_POLICIES.includes(m[1]), m[1]);
      assert.match(m[2], /^wtf\./);
    }
  }
  assert.doesNotMatch(METADATA_FINGERPRINT_SQL, /\bauth\.|\bstorage\.|\bpublic\./, "the fingerprint reads catalogs only");
  assert.ok(manifest.fixtures.ids.every((id) => /^pv-\d{4}$/.test(id)));
});

// ------------------------------------------------------------ schema

test("schema: dry run creates nothing; applied, four tables, three named read policies, no code, no links out; a second run is refused", () => {
  const dry = runSql({ dest, step: STEP.schema, logTo: LOG, apply: false });
  assert.equal(dry.metadata_outside_wtf_unchanged, true);
  assert.equal(q("select count(*) from pg_class where relnamespace = 'wtf'::regnamespace"), "0");
  const r = runSql({ dest, step: STEP.schema, logTo: LOG, apply: true });
  assert.deepEqual(r.receipts.map((x) => x.version), ["wtf-preview-0001"]);
  assert.equal(q("select string_agg(relname, ',' order by relname) from pg_class where relnamespace = 'wtf'::regnamespace and relkind = 'r'"), [...PREVIEW_TABLES].sort().join(","));
  assert.equal(q("select string_agg(policyname, ',' order by policyname) from pg_policies where schemaname = 'wtf'"), [...PREVIEW_POLICIES].sort().join(","));
  assert.equal(q("select count(*) from pg_proc where pronamespace = 'wtf'::regnamespace"), "0");
  assert.equal(q("select count(*) from pg_trigger t join pg_class c on c.oid = t.tgrelid where c.relnamespace = 'wtf'::regnamespace and not t.tgisinternal"), "0");
  assert.equal(q("select count(*) from pg_constraint c join pg_class t on t.oid = c.confrelid where c.contype = 'f' and c.connamespace = 'wtf'::regnamespace and t.relnamespace <> 'wtf'::regnamespace"), "0");
  assert.equal(q("select has_table_privilege('anon', 'wtf.games', 'insert') or has_table_privilege('authenticated', 'wtf.games', 'update') or has_table_privilege('anon', 'wtf.preview_install_receipt', 'select')"), "f");
  assert.throws(() => runSql({ dest, step: STEP.schema, logTo: LOG, apply: true }), /schema wtf already holds objects; nothing was changed/);
  assert.equal(metadataFingerprint(dest), M0, "nothing outside wtf changed");
});

test("bounded locks: content waits at most 3 s behind a held lock, then fails with nothing written and no receipt", async () => {
  const holder = spawn("psql", [D.dbUrl, "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1"], { stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  holder.stdout.on("data", (c) => { out += c; });
  holder.stdin.write("begin; lock table wtf.games in access exclusive mode; select 'locked';\n");
  for (let i = 0; i < 100 && !out.includes("locked"); i++) await new Promise((r) => setTimeout(r, 50));
  const started = Date.now();
  try {
    assert.throws(() => runSql({ dest, step: STEP.content, logTo: LOG, apply: true }), /lock timeout/);
    assert.ok(Date.now() - started < 15000, "failed fast");
  } finally {
    holder.stdin.end("rollback;\n\\q\n");
    await new Promise((r) => holder.on("exit", r));
  }
  assert.equal(q("select count(*) from wtf.games"), "0");
  assert.equal(q("select count(*) from wtf.preview_install_receipt where version = 'wtf-preview-0002-content'"), "0");
});

// ------------------------------------------------------------ storage (API only), content, verify

test("storage: the bucket comes from the Storage API (no SQL), images upload once and are never overwritten", async () => {
  assert.equal((await bucket({ dest, logTo: LOG, apply: false })).created, false);
  assert.equal(q("select count(*) from storage.buckets where id = 'wtf-images'"), "0", "dry run created nothing");
  assert.equal((await bucket({ dest, logTo: LOG, apply: true })).created, true);
  assert.equal((await bucket({ dest, logTo: LOG, apply: true })).already_present, true);
  assert.equal((await upload({ dest, logTo: LOG, apply: false })).uploaded, 0);
  const up = await upload({ dest, logTo: LOG, apply: true });
  assert.equal(up.uploaded, readManifest().objects.length);
  assert.equal((await upload({ dest, logTo: LOG, apply: true })).already_identical, readManifest().objects.length);
});

test("content: dry run writes nothing; applied, ten fixtures with a receipt in the same transaction; a second run is refused", () => {
  runSql({ dest, step: STEP.content, logTo: LOG, apply: false });
  assert.equal(q("select count(*) from wtf.games"), "0");
  const r = runSql({ dest, step: STEP.content, logTo: LOG, apply: true });
  assert.deepEqual(r.receipts.map((x) => x.version), ["wtf-preview-0001", "wtf-preview-0002-content"]);
  assert.equal(q("select count(*) || '|' || count(*) filter (where status = 'published') from wtf.games"), "10|8");
  assert.equal(q("select id from wtf.games where date = to_char(current_date, 'YYYY-MM-DD') and status = 'published'"), "pv-0006");
  assert.throws(() => runSql({ dest, step: STEP.content, logTo: LOG, apply: true }), /content is already present; nothing was changed/);
  // The table refuses anything that is not a fixture id, even from the owner.
  assert.throws(() => q("insert into wtf.games (id, date, theme_title, category_a, category_b) values ('g-1759600000000', '', 'x', 'a', 'b')"), /games_preview_fixture_id/);
  assert.equal(metadataFingerprint(dest), M0);
});

test("verify: receipts, the Data API shows ONLY published fixtures and accepts no writes, image bytes match", async () => {
  const v = await verify({ dest });
  assert.deepEqual(v.failures, []);
  assert.equal(v.data_api_published, 8);
});

test("links: quiz and share previews resolve; a hidden draft never previews", async () => {
  const env = { SUPABASE_URL: D.apiUrl, SUPABASE_ANON_KEY: D.anonKey, SUPABASE_DB_SCHEMA: "wtf" };
  const SHELL = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  const net = async (url, init) => (String(url).includes("/index.html") ? new Response(SHELL, { status: 200, headers: { "content-type": "text/html" } }) : fetch(url, init));
  const res = () => ({ statusCode: 0, headers: {}, body: "", setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end(b = "") { this.body = b; } });
  clearShellCache();
  const quiz = res();
  await puzzleHandler({ url: "/quiz/preview-sample-today", query: {}, headers: { host: "localhost:5175" } }, quiz, { env, fetchImpl: net });
  assert.equal(quiz.headers["x-puzzle-preview"], "puzzle");
  assert.match(quiz.body, /PREVIEW SAMPLE: Today/);
  clearShellCache();
  const draft = res();
  await puzzleHandler({ url: "/puzzle/pv-0009", query: { id: "pv-0009" }, headers: { host: "localhost:5175" } }, draft, { env, fetchImpl: net });
  assert.equal(draft.headers["x-puzzle-preview"], "site");
  assert.doesNotMatch(draft.body, /Hidden Draft/);
  clearShellCache();
  const code = resultCode("pv-0001", [{ correct: true }, { correct: false }, { correct: true }]);
  const share = res();
  await shareHandler({ url: `/s/${code}`, query: { code }, headers: { host: "localhost:5175" } }, share, { env, fetchImpl: net });
  assert.equal(share.headers["x-share-preview"], "result");
});

test("browser: a device guest plays the preview end to end; no anonymous sign-in, no server writes, every image from the preview bucket", async () => {
  const { chromium } = createRequire(import.meta.url)("playwright");
  const dist = path.join(os.tmpdir(), "wtf-preview-dist");
  const env = { ...process.env, VITE_SUPABASE_URL: D.apiUrl, VITE_SUPABASE_ANON_KEY: D.anonKey, VITE_SUPABASE_DB_SCHEMA: "wtf", VITE_GUEST_MODE: "device", VITE_PLATFORM_DISCOVERY_URL: "", VITE_ADMIN_PASSWORD: "fixture-preview-password" };
  execFileSync("npx", ["vite", "build", "--outDir", dist, "--emptyOutDir"], { cwd: ROOT, env, stdio: "ignore" });
  const server = spawn(process.execPath, [path.join(ROOT, "node_modules/vite/bin/vite.js"), "preview", "--outDir", dist, "--port", "5175", "--strictPort", "--host", "127.0.0.1"], { cwd: ROOT, env, stdio: "ignore", detached: true });
  const seen = { writes: [], signups: 0, foreign: new Set(), images: new Map() };
  const browser = await chromium.launch();
  try {
    for (let i = 0; i < 60; i++) { try { if ((await fetch("http://127.0.0.1:5175/")).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 200)); }
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
    await context.route("**/*", (route) => {
      const u = new URL(route.request().url());
      const m = route.request().method();
      if (!/^(127\.0\.0\.1|localhost)$/.test(u.hostname)) { seen.foreign.add(u.hostname); return route.abort(); }
      if (u.pathname.startsWith("/rest/v1/") && m !== "GET" && m !== "HEAD") seen.writes.push(`${m} ${u.pathname}`);
      if (u.pathname === "/auth/v1/signup") seen.signups++;
      return route.continue();
    });
    const page = await context.newPage();
    page.on("response", (r) => { const i = r.url().indexOf("/wtf-images/"); if (i > 0) seen.images.set(r.url().slice(i + 12), r.status()); });
    const body = async () => page.locator("body").innerText();
    const go = async (p) => { await page.goto(`http://127.0.0.1:5175${p}`, { waitUntil: "networkidle" }); await page.waitForTimeout(500); };
    await go("/");
    assert.match(await body(), /PREVIEW SAMPLE: Today's Sample Quiz|PLAY TODAY/i);
    await page.getByText(/play today/i).first().click({ force: true });
    for (let i = 0; i < 40; i++) {
      await page.waitForTimeout(400);
      const next = page.locator("button", { hasText: /next question|see my score/i });
      if (await next.count()) { const label = await next.first().innerText(); await next.first().click({ force: true }); if (/score/i.test(label)) break; }
      else { const choice = page.locator("button").filter({ hasText: "Unlikely (sample)" }).last(); if (await choice.count()) await choice.click({ force: true }); }
    }
    // Finishing reads the crowd baseline, then saves on the device: wait for the save, not a fixed time.
    for (let i = 0; i < 50; i++) {
      const done = await page.evaluate(() => { try { return JSON.parse(localStorage.getItem("wtf-device-progress:v1") || "{}").records?.["pv-0006"]?.completed === true; } catch { return false; } });
      if (done) break;
      await page.waitForTimeout(200);
    }
    await go("/");
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForTimeout(600);
    assert.match(await body(), /you got/i, "the finished game survives a refresh (device progress)");
    await go("/archive");
    for (let i = 0; i < 8; i++) { await page.mouse.wheel(0, 700); await page.waitForTimeout(200); }
    await page.waitForLoadState("networkidle");
    const archive = await body();
    assert.match(archive, /PREVIEW SAMPLE: Moss or Moth\?/);
    assert.doesNotMatch(archive, /Hidden Draft|PREVIEW SAMPLE: Retired/);
    await go("/quiz/preview-sample-picture-round");
    await page.getByText(/play this puzzle/i).first().click({ force: true });
    await page.waitForTimeout(1200);
    await go("/stats");
    assert.match(await body(), /All stored on this device\./);
    await context.close();
  } finally {
    await browser.close();
    try { process.kill(-server.pid, "SIGTERM"); } catch { /* gone */ }
  }
  assert.deepEqual(seen.writes, [], "a device guest writes nothing to the server");
  assert.equal(seen.signups, 0, "no anonymous sign-in");
  assert.deepEqual([...seen.foreign].filter((h) => h !== "fonts.googleapis.com"), []);
  for (const name of ["pv/poster-0006.svg", "pv/cat-a-0006.svg", "pv/cat-b-0006.svg", "pv/reveal-0006-q1.png", "pv/wide-0006.png", "pv/silhouette-0007.png", "pv/wide-0003.png", "pv/cat-a-0001.svg", "pv/prompt-0004-q1.png"]) {
    assert.equal(seen.images.get(name), 200, name);
  }
  assert.equal(seen.images.has("pv/dormant-0005.png"), false, "a dormant prompt is never shown");
});

// ------------------------------------------------------------ cleanup / rollback (synthetic fixtures only)

test("cleanup: the down script refuses anything that is not exactly this preview; storage cleanup deletes only manifest objects", async () => {
  q("create table wtf.not_the_preview (x int)");
  try {
    assert.throws(() => runSql({ dest, step: STEP.down, logTo: LOG, apply: true }), /holds objects that are not the preview's; nothing was changed/);
  } finally {
    q("drop table wtf.not_the_preview");
  }
  assert.equal(q("select count(*) from wtf.games"), "10");
  // A file that is not a fixture stays, and so does the bucket holding it.
  const key = { apikey: D.serviceKey, Authorization: `Bearer ${D.serviceKey}` };
  await fetch(`${D.apiUrl}/storage/v1/object/wtf-images/someone-else/keep.png`, { method: "POST", headers: { ...key, "Content-Type": "image/png" }, body: readFileSync(path.join(ROOT, "supabase/staging-move/preview/assets/wtf-images/pv/wide-0003.png")) });
  const partial = await cleanupStorage({ dest, logTo: LOG, apply: true });
  assert.equal(partial.deleted, readManifest().objects.length);
  assert.equal(partial.foreign_kept, 1);
  assert.equal(partial.bucket_removed, false);
  await fetch(`${D.apiUrl}/storage/v1/object/wtf-images`, { method: "DELETE", headers: { ...key, "Content-Type": "application/json" }, body: JSON.stringify({ prefixes: ["someone-else/keep.png"] }) });
  assert.equal((await cleanupStorage({ dest, logTo: LOG, apply: true })).bucket_removed, true);
  // Down: only the preview's tables go; the empty schema stays for the exposed-schemas step.
  const down = runSql({ dest, step: STEP.down, logTo: LOG, apply: true });
  assert.deepEqual(down.receipts, []);
  assert.equal(q("select count(*) from pg_class where relnamespace = 'wtf'::regnamespace"), "0");
  assert.equal(q("select count(*) from storage.buckets where id = 'wtf-images'"), "0");
  assert.throws(() => runSql({ dest, step: STEP.down, logTo: LOG, apply: true }), /no wtf-preview-0001 receipt in schema wtf; nothing was changed/);
  assert.equal(metadataFingerprint(dest), M0, "the catalog outside wtf is exactly as before");
  assert.deepEqual(counts(), sentinelCounts, "other games' rows unchanged");
});

test("repeatable: the whole package applies again after cleanup, from the same bytes", async () => {
  runSql({ dest, step: STEP.schema, logTo: LOG, apply: true });
  await bucket({ dest, logTo: LOG, apply: true });
  await upload({ dest, logTo: LOG, apply: true });
  runSql({ dest, step: STEP.content, logTo: LOG, apply: true });
  assert.deepEqual((await verify({ dest })).failures, []);
  const log = readFileSync(path.join(LOG, "preview-log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  // Every applied database step logged its intent before its result.
  for (let i = 0; i < log.length; i++) if (log[i].event === "done" && log[i].mode === "apply" && log[i].file) assert.equal(log.slice(0, i).reverse().find((e) => e.file === log[i].file)?.event, "intent");
});
