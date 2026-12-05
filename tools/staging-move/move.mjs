#!/usr/bin/env node
/**
 * The WTF staging move. Every command names its target with a JSON file
 * (tools/staging-move/target.mjs): there is no default target, anything not
 * on this machine is refused unless the approved-run confirmations are given,
 * and secrets never appear in arguments or output. Runbook and go/no-go:
 * supabase/staging-move/README.md and GO-NO-GO.md.
 *
 * SOURCE (read-only: one READ ONLY transaction; Storage by unauthenticated GET only)
 *   export          --source S.json --out DIR       games.jsonl + storage-objects.jsonl + manifest.json
 *   download-assets --source S.json --in DIR        the listed wtf-images files, size/etag/sha256-checked, + assets.json
 *
 * DESTINATION (writes only with --apply; every applied write leaves a receipt in DIR/receipts/)
 *   install       --dest D.json --in DIR [--apply]  the `wtf` schema, other games fingerprinted before/after
 *   import        --dest D.json --in DIR [--apply]  games rows; dry run without --apply; never overwrites
 *   assets-upload --dest D.json --in DIR [--apply]  wtf-images files; never overwrites
 *   rebase        --dest D.json --in DIR [--apply]  MANDATORY before cutover: image fields only, source storage
 *                                                   origin → destination; undo proven inside the transaction
 *   verify        --dest D.json --in DIR            content (modulo the recorded rebase) and files
 *   cutover-check --dest D.json --in DIR --browser-report R.json   GO / NO-GO (exit 0 / 2)
 *   undo          --dest D.json --in DIR --receipt F [--apply]     reverse ONE receipt, last first
 *   rollback      --dest D.json [--apply] [--discard-destination-players]   remove everything WTF added
 *   audit-shared-auth --dest D.json                 read-only: other games' grants/policies an anonymous
 *                                                   WTF guest (role authenticated) would also satisfy
 * Add --confirm-target <label> (and export WTF_MOVE_HOSTED_TARGET=<label>) only on an approved hosted run.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ASSET_BUCKET, ASSET_MAX_BYTES, GAMES_COLUMNS, assertIdent, assetNameProblem, canonicalRowSql, fingerprintSql, planColumns,
  referencedAssetNames, referencedStorageOrigins, sha256, sqlLiteral, sqlTextArray,
} from "./lib.mjs";
import { loadTargetFile } from "./target.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const NAMESPACE_SQL = path.join(ROOT, "supabase/staging-move/wtf_namespace.generated.sql");
const DEST_SCHEMA = "wtf";
const MANIFEST_FORMAT = "wtf-staging-move/2";

/** The image fields, exactly the app's own list (src/admin/publishImages.js listPuzzleImages). */
export const IMAGE_COLUMNS = Object.freeze(["header_image", "wide_image", "silhouette_image", "category_a_image", "category_b_image"]);
export const QUESTION_IMAGE_KEYS = Object.freeze(["questionImage", "imageUrl"]);

const refuse = (msg) => { throw new Error(`REFUSING: ${msg}`); };
const readJson = (f) => JSON.parse(readFileSync(f, "utf8"));
const publicPrefix = (origin) => `${origin}/storage/v1/object/public/${ASSET_BUCKET}/`;
const encName = (name) => name.split("/").map(encodeURIComponent).join("/");

// ---------------------------------------------------------------- run directory (holds real content on a real run)

/** A run directory: new or empty, under .runtime/ when inside the repository, mode 0700. Exported for tests. */
export function prepareRunDir(dir) {
  const abs = path.resolve(dir);
  const rel = path.relative(ROOT, abs);
  if (!rel.startsWith("..") && !path.isAbsolute(rel) && !rel.startsWith(".runtime" + path.sep)) refuse("a run directory inside the repository must be under .runtime/ (git-ignored)");
  if (/['\\\n\r]/.test(abs)) refuse("the run directory path has a quote, backslash or newline");
  if (existsSync(abs) && readdirSync(abs).length) refuse(`${path.basename(abs)} is not empty (nothing is ever overwritten; use a new directory)`);
  mkdirSync(abs, { recursive: true, mode: 0o700 });
  return abs;
}

/** Write a file that must not exist yet (0600). */
function writeNew(file, data) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, data, { flag: "wx", mode: 0o600 });
}
/** Write, or accept an identical existing file; anything else is refused. */
function writeNewOrSame(file, data) {
  if (existsSync(file)) {
    if (!readFileSync(file).equals(Buffer.from(data))) refuse(`${path.basename(file)} exists with different content (never overwritten)`);
    return false;
  }
  writeNew(file, data);
  return true;
}

export function loadRun(dir) {
  const abs = path.resolve(dir);
  const manifest = readJson(path.join(abs, "manifest.json"));
  if (manifest.format !== MANIFEST_FORMAT) refuse(`manifest.json is not a ${MANIFEST_FORMAT} manifest`);
  const file = path.join(abs, "games.jsonl");
  if (sha256(readFileSync(file)) !== manifest.games_jsonl_sha256) refuse("games.jsonl does not match its manifest (sha256)");
  for (const c of manifest.columns.exported) if (!GAMES_COLUMNS.includes(c)) refuse(`manifest column ${c} is not in the allow-list`);
  if (/['\\\n\r]/.test(file)) refuse("the run directory path has a quote, backslash or newline");
  return { dir: abs, manifest, file };
}

export function writeReceipt(dir, op, body) {
  const rdir = path.join(dir, "receipts");
  mkdirSync(rdir, { recursive: true, mode: 0o700 });
  const n = readdirSync(rdir).filter((f) => f.endsWith(".json")).length + 1;
  const file = path.join(rdir, `${String(n).padStart(3, "0")}-${op}.json`);
  writeNew(file, JSON.stringify({ format: "wtf-staging-move-receipt/1", op, at: new Date().toISOString(), ...body }, null, 2) + "\n");
  return file;
}

// ---------------------------------------------------------------- SOURCE: export (read-only)

const COLUMNS_SQL = "select coalesce(string_agg(column_name, ',' order by ordinal_position), '') from information_schema.columns where table_schema = 'public' and table_name = 'games'";
const HAS_STORAGE_SQL = "select (to_regclass('storage.objects') is not null)::text";
const STORAGE_LIST_SQL = `select coalesce(jsonb_agg(jsonb_build_object('name', name, 'size', (metadata->>'size')::bigint, 'mimetype', metadata->>'mimetype', 'etag', metadata->>'eTag') order by name), '[]'::jsonb)::text from storage.objects where bucket_id = '${ASSET_BUCKET}'`;

/** The only SQL that reads content at the source. Exported for tests. */
export function exportSql(schema, columns) {
  assertIdent(schema, "schema");
  return `select ${canonicalRowSql(columns)}::text from ${schema}.games g order by g.id`;
}

export function exportContent({ source, out }) {
  if (source.role !== "source") refuse("export needs a source target");
  const dir = prepareRunDir(out);
  const cols = source.readOnly([COLUMNS_SQL])[0].split(",").filter(Boolean);
  if (!cols.length) refuse("public.games not found at the source");
  const plan = planColumns(cols);
  // One repeatable-read, read-only transaction: the columns, every row and the fingerprints see one snapshot.
  const [colsAgain, rowsOut, fpOut] = source.readOnly([COLUMNS_SQL, exportSql("public", plan.exported), fingerprintSql("public", plan.exported, plan.legacyOrder)]);
  if (colsAgain !== cols.join(",")) refuse("the source's games columns changed during the export; take it again");
  const docs = rowsOut ? rowsOut.split("\n") : [];
  const rows = docs.map((l) => JSON.parse(l));
  const fingerprint = JSON.parse(fpOut);
  if (fingerprint.games !== rows.length) refuse("row count differs from the fingerprint inside one snapshot");
  const hasStorage = source.readOnly([HAS_STORAGE_SQL])[0] === "true";
  const listing = hasStorage ? JSON.parse(source.readOnly([STORAGE_LIST_SQL])[0]) : [];
  const allowed = [], excluded = [];
  for (const o of listing) {
    const why = assetNameProblem(o.name);
    if (why) excluded.push({ name: o.name, reason: why });
    else allowed.push(o);
  }
  writeNew(path.join(dir, "games.jsonl"), docs.length ? docs.join("\n") + "\n" : "");
  writeNew(path.join(dir, "storage-objects.jsonl"), allowed.map((o) => JSON.stringify(o)).join("\n") + (allowed.length ? "\n" : ""));
  const manifest = {
    format: MANIFEST_FORMAT,
    taken_at: new Date().toISOString(),
    source: { label: source.label, project_ref: source.spec.project_ref ?? null, storage_origin: source.spec.storage_origin ?? null, columns: cols, storage_listed: hasStorage },
    columns: { exported: plan.exported, absent_at_source: plan.absent, ignored: plan.ignored, legacy_order: plan.legacyOrder },
    games_jsonl_sha256: sha256(readFileSync(path.join(dir, "games.jsonl"))),
    fingerprint,
    referenced_assets: referencedAssetNames(rows),
    storage_origins: referencedStorageOrigins(rows),
    assets_listed: allowed.length,
    assets_excluded: excluded,
  };
  writeNew(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  // Counts and fingerprints only: never a title, clue or answer.
  return { rows: rows.length, questions: fingerprint.questions_total, published: fingerprint.published, drafts: fingerprint.drafts, retired: fingerprint.retired,
    content_fingerprint: fingerprint.content_fingerprint, id_fingerprint: fingerprint.id_fingerprint, assets_listed: allowed.length, assets_excluded: excluded.length,
    referenced_assets: manifest.referenced_assets.length, absent_at_source: plan.absent };
}

// ---------------------------------------------------------------- SOURCE: Storage download (unauthenticated GET only)

const MIME = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", svg: "image/svg+xml", avif: "image/avif" };
export const mimeOf = (name) => MIME[name.slice(name.lastIndexOf(".") + 1).toLowerCase()];

/** GET one public object. No credentials, no redirects, size-capped; nothing else is ever sent to the source. */
async function readOnlyGet(origin, name) {
  const url = publicPrefix(origin) + encName(name);
  const res = await fetch(url, { method: "GET", redirect: "error", headers: { Accept: "*/*" }, signal: AbortSignal.timeout(60000) });
  if (!res.ok) refuse(`source GET ${name}: HTTP ${res.status}`);
  const declared = Number(res.headers.get("content-length") ?? NaN);
  if (declared > ASSET_MAX_BYTES) refuse(`${name} is larger than the limit`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > ASSET_MAX_BYTES) refuse(`${name} is larger than the limit`);
  return bytes;
}

export async function downloadAssets({ source, dir }) {
  if (source.role !== "source") refuse("download-assets needs a source target");
  const run = loadRun(dir);
  if (run.manifest.source.label !== source.label) refuse(`this run was exported from ${run.manifest.source.label}, not ${source.label}`);
  const origin = source.storageOrigin;
  if (run.manifest.source.storage_origin !== origin) refuse("the source target's storage origin differs from the export's");
  const listing = readFileSync(path.join(run.dir, "storage-objects.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const result = { downloaded: 0, already_present: 0, bytes: 0, etag_checked: 0 };
  for (const o of listing) {
    if (assetNameProblem(o.name)) refuse(`${o.name}: ${assetNameProblem(o.name)}`);
    const file = path.join(run.dir, "assets", ASSET_BUCKET, o.name);
    const bytes = await readOnlyGet(origin, o.name);
    if (o.size != null && Number(o.size) !== bytes.length) refuse(`${o.name}: listed ${o.size} bytes, received ${bytes.length}`);
    const etag = String(o.etag ?? "").replace(/"/g, "");
    if (/^[0-9a-f]{32}$/.test(etag)) {
      if (createHash("md5").update(bytes).digest("hex") !== etag) refuse(`${o.name}: received bytes do not match the source's etag`);
      result.etag_checked++;
    }
    if (writeNewOrSame(file, bytes)) result.downloaded++;
    else result.already_present++;
    result.bytes += bytes.length;
  }
  const assets = buildAssetManifest({ srcDir: path.join(run.dir, "assets"), listing: path.join(run.dir, "storage-objects.jsonl") });
  writeNewOrSame(path.join(run.dir, "assets.json"), JSON.stringify(assets, null, 2) + "\n");
  return { ...result, objects: assets.objects.length, assets_fingerprint: assets.assets_fingerprint };
}

function walk(dir, prefix = "") {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walk(path.join(dir, entry.name), rel));
    else if (entry.isFile()) out.push(rel);
    else refuse(`${rel} is neither a file nor a directory (links are not followed)`);
  }
  return out;
}

/** Every listed object checked against its file (exists, size, allowed name); refuses unlisted and missing files. */
export function buildAssetManifest({ srcDir, listing }) {
  const bucketDir = path.join(srcDir, ASSET_BUCKET);
  const listed = readFileSync(listing, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const problems = [];
  const files = new Set(walk(bucketDir));
  const objects = [];
  const seen = new Set();
  for (const o of listed) {
    const why = assetNameProblem(o.name);
    if (why) { problems.push(`${o.name}: ${why}`); continue; }
    if (seen.has(o.name)) { problems.push(`${o.name}: listed twice`); continue; }
    seen.add(o.name);
    if (!files.has(o.name)) { problems.push(`${o.name}: listed but no file`); continue; }
    const file = path.join(bucketDir, o.name);
    const size = statSync(file).size;
    if (o.size != null && Number(o.size) !== size) { problems.push(`${o.name}: listing says ${o.size} bytes, file has ${size}`); continue; }
    if (size > ASSET_MAX_BYTES) { problems.push(`${o.name}: ${size} bytes is over the limit`); continue; }
    objects.push({ name: o.name, size, sha256: sha256(readFileSync(file)), content_type: mimeOf(o.name) });
  }
  for (const f of files) if (!seen.has(f)) problems.push(`${f}: file present but not in the bucket listing (not transferred)`);
  if (problems.length) refuse(`asset check failed:\n  ${problems.join("\n  ")}`);
  objects.sort((a, b) => (a.name < b.name ? -1 : 1));
  return { format: MANIFEST_FORMAT, bucket: ASSET_BUCKET, objects, total_bytes: objects.reduce((s, o) => s + o.size, 0), assets_fingerprint: sha256(objects.map((o) => `${o.name}:${o.sha256}`).join("\n")) };
}

// ---------------------------------------------------------------- DESTINATION: identity and isolation

/**
 * Before ANY destination step: is this the shared project, and not WTF's own?
 * Refuses a database that has public.games (WTF's source shape), one missing
 * the tables the target says prove it is the shared project, and a target that
 * matches the export's source.
 */
export function checkDestination(dest, manifest = null) {
  if (dest.role !== "destination") refuse("this command needs a destination target");
  const expect = dest.spec.expect_tables ?? [];
  if (dest.remote && !expect.length) refuse("a hosted destination target must list expect_tables (proof it is the shared project)");
  const r = JSON.parse(dest.query(`select jsonb_build_object(
      'source_shape', to_regclass('public.games') is not null,
      'missing', (select coalesce(jsonb_agg(t), '[]'::jsonb) from unnest(${sqlTextArray(expect.length ? expect : ["pg_catalog.pg_class"])}) t where to_regclass(t) is null))::text`));
  if (r.source_shape) refuse(`${dest.label} has public.games: that is WTF's own (source) shape, not the shared destination`);
  if (r.missing.length) refuse(`${dest.label} lacks ${r.missing.join(", ")}: not the expected shared project`);
  if (manifest) {
    const s = manifest.source;
    if (s.label === dest.label) refuse("destination and source have the same label");
    if (s.storage_origin && s.storage_origin === dest.spec.storage_origin) refuse("destination and source share a storage origin");
    if (s.project_ref && s.project_ref === dest.spec.project_ref) refuse("destination and source are the same project");
  }
}

const SYSTEM_SCHEMAS = ["pg_catalog", "information_schema", "pg_toast", DEST_SCHEMA, "auth", "storage", "extensions", "graphql", "graphql_public", "realtime", "_realtime", "supabase_functions", "supabase_migrations", "vault", "pgsodium", "pgsodium_masks", "net", "cron", "pgbouncer", "_analytics", "pgtle", "_supavisor"];

/** Everything at the destination that is NOT WTF's, fingerprinted. */
export function isolationSnapshot(dest) {
  const tables = dest.query(`select format('%I.%I', schemaname, tablename) from pg_tables where schemaname <> all(${sqlTextArray(SYSTEM_SCHEMAS)}) and schemaname not like 'pg\\_%' order by 1`).split("\n").filter(Boolean);
  const parts = tables.map((t) => `select ${sqlLiteral(t)} as k, (select count(*)::text || ':' || coalesce(md5(string_agg(md5(x::text), '|' order by md5(x::text))), 'empty') from ${t} x) as v`);
  parts.push(
    `select 'auth.users', (select count(*)::text || ':' || coalesce(md5(string_agg(id::text || coalesce(email, '') || is_anonymous::text, '|' order by id)), 'empty') from auth.users)`,
    `select 'auth.identities', (select count(*)::text || ':' || coalesce(md5(string_agg(user_id::text || provider || provider_id, '|' order by user_id, provider)), 'empty') from auth.identities)`,
    `select 'storage.buckets(other)', (select count(*)::text || ':' || coalesce(md5(string_agg(id || public::text, '|' order by id)), 'empty') from storage.buckets where id <> '${ASSET_BUCKET}')`,
    `select 'storage.objects(other)', (select count(*)::text || ':' || coalesce(md5(string_agg(bucket_id || '/' || name, '|' order by bucket_id, name)), 'empty') from storage.objects where bucket_id <> '${ASSET_BUCKET}')`,
    `select 'storage.policies(other)', (select count(*)::text || ':' || coalesce(md5(string_agg(policyname || cmd || coalesce(qual, '') || coalesce(with_check, ''), '|' order by policyname)), 'empty') from pg_policies where schemaname = 'storage' and policyname not like 'wtf\\_%')`,
    `select 'functions(other)', (select count(*)::text || ':' || coalesce(md5(string_agg(pg_get_functiondef(p.oid), '|' order by p.oid::regprocedure::text)), 'empty') from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname <> all(${sqlTextArray(SYSTEM_SCHEMAS)}) and n.nspname not like 'pg\\_%' and p.prokind = 'f')`,
  );
  return JSON.parse(dest.query(`select jsonb_object_agg(k, v)::text from (${parts.join("\n union all ")}) s`));
}

export function diffSnapshots(a, b) {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].sort().filter((k) => a[k] !== b[k]);
}

export function schemaObjectCount(dest) {
  return Number(dest.query(`select (select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = '${DEST_SCHEMA}')
    + (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = '${DEST_SCHEMA}')
    + (select count(*) from pg_type t join pg_namespace n on n.oid = t.typnamespace where n.nspname = '${DEST_SCHEMA}' and t.typtype in ('c','d','e','r') and t.typrelid = 0)`));
}

const contentFp = (dest, cols) => dest.query(`select coalesce(md5(string_agg(md5(${canonicalRowSql(cols)}::text), '|' order by g.id)), 'empty') from ${DEST_SCHEMA}.games g`);

// ---------------------------------------------------------------- DESTINATION: install

export function install({ dest, dir, apply }) {
  checkDestination(dest);
  if (schemaObjectCount(dest) !== 0) refuse(`schema ${DEST_SCHEMA} already has objects at ${dest.label} (rollback first, or it is not a fresh install)`);
  const before = isolationSnapshot(dest);
  const text = readFileSync(NAMESPACE_SQL, "utf8");
  dest.write(`begin;\n${text}\n${apply ? "commit" : "rollback"};\n`);
  const after = isolationSnapshot(dest);
  const moved = diffSnapshots(before, after);
  if (moved.length) throw new Error(`STOP: install changed other games' data or policies: ${moved.join(", ")}`);
  if (!apply) return { mode: "dry-run", other_games_unchanged: true };
  dest.query("notify pgrst, 'reload schema'");
  const receipt = writeReceipt(dir, "install", { target: dest.label, namespace_sql_sha256: sha256(readFileSync(NAMESPACE_SQL)), isolation_before: before, undo: "rollback --apply (removes every WTF object; leaves an empty wtf schema)" });
  return { mode: "apply", other_games_unchanged: true, checked: Object.keys(before).length, receipt: path.basename(receipt) };
}

// ---------------------------------------------------------------- DESTINATION: import

/** The import as one psql script; `commit` false = dry run. Exported for tests. */
export function importScript({ manifest, file, commit }) {
  const cols = manifest.columns.exported;
  const canonT = canonicalRowSql(cols, "t");
  const canonG = canonicalRowSql(cols, "g");
  const expected = JSON.stringify(manifest.fingerprint.rows.map((r) => ({ id: r.id, row_md5: r.row_md5 })));
  return `
\\set ON_ERROR_STOP 1
begin;
set local timezone = 'UTC';
create temp table fp_before on commit drop as select coalesce(md5(string_agg(md5(${canonG}::text), '|' order by g.id)), 'empty') as fp from ${DEST_SCHEMA}.games g;
create temp table incoming (doc jsonb) on commit drop;
\\copy incoming (doc) from '${file}' with (format csv, quote e'\\x01', delimiter e'\\x02')
create temp table expected on commit drop as select * from jsonb_to_recordset(${sqlLiteral(expected)}::jsonb) as x(id text, row_md5 text);
do $$
declare bad text;
begin
  if exists (select 1 from incoming where jsonb_typeof(doc) <> 'object' or coalesce(doc->>'id', '') = '') then
    raise exception 'REFUSING: a line of games.jsonl is not a games row with an id';
  end if;
  select string_agg(distinct k, ', ') into bad from incoming, jsonb_object_keys(doc) k where k <> all(${sqlTextArray(cols)});
  if bad is not null then raise exception 'REFUSING: games.jsonl has keys outside the allow-list: %', bad; end if;
  if (select count(*) from incoming) <> (select count(distinct doc->>'id') from incoming) then raise exception 'REFUSING: duplicate ids in games.jsonl'; end if;
  if (select count(*) from incoming) <> (select count(*) from expected) then raise exception 'REFUSING: games.jsonl row count differs from the manifest'; end if;
end $$;
create temp table typed on commit drop as select r.* from incoming, jsonb_populate_record(null::${DEST_SCHEMA}.games, doc) r;
create temp table plan on commit drop as
  select t.id, md5(${canonT}::text) as in_md5, e.row_md5 as manifest_md5,
         (select md5(${canonG}::text) from ${DEST_SCHEMA}.games g where g.id = t.id) as dest_md5
    from typed t left join expected e on e.id = t.id;
do $$
declare bad text;
begin
  select string_agg(id, ', ' order by id) into bad from plan where manifest_md5 is distinct from in_md5;
  if bad is not null then raise exception 'REFUSING: rows do not match the manifest fingerprint after typing: %', bad; end if;
  select string_agg(id, ', ' order by id) into bad from plan where dest_md5 is not null and dest_md5 <> in_md5;
  if bad is not null then raise exception 'REFUSING: the destination already has DIFFERENT content for: % (nothing was written; rows are never overwritten)', bad; end if;
  select string_agg(g.id, ', ' order by g.id) into bad from ${DEST_SCHEMA}.games g where not exists (select 1 from plan p where p.id = g.id);
  if bad is not null then raise exception 'REFUSING: the destination has rows that are not in this export: % (rollback or investigate first)', bad; end if;
end $$;
-- Content arrives exactly as exported: no trigger may restamp updated_at,
-- re-derive a slug or apply the played-question lock while it is copied.
alter table ${DEST_SCHEMA}.games disable trigger user;
insert into ${DEST_SCHEMA}.games (${cols.join(", ")})
  select ${cols.map((c) => `t.${c}`).join(", ")} from typed t join plan p on p.id = t.id where p.dest_md5 is null;
alter table ${DEST_SCHEMA}.games enable trigger user;
select jsonb_build_object(
  'mode', ${sqlLiteral(commit ? "apply" : "dry-run")},
  'incoming', (select count(*) from plan),
  'inserted', (select count(*) from plan where dest_md5 is null),
  'unchanged', (select count(*) from plan where dest_md5 = in_md5),
  'inserted_rows', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'row_md5', in_md5) order by id), '[]'::jsonb) from plan where dest_md5 is null),
  'destination_rows_now', (select count(*) from ${DEST_SCHEMA}.games),
  'content_fingerprint_before', (select fp from fp_before),
  'content_fingerprint_now', (select coalesce(md5(string_agg(md5(${canonG}::text), '|' order by g.id)), 'empty') from ${DEST_SCHEMA}.games g)
)::text;
${commit ? "commit;" : "rollback;"}
`;
}

const lastJson = (out) => JSON.parse(out.split("\n").filter((l) => l.startsWith("{")).pop());

export function runImport({ dest, dir, apply }) {
  const run = loadRun(dir);
  checkDestination(dest, run.manifest);
  const destCols = dest.query(`select coalesce(string_agg(column_name, ','), '') from information_schema.columns where table_schema = '${DEST_SCHEMA}' and table_name = 'games'`).split(",");
  const missing = run.manifest.columns.exported.filter((c) => !destCols.includes(c));
  if (missing.length) refuse(`destination ${DEST_SCHEMA}.games lacks column(s) ${missing.join(", ")} (install first)`);
  const before = isolationSnapshot(dest);
  const result = lastJson(dest.write(importScript({ manifest: run.manifest, file: run.file, commit: apply })));
  const moved = diffSnapshots(before, isolationSnapshot(dest));
  if (moved.length) throw new Error(`STOP: the import changed other games' data: ${moved.join(", ")}`);
  result.matches_manifest = result.content_fingerprint_now === run.manifest.fingerprint.content_fingerprint;
  result.other_games_unchanged = true;
  const rows = result.inserted_rows;
  delete result.inserted_rows;
  if (apply && result.inserted > 0) {
    result.receipt = path.basename(writeReceipt(run.dir, "import", { target: dest.label, inserted_rows: rows, content_fingerprint_before: result.content_fingerprint_before, content_fingerprint_after: result.content_fingerprint_now, undo: "undo --receipt <this file> --apply (deletes exactly these rows while they are unchanged)" }));
  }
  return result;
}

// ---------------------------------------------------------------- rebase expressions (image fields only)

const swapText = (expr, a, b) => `(case when starts_with(${expr}, ${sqlLiteral(a)}) then ${sqlLiteral(b)} || substr(${expr}, ${a.length + 1}) else ${expr} end)`;

/** questions with ONLY questionImage / imageUrl values that start with `a` rewritten to start with `b`. Exported for tests. */
export function swapQuestionsSql(expr, a, b) {
  const keyPart = (k) => `(case when jsonb_typeof(e.q->'${k}') = 'string' and starts_with(e.q->>'${k}', ${sqlLiteral(a)}) then jsonb_build_object('${k}', ${sqlLiteral(b)} || substr(e.q->>'${k}', ${a.length + 1})) else '{}'::jsonb end)`;
  return `(case when jsonb_typeof(${expr}) = 'array' then (select coalesce(jsonb_agg(case when jsonb_typeof(e.q) = 'object' then e.q || ${QUESTION_IMAGE_KEYS.map(keyPart).join(" || ")} else e.q end order by e.ord), '[]'::jsonb) from jsonb_array_elements(${expr}) with ordinality as e(q, ord)) else ${expr} end)`;
}

/** The canonical row (manifest columns) of alias g with the image fields swapped a → b. */
function swappedCanonicalSql(cols, a, b) {
  return `jsonb_build_object(${cols.map((c) => `'${c}', ${IMAGE_COLUMNS.includes(c) ? swapText(`g.${c}`, a, b) : c === "questions" ? swapQuestionsSql("g.questions", a, b) : `g.${c}`}`).join(", ")})`;
}

/** Image-field values that start with `prefix`, per slot. */
function slotCountsSql(cols, prefix) {
  const p = sqlLiteral(prefix);
  const colCounts = IMAGE_COLUMNS.filter((c) => cols.includes(c)).map((c) => `'${c}', (select count(*) from ${DEST_SCHEMA}.games g where starts_with(g.${c}, ${p}))`);
  const qCounts = QUESTION_IMAGE_KEYS.map((k) => `'questions.${k}', (select count(*) from ${DEST_SCHEMA}.games g, jsonb_array_elements(case when jsonb_typeof(g.questions) = 'array' then g.questions else '[]'::jsonb end) q where jsonb_typeof(q->'${k}') = 'string' and starts_with(q->>'${k}', ${p}))`);
  return `jsonb_build_object(${[...colCounts, ...qCounts].join(", ")})`;
}

// ---------------------------------------------------------------- DESTINATION: rebase (mandatory before cutover)

/** The rebase as one psql script (image fields only, undo proven before commit). Exported for the release package. */
export function rebaseScript({ manifest, from, to, commit }) {
  const apply = commit;
  if (!from || !to) refuse("rebaseScript needs both storage origins");
  const A = publicPrefix(from), B = publicPrefix(to);
  const cols = manifest.columns.exported;
  if (!cols.includes("questions")) refuse("questions column missing from the export");
  const expected = JSON.stringify(manifest.fingerprint.rows.map((r) => ({ id: r.id, row_md5: r.row_md5 })));
  const setList = [...IMAGE_COLUMNS.filter((c) => cols.includes(c)).map((c) => `${c} = ${swapText(c, A, B).replace(/\bg\./g, "")}`), `questions = ${swapQuestionsSql("questions", A, B)}`].join(", ");
  return `
\\set ON_ERROR_STOP 1
begin;
set local timezone = 'UTC';
create temp table expected on commit drop as select * from jsonb_to_recordset(${sqlLiteral(expected)}::jsonb) as x(id text, row_md5 text);
create temp table pre on commit drop as select g.id, md5(${canonicalRowSql(cols)}::text) as md5 from ${DEST_SCHEMA}.games g;
create temp table counts on commit drop as select ${slotCountsSql(cols, A)} as source_refs, ${slotCountsSql(cols, B)} as dest_refs_before;
do $$ begin
  if exists (select 1 from counts, jsonb_each_text(dest_refs_before) e where e.value::int > 0) then
    raise exception 'REFUSING: image fields already hold destination addresses; a rebase would not be provably reversible';
  end if;
end $$;
alter table ${DEST_SCHEMA}.games disable trigger user;
update ${DEST_SCHEMA}.games set ${setList};
alter table ${DEST_SCHEMA}.games enable trigger user;
-- Proof before commit: undoing the rewrite must give back EVERY exported row exactly.
do $$
declare bad text;
begin
  select string_agg(coalesce(e.id, u.id), ', ') into bad
    from (select g.id, md5(${swappedCanonicalSql(cols, B, A)}::text) as md5 from ${DEST_SCHEMA}.games g) u
    full join expected e on e.id = u.id where u.md5 is distinct from e.row_md5;
  if bad is not null then raise exception 'STOP: undoing the rebase would not reproduce the export for: % (rolled back)', bad; end if;
end $$;
select jsonb_build_object(
  'mode', ${sqlLiteral(apply ? "apply" : "dry-run")},
  'rewritten', (select source_refs from counts),
  'image_fields_with_source_origin_left', ${slotCountsSql(cols, A)},
  'rows_changed', (select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'before_md5', p.md5, 'after_md5', md5(${canonicalRowSql(cols)}::text)) order by p.id), '[]'::jsonb) from pre p join ${DEST_SCHEMA}.games g on g.id = p.id where p.md5 <> md5(${canonicalRowSql(cols)}::text)),
  'source_origin_outside_image_fields', (select coalesce(jsonb_agg(g.id order by g.id), '[]'::jsonb) from ${DEST_SCHEMA}.games g where position(${sqlLiteral(A)} in g::text) > 0),
  'content_fingerprint_before', (select coalesce(md5(string_agg(md5, '|' order by id)), 'empty') from pre),
  'content_fingerprint_now', (select coalesce(md5(string_agg(md5(${canonicalRowSql(cols)}::text), '|' order by g.id)), 'empty') from ${DEST_SCHEMA}.games g)
)::text;
${apply ? "commit;" : "rollback;"}
`;
}

export function rebase({ dest, dir, apply }) {
  const run = loadRun(dir);
  checkDestination(dest, run.manifest);
  const from = run.manifest.source.storage_origin;
  const to = dest.storageOrigin;
  if (!from) refuse("the export recorded no source storage origin");
  const before = isolationSnapshot(dest);
  const out = dest.write(rebaseScript({ manifest: run.manifest, from, to, commit: apply }));
  const result = lastJson(out);
  const moved = diffSnapshots(before, isolationSnapshot(dest));
  if (moved.length) throw new Error(`STOP: the rebase changed other games' data: ${moved.join(", ")}`);
  result.reversible = true;
  const rows = result.rows_changed;
  result.rows_changed = rows.length;
  if (apply && rows.length) {
    result.receipt = path.basename(writeReceipt(run.dir, "rebase", { target: dest.label, from, to, rows_changed: rows, content_fingerprint_before: result.content_fingerprint_before, content_fingerprint_after: result.content_fingerprint_now, undo: "undo --receipt <this file> --apply (rewrites the destination prefix back, proven against the before fingerprint)" }));
  }
  return result;
}

// ---------------------------------------------------------------- DESTINATION: Storage upload / verify

const keyHeaders = (dest) => {
  if (!dest.serviceKey) refuse(`destination ${dest.label} has no service_key_file (needed only for Storage writes)`);
  return { apikey: dest.serviceKey, Authorization: `Bearer ${dest.serviceKey}` };
};

async function destDownload(dest, name) {
  const res = await fetch(publicPrefix(dest.storageOrigin) + encName(name), { redirect: "error", signal: AbortSignal.timeout(60000) });
  if (res.status === 404 || res.status === 400) return null;
  if (!res.ok) refuse(`destination GET ${name}: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

export async function uploadAssets({ dest, dir, apply }) {
  const run = loadRun(dir);
  checkDestination(dest, run.manifest);
  const assets = readJson(path.join(run.dir, "assets.json"));
  const result = { mode: apply ? "apply" : "dry-run", to_upload: 0, uploaded: 0, already_identical: 0 };
  const uploaded = [];
  for (const o of assets.objects) {
    if (assetNameProblem(o.name)) refuse(o.name);
    const bytes = readFileSync(path.join(run.dir, "assets", ASSET_BUCKET, o.name));
    if (sha256(bytes) !== o.sha256) refuse(`${o.name} changed on disk since the asset manifest was built`);
    const existing = await destDownload(dest, o.name);
    if (existing) {
      if (sha256(existing) !== o.sha256) refuse(`destination already has a DIFFERENT ${o.name} (never overwritten)`);
      result.already_identical++;
      continue;
    }
    result.to_upload++;
    if (!apply) continue;
    const res = await fetch(`${dest.storageOrigin}/storage/v1/object/${ASSET_BUCKET}/${encName(o.name)}`, {
      method: "POST", headers: { ...keyHeaders(dest), "Content-Type": o.content_type, "x-upsert": "false", "Cache-Control": "max-age=31536000" }, body: bytes,
    });
    if (!res.ok) refuse(`upload ${o.name}: HTTP ${res.status}`);
    uploaded.push({ name: o.name, sha256: o.sha256 });
    result.uploaded++;
  }
  if (uploaded.length) result.receipt = path.basename(writeReceipt(run.dir, "assets-upload", { target: dest.label, uploaded, undo: "undo --receipt <this file> --apply (deletes exactly these files while their bytes are unchanged and no content refers to them)" }));
  return result;
}

async function listBucket(dest, prefix = "") {
  const res = await fetch(`${dest.storageOrigin}/storage/v1/object/list/${ASSET_BUCKET}`, {
    method: "POST", headers: { ...keyHeaders(dest), "Content-Type": "application/json" },
    body: JSON.stringify({ prefix, limit: 1000, offset: 0, sortBy: { column: "name", order: "asc" } }),
  });
  if (res.status === 400 || res.status === 404) return [];
  if (!res.ok) refuse(`list ${prefix}: HTTP ${res.status}`);
  const names = [];
  for (const e of await res.json()) {
    const full = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.id === null) names.push(...(await listBucket(dest, full)));
    else names.push(full);
  }
  return names;
}

export async function verifyAssets({ dest, dir }) {
  const run = loadRun(dir);
  const assets = readJson(path.join(run.dir, "assets.json"));
  const failures = [];
  const present = new Set(await listBucket(dest));
  for (const o of assets.objects) {
    if (!present.has(o.name)) { failures.push(`missing file: ${o.name}`); continue; }
    const bytes = await destDownload(dest, o.name);
    if (!bytes) failures.push(`unreadable through the public URL: ${o.name}`);
    else if (bytes.length !== o.size || sha256(bytes) !== o.sha256) failures.push(`bytes differ: ${o.name}`);
    present.delete(o.name);
  }
  for (const extra of present) failures.push(`extra file at destination: ${extra}`);
  const listed = new Set(assets.objects.map((o) => o.name));
  for (const ref of run.manifest.referenced_assets) if (!listed.has(ref)) failures.push(`content refers to ${ref}, which is not in the bucket listing`);
  return { ok: failures.length === 0, failures, objects: assets.objects.length, unreferenced: assets.objects.filter((o) => !run.manifest.referenced_assets.includes(o.name)).map((o) => o.name) };
}

// ---------------------------------------------------------------- DESTINATION: verify content (modulo the recorded rebase)

function rebaseReceipt(dir) {
  const rdir = path.join(dir, "receipts");
  if (!existsSync(rdir)) return null;
  const all = readdirSync(rdir).filter((f) => f.endsWith(".json")).sort().map((f) => readJson(path.join(rdir, f)));
  let state = null;
  for (const r of all) {
    if (r.op === "rebase") state = r;
    if (r.op === "undo-rebase") state = null;
  }
  return state;
}

export function verifyContent({ dest, dir }) {
  const run = loadRun(dir);
  const { manifest } = run;
  const cols = manifest.columns.exported;
  const rb = rebaseReceipt(run.dir);
  const failures = [];
  const src = manifest.fingerprint;
  // Undo the recorded rebase in the query, then the destination must equal the export row for row.
  const canon = rb ? swappedCanonicalSql(cols, publicPrefix(rb.to), publicPrefix(rb.from)) : canonicalRowSql(cols);
  const fp = JSON.parse(dest.query(`select jsonb_build_object('games', count(*), 'published', count(*) filter (where status = 'published'), 'drafts', count(*) filter (where status = 'draft'),
      'retired', count(*) filter (where status = 'retired'), 'id_fingerprint', coalesce(md5(string_agg(id, '|' order by id)), 'empty'),
      'content_fingerprint', coalesce(md5(string_agg(m, '|' order by id)), 'empty'),
      'rows', coalesce(jsonb_agg(jsonb_build_object('id', id, 'date', date, 'status', status, 'slug', slug, 'row_md5', m) order by id), '[]'::jsonb))::text
    from (select g.id, g.date, g.status, ${cols.includes("slug") ? "g.slug" : "null::text"} as slug, md5(${canon}::text) as m from ${DEST_SCHEMA}.games g) x`));
  for (const k of ["games", "published", "drafts", "retired", "content_fingerprint", "id_fingerprint"]) if (fp[k] !== src[k]) failures.push(`${k}: source ${src[k]} destination ${fp[k]}`);
  const byId = new Map(fp.rows.map((r) => [r.id, r]));
  for (const r of src.rows) {
    const d = byId.get(r.id);
    if (!d) { failures.push(`missing at destination: ${r.id}`); continue; }
    for (const k of ["date", "status", "slug", "row_md5"]) if (d[k] !== r[k]) failures.push(`${r.id}.${k} differs`);
    byId.delete(r.id);
  }
  for (const id of byId.keys()) failures.push(`extra at destination: ${id}`);
  if (manifest.columns.legacy_order && !rb) {
    const legacy = JSON.parse(dest.query(fingerprintSql(DEST_SCHEMA, cols, manifest.columns.legacy_order)));
    const lm = new Map(legacy.rows.map((r) => [r.id, r.legacy_md5]));
    for (const r of src.rows) if (lm.get(r.id) !== r.legacy_md5) failures.push(`${r.id}.legacy_md5 differs`);
  }
  for (const c of manifest.columns.absent_at_source) {
    assertIdent(c, "column");
    const n = Number(dest.query(`select count(*) from ${DEST_SCHEMA}.games where ${c} is not null and ${c}::text not in ('false', '{}')`));
    if (n) failures.push(`${c}: ${n} row(s) hold a value although the source had no such column`);
  }
  return { ok: failures.length === 0, failures, rebased: Boolean(rb), destination: { games: fp.games, content_fingerprint_modulo_rebase: fp.content_fingerprint, id_fingerprint: fp.id_fingerprint, legacy_checked: Boolean(manifest.columns.legacy_order && !rb) } };
}

// ---------------------------------------------------------------- DESTINATION: cutover gate

/** Every (id, field path) image value in rows, for comparing external references. */
function imageValues(rows) {
  const out = new Map();
  for (const r of rows) {
    for (const c of IMAGE_COLUMNS) if (typeof r[c] === "string" && r[c]) out.set(`${r.id}.${c}`, r[c]);
    (Array.isArray(r.questions) ? r.questions : []).forEach((q, i) => {
      for (const k of QUESTION_IMAGE_KEYS) if (q && typeof q[k] === "string" && q[k]) out.set(`${r.id}.questions[${i}].${k}`, q[k]);
    });
  }
  return out;
}

export async function cutoverCheck({ dest, dir, browserReport = null }) {
  const run = loadRun(dir);
  checkDestination(dest, run.manifest);
  const A = publicPrefix(run.manifest.source.storage_origin), B = publicPrefix(dest.storageOrigin);
  const gates = {};
  const gate = (name, ok, detail) => { gates[name] = { ok: Boolean(ok), ...(detail === undefined ? {} : { detail }) }; };

  const content = verifyContent({ dest, dir });
  gate("content_matches_export", content.ok, content.failures.slice(0, 10));
  const rb = rebaseReceipt(run.dir);
  gate("rebase_recorded", Boolean(rb) && rb.to === dest.storageOrigin && rb.from === run.manifest.source.storage_origin);

  const destRows = JSON.parse(dest.query(`select coalesce(jsonb_agg(to_jsonb(g) order by g.id), '[]'::jsonb)::text from ${DEST_SCHEMA}.games g`));
  const oldRefs = destRows.filter((r) => JSON.stringify(r).includes(A)).map((r) => r.id);
  gate("no_source_storage_origin_anywhere", oldRefs.length === 0, oldRefs);

  const assets = readJson(path.join(run.dir, "assets.json"));
  const byName = new Map(assets.objects.map((o) => [o.name, o]));
  const destImages = imageValues(destRows);
  const badRefs = [];
  let checkedBytes = 0;
  for (const [where, url] of destImages) {
    if (!url.startsWith(B)) continue;
    const name = decodeURIComponent(url.slice(B.length).split(/[?#]/)[0]);
    const o = byName.get(name);
    if (!o) { badRefs.push(`${where}: ${name} is not in the transferred files`); continue; }
    const bytes = await destDownload(dest, name);
    if (!bytes || sha256(bytes) !== o.sha256) badRefs.push(`${where}: destination bytes differ from the source's (sha256)`);
    else checkedBytes++;
  }
  gate("every_rebased_image_resolves_to_identical_bytes", badRefs.length === 0, badRefs.length ? badRefs : `${checkedBytes} references checked`);

  const srcRows = readFileSync(run.file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const srcImages = imageValues(srcRows);
  const external = [];
  for (const [where, url] of srcImages) if (!url.startsWith(A) && destImages.get(where) !== url) external.push(where);
  for (const [where, url] of destImages) if (!url.startsWith(B) && srcImages.get(where) !== url) external.push(where);
  gate("external_references_unchanged", external.length === 0, external);

  const files = await verifyAssets({ dest, dir });
  gate("all_files_present_byte_identical", files.ok, files.failures.slice(0, 10));

  let browser = null;
  if (browserReport) {
    try { browser = readJson(browserReport); } catch { browser = null; }
  }
  const bOk = Boolean(browser) && browser.blocked_origin === run.manifest.source.storage_origin && browser.destination_origin === dest.storageOrigin
    && browser.fresh_context === true && browser.old_origin_requests === 0 && browser.slots_missing?.length === 0 && browser.failed_images?.length === 0 && browser.drafts_untouched === true
    && browser.journey_failures?.length === 0 && browser.anonymous_signin_requests === 0;
  gate("fresh_browser_with_source_storage_blocked", bOk, browser ? { old_origin_requests: browser.old_origin_requests, slots_missing: browser.slots_missing, failed_images: browser.failed_images, drafts_untouched: browser.drafts_untouched, journey_failures: browser.journey_failures, anonymous_signin_requests: browser.anonymous_signin_requests } : "no browser report given");

  const go = Object.values(gates).every((g) => g.ok);
  return { decision: go ? "GO" : "NO-GO", target: dest.label, gates };
}

// ---------------------------------------------------------------- DESTINATION: undo one receipt

export async function undo({ dest, dir, receiptFile, apply }) {
  const run = loadRun(dir);
  checkDestination(dest, run.manifest);
  const r = readJson(receiptFile);
  if (r.target !== dest.label) refuse(`receipt is for ${r.target}, not ${dest.label}`);
  const cols = run.manifest.columns.exported;
  const now = contentFp(dest, cols);
  if (r.op === "import" || r.op === "rebase") {
    if (now !== r.content_fingerprint_after) refuse(`destination content is not in the state this receipt left it in (undo later receipts first, or content was edited)`);
  }
  let out;
  if (r.op === "import") {
    const ids = r.inserted_rows.map((x) => x.id);
    const played = Number(dest.query(`select (select count(*) from ${DEST_SCHEMA}.game_records where puzzle_id = any(${sqlTextArray(ids)})) + (select count(*) from ${DEST_SCHEMA}.puzzle_favorites where puzzle_id = any(${sqlTextArray(ids)}))`));
    if (played) refuse(`${played} play/favorite row(s) at the destination refer to these puzzles (players or checks have used them); undoing the import would delete played content. Use rollback (with the owner's approval to discard destination players) instead.`);
    const expect = JSON.stringify(r.inserted_rows);
    out = lastJson(dest.write(`
\\set ON_ERROR_STOP 1
begin;
create temp table expect on commit drop as select * from jsonb_to_recordset(${sqlLiteral(expect)}::jsonb) as x(id text, row_md5 text);
do $$ declare bad text; begin
  select string_agg(e.id, ', ') into bad from expect e left join ${DEST_SCHEMA}.games g on g.id = e.id where g.id is null or md5(${canonicalRowSql(cols)}::text) <> e.row_md5;
  if bad is not null then raise exception 'REFUSING: rows changed since the import: %', bad; end if;
end $$;
alter table ${DEST_SCHEMA}.games disable trigger user;
delete from ${DEST_SCHEMA}.games where id = any(${sqlTextArray(ids)});
alter table ${DEST_SCHEMA}.games enable trigger user;
do $$ begin
  if (select coalesce(md5(string_agg(md5(${canonicalRowSql(cols)}::text), '|' order by g.id)), 'empty') from ${DEST_SCHEMA}.games g) <> ${sqlLiteral(r.content_fingerprint_before)} then
    raise exception 'STOP: the result is not the state before the import (rolled back)';
  end if;
end $$;
select jsonb_build_object('deleted', ${ids.length})::text;
${apply ? "commit;" : "rollback;"}`));
  } else if (r.op === "rebase") {
    const setList = [...IMAGE_COLUMNS.filter((c) => cols.includes(c)).map((c) => `${c} = ${swapText(c, publicPrefix(r.to), publicPrefix(r.from))}`), `questions = ${swapQuestionsSql("questions", publicPrefix(r.to), publicPrefix(r.from))}`].join(", ");
    out = lastJson(dest.write(`
\\set ON_ERROR_STOP 1
begin;
alter table ${DEST_SCHEMA}.games disable trigger user;
update ${DEST_SCHEMA}.games set ${setList};
alter table ${DEST_SCHEMA}.games enable trigger user;
do $$ begin
  if (select coalesce(md5(string_agg(md5(${canonicalRowSql(cols)}::text), '|' order by g.id)), 'empty') from ${DEST_SCHEMA}.games g) <> ${sqlLiteral(r.content_fingerprint_before)} then
    raise exception 'STOP: undoing the rebase did not restore the state before it (rolled back)';
  end if;
end $$;
select jsonb_build_object('rows_restored', ${r.rows_changed.length})::text;
${apply ? "commit;" : "rollback;"}`));
  } else if (r.op === "assets-upload") {
    const refs = Number(dest.query(`select count(*) from ${DEST_SCHEMA}.games g where position(${sqlLiteral(publicPrefix(dest.storageOrigin))} in g::text) > 0`));
    if (refs) refuse(`${refs} row(s) still refer to destination files (undo the rebase first)`);
    for (const f of r.uploaded) {
      const bytes = await destDownload(dest, f.name);
      if (bytes && sha256(bytes) !== f.sha256) refuse(`${f.name} changed since the upload; not deleted`);
    }
    if (apply && r.uploaded.length) {
      const res = await fetch(`${dest.storageOrigin}/storage/v1/object/${ASSET_BUCKET}`, { method: "DELETE", headers: { ...keyHeaders(dest), "Content-Type": "application/json" }, body: JSON.stringify({ prefixes: r.uploaded.map((f) => f.name) }) });
      if (!res.ok) refuse(`delete files: HTTP ${res.status}`);
    }
    out = { deleted_files: r.uploaded.length };
  } else {
    refuse(`receipts of type ${r.op} are undone with rollback`);
  }
  out.mode = apply ? "apply" : "dry-run";
  if (apply) out.receipt = path.basename(writeReceipt(run.dir, `undo-${r.op}`, { target: dest.label, undoes: path.basename(receiptFile) }));
  return out;
}

// ---------------------------------------------------------------- DESTINATION: rollback (everything WTF added)

export async function rollback({ dest, apply, discardPlayers = false }) {
  checkDestination(dest);
  const exists = schemaObjectCount(dest) > 0;
  if (exists && !discardPlayers) {
    const personal = Number(dest.query(`select (select count(*) from ${DEST_SCHEMA}.players) + (select count(*) from ${DEST_SCHEMA}.game_records) + (select count(*) from ${DEST_SCHEMA}.accounts)`));
    if (personal) refuse(`the destination already holds ${personal} WTF player/play/account rows (activity after a switch?). Rolling back would discard them; pass --discard-destination-players only with the owner's approval.`);
  }
  const files = dest.serviceKey ? await listBucket(dest) : [];
  if (!apply) return { mode: "dry-run", wtf_objects: schemaObjectCount(dest), files: files.length };
  const before = isolationSnapshot(dest);
  for (let i = 0; i < files.length; i += 100) {
    const res = await fetch(`${dest.storageOrigin}/storage/v1/object/${ASSET_BUCKET}`, { method: "DELETE", headers: { ...keyHeaders(dest), "Content-Type": "application/json" }, body: JSON.stringify({ prefixes: files.slice(i, i + 100) }) });
    if (!res.ok) refuse(`delete files: HTTP ${res.status}`);
  }
  if (dest.serviceKey) {
    const res = await fetch(`${dest.storageOrigin}/storage/v1/bucket/${ASSET_BUCKET}`, { method: "DELETE", headers: keyHeaders(dest) });
    if (!res.ok && res.status !== 404 && res.status !== 400) refuse(`delete bucket: HTTP ${res.status}`);
  }
  dest.write(`
\\set ON_ERROR_STOP 1
begin;
drop policy if exists wtf_images_read on storage.objects;
drop policy if exists wtf_images_admin_insert on storage.objects;
drop policy if exists wtf_images_admin_update on storage.objects;
drop policy if exists wtf_images_admin_delete on storage.objects;
drop schema if exists ${DEST_SCHEMA} cascade;
-- An EMPTY placeholder stays: while the Data API's exposed schemas name ${DEST_SCHEMA},
-- dropping the schema itself would break the schema cache for every game in the
-- project. Remove ${DEST_SCHEMA} from the exposed schemas first, then drop it.
create schema ${DEST_SCHEMA};
revoke all on schema ${DEST_SCHEMA} from public;
comment on schema ${DEST_SCHEMA} is 'EMPTY placeholder left by the WTF staging-move rollback.';
commit;
notify pgrst, 'reload schema';`);
  const moved = diffSnapshots(before, isolationSnapshot(dest));
  if (moved.length) throw new Error(`STOP: rollback changed other games' data: ${moved.join(", ")}`);
  return { mode: "apply", wtf_objects_left: schemaObjectCount(dest), files_removed: files.length, wtf_files_left: Number(dest.query(`select count(*) from storage.objects where bucket_id = '${ASSET_BUCKET}'`)), empty_placeholder_schema_left: true, other_games_unchanged: true };
}

// ---------------------------------------------------------------- DESTINATION: read-only shared-auth audit

/**
 * Other games' table grants and policies that a WTF guest would ALSO satisfy:
 * a WTF guest is an anonymous auth user, and in a shared project that means
 * role `authenticated` with a real auth.uid(). Lists (read-only) every
 * non-WTF policy for authenticated/public that does not mention is_anonymous,
 * and every non-WTF table where authenticated has INSERT/UPDATE/DELETE.
 */
export function auditSharedAuth({ dest }) {
  checkDestination(dest);
  const policies = JSON.parse(dest.query(`select coalesce(jsonb_agg(jsonb_build_object('table', schemaname || '.' || tablename, 'policy', policyname, 'cmd', cmd, 'roles', roles::text[],
      'reach', case when coalesce(qual, '') || coalesce(with_check, '') ~ 'auth\\.uid\\(\\)' then 'own rows only (auth.uid())' else 'ANY signed-in user, anonymous WTF guests included' end) order by schemaname, tablename, policyname), '[]'::jsonb)::text
    from pg_policies where schemaname <> all(${sqlTextArray(SYSTEM_SCHEMAS)}) and (roles && array['authenticated','public']::name[])
      and coalesce(qual, '') || coalesce(with_check, '') not like '%is_anonymous%'`));
  const writes = JSON.parse(dest.query(`select coalesce(jsonb_agg(jsonb_build_object('table', table_schema || '.' || table_name, 'privilege', privilege_type) order by table_schema, table_name, privilege_type), '[]'::jsonb)::text
    from information_schema.role_table_grants where grantee = 'authenticated' and privilege_type in ('INSERT','UPDATE','DELETE')
      and table_schema <> all(${sqlTextArray(SYSTEM_SCHEMAS)})`));
  return { policies_satisfiable_by_anonymous_guests: policies, authenticated_write_grants: writes, note: "Review each with the owning game before anonymous sign-ins are enabled for the shared project." };
}

// ---------------------------------------------------------------- CLI

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const arg = (f) => { const i = rest.indexOf(f); return i >= 0 ? rest[i + 1] : undefined; };
  const need = (f) => { const v = arg(f); if (!v) refuse(`${cmd} needs ${f}`); return v; };
  const confirm = arg("--confirm-target") ?? null;
  const apply = rest.includes("--apply");
  const source = () => loadTargetFile(arg("--source"), "source", { confirm });
  const dest = () => loadTargetFile(arg("--dest"), "destination", { confirm });
  let out;
  switch (cmd) {
    case "export": out = exportContent({ source: source(), out: need("--out") }); break;
    case "download-assets": out = await downloadAssets({ source: source(), dir: need("--in") }); break;
    case "install": out = install({ dest: dest(), dir: need("--in"), apply }); break;
    case "import": out = runImport({ dest: dest(), dir: need("--in"), apply }); break;
    case "assets-upload": out = await uploadAssets({ dest: dest(), dir: need("--in"), apply }); break;
    case "rebase": out = rebase({ dest: dest(), dir: need("--in"), apply }); break;
    case "verify": {
      const d = dest();
      out = { content: verifyContent({ dest: d, dir: need("--in") }), assets: await verifyAssets({ dest: d, dir: need("--in") }) };
      if (!out.content.ok || !out.assets.ok) process.exitCode = 2;
      break;
    }
    case "cutover-check":
      out = await cutoverCheck({ dest: dest(), dir: need("--in"), browserReport: arg("--browser-report") ?? null });
      if (out.decision !== "GO") process.exitCode = 2;
      break;
    case "undo": out = await undo({ dest: dest(), dir: need("--in"), receiptFile: need("--receipt"), apply }); break;
    case "rollback": out = await rollback({ dest: dest(), apply, discardPlayers: rest.includes("--discard-destination-players") }); break;
    case "audit-shared-auth": out = auditSharedAuth({ dest: dest() }); break;
    default: refuse("usage: move.mjs export|download-assets|install|import|assets-upload|rebase|verify|cutover-check|undo|rollback|audit-shared-auth (see the header)");
  }
  console.log(JSON.stringify(out, null, 1));
}
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main().then(() => process.exit(process.exitCode ?? 0), (e) => { console.error(`\n${e.message}\n`); process.exit(1); });
