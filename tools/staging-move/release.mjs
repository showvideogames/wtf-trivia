#!/usr/bin/env node
/**
 * The guarded cutover of the live What The Fudge site onto the shared studio
 * database, and its rollback. Exact procedure: supabase/staging-move/release/RUNBOOK.md.
 *
 * READ-ONLY
 *   build [--check]                         (re)write the release SQL + MANIFEST.json; --check: bytes must match
 *   baseline                                the live production deployment (GitHub deployment records) and
 *                                           whether this commit is a clean fast-forward of it
 *   gates   --gates G.json                  validate the gates file (recorded decisions, the founder approval
 *                                           bound to FOUNDER-APPROVAL.md, operator gates) against this commit and package
 *   approval-hash                           the SHA-256 of the founder approval text the gates file must carry
 *   check-public --public P.json            the shared project with NON-SECRET metadata only (URL + anon key):
 *                                           anonymous sign-ins, exposed schemas, what the public sees in wtf
 *   check   --dest D.json                   the shared project, read-only: identity, schema wtf state, receipts,
 *                                           Data API exposure, Auth settings (anonymous sign-ins), bucket
 *   verify  --dest D.json --in RUN          content (modulo the rebase), files, receipts, public exposure
 *   cutover-check --dest D.json --in RUN --browser-report R.json     GO / NO-GO (move.mjs gates)
 *   smoke   --site URL --dest D.json --in RUN [--old-origin URL]     post-cutover quick checks (GET only)
 *   smoke-site --site URL --expect-origin A [--forbid-origin B]       which database the deployed build
 *                                           (all its chunks) and its link previews name; no target file
 *   export-shared --dest D.json --out DIR   a 0600 copy of wtf.games as it is NOW in the shared project
 *                                           (before a switch-back, so Studio edits made there are not lost)
 *   rollback-plan --gates G.json            the exact rollback for this release
 *
 * WRITES (dry run unless --apply; --apply needs --gates G.json. Hosted targets need the gates file
 *         for dry runs too, a clean checkout, WTF_MOVE_HOSTED_TARGET=<label> and --confirm-target <label>)
 *   sql     --dest D.json --step schema|down --log DIR [--discard-players] [--discard-content]
 *           (each discard flag needs its rollback_discard entry, signed, in the gates file)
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
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GAMES_STATE_SQL, OUTSIDE_DEPENDENTS_SQL, RELEASE_DIR, RELEASE_FINGERPRINT_SQL, RELEASE_VERSION, releaseFiles, releaseManifest } from "./release-package.mjs";
import { lit } from "./preview-package.mjs";
import { checkDestination, cutoverCheck, importScript, loadRun, rebaseScript, uploadAssets, verifyAssets, verifyContent } from "./move.mjs";
import { loadPublicTarget, loadTargetFile } from "./target.mjs";
import { ASSET_BUCKET, storageAbsent } from "./lib.mjs";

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

/** Decided already (recorded in the gates file; not asked again). */
export const RECORDED_DECISIONS = Object.freeze({
  hosted_move_prep: "Prepare the move of WTF into schema wtf of the studio's shared database",
  beta_player_restart: "Beta players' personal history and accounts are not copied; players restart",
  keep_old_project: "The old WTF project stays untouched and available; never deleted, paused or freed by this release",
});
/** Checked by the operator before any database write (not approvals). */
export const OPERATOR_GATES = Object.freeze({
  studio_freeze: "Studio edits on the live site are frozen for the window",
  rainbow_owner_reviewed: "Rainbow's owner has seen audit-shared-auth and accepts WTF in the shared auth space",
  production_freeze: "No merge to main, redeploy or promote other than the runbook's own, from step 10a until the switch has held",
});
export const APPROVAL_FILE = path.join(PKG, "FOUNDER-APPROVAL.md");

/** The SHA-256 of the one founder approval: the text between the approval markers in FOUNDER-APPROVAL.md. */
export function approvalHash(file = APPROVAL_FILE) {
  const text = readFileSync(file, "utf8");
  const m = /<!-- approval:start -->\n([\s\S]*?)\n<!-- approval:end -->/.exec(text);
  if (!m) refuse("FOUNDER-APPROVAL.md has no approval block");
  if (!m[1].includes(manifestSha())) refuse("the approval text names a different release package (MANIFEST sha256)");
  return sha256(m[1]);
}

/** The founder's separate, explicit approval to discard rows in a switch-back (gates file, rollback_discard). */
export const DISCARDS = Object.freeze({
  players: "Players who signed up in the shared project after the switch lose their WTF rows (their sign-in stays)",
  content: "Puzzle edits made in the shared project's Studio after the switch are discarded (export-shared keeps a copy)",
});

const dirtyFiles = () => git(["status", "--porcelain", "--untracked-files=no"]).split("\n").filter(Boolean);

export function validateGates(file, { remote = false, dirty = dirtyFiles } = {}) {
  if (!file) refuse("--gates G.json is required (the founder approval + operator gates; see release/gates.template.json)");
  let g;
  try { g = JSON.parse(readFileSync(file, "utf8")); } catch { refuse("cannot read the gates file"); }
  if (g.format !== "wtf-release-gates/2") refuse("gates file has the wrong format (wtf-release-gates/2)");
  const undecided = Object.keys(RECORDED_DECISIONS).filter((k) => g.decisions?.[k] !== true);
  if (undecided.length) refuse(`recorded decisions missing: ${undecided.join(", ")}`);
  const fa = g.founder_approval ?? {};
  if (fa.approved !== true || !fa.approved_by || !fa.approved_at) refuse("the founder approval is not signed (approved, approved_by, approved_at)");
  if (fa.approval_sha256 !== approvalHash()) refuse("the founder approval was signed for different text (FOUNDER-APPROVAL.md approval block)");
  if (remote && /fixture/i.test(fa.approved_by)) refuse("fixture gates cannot authorize a hosted run");
  const open = Object.keys(OPERATOR_GATES).filter((k) => g.operator_gates?.[k] !== true);
  if (open.length) refuse(`operator gates not passed: ${open.join(", ")}`);
  if (g.candidate_commit !== headCommit()) refuse(`gates were signed for ${g.candidate_commit}, this checkout is ${headCommit()}`);
  if (g.release_manifest_sha256 !== manifestSha()) refuse("gates were signed for a different release package (MANIFEST.json sha256)");
  const base = String(g.baseline_deployment?.sha ?? "");
  if (!/^[0-9a-f]{40}$/.test(base)) refuse("gates must name the baseline deployment sha (release.mjs baseline)");
  try { git(["merge-base", "--is-ancestor", base, headCommit()]); } catch { refuse(`the baseline ${base.slice(0, 12)} is not an ancestor of this candidate (release.mjs baseline)`); }
  for (const [k, v] of Object.entries(g.rollback_discard ?? {})) {
    if (!(k in DISCARDS)) refuse(`rollback_discard.${k} is not a known discard (${Object.keys(DISCARDS).join(", ")})`);
    if (v !== false && !(v?.approved === true && v.approved_by && v.approved_at)) refuse(`rollback_discard.${k} must be false or { approved: true, approved_by, approved_at }`);
    if (remote && v && /fixture/i.test(v.approved_by)) refuse("fixture discard approvals cannot authorize a hosted run");
  }
  // Hosted runs execute exactly the committed tools and package: no local edits.
  const changed = remote ? dirty() : [];
  if (changed.length) refuse(`the checkout has uncommitted changes (${changed.slice(0, 3).join("; ")}); hosted steps run committed code only`);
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
  return dest.query(`set search_path = pg_catalog; select ${RELEASE_FINGERPRINT_SQL};`).split("\n").pop();
}
/** psql errors without DETAIL/CONTEXT/QUERY lines and key values, which can quote puzzle content. */
export const scrub = (msg) => String(msg).split("\n").filter((l) => !/^\s*(DETAIL|CONTEXT|QUERY|LINE \d+|HINT|PL\/pgSQL|SQL statement)\b/.test(l) && !/^\s*\^\s*$/.test(l))
  .join("\n").replace(/\(([^()]*)\)=\([^)]*\)/g, "($1)=(…)").slice(0, 400);
const committedButMoved = (step) => new Error(`STOP: ${step} ran and its in-transaction proof passed, but catalog metadata outside wtf differs from before the step `
  + "(another team's DDL in that moment?). Do not continue: compare release.mjs check with the logged metadata_before, then decide.");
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
set local search_path = pg_catalog;
do $meta$ begin perform set_config('wtf_release.meta_before', ${RELEASE_FINGERPRINT_SQL}, true); end $meta$;
reset search_path;
`;
  const tail = `set local search_path = pg_catalog;
do $meta$ begin
  if current_setting('wtf_release.meta_before') is distinct from ${RELEASE_FINGERPRINT_SQL} then
    raise exception '${label}: catalog objects outside schema wtf changed during this transaction; rolled back';
  end if;
end $meta$;
insert into wtf.release_receipt (step, detail, games_state) values (${lit(step)}, ${lit(detail)}, ${GAMES_STATE_SQL});
`;
  return script.slice(0, at) + head + script.slice(at + "begin;\n".length, end) + tail + script.slice(end);
}

function runWrapped({ dest, logTo, step, apply, script, detail }) {
  const dir = logDir(logTo);
  const before = metadataFingerprint(dest);
  log(dir, { event: "intent", step, target: dest.label, mode: apply ? "apply" : "dry-run", sha256: sha256(script), metadata_before: before });
  let out;
  try { out = dest.write(script); } catch (e) { log(dir, { event: "failed", step, error: scrub(e.message) }); throw new Error(scrub(e.message)); }
  const after = metadataFingerprint(dest);
  const result = JSON.parse(out.split("\n").filter((l) => l.startsWith("{")).pop() || "{}");
  log(dir, { event: "done", step, mode: apply ? "apply" : "dry-run", detail, metadata_outside_wtf_unchanged: before === after, result: { ...result, inserted_rows: undefined, rows_changed: Array.isArray(result.rows_changed) ? result.rows_changed.length : result.rows_changed } });
  if (before !== after) throw committedButMoved(step);
  return { step, mode: apply ? "apply" : "dry-run", metadata_outside_wtf_unchanged: true, result, receipts: receipts(dest).length };
}

export function runSql({ dest, step, logTo, apply, discardPlayers = false, discardContent = false, gates = null }) {
  checkDestination(dest);
  const rel = STEPS[step] ?? refuse("--step must be schema or down");
  let text = pinned(rel);
  for (const [flag, key] of [[discardPlayers, "players"], [discardContent, "content"]]) {
    if (!flag) continue;
    if (step !== "down") refuse(`--discard-${key} only applies to --step down`);
    if (gates?.rollback_discard?.[key]?.approved !== true) refuse(`--discard-${key} needs the founder's signed rollback_discard.${key} in the gates file: "${DISCARDS[key]}"`);
    text = text.replace("begin;\n", `begin;\nset local wtf_release.discard_${key} = 'yes';\n`);
  }
  const marker = "commit; -- wtf-preview:end";
  if (text.split(marker).length !== 2) refuse(`${rel} has no single end marker`);
  const script = `\\set ON_ERROR_STOP 1\n${apply ? text : text.replace(marker, "rollback; -- wtf-release:dry-run")}`;
  const dir = logDir(logTo);
  const before = metadataFingerprint(dest);
  log(dir, { event: "intent", step, file: rel, sha256: sha256(pinned(rel)), target: dest.label, mode: apply ? "apply" : "dry-run", metadata_before: before });
  try { dest.write(script); } catch (e) { log(dir, { event: "failed", step, file: rel, error: scrub(e.message) }); throw new Error(scrub(e.message)); }
  const after = metadataFingerprint(dest);
  const out = { step, file: rel, mode: apply ? "apply" : "dry-run", metadata_outside_wtf_unchanged: before === after, receipts: receipts(dest) };
  log(dir, { event: "done", ...out, metadata_after: after });
  if (before !== after) throw committedButMoved(rel);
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
  const wrap = (commit) => releaseWrap(rebaseScript({ manifest: run.manifest, from, to, commit }), { label: `${RELEASE_VERSION} rebase`, step: "rebase", detail: `${from} -> ${to}` });
  if (!apply) return runWrapped({ dest, logTo, step: "rebase", apply, script: wrap(false), detail: `${from} -> ${to}` });
  // verifyContent/cutoverCheck read the run's rebase receipt to undo it in their queries. It is
  // written BEFORE the commit from an identical dry run (removed again if the step fails), so a
  // crash right after the commit cannot leave a committed rebase without its receipt.
  const planned = runWrapped({ dest, logTo, step: "rebase", apply: false, script: wrap(false), detail: `${from} -> ${to} (plan)` });
  const rows = planned.result.rows_changed;
  let receiptFile = null;
  if (Array.isArray(rows) && rows.length) {
    const rdir = path.join(run.dir, "receipts");
    mkdirSync(rdir, { recursive: true, mode: 0o700 });
    const n = String(readdirSync(rdir).filter((f) => f.endsWith(".json")).length + 1).padStart(3, "0");
    receiptFile = path.join(rdir, `${n}-rebase.json`);
    writeFileSync(receiptFile, JSON.stringify({ format: "wtf-staging-move-receipt/1", op: "rebase", at: new Date().toISOString(), target: dest.label, from, to,
      rows_changed: rows, content_fingerprint_before: planned.result.content_fingerprint_before, content_fingerprint_after: planned.result.content_fingerprint_now }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  }
  let out;
  try { out = runWrapped({ dest, logTo, step: "rebase", apply: true, script: wrap(true), detail: `${from} -> ${to}` }); }
  catch (e) { if (receiptFile && !receipts(dest).some((r) => r.step === "rebase")) rmSync(receiptFile); throw e; }
  if (JSON.stringify(out.result.rows_changed ?? []) !== JSON.stringify(rows ?? [])) {
    throw new Error("STOP: the committed rebase changed different rows than its plan; the run's receipt names the plan's rows. Compare before continuing.");
  }
  return out;
}

// ---------------------------------------------------------------- storage (Storage API only)

const keyHeaders = (dest) => ({ apikey: dest.serviceKey ?? refuse("the target needs service_key_file for Storage writes"), Authorization: `Bearer ${dest.serviceKey}` });
const PAGE = 1000;
async function listObjects(dest, prefix = "") {
  const out = [];
  for (let offset = 0; ; offset += PAGE) {
    const r = await fetch(`${dest.storageOrigin}/storage/v1/object/list/${ASSET_BUCKET}`, { method: "POST", headers: { ...keyHeaders(dest), "Content-Type": "application/json" }, body: JSON.stringify({ prefix, limit: PAGE, offset, sortBy: { column: "name", order: "asc" } }), redirect: "error" });
    if (await storageAbsent(r)) return out;
    if (!r.ok) refuse(`list: HTTP ${r.status}`);
    const page = await r.json();
    for (const e of page) { const full = prefix ? `${prefix}/${e.name}` : e.name; if (e.id === null) out.push(...(await listObjects(dest, full))); else out.push(full); }
    if (page.length < PAGE) return out;
  }
}
async function getBucket(dest) {
  const r = await fetch(`${dest.storageOrigin}/storage/v1/bucket/${ASSET_BUCKET}`, { headers: keyHeaders(dest), redirect: "error" });
  if (await storageAbsent(r)) return null;
  if (!r.ok) refuse(`bucket: HTTP ${r.status}`);
  return r.json();
}
const publicObjectUrl = (dest, name) => `${dest.storageOrigin}/storage/v1/object/public/${ASSET_BUCKET}/${name.split("/").map(encodeURIComponent).join("/")}`;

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
  const named = present.filter((n) => objects.some((o) => o.name === n));
  // Only objects whose bytes are still exactly the run's are ours to delete; anything changed since is kept.
  const ours = [];
  const changed = [];
  for (const n of named) {
    const r = await fetch(publicObjectUrl(dest, n), { redirect: "error" });
    const same = r.ok && sha256(Buffer.from(await r.arrayBuffer())) === objects.find((o) => o.name === n).sha256;
    (same ? ours : changed).push(n);
  }
  const foreign = present.length - ours.length;
  log(d, { event: "intent", step: "cleanup-storage", mode: apply ? "apply" : "dry-run", delete: ours.length, keep_foreign: foreign, keep_changed: changed.length });
  if (!apply) return { mode: "dry-run", would_delete: ours.length, foreign, changed: changed.length };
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
      'server_version', current_setting('server_version_num'),
      'outside_dependents_on_wtf', ${OUTSIDE_DEPENDENTS_SQL},
      'default_privileges_for_api_roles', (select coalesce(jsonb_agg(d.defaclrole::regrole::text || ':' || coalesce(d.defaclnamespace::regnamespace::text, '*') || ':' || d.defaclobjtype::text order by 1), '[]'::jsonb)
         from pg_default_acl d where d.defaclobjtype = 'f' and (d.defaclnamespace = 0 or d.defaclnamespace = to_regnamespace('wtf'))
           and exists (select 1 from aclexplode(d.defaclacl) a where a.grantee in (0, to_regrole('anon'), to_regrole('authenticated')))))::text`));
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
  // Anything outside wtf that depends on it would go with a DROP SCHEMA … CASCADE (preview down, R0001 down): must be 0.
  out.ready_for_schema = out.wtf_state.startsWith("empty") && out.data_api_exposes_wtf && out.auth_anonymous_signins === false && Number(state.outside_dependents_on_wtf) === 0;
  out.ready_for_down = Number(state.outside_dependents_on_wtf) === 0;
  return out;
}

/**
 * The shared project seen with NON-SECRET metadata only (URL + anon key): what the public
 * and the Data API expose. GET requests to public endpoints; no database connection.
 */
export async function checkPublic({ target }) {
  const o = target.storageOrigin;
  const h = { apikey: target.anonKey, Authorization: `Bearer ${target.anonKey}` };
  const out = { target: target.label, origin: o };
  const settings = await (await fetch(`${o}/auth/v1/settings`, { headers: { apikey: target.anonKey }, redirect: "error" })).json().catch(() => null);
  out.auth_anonymous_signins = settings?.external?.anonymous_users ?? null;
  out.auth_email_signups_open = settings ? settings.disable_signup === false : null;
  const probe = await (await fetch(`${o}/rest/v1/__wtf_release_probe?select=x`, { headers: { ...h, "Accept-Profile": "__no_such_schema__" }, redirect: "error" })).json().catch(() => ({}));
  out.data_api_exposed_schemas = /schemas are exposed: (.*)$/.exec(String(probe.hint ?? ""))?.[1]?.split(/,\s*/) ?? null;
  out.data_api_exposes_wtf = Array.isArray(out.data_api_exposed_schemas) && out.data_api_exposed_schemas.includes("wtf");
  if (out.data_api_exposes_wtf) {
    const g = await fetch(`${o}/rest/v1/games?select=id,status`, { headers: { ...h, "Accept-Profile": "wtf" }, redirect: "error" });
    const rows = g.ok ? await g.json() : null;
    out.public_games = rows ? rows.length : null;
    out.public_games_all_preview_fixtures = rows ? rows.length > 0 && rows.every((r) => /^pv-\d{4}$/.test(r.id)) : null;
    out.public_rpc_is_wtf_admin = (await fetch(`${o}/rest/v1/rpc/is_wtf_admin`, { method: "POST", headers: { ...h, "Content-Profile": "wtf", "Content-Type": "application/json" }, body: "{}", redirect: "error" })).ok;
    out.wtf_public_state = rows === null ? "no games table (empty wtf)" : out.public_rpc_is_wtf_admin ? (out.public_games_all_preview_fixtures ? "UNEXPECTED: release functions with preview rows" : "release installed")
      : out.public_games_all_preview_fixtures ? "synthetic preview present" : rows.length === 0 ? "games table empty" : "UNEXPECTED rows";
  }
  const img = await fetch(`${o}/storage/v1/object/public/${ASSET_BUCKET}/pv/poster-0006.svg`, { redirect: "error" });
  out.preview_images_public = img.ok;
  out.ready_for_switch_prep = out.auth_anonymous_signins === false && out.data_api_exposes_wtf === true;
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
  const visible = ((await anonAll(dest, "games?select=id&order=id")) ?? []).map((r) => r.id).sort();
  if (JSON.stringify(visible) !== JSON.stringify(published)) failures.push(`public Data API shows ${visible.length} games, expected the ${published.length} published`);
  for (const t of ["players", "game_records", "player_stats", "accounts", "admins", "release_receipt"]) if ((await anonApi(dest, `${t}?select=*&limit=1`)).ok) failures.push(`${t} readable with the public key`);
  return { ok: failures.length === 0, failures, rebased: content.rebased, receipts: steps, public_games: visible.length };
}

const siteGet = (u) => fetch(u, { redirect: "manual", headers: { "User-Agent": "wtf-release-smoke" } });

/** The site's entry page and EVERY JavaScript chunk it can load (entry scripts, preloads, lazy imports). */
export async function siteBundle(site) {
  const home = await siteGet(`${site}/`);
  const html = await home.text();
  const seen = new Set();
  const queue = [...html.matchAll(/<(?:script|link)[^>]+(?:src|href)="([^"]+\.js)"/g)].map((m) => new URL(m[1], `${site}/`).href);
  let bundle = "";
  while (queue.length && seen.size < 200) {
    const u = queue.shift();
    if (seen.has(u) || new URL(u).origin !== new URL(site).origin) continue;
    seen.add(u);
    const text = await (await siteGet(u)).text();
    bundle += text;
    // Vite chunk names end in an 8-character hash; "assets/…" entries (preload maps) are relative to the site root.
    for (const m of text.matchAll(/["'`]((?:\.{1,2}\/|\/)?(?:assets\/)?[\w.-]+-[\w-]{8}\.js)["'`]/g)) queue.push(new URL(m[1], m[1].startsWith("assets/") ? `${site}/` : u).href);
  }
  return { status: home.status, html, bundle, chunks: seen.size };
}

/**
 * Which database the DEPLOYED site uses, with no target file and no database access: the build
 * (all chunks) must name expectOrigin and must not name forbidOrigin. After a switch-back:
 * --expect-origin <old project> --forbid-origin <shared project>.
 */
export async function smokeSite({ site, expectOrigin, forbidOrigin = null }) {
  if (!expectOrigin) refuse("smoke-site needs --expect-origin");
  const results = [];
  const ok = (name, pass, detail) => results.push({ check: name, pass: Boolean(pass), ...(detail === undefined ? {} : { detail }) });
  const { status, html, bundle, chunks } = await siteBundle(site);
  ok("home page serves the app", status === 200 && html.includes('id="root"'), status);
  ok(`the deployed build names ${expectOrigin}`, bundle.includes(expectOrigin), { chunks });
  if (forbidOrigin) ok(`the deployed build never names ${forbidOrigin}`, !bundle.includes(forbidOrigin), { chunks });
  return { pass: results.every((r) => r.pass), site, results };
}

/** All rows of an anon Data API read, page by page (PostgREST caps a response at its max-rows). */
async function anonAll(dest, p) {
  const rows = [];
  for (let from = 0; ; from += PAGE) {
    const r = await anonApi(dest, p, { headers: { "Range-Unit": "items", Range: `${from}-${from + PAGE - 1}` } });
    if (!r.ok && r.status !== 206) return null;
    const page = await r.json();
    rows.push(...page);
    if (page.length < PAGE) return rows;
  }
}

/** Post-cutover quick checks against the SITE (operator-run; GET requests only). */
export async function smoke({ site, dest, dir, oldOrigin = null }) {
  const run = loadRun(dir);
  const results = [];
  const ok = (name, pass, detail) => results.push({ check: name, pass: Boolean(pass), ...(detail === undefined ? {} : { detail }) });
  const get = siteGet;
  const { status, html, bundle, chunks } = await siteBundle(site);
  ok("home page serves the app", status === 200 && html.includes('id="root"'), status);
  ok("the deployed build points at the shared project", bundle.includes(dest.storageOrigin), { origin: dest.storageOrigin, chunks });
  if (oldOrigin) ok("the deployed build no longer names the old project", !bundle.includes(oldOrigin));
  const today = new Date().toISOString().slice(0, 10);
  const released = run.manifest.fingerprint.rows.filter((r) => r.status === "published" && r.date <= today && r.slug).sort((a, b) => (a.date < b.date ? 1 : -1));
  ok("a released puzzle exists to preview", Boolean(released[0]), released.length);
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
  const visible = ((await anonAll(dest, "games?select=id&order=id")) ?? []).map((r) => r.id).sort();
  ok("the public Data API serves exactly the published games", JSON.stringify(visible) === JSON.stringify(published), { visible: visible.length, published: published.length });
  ok("personal tables are not readable with the public key", !(await anonApi(dest, "players?select=id&limit=1")).ok);
  const settings = await (await fetch(`${dest.storageOrigin}/auth/v1/settings`, { headers: { apikey: dest.spec.anon_key } })).json().catch(() => ({}));
  ok("anonymous sign-ins are off in the shared project", settings?.external?.anonymous_users === false);
  const assets = JSON.parse(readFileSync(path.join(run.dir, "assets.json"), "utf8")).objects;
  for (const o of run.manifest.referenced_assets.slice(0, 3).map((n) => assets.find((a) => a.name === n)).filter(Boolean)) {
    const r = await fetch(publicObjectUrl(dest, o.name));
    ok(`image ${o.name} is served with the source's bytes`, r.ok && sha256(Buffer.from(await r.arrayBuffer())) === o.sha256);
  }
  return { pass: results.every((r) => r.pass), site, results };
}

/** A read-only copy of wtf.games as it is now in the shared project (0600, outside git). */
export function exportShared({ dest, out }) {
  checkDestination(dest);
  const dir = logDir(out);
  const rows = dest.query("select coalesce(jsonb_agg(to_jsonb(g) order by g.id), '[]'::jsonb)::text from wtf.games g");
  const state = dest.query(`select ${GAMES_STATE_SQL}`);
  const file = path.join(dir, `shared-games-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  writeFileSync(file, rows + "\n", { flag: "wx", mode: 0o600 });
  return { file, games: JSON.parse(rows).length, games_state: state, sha256: sha256(readFileSync(file)) };
}

export function rollbackPlan({ gates }) {
  const b = gates.baseline_deployment;
  return {
    baseline_deployment: b,
    steps: [
      "Vercel → Deployments: Instant Rollback / Promote to the Production deployment that was live JUST BEFORE the switch (RUNBOOK step 10a: this candidate's code, built with the old project's env). "
        + `If it is not offered, the baseline ${b.sha.slice(0, 12)} (GitHub deployment ${b.id ?? "see release.mjs baseline"}). Never "Redeploy": a rebuild uses the CURRENT env.`,
      "Revert ALL Production env vars in one edit (VITE_SUPABASE_URL + VITE_SUPABASE_ANON_KEY and SUPABASE_URL + SUPABASE_ANON_KEY to the old project; delete VITE_SUPABASE_DB_SCHEMA, SUPABASE_DB_SCHEMA, VITE_GUEST_MODE, the shared VITE_PLATFORM_DISCOVERY_URL). Env changes only act at the next build.",
      "Confirm with: release.mjs smoke-site --site <site> --expect-origin https://<old-ref>.supabase.co --forbid-origin <shared origin> (no target file), then play today's puzzle in a fresh private window.",
      "Vercel stops auto-assigning production after an Instant Rollback: the next merge does not go live until production is promoted again on purpose.",
      "Before anything touches the shared copy: release.mjs export-shared (Studio edits made there since the switch exist only there).",
      "Optional, only if the shared copy is abandoned: release.mjs cleanup-storage --apply, then release.mjs sql --step down --apply. --discard-players / --discard-content each need the founder's signed rollback_discard entry in the gates file. Remove the redirect entry only if WTF stays off the shared project.",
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
  // --apply always needs valid gates; hosted targets need them for dry runs too (a dry run still runs the SQL).
  let g = null;
  const gated = (d) => { if (apply || d.remote) g = validateGates(arg("--gates"), { remote: d.remote }); return d; };
  let out;
  switch (cmd) {
    case "build": out = build({ check: rest.includes("--check") }); break;
    case "baseline": out = baseline(); break;
    case "gates": out = { ok: true, gates: validateGates(arg("--gates")) }; break;
    case "approval-hash": out = { approval_sha256: approvalHash(), release_manifest_sha256: manifestSha() }; break;
    case "check": out = await check({ dest: dest() }); break;
    case "check-public": out = await checkPublic({ target: loadPublicTarget(arg("--public"), { confirm: arg("--confirm-target") ?? null }) }); break;
    case "sql": { const d = gated(dest()); out = runSql({ dest: d, step: arg("--step"), logTo: arg("--log"), apply, discardPlayers: rest.includes("--discard-players"), discardContent: rest.includes("--discard-content"), gates: g }); break; }
    case "bucket": { const d = gated(dest()); out = await bucket({ dest: d, dir: arg("--in"), logTo: arg("--log"), apply }); break; }
    case "upload": { const d = gated(dest()); out = await uploadAssets({ dest: d, dir: arg("--in"), apply }); break; }
    case "import": { const d = gated(dest()); out = runImport({ dest: d, dir: arg("--in"), logTo: arg("--log"), apply }); break; }
    case "rebase": { const d = gated(dest()); out = runRebase({ dest: d, dir: arg("--in"), logTo: arg("--log"), apply }); break; }
    case "cleanup-storage": { const d = gated(dest()); out = await cleanupStorage({ dest: d, dir: arg("--in"), logTo: arg("--log"), apply }); break; }
    case "verify": out = await verify({ dest: dest(), dir: arg("--in") }); if (!out.ok) process.exitCode = 2; break;
    case "cutover-check": out = await cutoverCheck({ dest: dest(), dir: arg("--in"), browserReport: arg("--browser-report") ?? null }); if (out.decision !== "GO") process.exitCode = 2; break;
    case "smoke": out = await smoke({ site: (arg("--site") ?? refuse("smoke needs --site")).replace(/\/+$/, ""), dest: dest(), dir: arg("--in"), oldOrigin: arg("--old-origin") ?? null }); if (!out.pass) process.exitCode = 2; break;
    case "smoke-site": out = await smokeSite({ site: (arg("--site") ?? refuse("smoke-site needs --site")).replace(/\/+$/, ""), expectOrigin: arg("--expect-origin"), forbidOrigin: arg("--forbid-origin") ?? null }); if (!out.pass) process.exitCode = 2; break;
    case "export-shared": out = exportShared({ dest: dest(), out: arg("--out") ?? refuse("export-shared needs --out DIR") }); break;
    case "rollback-plan": out = rollbackPlan({ gates: validateGates(arg("--gates")) }); break;
    default: refuse("usage: release.mjs build|baseline|gates|approval-hash|check-public|check|sql|bucket|upload|import|rebase|cleanup-storage|verify|cutover-check|smoke|smoke-site|export-shared|rollback-plan (see the header)");
  }
  console.log(JSON.stringify(out, null, 1));
}
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main().then(() => process.exit(process.exitCode ?? 0), (e) => { console.error(`\n${e.message}\n`); process.exit(1); });
