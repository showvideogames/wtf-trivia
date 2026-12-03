// Pure checks of the staging-move tooling: no database, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ASSET_BUCKET, DENIED_TABLES, GAMES_COLUMNS, assertIdent, assertLoopback, assetNameProblem, fingerprintSql, planColumns, referencedAssetNames, referencedStorageOrigins,
} from "../../tools/staging-move/lib.mjs";
import { IMAGE_COLUMNS, QUESTION_IMAGE_KEYS, exportSql, importScript, prepareRunDir, swapQuestionsSql } from "../../tools/staging-move/move.mjs";
import { assertDistinct, assertReadOnlySql, secretFileProblem, validateTarget } from "../../tools/staging-move/target.mjs";
import { transformDump } from "../../tools/staging-move/build-namespace.mjs";
import { listPuzzleImages } from "../../src/admin/publishImages.js";
import { editorDraftKey } from "../../src/admin/editorDraft.js";

const REF = "abcdefghijklmnopqrst";
const hosted = (over = {}) => ({
  role: "source", label: "wtf-source-live", project_ref: REF,
  db: { host: `db.${REF}.supabase.co`, port: 5432, database: "postgres", user: "postgres", sslmode: "require" },
  storage_origin: `https://${REF}.supabase.co`, ...over,
});
const local = (over = {}) => ({ role: "destination", label: "fixture-destination", db: { host: "127.0.0.1", port: 55722, database: "postgres", user: "postgres" }, storage_origin: "http://127.0.0.1:55721", ...over });
const ok = { env: { WTF_MOVE_HOSTED_TARGET: "wtf-source-live" }, confirm: "wtf-source-live", checkSecrets: false };

test("targets: anything not on this machine is refused by default", () => {
  assert.throws(() => validateTarget(hosted(), "source", { env: {}, checkSecrets: false }), /WTF_MOVE_HOSTED_TARGET=wtf-source-live/);
  assert.throws(() => validateTarget(hosted(), "source", { ...ok, confirm: null }), /--confirm-target wtf-source-live/);
  assert.throws(() => validateTarget(hosted(), "source", { ...ok, confirm: "other-label" }), /--confirm-target/);
  assert.throws(() => validateTarget(hosted(), "source", { ...ok, env: { WTF_MOVE_HOSTED_TARGET: "other-label" } }), /WTF_MOVE_HOSTED_TARGET/);
  // A local target under a hosted storage origin is still not local.
  assert.throws(() => validateTarget(local({ storage_origin: `https://${REF}.supabase.co` }), "destination", { env: {}, checkSecrets: false }), /not on this machine/);
});

test("targets: an approved hosted target must be one project, over TLS, with matching parts", () => {
  assert.deepEqual(validateTarget(hosted(), "source", ok), { remote: true });
  assert.deepEqual(validateTarget(hosted({ db: { host: "aws-0-eu-west-1.pooler.supabase.com", port: 5432, database: "postgres", user: `postgres.${REF}`, sslmode: "verify-full" } }), "source", ok), { remote: true });
  assert.throws(() => validateTarget(hosted({ project_ref: undefined }), "source", ok), /20-letter project_ref/);
  assert.throws(() => validateTarget(hosted({ db: { ...hosted().db, host: "db.zzzzzzzzzzzzzzzzzzzz.supabase.co" } }), "source", ok), /do not belong to project/);
  assert.throws(() => validateTarget(hosted({ db: { ...hosted().db, sslmode: "disable" } }), "source", ok), /sslmode/);
  assert.throws(() => validateTarget(hosted({ storage_origin: "https://zzzzzzzzzzzzzzzzzzzz.supabase.co" }), "source", ok), /storage_origin must be/);
  assert.throws(() => validateTarget(hosted({ storage_origin: `http://${REF}.supabase.co` }), "source", ok), /storage_origin must be/);
});

test("targets: roles, labels and the source never carrying a service key", () => {
  assert.deepEqual(validateTarget(local(), "destination", { env: {}, checkSecrets: false }), { remote: false });
  assert.throws(() => validateTarget(local(), "source", { env: {}, checkSecrets: false }), /needs a source/);
  assert.throws(() => validateTarget(local({ role: "source", service_key_file: "/x" }), "source", { env: {}, checkSecrets: false }), /must not carry a service key/);
  assert.throws(() => validateTarget(local({ label: "X" }), "destination", { env: {}, checkSecrets: false }), /label/);
  assert.throws(() => validateTarget(local({ storage_origin: "http://127.0.0.1:55721/path" }), "destination", { env: {}, checkSecrets: false }), /bare origin/);
  assert.throws(() => assertDistinct(local({ role: "source", label: "a-src" }), local({ label: "b-dst" })), /same database/);
  assert.throws(() => assertDistinct(hosted(), hosted({ role: "destination", label: "dst-x", db: { ...hosted().db, host: `db.${REF}.supabase.co`, port: 6543 } })), /storage origin|same project/);
});

test("secret files: absolute, 0600, and never tracked by git", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wtf-secret-"));
  try {
    const f = path.join(dir, "pw");
    writeFileSync(f, "x");
    chmodSync(f, 0o644);
    assert.match(secretFileProblem(f), /readable by group\/others/);
    chmodSync(f, 0o600);
    assert.equal(secretFileProblem(f), null);
    assert.match(secretFileProblem("relative/pw"), /absolute/);
    assert.match(secretFileProblem(path.join(dir, "missing")), /does not exist/);
    assert.match(secretFileProblem(path.resolve("package.json")), /inside the repository/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the source accepts SELECT/WITH only (the server's READ ONLY transaction is the second lock)", () => {
  for (const sql of [exportSql("public", GAMES_COLUMNS), fingerprintSql("public", GAMES_COLUMNS, GAMES_COLUMNS), "select 'insert into x' as s"]) assert.equal(assertReadOnlySql(sql), sql);
  for (const bad of ["insert into public.games values (1)", "select 1; delete from public.games", "update public.games set id = id", "with x as (delete from t returning *) select * from x",
    "select 1 for update", "copy public.games to stdout", "set role postgres", "do $$ begin end $$", "truncate public.games"]) {
    assert.throws(() => assertReadOnlySql(bad), /REFUSING/, bad);
  }
});

test("run directories: new or empty, under .runtime/ inside the repository", () => {
  assert.throws(() => prepareRunDir(path.resolve("src")), /under \.runtime/);
  const dir = mkdtempSync(path.join(os.tmpdir(), "wtf-run-"));
  try {
    writeFileSync(path.join(dir, "x"), "1");
    assert.throws(() => prepareRunDir(dir), /not empty/);
    const fresh = path.join(dir, "fresh");
    assert.equal(prepareRunDir(fresh), fresh);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only loopback URLs pass the old helper; identifiers must be plain", () => {
  assert.throws(() => assertLoopback(`postgresql://postgres@db.${REF}.supabase.co:5432/postgres`), /REFUSING/);
  assert.equal(assertIdent("wtf"), "wtf");
  for (const bad of ["wtf;drop", "Public", "a b", "", "x".repeat(64)]) assert.throws(() => assertIdent(bad), /REFUSING/);
});

test("the column plan: unknown source columns stop the export, absent ones are reported", () => {
  const p = planColumns(GAMES_COLUMNS.filter((c) => c !== "silhouette_image"));
  assert.deepEqual(p.absent, ["silhouette_image"]);
  assert.throws(() => planColumns([...GAMES_COLUMNS, "owner_email"]), /allow-list does not know: owner_email/);
  assert.throws(() => planColumns(GAMES_COLUMNS.filter((c) => c !== "questions")), /no questions column/);
});

test("the exporter reads games and nothing else", () => {
  const sql = exportSql("public", GAMES_COLUMNS) + fingerprintSql("public", GAMES_COLUMNS, GAMES_COLUMNS);
  for (const t of DENIED_TABLES) assert.ok(!sql.includes(t.includes(".") ? t : `.${t}`), `${t} named in export SQL`);
});

test("the import never overwrites, never deletes and re-enables triggers before commit", () => {
  const manifest = { columns: { exported: GAMES_COLUMNS }, fingerprint: { rows: [{ id: "fx-1", row_md5: "x" }] } };
  for (const commit of [true, false]) {
    const s = importScript({ manifest, file: "/tmp/games.jsonl", commit });
    assert.ok(!/\bupdate\s+wtf\.games\b/i.test(s) && !/\bdelete\s+from\b/i.test(s) && !/on conflict/i.test(s));
    assert.ok(s.indexOf("enable trigger user") > s.indexOf("disable trigger user"));
    assert.ok(s.trimEnd().endsWith(commit ? "commit;" : "rollback;"));
  }
});

test("the rebase covers exactly the app's image fields, and never provenance", () => {
  const marker = (k) => `https://x.example/${k}.png`;
  const game = { headerImage: marker("h"), wideImage: marker("w"), silhouetteImage: marker("s"), categoryAImage: marker("a"), categoryBImage: marker("b"),
    questions: [{ id: "q1", questionImage: marker("p"), imageUrl: marker("r"), originalImageUrl: marker("o"), imageSource: "credit" }] };
  const snake = (f) => f.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
  const app = listPuzzleImages(game);
  assert.deepEqual(app.filter((t) => !["picture", "question"].includes(t.kind)).map((t) => snake(t.field)).sort(), [...IMAGE_COLUMNS].sort());
  assert.deepEqual([...new Set(app.filter((t) => ["picture", "question"].includes(t.kind)).map((t) => t.field))].sort(), [...QUESTION_IMAGE_KEYS].sort());
  const sql = swapQuestionsSql("questions", "A", "B");
  assert.ok(!sql.includes("originalImageUrl") && !sql.includes("imageSource"));
  assert.match(sql, /starts_with/);
});

test("on-device Studio drafts: their keys do not depend on the project and are not auth caches", () => {
  for (const id of ["fx-007", "g-1759600000000", null]) {
    const k = editorDraftKey(id);
    assert.match(k, /^wtf-editor-draft:/);
    assert.ok(!(k.startsWith("sb-") && k.includes("auth-token")), "would be swept by clearSupabaseAuthCache");
  }
  const app = readFileSync(new URL("../../src/App.jsx", import.meta.url), "utf8");
  assert.match(app, /key\.startsWith\("sb-"\)&&key\.includes\("auth-token"\)/, "the only bulk localStorage sweep in App.jsx is still limited to auth tokens");
  assert.ok(!/localStorage\.clear\(/.test(app));
});

test("asset names and references", () => {
  for (const good of ["fx/a.png", "headers/1759600000000-abc.webp"]) assert.equal(assetNameProblem(good), null, good);
  for (const bad of ["../x.png", "a//b.png", "/abs.png", "x.html", "sp ace.png"]) assert.notEqual(assetNameProblem(bad), null, bad);
  const rows = [{ header_image: `https://old.example/storage/v1/object/public/${ASSET_BUCKET}/h/1.png?v=2`, questions: [{ questionImage: `http://127.0.0.1:1/storage/v1/object/public/${ASSET_BUCKET}/q/2%20b.png` }] }];
  assert.deepEqual(referencedAssetNames(rows), ["h/1.png", "q/2 b.png"]);
  assert.deepEqual(referencedStorageOrigins(rows), ["http://127.0.0.1:1", "https://old.example"]);
});

test("the generated namespace: everything in wtf, no auth writes, namespaced storage policies", () => {
  const text = readFileSync(new URL("../../supabase/staging-move/wtf_namespace.generated.sql", import.meta.url), "utf8");
  assert.match(text, /CREATE SCHEMA IF NOT EXISTS wtf;/);
  assert.doesNotMatch(text, /\b(delete\s+from|update|insert\s+into|truncate)\s+auth\./i);
  for (const p of ["wtf_images_read", "wtf_images_admin_insert", "wtf_images_admin_update", "wtf_images_admin_delete"]) assert.match(text, new RegExp(`create policy ${p} on storage\\.objects`));
  const minimal = "CREATE SCHEMA public;\nCREATE TABLE public.games (id text);\nCREATE TABLE public.accounts (user_id uuid);\n  delete from auth.users where id = _guest;\n  delete from auth.users where id = _user_id;\n";
  assert.match(transformDump(minimal), /CREATE TABLE wtf\.games/);
  assert.throws(() => transformDump(minimal + "  update auth.users set email = null;\n"), /writes to the auth schema/);
});

test("the candidate isolates WTF from other games' account handling and holds its own deletion", () => {
  const text = readFileSync(new URL("../../supabase/staging-move/wtf_namespace.generated.sql", import.meta.url), "utf8");
  // Both identity foreign keys the migrations create are dropped again by the overlay, which runs after them.
  for (const fk of ["players_id_fkey", "accounts_user_id_fkey"]) {
    assert.ok(text.indexOf(`drop constraint if exists ${fk}`) > text.indexOf(`ADD CONSTRAINT ${fk}`), fk);
  }
  assert.match(text, /check \(name in \('beta_editing', 'account_deletion'\)\)/);
  assert.match(text, /values \('account_deletion', false,/);
  assert.match(text, /create or replace function wtf\.delete_my_account\(\)[\s\S]*?raise exception 'Deleting a WTF Trivia account is paused/);
  assert.match(text, /revoke all on function wtf\.import_device_history\(jsonb, jsonb\) from public, anon, authenticated;\ngrant execute on function wtf\.import_device_history\(jsonb, jsonb\) to authenticated, service_role;/);
  // The handoff re-scores from the puzzle and never reads the device's own verdict.
  const fn = text.slice(text.indexOf("create or replace function wtf.import_device_history"));
  assert.match(fn, /_correct := _choice = \(_g\.questions->_i->>'correctCategory'\)/);
  assert.ok(!/->>'correct'/.test(fn.slice(0, fn.indexOf("$$;"))), "the device's 'correct' is never read");
});

test("synthetic preview package: pinned bytes, one bounded transaction per file, nothing outside wtf, no code", async () => {
  const { build } = await import("../../tools/staging-move/preview.mjs");
  const { packageFiles, METADATA_FINGERPRINT_SQL, PREVIEW_POLICIES, sampleRows } = await import("../../tools/staging-move/preview-package.mjs");
  assert.equal(build({ check: true }).written, 0);
  for (const [rel, bytes] of packageFiles()) {
    if (!rel.endsWith(".sql") || rel.startsWith("0003_")) continue; // the guest-only files; 0003 has its own checks
    const sql = bytes.toString("utf8");
    const body = sql.split(METADATA_FINGERPRINT_SQL).join("");
    assert.doesNotMatch(body, /\bauth\.|\bstorage\./i, rel);
    assert.doesNotMatch(body, /\bcreate\s+(or\s+replace\s+)?function\b|\bcreate\s+trigger\b/i, rel);
    assert.match(sql, /^begin;\nset local lock_timeout = '3s';\nset local statement_timeout = '30s';\nset local idle_in_transaction_session_timeout = '60s';/m, rel);
    assert.equal(sql.split("commit; -- wtf-preview:end").length, 2, rel);
    for (const m of body.matchAll(/create policy (\w+)/gi)) assert.ok(PREVIEW_POLICIES.includes(m[1]), m[1]);
  }
  assert.ok(sampleRows().every((r) => /^pv-\d{4}$/.test(r.id) && r.theme_title.startsWith("PREVIEW SAMPLE:")));
});

test("sign-in layer 0003: isolated-project guard, allow-listed candidate bodies, no auth FK, nothing can delete an account", async () => {
  const { packageFiles, splitStatements, signinCandidateStatements, SIGNIN_FUNCTIONS, SIGNIN_TABLES } = await import("../../tools/staging-move/preview-package.mjs");
  const sql = packageFiles().get("0003_wtf_signin_layer.sql").toString("utf8");
  assert.match(sql, /also holds other applications'' tables/);
  assert.match(sql, /^begin;\nset local lock_timeout = '3s';/m);
  assert.doesNotMatch(sql, /REFERENCES auth\./i);
  assert.doesNotMatch(sql.split("\n").filter((l) => !l.trimStart().startsWith("--")).join("\n"), /\bMAINTAIN\b/);
  assert.doesNotMatch(sql, /\b(delete\s+from|update|insert\s+into|truncate)\s+(auth|storage)\./i);
  assert.doesNotMatch(sql, /delete\s+from\s+(wtf\.)?(accounts|players|admins)\b/i);
  assert.match(sql, /revoke execute on all functions in schema wtf from public;/);
  assert.match(sql, /grant execute on function wtf\.import_device_history\(jsonb, jsonb\) to authenticated, service_role;/);
  for (const f of SIGNIN_FUNCTIONS) assert.match(sql, new RegExp(`FUNCTION wtf\\.${f}\\(`, "i"), f);
  for (const t of SIGNIN_TABLES) assert.match(sql, new RegExp(`CREATE TABLE wtf\\.${t} \\(`), t);
  assert.doesNotMatch(sql, /guest_handoffs|offer_guest_history|import_guest_history|delete_local_account/);
  // The extraction keeps the candidate's bodies byte-for-byte (apart from MAINTAIN).
  const candidate = readFileSync(new URL("../../supabase/staging-move/wtf_namespace.generated.sql", import.meta.url), "utf8");
  const original = new Set(splitStatements(candidate).map((s) => s.replace(/MAINTAIN,|,MAINTAIN/g, "")));
  for (const st of signinCandidateStatements()) assert.ok(original.has(st), st.slice(0, 80));
});

test("release package: pinned bytes, wrapped steps are bounded, metadata-checked and receipted, gates refuse what they must", async () => {
  const rel = await import("../../tools/staging-move/release.mjs");
  const { releaseSchemaSql, releaseDownSql } = await import("../../tools/staging-move/release-package.mjs");
  const { importScript } = await import("../../tools/staging-move/move.mjs");
  const { GAMES_COLUMNS } = await import("../../tools/staging-move/lib.mjs");
  assert.equal(rel.build({ check: true }).written, 0);
  const schema = releaseSchemaSql();
  assert.doesNotMatch(schema, /REFERENCES auth\.|\bstorage\.|games_preview_fixture_id|guest_handoffs|delete\s+from\s+(wtf\.)?(accounts|players|admins)\b/i);
  assert.match(schema, /raise exception 'wtf-release-r0001: schema wtf already holds objects/);
  assert.match(schema, /raise exception 'wtf-release-r0001: public\.games exists/);
  assert.match(releaseDownSql(), /current_setting\('wtf_release\.discard_players', true\) is distinct from 'yes'/);
  const wrapped = rel.releaseWrap(importScript({ manifest: { columns: { exported: GAMES_COLUMNS }, fingerprint: { rows: [] } }, file: "/tmp/x.jsonl", commit: true }), { label: "L", step: "import", detail: "d" });
  assert.ok(wrapped.indexOf("set local lock_timeout = '3s'") < wrapped.indexOf("insert into wtf.games"));
  assert.ok(wrapped.indexOf("insert into wtf.release_receipt") > wrapped.indexOf("insert into wtf.games"));
  assert.ok(wrapped.indexOf("insert into wtf.release_receipt") < wrapped.lastIndexOf("commit;"));
  assert.equal(wrapped.split("begin;").length, 2, "still exactly one transaction");
  assert.deepEqual(Object.keys(rel.RECORDED_DECISIONS), ["hosted_move_prep", "beta_player_restart", "keep_old_project"]);
  assert.deepEqual(Object.keys(rel.OPERATOR_GATES), ["studio_freeze", "rainbow_owner_reviewed", "production_freeze"]);
  assert.deepEqual(Object.keys(rel.DISCARDS), ["players", "content"]);
  assert.match(rel.approvalHash(), /^[0-9a-f]{64}$/);
  assert.throws(() => rel.validateGates(null), /required/);
  // Review fixes: the down script refuses while anything outside wtf depends on wtf, and when content
  // changed since the last receipt; the install asserts which functions the API roles may run.
  const down = releaseDownSql();
  assert.match(down, /object\(s\) outside schema wtf depend on wtf objects/);
  assert.ok(down.indexOf("depend on wtf objects") < down.indexOf("drop schema wtf cascade"), "dependency guard before the drop");
  assert.match(down, /current_setting\('wtf_release\.discard_content', true\) is distinct from 'yes'/);
  assert.match(schema, /the public \(anon\) role could run unexpected wtf functions/);
  assert.ok(schema.indexOf("could run unexpected wtf functions") < schema.indexOf("insert into wtf.release_receipt"));
  for (const sql of [schema, down]) for (const k of ["'con:'", "'trg:'", "'def:'", "'col:'", "'dacl:'", "'role:'", "'mem:'", "'evt:'", "'pub:'"]) assert.ok(sql.includes(k), `release proof covers ${k}`);
  assert.match(wrapped, /insert into wtf\.release_receipt \(step, detail, games_state\)/);
  // Errors keep the ERROR line but never DETAIL/CONTEXT or key values (they can quote puzzle content).
  const scrubbed = rel.scrub('psql: ERROR:  duplicate key value violates unique constraint "games_slug_key"\nDETAIL:  Key (slug)=(secret-slug) already exists.\nCONTEXT:  SQL statement "insert …"');
  assert.match(scrubbed, /ERROR:  duplicate key value/);
  assert.doesNotMatch(scrubbed, /secret-slug|DETAIL|CONTEXT/);
});

test("storage: only a real 'not found' counts as absent (auth errors and other 400s do not)", async () => {
  const { storageAbsent } = await import("../../tools/staging-move/lib.mjs");
  const res = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  assert.equal(await storageAbsent(res(404, {})), true);
  assert.equal(await storageAbsent(res(400, { statusCode: "404", error: "Bucket not found", message: "Bucket not found" })), true);
  assert.equal(await storageAbsent(res(400, { statusCode: "403", error: "Unauthorized", message: "invalid signature" })), false);
  assert.equal(await storageAbsent(res(400, { message: "Invalid JWT" })), false);
  assert.equal(await storageAbsent(res(401, {})), false);
  assert.equal(await storageAbsent(res(200, [])), false);
});

test("public targets: URL + anon key only, no secrets, the same hosted confirmation", async () => {
  const { loadPublicTarget } = await import("../../tools/staging-move/target.mjs");
  const dir = mkdtempSync(path.join(os.tmpdir(), "wtf-pub-"));
  const write = (spec) => { const f = path.join(dir, `${Math.random()}.json`); writeFileSync(f, JSON.stringify(spec)); return f; };
  const ref = "abcdefghijklmnopqrst";
  const hostedSpec = { role: "public", label: "shared-public", project_ref: ref, storage_origin: `https://${ref}.supabase.co`, anon_key: "x".repeat(40) };
  try {
    assert.throws(() => loadPublicTarget(write(hostedSpec), { env: {} }), /WTF_MOVE_HOSTED_TARGET=shared-public/);
    assert.throws(() => loadPublicTarget(write(hostedSpec), { env: { WTF_MOVE_HOSTED_TARGET: "shared-public" } }), /--confirm-target shared-public/);
    assert.equal(loadPublicTarget(write(hostedSpec), { env: { WTF_MOVE_HOSTED_TARGET: "shared-public" }, confirm: "shared-public" }).remote, true);
    assert.throws(() => loadPublicTarget(write({ ...hostedSpec, service_key_file: "/x" }), { env: { WTF_MOVE_HOSTED_TARGET: "shared-public" }, confirm: "shared-public" }), /must not carry secrets/);
    assert.throws(() => loadPublicTarget(write({ ...hostedSpec, storage_origin: "https://zzzzzzzzzzzzzzzzzzzz.supabase.co" }), { env: { WTF_MOVE_HOSTED_TARGET: "shared-public" }, confirm: "shared-public" }), /project_ref/);
    assert.throws(() => loadPublicTarget(write({ ...hostedSpec, role: "destination" })), /needs a public target/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
