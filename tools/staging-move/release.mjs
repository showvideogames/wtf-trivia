#!/usr/bin/env node
/**
 * The guarded cutover of the live What The Fudge site onto the shared studio
 * database, and its rollback. Exact procedure: supabase/staging-move/release/RUNBOOK.md.
 *
 * READ-ONLY
 *   build [--check]                         (re)write the release SQL + MANIFEST.json; --check: bytes must match
 *   baseline                                the live production deployment (GitHub deployment records) and
 *                                           whether this commit is a clean fast-forward of it
 *   gates   --gates G.json                  validate the signed gates file against this commit and package
 *   check   --dest D.json                   the shared project, read-only: identity, schema wtf state, receipts,
 *                                           Data API exposure, Auth settings (anonymous sign-ins), bucket
 *   verify  --dest D.json --in RUN          content (modulo the rebase), files, receipts, public exposure
 *   cutover-check --dest D.json --in RUN --browser-report R.json     GO / NO-GO (move.mjs gates)
 *   smoke   --site URL --dest D.json --in RUN [--old-origin URL]     post-cutover quick checks (GET only)
 *   rollback-plan --gates G.json            the exact rollback for this release
 *
 * WRITES (each needs --gates G.json and --apply; dry run otherwise; hosted targets also need
 *         WTF_MOVE_HOSTED_TARGET=<label> and --confirm-target <label>)
 *   sql     --dest D.json --step schema|down --log DIR [--discard-players]
 *   bucket  --dest D.json --in RUN --log DIR       create the public bucket through the Storage API
 *   upload  --dest D.json --in RUN                 the exported images (move.mjs; never overwrites)
 *   import  --dest D.json --in RUN --log DIR       the exported games (move.mjs import body, release-wrapped)
 *   rebase  --dest D.json --in RUN --log DIR       image addresses → the shared project (release-wrapped)
 *   cleanup-storage --dest D.json --in RUN --log DIR   delete ONLY the run's manifest objects, then an empty bucket
 *
 * Release-wrapped = one transaction with lock/statement timeouts, an in-transaction proof that
 * nothing outside schema wtf changed (catalog metadata only: no other game's rows, no auth rows),
 * and the receipt row (wtf.release_receipt) in the same transaction. The old WTF project is only
 * ever READ (move.mjs export/download, read-only transaction and GET); nothing here writes to it.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RELEASE_DIR, RELEASE_VERSION, releaseFiles, releaseManifest } from "./release-package.mjs";
import { METADATA_FINGERPRINT_SQL, lit } from "./preview-package.mjs";
import { checkDestination, cutoverCheck, importScript, loadRun, rebaseScript, uploadAssets, verifyAssets, verifyContent } from "./move.mjs";
import { loadTargetFile } from "./target.mjs";
import { ASSET_BUCKET } from "./lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PKG = path.join(ROOT, RELEASE_DIR);
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const refuse = (m) => { throw new Error(`REFUSING: ${m}`); };
const STEPS = { schema: "R0001_wtf_release_schema.sql", down: "R0001_wtf_release_schema.down.sql" };
export const REPO = "showvideogames/wtf-trivia";

// ---------------------------------------------------------------- package

export function build({ check = false } = {}) {
  const files = releaseFiles();
  files.set("MANIFEST.json", Buffer.from(JSON.stringify(releaseManifest(releaseFiles()), null, 2) + "\n"));
  const stale = [];
  for (const [rel, bytes] of files) {
    const p = path.join(PKG, rel);
    if (existsSync(p) && readFileSync(p).equals(bytes)) continue;
    stale.push(rel);
    if (!check) { mkdirSync(path.dirname(p), { recursive: true }); writeFileSync(p, bytes); }
  }
  if (check && stale.length) refuse(`release package out of date: ${stale.join(", ")} (node tools/staging-move/release.mjs build)`);
  return { files: files.size, written: check ? 0 : stale.length, manifest_sha256: sha256(files.get("MANIFEST.json")) };
}
export const manifestSha = () => sha256(readFileSync(path.join(PKG, "MANIFEST.json")));
function pinned(rel) {
  const entry = JSON.parse(readFileSync(path.join(PKG, "MANIFEST.json"), "utf8")).files.find((f) => f.path === rel);
  const bytes = readFileSync(path.join(PKG, rel));
  if (!entry || sha256(bytes) !== entry.sha256) refuse(`${rel} does not match the release MANIFEST.json`);
  return bytes.toString("utf8");
}

// ---------------------------------------------------------------- baseline (read-only)

const git = (args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
export const headCommit = () => git(["rev-parse", "HEAD"]);

/** The live production deployment (GitHub's record of Vercel's deploys) and this commit's relation to it. */
export function baseline() {
  const out = execFileSync("gh", ["api", `repos/${REPO}/deployments?environment=Production&per_page=10`], { encoding: "utf8" });
  const deployments = JSON.parse(out);
  let live = null;
  for (const d of deployments) {
    const statuses = JSON.parse(execFileSync("gh", ["api", `repos/${REPO}/deployments/${d.id}/statuses?per_page=1`], { encoding: "utf8" }));
    if (statuses[0]?.state === "success") { live = { id: d.id, sha: d.sha, created_at: d.created_at, status_at: statuses[0].created_at }; break; }
  }
  if (!live) refuse("no successful Production deployment found");
  const head = headCommit();
  let fastForward = false;
  try { git(["merge-base", "--is-ancestor", live.sha, head]); fastForward = true; } catch { fastForward = false; }
  const changed = git(["diff", "--name-only", `${live.sha}..${head}`, "--", "src", "api", "vercel.json", "package.json", "index.html", "public"]).split("\n").filter(Boolean);
  return { live_deployment: live, candidate_commit: head, candidate_is_fast_forward_of_live: fastForward, app_files_changed: changed };
}

// ---------------------------------------------------------------- gates

export const REQUIRED_APPROVALS = Object.freeze({
  studio_freeze: "Studio edits on the live site are frozen for the cutover window",
  shared_database_and_auth_move: "WTF moves into the shared studio database and its shared auth (identities share one auth space)",
  device_guests_no_anonymous_signins: "Guests are device guests; anonymous sign-ins stay OFF in the shared project",
  players_start_fresh: "Personal plays, streaks, favorites and accounts are not copied; players start fresh",
  rebase_image_addresses: "Stored image addresses are rewritten to the shared project's Storage (mandatory)",
  public_reads_published_only: "The public Data API reads published games only (drafts/retired hidden; admins see all)",
  delete_account_held: "Delete account is held with the approved sentence until the studio-wide review",
  rainbow_owner_reviewed: "Rainbow's owner reviewed audit-shared-auth and Rainbow's own account deletion",
  preview_retired: "The synthetic protected preview is retired from schema wtf before the install",
  redirect_allow_list: "https://whatthefudge.gg/auth/callback is added to the shared project's redirect allow-list",
  vercel_production_env: "Production env vars are switched with the candidate deploy; the baseline deployment is kept for instant rollback",
});

export function validateGates(file, { remote = false } = {}) {
  if (!file) refuse("--gates G.json is required (signed approvals; see release/gates.template.json)");
  let g;
  try { g = JSON.parse(readFileSync(file, "utf8")); } catch { refuse("cannot read the gates file"); }
  if (g.format !== "wtf-release-gates/1") refuse("gates file has the wrong format");
  const missing = Object.keys(REQUIRED_APPROVALS).filter((k) => g.approvals?.[k] !== true);
  if (missing.length) refuse(`gates not approved: ${missing.join(", ")}`);
  if (!g.approved_by || !g.approved_at) refuse("gates need approved_by and approved_at");
  if (remote && /fixture/i.test(g.approved_by)) refuse("fixture gates cannot authorize a hosted run");
  if (g.candidate_commit !== headCommit()) refuse(`gates were signed for ${g.candidate_commit}, this checkout is ${headCommit()}`);
  if (g.release_manifest_sha256 !== manifestSha()) refuse("gates were signed for a different release package (MANIFEST.json sha256)");
  if (!/^[0-9a-f]{40}$/.test(String(g.baseline_deployment?.sha ?? ""))) refuse("gates must name the baseline deployment sha (release.mjs baseline)");
  return g;
}

// ---------------------------------------------------------------- logs

function logDir(dir) {
  if (!dir) refuse("--log DIR is required for a write step");
  const abs = path.resolve(dir);
  const rel = path.relative(ROOT, abs);
  if (!rel.startsWith("..") && !path.isAbsolute(rel) && !rel.startsWith(".runtime" + path.sep)) refuse("--log inside the repository must be under .runtime/");
  mkdirSync(abs, { recursive: true, mode: 0o700 });
  return abs;
}
const log = (dir, entry) => appendFileSync(path.join(dir, "release-log.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n", { mode: 0o600 });

// ---------------------------------------------------------------- database steps

export function metadataFingerprint(dest) {
  return dest.query(`set search_path = pg_catalog; select ${METADATA_FINGERPRINT_SQL};`).split("\n").pop();
}
export function receipts(dest) {
  if (dest.query("select to_regclass('wtf.release_receipt') is not null") !== "t") return [];
  return JSON.parse(dest.query("select coalesce(jsonb_agg(jsonb_build_object('step', step, 'detail', detail, 'applied_at', applied_at) order by id), '[]'::jsonb)::text from wtf.release_receipt"));
}

/** Bounded, metadata-checked and receipted: wrap a move.mjs script (begin … commit|rollback). Exported for tests. */
export function releaseWrap(script, { label, step, detail }) {
  const at = script.indexOf("begin;\n");
  const end = Math.max(script.lastIndexOf("commit;"), script.lastIndexOf("rollback;"));
  if (at < 0 || end < at) refuse(`${label}: script has no transaction to wrap`);
  const head = `begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';
set local idle_in_transaction_session_timeout = '120s';
do $guard$ begin
  if to_regclass('wtf.release_receipt') is null then raise exception '${label}: the ${RELEASE_VERSION} schema is not installed; nothing was changed'; end if;
end $guard$;
do $meta$ begin perform set_config('wtf_release.meta_before', ${METADATA_FINGERPRINT_SQL}, true); end $meta$;
`;
  const tail = `do $meta$ begin
  if current_setting('wtf_release.meta_before') is distinct from ${METADATA_FINGERPRINT_SQL} then
    raise exception '${label}: catalog objects outside schema wtf changed during this transaction; rolled back';
  end if;
end $meta$;
insert into wtf.release_receipt (step, detail) values (${lit(step)}, ${lit(detail)});
`;
  return script.slice(0, at) + head + script.slice(at + "begin;\n".length, end) + tail + script.slice(end);
}

function runWrapped({ dest, logTo, step, apply, script, detail }) {
  const dir = logDir(logTo);
  const before = metadataFingerprint(dest);
  log(dir, { event: "intent", step, target: dest.label, mode: apply ? "apply" : "dry-run", sha256: sha256(script), metadata_before: before });
  let out;
  try { out = dest.write(script); } catch (e) { log(dir, { event: "failed", step, error: String(e.message).slice(0, 400) }); throw e; }
  const after = metadataFingerprint(dest);
  const result = JSON.parse(out.split("\n").filter((l) => l.startsWith("{")).pop() || "{}");
  log(dir, { event: "done", step, mode: apply ? "apply" : "dry-run", detail, metadata_outside_wtf_unchanged: before === after, result: { ...result, inserted_rows: undefined, rows_changed: Array.isArray(result.rows_changed) ? result.rows_changed.length : result.rows_changed } });
  if (before !== after) throw new Error(`STOP: catalog metadata outside wtf changed around ${step}`);
  return { step, mode: apply ? "apply" : "dry-run", metadata_outside_wtf_unchanged: true, result, receipts: receipts(dest).length };
}

export function runSql({ dest, step, logTo, apply, discardPlayers = false }) {
  checkDestination(dest);
  const rel = STEPS[step] ?? refuse("--step must be schema or down");
  let text = pinned(rel);
  if (step === "down" && discardPlayers) text = text.replace("begin;\n", "begin;\nset local wtf_release.discard_players = 'yes';\n");
  const marker = "commit; -- wtf-preview:end";
  if (text.split(marker).length !== 2) refuse(`${rel} has no single end marker`);
  const script = `\\set ON_ERROR_STOP 1\n${apply ? text : text.replace(marker, "rollback; -- wtf-release:dry-run")}`;
  const dir = logDir(logTo);
  const before = metadataFingerprint(dest);
  log(dir, { event: "intent", step, file: rel, sha256: sha256(pinned(rel)), target: dest.label, mode: apply ? "apply" : "dry-run", metadata_before: before });
  try { dest.write(script); } catch (e) { log(dir, { event: "failed", step, file: rel, error: String(e.message).slice(0, 400) }); throw e; }
  const after = metadataFingerprint(dest);
  const out = { step, file: rel, mode: apply ? "apply" : "dry-run", metadata_outside_wtf_unchanged: before === after, receipts: receipts(dest) };
  log(dir, { event: "done", ...out, metadata_after: after });
  if (before !== after) throw new Error(`STOP: catalog metadata outside wtf changed around ${rel}`);
  return out;
}

export function runImport({ dest, dir, logTo, apply }) {
  const run = loadRun(dir);
  checkDestination(dest, run.manifest);
  const script = releaseWrap(importScript({ manifest: run.manifest, file: run.file, commit: apply }), { label: `${RELEASE_VERSION} import`, step: "import", detail: `games: ${run.manifest.fingerprint.games}, content ${run.manifest.fingerprint.content_fingerprint}` });
  return runWrapped({ dest, logTo, step: "import", apply, script, detail: run.manifest.fingerprint.content_fingerprint });
}

export function runRebase({ dest, dir, logTo, apply }) {
  const run = loadRun(dir);
  checkDestination(dest, run.manifest);
  const from = run.manifest.source.storage_origin;
  const to = dest.storageOrigin;
  const script = releaseWrap(rebaseScript({ manifest: run.manifest, from, to, commit: apply }), { label: `${RELEASE_VERSION} rebase`, step: "rebase", detail: `${from} -> ${to}` });
  const out = runWrapped({ dest, logTo, step: "rebase", apply, script, detail: `${from} -> ${to}` });
  if (apply && Array.isArray(out.result.rows_changed) && out.result.rows_changed.length) {
    // verifyContent/cutoverCheck read the run's rebase receipt to undo it in their queries.
    const rdir = path.join(run.dir, "receipts");
    mkdirSync(rdir, { recursive: true, mode: 0o700 });
    const n = String(readdirSync(rdir).filter((f) => f.endsWith(".json")).length + 1).padStart(3, "0");
    writeFileSync(path.join(rdir, `${n}-rebase.json`), JSON.stringify({ format: "wtf-staging-move-receipt/1", op: "rebase", at: new Date().toISOString(), target: dest.label, from, to,
      rows_changed: out.result.rows_changed, content_fingerprint_before: out.result.content_fingerprint_before, content_fingerprint_after: out.result.content_fingerprint_now }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  }
  return out;
}

// ---------------------------------------------------------------- storage (Storage API only)

const keyHeaders = (dest) => ({ apikey: dest.serviceKey ?? refuse("the target needs service_key_file for Storage writes"), Authorization: `Bearer ${dest.serviceKey}` });
async function listObjects(dest, prefix = "") {
  const r = await fetch(`${dest.storageOrigin}/storage/v1/object/list/${ASSET_BUCKET}`, { method: "POST", headers: { ...keyHeaders(dest), "Content-Type": "application/json" }, body: JSON.stringify({ prefix, limit: 1000, offset: 0 }), redirect: "error" });
  if (r.status === 404 || r.status === 400) return [];
  if (!r.ok) refuse(`list: HTTP ${r.status}`);
  const out = [];
  for (const e of await r.json()) { const full = prefix ? `${prefix}/${e.name}` : e.name; if (e.id === null) out.push(...(await listObjects(dest, full))); else out.push(full); }
  return out;
}
async function getBucket(dest) {
  const r = await fetch(`${dest.storageOrigin}/storage/v1/bucket/${ASSET_BUCKET}`, { headers: keyHeaders(dest), redirect: "error" });
  if (r.status === 404 || r.status === 400) return null;
  if (!r.ok) refuse(`bucket: HTTP ${r.status}`);
  return r.json();
}

export async function bucket({ dest, dir, logTo, apply }) {
  const run = loadRun(dir);
  checkDestination(dest, run.manifest);
  const d = logDir(logTo);
  const ours = new Set(JSON.parse(readFileSync(path.join(run.dir, "assets.json"), "utf8")).objects.map((o) => o.name));
  const existing = await getBucket(dest);
  if (existing) {
    if (existing.public !== true) refuse(`bucket ${ASSET_BUCKET} exists and is not public`);
    const foreign = (await listObjects(dest)).filter((n) => !ours.has(n));
    if (foreign.length) refuse(`bucket ${ASSET_BUCKET} holds ${foreign.length} object(s) outside this release (the synthetic preview's? retire it first)`);
    log(d, { event: "done", step: "bucket", result: "present, public, release objects only" });
    return { created: false, already_present: true };
  }
  const body = { id: ASSET_BUCKET, name: ASSET_BUCKET, public: true, file_size_limit: 50 * 1024 * 1024, allowed_mime_types: ["image/png", "image/jpeg", "image/webp", "image/gif", "image/svg+xml", "image/avif"] };
  log(d, { event: "intent", step: "bucket", mode: apply ? "apply" : "dry-run", request: "POST /storage/v1/bucket", body });
  if (!apply) return { created: false, would_create: body };
  const r = await fetch(`${dest.storageOrigin}/storage/v1/bucket`, { method: "POST", headers: { ...keyHeaders(dest), "Content-Type": "application/json" }, body: JSON.stringify(body), redirect: "error" });
  if (!r.ok) refuse(`create bucket: HTTP ${r.status}`);
  log(d, { event: "done", step: "bucket", result: "created" });
  return { created: true };
}

export async function cleanupStorage({ dest, dir, logTo, apply }) {
  const run = loadRun(dir);
  checkDestination(dest, run.manifest);
  const d = logDir(logTo);
  const objects = JSON.parse(readFileSync(path.join(run.dir, "assets.json"), "utf8")).objects;
  const present = await listObjects(dest);
  const ours = present.filter((n) => objects.some((o) => o.name === n));
  const foreign = present.length - ours.length;
  log(d, { event: "intent", step: "cleanup-storage", mode: apply ? "apply" : "dry-run", delete: ours.length, keep_foreign: foreign });
  if (!apply) return { mode: "dry-run", would_delete: ours.length, foreign };
  for (let i = 0; i < ours.length; i += 100) {
    const r = await fetch(`${dest.storageOrigin}/storage/v1/object/${ASSET_BUCKET}`, { method: "DELETE", headers: { ...keyHeaders(dest), "Content-Type": "application/json" }, body: JSON.stringify({ prefixes: ours.slice(i, i + 100) }), redirect: "error" });
    if (!r.ok) refuse(`delete: HTTP ${r.status}`);
  }
  let removed = false;
  if (!foreign && (await getBucket(dest))) {
    const r = await fetch(`${dest.storageOrigin}/storage/v1/bucket/${ASSET_BUCKET}`, { method: "DELETE", headers: keyHeaders(dest), redirect: "error" });
    if (!r.ok) refuse(`delete bucket: HTTP ${r.status}`);
    removed = true;
  }
  log(d, { event: "done", step: "cleanup-storage", deleted: ours.length, foreign_kept: foreign, bucket_removed: removed });
  return { mode: "apply", deleted: ours.length, foreign_kept: foreign, bucket_removed: removed };
}

// ---------------------------------------------------------------- read-only checks

const anonApi = (dest, p, init = {}) => fetch(`${dest.storageOrigin}/rest/v1/${p}`, { ...init, headers: { apikey: dest.spec.anon_key, Authorization: `Bearer ${dest.spec.anon_key}`, "Accept-Profile": "wtf", ...(init.headers || {}) }, redirect: "error" });

/** The shared project, read-only: catalog checks and public endpoints only (no table rows, no auth rows). */
export async function check({ dest }) {
  checkDestination(dest);
  const state = JSON.parse(dest.query(`select jsonb_build_object(
      'wtf_objects', (select count(*) from pg_class where relnamespace = to_regnamespace('wtf')) + (select count(*) from pg_proc where pronamespace = to_regnamespace('wtf')),
      'preview_present', to_regclass('wtf.preview_install_receipt') is not null,
      'release_present', to_regclass('wtf.release_receipt') is not null,
      'server_version', current_setting('server_version_num'))::text`));
  const out = { target: dest.label, metadata_fingerprint: metadataFingerprint(dest), ...state, receipts: receipts(dest) };
  out.wtf_state = state.release_present ? "release installed" : state.preview_present ? "synthetic preview present (retire before R0001)" : state.wtf_objects ? "UNKNOWN objects in wtf (stop)" : "empty (ready for R0001)";
  const probe = await (await anonApi(dest, "__wtf_release_probe?select=x", { headers: { "Accept-Profile": "__no_such_schema__" } })).json().catch(() => ({}));
  out.data_api_exposes_wtf = /\bwtf\b/.test(String(probe.hint ?? ""));
  const settings = await (await fetch(`${dest.storageOrigin}/auth/v1/settings`, { headers: { apikey: dest.spec.anon_key }, redirect: "error" })).json().catch(() => ({}));
  out.auth_anonymous_signins = settings?.external?.anonymous_users ?? null;
  if (dest.serviceKey) {
    const b = await getBucket(dest).catch(() => null);
    out.bucket = b ? { public: b.public, objects: (await listObjects(dest)).length } : null;
  }
  out.ready_for_schema = out.wtf_state.startsWith("empty") && out.data_api_exposes_wtf && out.auth_anonymous_signins === false;
  return out;
}

export async function verify({ dest, dir }) {
  const run = loadRun(dir);
  const content = verifyContent({ dest, dir });
  const files = await verifyAssets({ dest, dir });
  const failures = [...content.failures, ...files.failures];
  const steps = receipts(dest).map((r) => r.step);
  for (const s of ["schema", "import"]) if (!steps.includes(s)) failures.push(`receipt ${s} missing`);
  const published = run.manifest.fingerprint.rows.filter((r) => r.status === "published").map((r) => r.id).sort();
  const visible = (await (await anonApi(dest, "games?select=id")).json()).map((r) => r.id).sort();
  if (JSON.stringify(visible) !== JSON.stringify(published)) failures.push(`public Data API shows ${visible.length} games, expected the ${published.length} published`);
  for (const t of ["players", "game_records", "player_stats", "accounts", "admins", "release_receipt"]) if ((await anonApi(dest, `${t}?select=*&limit=1`)).ok) failures.push(`${t} readable with the public key`);
  return { ok: failures.length === 0, failures, rebased: content.rebased, receipts: steps, public_games: visible.length };
}

/** Post-cutover quick checks against the SITE (operator-run; GET requests only). */
export async function smoke({ site, dest, dir, oldOrigin = null }) {
  const run = loadRun(dir);
  const results = [];
  const ok = (name, pass, detail) => results.push({ check: name, pass: Boolean(pass), ...(detail === undefined ? {} : { detail }) });
  const get = (u) => fetch(u, { redirect: "manual", headers: { "User-Agent": "wtf-release-smoke" } });
  const home = await get(`${site}/`);
  const html = await home.text();
  ok("home page serves the app", home.status === 200 && html.includes('id="root"'), home.status);
  const scripts = [...html.matchAll(/<script[^>]+src="([^"]+\.js)"/g)].map((m) => m[1]);
  let bundle = "";
  for (const s of scripts) bundle += await (await get(new URL(s, site))).text();
  ok("the deployed build points at the shared project", bundle.includes(dest.storageOrigin), dest.storageOrigin);
  if (oldOrigin) ok("the deployed build no longer names the old project", !bundle.includes(oldOrigin));
  const today = new Date().toISOString().slice(0, 10);
  const released = run.manifest.fingerprint.rows.filter((r) => r.status === "published" && r.date <= today && r.slug).sort((a, b) => (a.date < b.date ? 1 : -1));
  if (released[0]) {
    const q = await get(`${site}/quiz/${released[0].slug}`);
    const qhtml = await q.text();
    ok("a quiz link previews its puzzle", q.status === 200 && q.headers.get("x-puzzle-preview") === "puzzle", { slug: released[0].slug, preview: q.headers.get("x-puzzle-preview") });
    const image = /<meta property="og:image" content="([^"]+)"/.exec(qhtml)?.[1] ?? "";
    ok("its preview image is served by the shared project (or the brand image)", image.startsWith(dest.storageOrigin) || !/\/storage\/v1\//.test(image), image.slice(0, 120));
    if (oldOrigin) ok("the preview never names the old project", !qhtml.includes(oldOrigin));
    const s = await get(`${site}/s/${released[0].id}.${"1".repeat(released[0].questions)}`);
    ok("a result link previews the result", s.status === 200 && s.headers.get("x-share-preview") === "result", s.headers.get("x-share-preview"));
  }
  const published = run.manifest.fingerprint.rows.filter((r) => r.status === "published").map((r) => r.id).sort();
  const visible = (await (await anonApi(dest, "games?select=id")).json().catch(() => [])).map((r) => r.id).sort();
  ok("the public Data API serves exactly the published games", JSON.stringify(visible) === JSON.stringify(published), { visible: visible.length, published: published.length });
  ok("personal tables are not readable with the public key", !(await anonApi(dest, "players?select=id&limit=1")).ok);
  const settings = await (await fetch(`${dest.storageOrigin}/auth/v1/settings`, { headers: { apikey: dest.spec.anon_key } })).json().catch(() => ({}));
  ok("anonymous sign-ins are off in the shared project", settings?.external?.anonymous_users === false);
  const assets = JSON.parse(readFileSync(path.join(run.dir, "assets.json"), "utf8")).objects;
  for (const o of run.manifest.referenced_assets.slice(0, 3).map((n) => assets.find((a) => a.name === n)).filter(Boolean)) {
    const r = await fetch(`${dest.storageOrigin}/storage/v1/object/public/${ASSET_BUCKET}/${o.name.split("/").map(encodeURIComponent).join("/")}`);
    ok(`image ${o.name} is served with the source's bytes`, r.ok && sha256(Buffer.from(await r.arrayBuffer())) === o.sha256);
  }
  return { pass: results.every((r) => r.pass), site, results };
}

export function rollbackPlan({ gates }) {
  return {
    baseline_deployment: gates.baseline_deployment,
    steps: [
      `Vercel → Deployments → the Production deployment of ${gates.baseline_deployment.sha.slice(0, 12)} (GitHub deployment ${gates.baseline_deployment.id ?? "see release.mjs baseline"}) → Promote / Instant Rollback. Its build still points at the old WTF project, which was never written to.`,
      "Run the smoke checks against the site with --dest <OLD project target> to confirm the old project is served (or open the site in a fresh browser).",
      "Optional, only if the shared copy is abandoned: release.mjs cleanup-storage --apply, then release.mjs sql --step down --apply (add --discard-players only with the owner's approval if players signed up after the switch). Remove the redirect entry only if WTF stays off the shared project.",
      "Never: delete or pause the old WTF project, or free its slot, as part of a rollback.",
    ],
  };
}

// ---------------------------------------------------------------- CLI

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const arg = (f) => { const i = rest.indexOf(f); return i >= 0 ? rest[i + 1] : undefined; };
  const apply = rest.includes("--apply");
  const dest = () => loadTargetFile(arg("--dest"), "destination", { confirm: arg("--confirm-target") ?? null });
  const gated = (d) => { if (apply) validateGates(arg("--gates"), { remote: d.remote }); return d; };
  let out;
  switch (cmd) {
    case "build": out = build({ check: rest.includes("--check") }); break;
    case "baseline": out = baseline(); break;
    case "gates": out = { ok: true, gates: validateGates(arg("--gates")) }; break;
    case "check": out = await check({ dest: dest() }); break;
    case "sql": { const d = gated(dest()); out = runSql({ dest: d, step: arg("--step"), logTo: arg("--log"), apply, discardPlayers: rest.includes("--discard-players") }); break; }
    case "bucket": { const d = gated(dest()); out = await bucket({ dest: d, dir: arg("--in"), logTo: arg("--log"), apply }); break; }
    case "upload": { const d = gated(dest()); out = await uploadAssets({ dest: d, dir: arg("--in"), apply }); break; }
    case "import": { const d = gated(dest()); out = runImport({ dest: d, dir: arg("--in"), logTo: arg("--log"), apply }); break; }
    case "rebase": { const d = gated(dest()); out = runRebase({ dest: d, dir: arg("--in"), logTo: arg("--log"), apply }); break; }
    case "cleanup-storage": { const d = gated(dest()); out = await cleanupStorage({ dest: d, dir: arg("--in"), logTo: arg("--log"), apply }); break; }
    case "verify": out = await verify({ dest: dest(), dir: arg("--in") }); if (!out.ok) process.exitCode = 2; break;
    case "cutover-check": out = await cutoverCheck({ dest: dest(), dir: arg("--in"), browserReport: arg("--browser-report") ?? null }); if (out.decision !== "GO") process.exitCode = 2; break;
    case "smoke": out = await smoke({ site: (arg("--site") ?? refuse("smoke needs --site")).replace(/\/+$/, ""), dest: dest(), dir: arg("--in"), oldOrigin: arg("--old-origin") ?? null }); if (!out.pass) process.exitCode = 2; break;
    case "rollback-plan": out = rollbackPlan({ gates: JSON.parse(readFileSync(arg("--gates"), "utf8")) }); break;
    default: refuse("usage: release.mjs build|baseline|gates|check|sql|bucket|upload|import|rebase|cleanup-storage|verify|cutover-check|smoke|rollback-plan (see the header)");
  }
  console.log(JSON.stringify(out, null, 1));
}
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main().then(() => process.exit(process.exitCode ?? 0), (e) => { console.error(`\n${e.message}\n`); process.exit(1); });
