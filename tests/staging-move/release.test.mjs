// The live cutover, rehearsed end to end on LOCAL fixtures with fictional content
// (supabase/staging-move/release/RUNBOOK.md):
//
//   old project     the source fixture (558xx): WTF's own shape, read only (export + GET)
//   shared project  the destination fixture (557xx): shared auth, anonymous OFF, other games'
//                   sentinels, and the synthetic preview present at the start (as today)
//   site            a local stand-in for the Vercel deployment (tools/staging-move/local-site.mjs)
//
// Start both stacks first; then npm run test:staging-move:release. Nothing hosted.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { addDestSentinels, destStack, loadSource, resetDest, resetSource, sourceStack, writeTargets, ROOT, RUNTIME } from "../../tools/staging-move/fixture.mjs";
import { loadTargetFile } from "../../tools/staging-move/target.mjs";
import { psql } from "../../tools/staging-move/lib.mjs";
import { downloadAssets, exportContent, uploadAssets } from "../../tools/staging-move/move.mjs";
import * as preview from "../../tools/staging-move/preview.mjs";
import { REQUIRED_APPROVALS, build, bucket, check, cleanupStorage, headCommit, manifestSha, metadataFingerprint, receipts, rollbackPlan, runImport, runRebase, runSql, smoke, validateGates, verify } from "../../tools/staging-move/release.mjs";
import { cutoverCheck } from "../../tools/staging-move/move.mjs";
import { startLocalSite } from "../../tools/staging-move/local-site.mjs";

let S, D, files, source, dest, gatesFile, M_pre, src0, sentinels0;
const RUN = path.join(RUNTIME, "release-run");
const LOG = path.join(RUNTIME, "release-log");
const qd = (sql) => psql(D.dbUrl, sql);
const SENTINELS = ["public.accounts", "public.rainbow_scores", "public.rainbow_leaderboard", "cluevoyance.accounts", "cluevoyance.scores"];
const sentinelCounts = () => Object.fromEntries(SENTINELS.map((t) => [t, qd(`select count(*) from ${t}`)]));
const sourceSnapshot = () => Object.fromEntries(["public.games", "auth.users", "public.players", "public.game_records", "public.accounts", "public.admins"].map((t) => [t, psql(S.dbUrl, `select count(*) || ':' || coalesce(md5(string_agg(md5(x::text), '|' order by md5(x::text))), 'empty') from ${t} x`)])
  .concat([["storage.objects", psql(S.dbUrl, "select count(*) || ':' || md5(string_agg(name || coalesce(metadata->>'eTag',''), '|' order by name)) from storage.objects")]]));

function writeGates(over = {}) {
  const g = {
    format: "wtf-release-gates/1", approved_by: "fixture-rehearsal", approved_at: new Date().toISOString(),
    candidate_commit: headCommit(), release_manifest_sha256: manifestSha(),
    baseline_deployment: { id: 8219962693, sha: "5f6fa1ce82ce43cca0f09c474e9a8f16f9f5be2b" },
    approvals: Object.fromEntries(Object.keys(REQUIRED_APPROVALS).map((k) => [k, true])), ...over,
  };
  const f = path.join(RUNTIME, `gates-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(f, JSON.stringify(g));
  return f;
}
async function buildSite(env, port) {
  const dist = mkdtempSync(path.join(os.tmpdir(), "wtf-release-dist-"));
  execFileSync("npx", ["vite", "build", "--outDir", dist, "--emptyOutDir"], { cwd: ROOT, env: { ...process.env, ...env }, stdio: "ignore" });
  const site = await startLocalSite({ dist, port, env: { SUPABASE_URL: env.VITE_SUPABASE_URL, SUPABASE_ANON_KEY: env.VITE_SUPABASE_ANON_KEY, SUPABASE_DB_SCHEMA: env.VITE_SUPABASE_DB_SCHEMA ?? "" } });
  return { ...site, dist };
}

before(async () => {
  resetSource();
  resetDest();
  S = sourceStack();
  D = destStack();
  await loadSource();
  await addDestSentinels();
  files = writeTargets();
  source = loadTargetFile(files.source, "source");
  dest = loadTargetFile(files.destination, "destination");
  rmSync(RUN, { recursive: true, force: true });
  rmSync(LOG, { recursive: true, force: true });
  // Today's shared project: the synthetic protected preview is installed in wtf.
  preview.runSql({ dest, step: "schema", logTo: LOG, apply: true });
  await preview.bucket({ dest, logTo: LOG, apply: true });
  await preview.upload({ dest, logTo: LOG, apply: true });
  preview.runSql({ dest, step: "content", logTo: LOG, apply: true });
  M_pre = metadataFingerprint(dest);
  src0 = sourceSnapshot();
  sentinels0 = sentinelCounts();
  gatesFile = writeGates();
});
after(() => { for (const f of [gatesFile]) rmSync(f, { force: true }); });

// ------------------------------------------------------------ package and gates

test("package: pinned bytes; the release SQL names no auth table, Storage or account deletion", () => {
  assert.equal(build({ check: true }).written, 0);
  const sql = readFileSync(path.join(ROOT, "supabase/staging-move/release/R0001_wtf_release_schema.sql"), "utf8");
  assert.doesNotMatch(sql, /REFERENCES auth\.|\bstorage\.|delete\s+from\s+(wtf\.)?(accounts|players|admins)\b|games_preview_fixture_id/i);
  assert.match(sql, /^begin;\nset local lock_timeout = '3s';/m);
  assert.match(sql, /revoke execute on all functions in schema wtf from public;/);
});

test("gates: incomplete, stale or fixture-signed (for a hosted target) gates are refused", () => {
  assert.throws(() => validateGates(null), /--gates G\.json is required/);
  const missing = writeGates({ approvals: { ...Object.fromEntries(Object.keys(REQUIRED_APPROVALS).map((k) => [k, true])), players_start_fresh: false } });
  assert.throws(() => validateGates(missing), /gates not approved: players_start_fresh/);
  const stale = writeGates({ candidate_commit: "0".repeat(40) });
  assert.throws(() => validateGates(stale), /signed for 0{40}/);
  const otherPkg = writeGates({ release_manifest_sha256: "f".repeat(64) });
  assert.throws(() => validateGates(otherPkg), /different release package/);
  assert.throws(() => validateGates(gatesFile, { remote: true }), /fixture gates cannot authorize a hosted run/);
  assert.equal(validateGates(gatesFile).approved_by, "fixture-rehearsal");
  for (const f of [missing, stale, otherPkg]) rmSync(f);
});

// ------------------------------------------------------------ read-only checks, retire the preview, install

test("check (read-only): the shared project is identified, the preview is seen, nothing is written", async () => {
  const c = await check({ dest });
  assert.equal(c.wtf_state, "synthetic preview present (retire before R0001)");
  assert.equal(c.data_api_exposes_wtf, true);
  assert.equal(c.auth_anonymous_signins, false);
  assert.equal(c.ready_for_schema, false);
  assert.equal(metadataFingerprint(dest), M_pre);
  assert.throws(() => runSql({ dest, step: "schema", logTo: LOG, apply: true }), /schema wtf already holds objects \(the synthetic preview\? retire it first\); nothing was changed/);
});

test("retire the preview (its tested down path), then the shared project is ready for R0001", async () => {
  await preview.cleanupStorage({ dest, logTo: LOG, apply: true });
  preview.runSql({ dest, step: "down", logTo: LOG, apply: true });
  const c = await check({ dest });
  assert.equal(c.wtf_state, "empty (ready for R0001)");
  assert.equal(c.ready_for_schema, true);
});

test("old project, read-only: export and image download at cutover time", async () => {
  const e = exportContent({ source, out: RUN });
  assert.equal(e.rows, 8);
  assert.equal((await downloadAssets({ source, dir: RUN })).objects, 17);
  assert.deepEqual(sourceSnapshot(), src0, "the old project did not move");
});

test("R0001: dry run creates nothing; applied with its receipt; a second run is refused; nothing outside wtf moved", () => {
  runSql({ dest, step: "schema", logTo: LOG, apply: false });
  assert.equal(qd("select count(*) from pg_class where relnamespace = 'wtf'::regnamespace"), "0");
  const r = runSql({ dest, step: "schema", logTo: LOG, apply: true });
  assert.equal(r.metadata_outside_wtf_unchanged, true);
  assert.deepEqual(r.receipts.map((x) => x.step), ["schema"]);
  assert.throws(() => runSql({ dest, step: "schema", logTo: LOG, apply: true }), /already holds objects/);
  assert.equal(qd("select count(*) from pg_constraint c join pg_class t on t.oid = c.confrelid where c.contype = 'f' and c.connamespace = 'wtf'::regnamespace and t.relnamespace <> 'wtf'::regnamespace"), "0");
  assert.equal(metadataFingerprint(dest), M_pre);
});

test("files and content: bucket via the Storage API, images once, games once (receipted, metadata-checked), rebase", async () => {
  assert.equal((await bucket({ dest, dir: RUN, logTo: LOG, apply: true })).created, true);
  assert.equal((await uploadAssets({ dest, dir: RUN, apply: true })).uploaded, 17);
  const dry = runImport({ dest, dir: RUN, logTo: LOG, apply: false });
  assert.equal(dry.result.inserted, 8);
  assert.equal(qd("select count(*) from wtf.games"), "0");
  const imp = runImport({ dest, dir: RUN, logTo: LOG, apply: true });
  assert.equal(imp.result.content_fingerprint_now, JSON.parse(readFileSync(path.join(RUN, "manifest.json"), "utf8")).fingerprint.content_fingerprint, "the shared copy equals the export");
  assert.equal(qd("select count(*) from wtf.games"), "8");
  assert.equal(runImport({ dest, dir: RUN, logTo: LOG, apply: true }).result.inserted, 0, "repeat import is a no-op");
  const rb = runRebase({ dest, dir: RUN, logTo: LOG, apply: true });
  assert.ok(Object.values(rb.result.image_fields_with_source_origin_left).every((n) => n === 0));
  assert.deepEqual(receipts(dest).map((x) => x.step), ["schema", "import", "import", "rebase"]);
  const v = await verify({ dest, dir: RUN });
  assert.deepEqual(v.failures, []);
  assert.equal(v.public_games, 6, "the public sees the 6 published games only");
  assert.equal(metadataFingerprint(dest), M_pre);
});

test("cutover gate: a fresh browser on the release (device guests, sign-in handoff, Studio) with the old storage blocked → GO", async () => {
  const out = path.join(RUN, "browser-report.json");
  try {
    execFileSync(process.execPath, [path.join(ROOT, "tools/staging-move/browser-check.mjs"), "--dest", files.destination, "--in", RUN, "--out", out], { cwd: ROOT, stdio: "ignore" });
  } catch { /* the report says why */ }
  const report = JSON.parse(readFileSync(out, "utf8"));
  assert.deepEqual(report.journey_failures, []);
  assert.deepEqual(report.slots_missing, []);
  assert.equal(report.old_origin_requests, 0);
  const gate = await cutoverCheck({ dest, dir: RUN, browserReport: out });
  assert.equal(gate.decision, "GO", JSON.stringify(gate.gates));
});

// ------------------------------------------------------------ post-cutover smoke (and its negative control)

test("smoke: the switched site passes; a site still built for the old project fails", async () => {
  const switched = await buildSite({ VITE_SUPABASE_URL: D.apiUrl, VITE_SUPABASE_ANON_KEY: D.anonKey, VITE_SUPABASE_DB_SCHEMA: "wtf", VITE_GUEST_MODE: "device", VITE_PLATFORM_DISCOVERY_URL: "" }, 5178);
  try {
    const r = await smoke({ site: switched.origin, dest, dir: RUN, oldOrigin: S.apiUrl });
    assert.equal(r.pass, true, JSON.stringify(r.results.filter((x) => !x.pass)));
    assert.ok(r.results.length >= 10);
  } finally {
    await switched.close();
    rmSync(switched.dist, { recursive: true, force: true });
  }
  const stale = await buildSite({ VITE_SUPABASE_URL: S.apiUrl, VITE_SUPABASE_ANON_KEY: S.anonKey, VITE_PLATFORM_DISCOVERY_URL: "" }, 5179);
  try {
    const r = await smoke({ site: stale.origin, dest, dir: RUN, oldOrigin: S.apiUrl });
    assert.equal(r.pass, false);
    assert.equal(r.results.find((x) => x.check === "the deployed build points at the shared project").pass, false);
    assert.equal(r.results.find((x) => x.check === "the deployed build no longer names the old project").pass, false);
  } finally {
    await stale.close();
    rmSync(stale.dist, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------ rollback

test("rollback: the plan names the baseline deployment; the shared copy comes out only with approval; the old project never moved", async () => {
  const plan = rollbackPlan({ gates: JSON.parse(readFileSync(gatesFile, "utf8")) });
  assert.match(plan.steps[0], /5f6fa1ce82ce/);
  assert.ok(plan.steps.some((s) => /Never: delete or pause the old WTF project/.test(s)));
  // Players signed up during the window (the browser check's fixture people): refused without approval.
  assert.throws(() => runSql({ dest, step: "down", logTo: LOG, apply: true }), /player\/account rows exist/);
  const files0 = await cleanupStorage({ dest, dir: RUN, logTo: LOG, apply: true });
  assert.equal(files0.deleted, 17);
  const down = runSql({ dest, step: "down", logTo: LOG, apply: true, discardPlayers: true });
  assert.deepEqual(down.receipts, []);
  assert.equal(qd("select count(*) from pg_class where relnamespace = 'wtf'::regnamespace"), "0");
  assert.equal(metadataFingerprint(dest), M_pre, "the shared project's catalog outside wtf is exactly as before");
  assert.deepEqual(sentinelCounts(), sentinels0, "other games' rows unchanged (test-side check on synthetic sentinels)");
  assert.deepEqual(sourceSnapshot(), src0, "the old project is exactly as it was: content, people, files");
});
