#!/usr/bin/env node
/**
 * The WTF staging move: allow-listed export, install, dry run, import, verify,
 * assets, URL rebase and rollback. LOCAL STACKS ONLY (every URL must be loopback).
 * Runbook and rollback plan: supabase/staging-move/README.md.
 *
 *   export   --source-db URL --out DIR [--schema public]
 *            games.jsonl (allow-listed columns, one row per line, id order) + manifest.json
 *            (column plan, per-row and whole-table fingerprints, referenced image names, image origins).
 *            Reads ONLY `games`; refuses a source column the allow-list does not know.
 *   assets   --src-dir DIR --listing FILE --out DIR
 *            assets.json: every listed wtf-images object checked against its file (exists, size,
 *            allowed name and type) with its sha256. Refuses unlisted files and missing ones.
 *   install  --dest-db URL
 *            applies supabase/staging-move/wtf_namespace.generated.sql in ONE transaction; the
 *            other games' data, auth users and policies are fingerprinted before and after and
 *            must be identical. Refuses when a `wtf` schema already exists.
 *   plan     --in DIR --dest-db URL                     the import, inside BEGIN … ROLLBACK (dry run)
 *   import   --in DIR --dest-db URL --apply             the import, committed; repeatable: identical rows
 *            are skipped, a differing row stops everything (nothing is ever overwritten)
 *   verify   --in DIR --dest-db URL [--dest-api URL]    content (and, with --dest-api, files) against the manifest
 *   assets-upload --in DIR --src-dir DIR --dest-api URL  (service key in WTF_MOVE_DEST_SERVICE_KEY)
 *   rebase   --in DIR --dest-db URL --from ORIGIN --to ORIGIN [--apply]
 *            OPTIONAL, needs the owner's approval: rewrite ONLY the storage origin of wtf-images
 *            addresses inside content. Proven reversible: undoing the rewrite in a query must give
 *            back the manifest's fingerprints exactly.
 *   rollback --dest-db URL [--dest-api URL] [--discard-destination-players]
 *            removes what install/import/assets-upload added at the DESTINATION (schema wtf, the
 *            wtf-images files, bucket and policies); other games are fingerprinted before and after.
 *            The source is never touched by any command.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ASSET_BUCKET, ASSET_MAX_BYTES, GAMES_COLUMNS, assertIdent, assertLoopback, assetNameProblem, canonicalRowSql,
  fingerprintSql, planColumns, psql, psqlJson, psqlScript, referencedAssetNames, referencedStorageOrigins, sha256, sqlLiteral, sqlTextArray, tableColumns,
} from "./lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const NAMESPACE_SQL = path.join(ROOT, "supabase/staging-move/wtf_namespace.generated.sql");
const DEST_SCHEMA = "wtf";
const MANIFEST_FORMAT = "wtf-staging-move/1";

const readJson = (f) => JSON.parse(readFileSync(f, "utf8"));
const safePath = (f) => {
  const abs = path.resolve(f);
  if (/['\\\n\r]/.test(abs)) throw new Error(`REFUSING: path ${abs} has a quote, backslash or newline`);
  return abs;
};

// ---------------------------------------------------------------- export

/** The only SQL the exporter runs against a source: the column list, then `games`. Exported for tests. */
export function exportSql(schema, columns) {
  assertIdent(schema, "schema");
  return `select ${canonicalRowSql(columns)}::text from ${schema}.games g order by g.id`;
}

export function exportContent({ sourceDb, out, schema = "public" }) {
  assertLoopback(sourceDb, "source database");
  const sourceColumns = tableColumns(sourceDb, schema);
  if (!sourceColumns.length) throw new Error(`REFUSING: ${schema}.games not found at the source`);
  const plan = planColumns(sourceColumns);
  const lines = psql(sourceDb, exportSql(schema, plan.exported));
  const docs = lines ? lines.split("\n") : [];
  const rows = docs.map((l) => JSON.parse(l));
  const fingerprint = JSON.parse(psql(sourceDb, fingerprintSql(schema, plan.exported, plan.legacyOrder)));
  if (fingerprint.games !== rows.length) throw new Error("export: row count moved while exporting; take it again");
  mkdirSync(out, { recursive: true });
  writeFileSync(path.join(out, "games.jsonl"), docs.length ? docs.join("\n") + "\n" : "");
  const manifest = {
    format: MANIFEST_FORMAT,
    taken_at: new Date().toISOString(),
    source: { schema, columns: sourceColumns },
    columns: { exported: plan.exported, absent_at_source: plan.absent, ignored: plan.ignored, legacy_order: plan.legacyOrder },
    games_jsonl_sha256: sha256(readFileSync(path.join(out, "games.jsonl"))),
    fingerprint,
    referenced_assets: referencedAssetNames(rows),
    storage_origins: referencedStorageOrigins(rows),
  };
  writeFileSync(path.join(out, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return { rows: rows.length, questions: fingerprint.questions_total, content_fingerprint: fingerprint.content_fingerprint, id_fingerprint: fingerprint.id_fingerprint, columns: plan.exported.length, absent_at_source: plan.absent, referenced_assets: manifest.referenced_assets.length };
}

// ---------------------------------------------------------------- assets manifest

const MIME = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", svg: "image/svg+xml", avif: "image/avif" };
export const mimeOf = (name) => MIME[name.slice(name.lastIndexOf(".") + 1).toLowerCase()];

function walk(dir, prefix = "") {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walk(path.join(dir, entry.name), rel));
    else if (entry.isFile()) out.push(rel);
    else throw new Error(`REFUSING: ${rel} is neither a file nor a directory (links are not followed)`);
  }
  return out;
}

export function buildAssetManifest({ srcDir, listing, out }) {
  const bucketDir = path.join(srcDir, ASSET_BUCKET);
  const listed = readFileSync(listing, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const problems = [];
  const files = existsSync(bucketDir) ? new Set(walk(bucketDir)) : new Set();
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
  if (problems.length) throw new Error(`REFUSING: asset check failed:\n  ${problems.join("\n  ")}`);
  objects.sort((a, b) => (a.name < b.name ? -1 : 1));
  const manifest = { format: MANIFEST_FORMAT, bucket: ASSET_BUCKET, objects, total_bytes: objects.reduce((s, o) => s + o.size, 0), assets_fingerprint: sha256(objects.map((o) => `${o.name}:${o.sha256}`).join("\n")) };
  mkdirSync(out, { recursive: true });
  writeFileSync(path.join(out, "assets.json"), JSON.stringify(manifest, null, 2) + "\n");
  return { objects: objects.length, total_bytes: manifest.total_bytes, assets_fingerprint: manifest.assets_fingerprint };
}

// ---------------------------------------------------------------- isolation snapshot

const SYSTEM_SCHEMAS = ["pg_catalog", "information_schema", "pg_toast", DEST_SCHEMA, "auth", "storage", "extensions", "graphql", "graphql_public", "realtime", "_realtime", "supabase_functions", "supabase_migrations", "vault", "pgsodium", "pgsodium_masks", "net", "cron", "pgbouncer", "_analytics", "pgtle", "_supavisor"];

/**
 * A fingerprint of everything at the destination that is NOT WTF's: every row
 * of every other game's table, the auth users and identities, the other
 * buckets and their objects, the storage policies and the other schemas'
 * functions. Install, import, rebase and rollback must leave it identical.
 */
export function isolationSnapshot(dbUrl) {
  const tables = psql(dbUrl, `select format('%I.%I', schemaname, tablename) from pg_tables where schemaname <> all(${sqlTextArray(SYSTEM_SCHEMAS)}) and schemaname not like 'pg\\_%' order by 1`).split("\n").filter(Boolean);
  const parts = tables.map((t) => `select ${sqlLiteral(t)} as k, (select count(*)::text || ':' || coalesce(md5(string_agg(md5(x::text), '|' order by md5(x::text))), 'empty') from ${t} x) as v`);
  parts.push(
    `select 'auth.users', (select count(*)::text || ':' || coalesce(md5(string_agg(id::text || coalesce(email, '') || is_anonymous::text, '|' order by id)), 'empty') from auth.users)`,
    `select 'auth.identities', (select count(*)::text || ':' || coalesce(md5(string_agg(user_id::text || provider || provider_id, '|' order by user_id, provider)), 'empty') from auth.identities)`,
    `select 'storage.buckets(other)', (select count(*)::text || ':' || coalesce(md5(string_agg(id || public::text, '|' order by id)), 'empty') from storage.buckets where id <> '${ASSET_BUCKET}')`,
    `select 'storage.objects(other)', (select count(*)::text || ':' || coalesce(md5(string_agg(bucket_id || '/' || name, '|' order by bucket_id, name)), 'empty') from storage.objects where bucket_id <> '${ASSET_BUCKET}')`,
    `select 'storage.policies(other)', (select count(*)::text || ':' || coalesce(md5(string_agg(policyname || cmd || coalesce(qual, '') || coalesce(with_check, ''), '|' order by policyname)), 'empty') from pg_policies where schemaname = 'storage' and policyname not like 'wtf\\_%')`,
    `select 'functions(other)', (select count(*)::text || ':' || coalesce(md5(string_agg(pg_get_functiondef(p.oid), '|' order by p.oid::regprocedure::text)), 'empty') from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname <> all(${sqlTextArray(SYSTEM_SCHEMAS)}) and n.nspname not like 'pg\\_%' and p.prokind = 'f')`,
  );
  const out = psql(dbUrl, `select jsonb_object_agg(k, v)::text from (${parts.join("\n union all ")}) s`);
  return JSON.parse(out);
}

export function diffSnapshots(a, b) {
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  return keys.filter((k) => a[k] !== b[k]);
}

// ---------------------------------------------------------------- install

/** Tables, views, sequences, functions and types in `wtf` (0 for a missing or empty placeholder schema). */
export function schemaObjectCount(dbUrl) {
  return Number(psql(dbUrl, `select (select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = '${DEST_SCHEMA}')
    + (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = '${DEST_SCHEMA}')
    + (select count(*) from pg_type t join pg_namespace n on n.oid = t.typnamespace where n.nspname = '${DEST_SCHEMA}' and t.typtype in ('c','d','e','r') and t.typrelid = 0)`));
}

export function install({ destDb }) {
  assertLoopback(destDb, "destination database");
  if (schemaObjectCount(destDb) !== 0) {
    throw new Error(`REFUSING: schema ${DEST_SCHEMA} already has objects at the destination (rollback first, or it is not a fresh install)`);
  }
  const before = isolationSnapshot(destDb);
  const text = readFileSync(NAMESPACE_SQL, "utf8");
  psqlScript(destDb, `begin;\n${text}\ncommit;\n`);
  psql(destDb, "notify pgrst, 'reload schema'");
  const after = isolationSnapshot(destDb);
  const moved = diffSnapshots(before, after);
  if (moved.length) throw new Error(`STOP: install changed other games' data or policies: ${moved.join(", ")}`);
  return { installed: true, other_games_unchanged: true, checked: Object.keys(before).length };
}

// ---------------------------------------------------------------- import (plan / apply)

function loadInput(dir) {
  const manifest = readJson(path.join(dir, "manifest.json"));
  if (manifest.format !== MANIFEST_FORMAT) throw new Error(`REFUSING: ${dir}/manifest.json is not a ${MANIFEST_FORMAT} manifest`);
  const file = safePath(path.join(dir, "games.jsonl"));
  if (sha256(readFileSync(file)) !== manifest.games_jsonl_sha256) throw new Error("REFUSING: games.jsonl does not match its manifest (sha256)");
  for (const c of manifest.columns.exported) if (!GAMES_COLUMNS.includes(c)) throw new Error(`REFUSING: manifest column ${c} is not in the allow-list`);
  return { manifest, file };
}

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
  'destination_rows_now', (select count(*) from ${DEST_SCHEMA}.games),
  'content_fingerprint_now', (select coalesce(md5(string_agg(md5(${canonG}::text), '|' order by g.id)), 'empty') from ${DEST_SCHEMA}.games g)
)::text;
${commit ? "commit;" : "rollback;"}
`;
}

export function runImport({ dir, destDb, apply }) {
  assertLoopback(destDb, "destination database");
  const { manifest, file } = loadInput(dir);
  const destCols = tableColumns(destDb, DEST_SCHEMA);
  const missing = manifest.columns.exported.filter((c) => !destCols.includes(c));
  if (missing.length) throw new Error(`REFUSING: destination ${DEST_SCHEMA}.games lacks column(s) ${missing.join(", ")} (install first)`);
  const before = isolationSnapshot(destDb);
  const out = psqlScript(destDb, importScript({ manifest, file, commit: apply }));
  const result = JSON.parse(out.split("\n").filter((l) => l.startsWith("{")).pop());
  const moved = diffSnapshots(before, isolationSnapshot(destDb));
  if (moved.length) throw new Error(`STOP: the import changed other games' data: ${moved.join(", ")}`);
  result.matches_manifest = result.content_fingerprint_now === manifest.fingerprint.content_fingerprint;
  result.other_games_unchanged = true;
  return result;
}

// ---------------------------------------------------------------- verify

export function verifyContent({ dir, destDb }) {
  assertLoopback(destDb, "destination database");
  const { manifest } = loadInput(dir);
  const failures = [];
  const legacy = manifest.columns.legacy_order;
  const fp = JSON.parse(psql(destDb, fingerprintSql(DEST_SCHEMA, manifest.columns.exported, legacy)));
  const src = manifest.fingerprint;
  for (const k of ["games", "published", "drafts", "retired", "questions_total", "min_date", "max_date", "content_fingerprint", "id_fingerprint"]) {
    if (fp[k] !== src[k]) failures.push(`${k}: source ${src[k]} destination ${fp[k]}`);
  }
  const byId = new Map(fp.rows.map((r) => [r.id, r]));
  for (const r of src.rows) {
    const d = byId.get(r.id);
    if (!d) { failures.push(`missing at destination: ${r.id}`); continue; }
    for (const k of ["date", "status", "slug", "questions", "row_md5"].concat(legacy ? ["legacy_md5"] : [])) {
      if (d[k] !== r[k]) failures.push(`${r.id}.${k} differs`);
    }
    byId.delete(r.id);
  }
  for (const id of byId.keys()) failures.push(`extra at destination: ${id}`);
  // Columns the source did not have must hold the destination's defaults.
  for (const c of manifest.columns.absent_at_source) {
    assertIdent(c, "column");
    const n = Number(psql(destDb, `select count(*) from ${DEST_SCHEMA}.games where ${c} is not null and ${c}::text not in ('false', '{}')`));
    if (n) failures.push(`${c}: ${n} row(s) hold a value although the source had no such column`);
  }
  return { ok: failures.length === 0, failures, destination: { games: fp.games, content_fingerprint: fp.content_fingerprint, id_fingerprint: fp.id_fingerprint, legacy_checked: Boolean(legacy) } };
}

// ---------------------------------------------------------------- assets upload / verify (storage API, loopback)

function serviceKey() {
  const k = (process.env.WTF_MOVE_DEST_SERVICE_KEY ?? "").trim();
  if (!k) throw new Error("WTF_MOVE_DEST_SERVICE_KEY is not set (the LOCAL destination stack's service key)");
  return k;
}
const objectUrl = (api, name) => `${api}/storage/v1/object/${ASSET_BUCKET}/${name.split("/").map(encodeURIComponent).join("/")}`;
const publicUrl = (api, name) => `${api}/storage/v1/object/public/${ASSET_BUCKET}/${name.split("/").map(encodeURIComponent).join("/")}`;

async function download(api, name) {
  const res = await fetch(publicUrl(api, name));
  if (res.status === 404 || res.status === 400) return null;
  if (!res.ok) throw new Error(`download ${name}: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

export async function uploadAssets({ dir, srcDir, destApi }) {
  assertLoopback(destApi, "destination API");
  const key = serviceKey();
  const manifest = readJson(path.join(dir, "assets.json"));
  const result = { uploaded: 0, already_identical: 0 };
  for (const o of manifest.objects) {
    if (assetNameProblem(o.name)) throw new Error(`REFUSING: ${o.name}`);
    const bytes = readFileSync(path.join(srcDir, ASSET_BUCKET, o.name));
    if (sha256(bytes) !== o.sha256) throw new Error(`REFUSING: ${o.name} changed on disk since the asset manifest was built`);
    const existing = await download(destApi, o.name);
    if (existing) {
      if (sha256(existing) !== o.sha256) throw new Error(`REFUSING: destination already has a DIFFERENT ${o.name} (never overwritten)`);
      result.already_identical++;
      continue;
    }
    const res = await fetch(objectUrl(destApi, o.name), {
      method: "POST",
      headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": o.content_type, "x-upsert": "false", "Cache-Control": "max-age=31536000" },
      body: bytes,
    });
    if (!res.ok) throw new Error(`upload ${o.name}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    result.uploaded++;
  }
  return result;
}

async function listBucket(destApi, key, prefix = "") {
  const res = await fetch(`${destApi}/storage/v1/object/list/${ASSET_BUCKET}`, {
    method: "POST", headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ prefix, limit: 1000, offset: 0, sortBy: { column: "name", order: "asc" } }),
  });
  if (res.status === 400 || res.status === 404) return [];
  if (!res.ok) throw new Error(`list ${prefix}: HTTP ${res.status}`);
  const names = [];
  for (const e of await res.json()) {
    const full = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.id === null) names.push(...(await listBucket(destApi, key, full)));
    else names.push(full);
  }
  return names;
}

export async function verifyAssets({ dir, destApi }) {
  assertLoopback(destApi, "destination API");
  const key = serviceKey();
  const manifest = readJson(path.join(dir, "assets.json"));
  const content = readJson(path.join(dir, "manifest.json"));
  const failures = [];
  const present = new Set(await listBucket(destApi, key));
  for (const o of manifest.objects) {
    if (!present.has(o.name)) { failures.push(`missing file: ${o.name}`); continue; }
    const bytes = await download(destApi, o.name);
    if (!bytes) failures.push(`unreadable through the public URL: ${o.name}`);
    else if (bytes.length !== o.size || sha256(bytes) !== o.sha256) failures.push(`bytes differ: ${o.name}`);
    present.delete(o.name);
  }
  for (const extra of present) failures.push(`extra file at destination: ${extra}`);
  const listed = new Set(manifest.objects.map((o) => o.name));
  for (const ref of content.referenced_assets) if (!listed.has(ref)) failures.push(`content refers to ${ref}, which is not in the bucket listing`);
  return { ok: failures.length === 0, failures, objects: manifest.objects.length, unreferenced: manifest.objects.filter((o) => !content.referenced_assets.includes(o.name)).map((o) => o.name) };
}

// ---------------------------------------------------------------- rebase (optional, owner approval)

const ORIGIN_RE = /^https?:\/\/[A-Za-z0-9.-]+(:\d+)?$/;

/** SQL expression: `expr` with the storage prefix of `from` replaced by that of `to` (text or jsonb). */
function rebaseExpr(expr, from, to, isJson) {
  const a = sqlLiteral(`${from}/storage/v1/object/public/${ASSET_BUCKET}/`);
  const b = sqlLiteral(`${to}/storage/v1/object/public/${ASSET_BUCKET}/`);
  return isJson ? `replace(${expr}::text, ${a}, ${b})::jsonb` : `replace(${expr}, ${a}, ${b})`;
}

export function rebase({ dir, destDb, from, to, apply }) {
  assertLoopback(destDb, "destination database");
  if (!ORIGIN_RE.test(from) || !ORIGIN_RE.test(to)) throw new Error("REFUSING: --from and --to must be bare origins like https://xyz.supabase.co");
  const { manifest } = loadInput(dir);
  const cols = manifest.columns.exported;
  const targets = cols.filter((c) => ["category_a_image", "category_b_image", "header_image", "wide_image", "silhouette_image", "questions"].includes(c));
  const sets = targets.map((c) => `${c} = ${rebaseExpr(c, from, to, c === "questions")}`).join(", ");
  // Undoing the rewrite in a query must reproduce the export exactly.
  const undone = cols.map((c) => `'${c}', ${targets.includes(c) ? rebaseExpr(`g.${c}`, to, from, c === "questions") : `g.${c}`}`).join(", ");
  const before = isolationSnapshot(destDb);
  const out = psqlScript(destDb, `
\\set ON_ERROR_STOP 1
begin;
set local timezone = 'UTC';
do $$ begin
  if exists (select 1 from ${DEST_SCHEMA}.games g where position(${sqlLiteral(to + "/storage/v1/object/public/")} in g::text) > 0) then
    raise exception 'REFUSING: content already contains the target origin; a rebase would not be reversible';
  end if;
end $$;
alter table ${DEST_SCHEMA}.games disable trigger user;
update ${DEST_SCHEMA}.games set ${sets};
alter table ${DEST_SCHEMA}.games enable trigger user;
select jsonb_build_object(
  'mode', ${sqlLiteral(apply ? "apply" : "dry-run")},
  'rows_with_old_origin_left', (select count(*) from ${DEST_SCHEMA}.games g where position(${sqlLiteral(from + "/storage/v1/object/public/" + ASSET_BUCKET + "/")} in g::text) > 0),
  'undo_fingerprint', (select coalesce(md5(string_agg(md5(jsonb_build_object(${undone})::text), '|' order by g.id)), 'empty') from ${DEST_SCHEMA}.games g),
  'content_fingerprint_now', (select coalesce(md5(string_agg(md5(${canonicalRowSql(cols)}::text), '|' order by g.id)), 'empty') from ${DEST_SCHEMA}.games g)
)::text;
${apply ? "commit;" : "rollback;"}
`);
  const result = JSON.parse(out.split("\n").filter((l) => l.startsWith("{")).pop());
  result.reversible = result.undo_fingerprint === manifest.fingerprint.content_fingerprint;
  if (!result.reversible) throw new Error(`STOP: undoing the rebase would not give back the export (${result.undo_fingerprint} ≠ ${manifest.fingerprint.content_fingerprint})${apply ? "; it WAS committed: run rebase again with --from/--to swapped" : ""}`);
  const moved = diffSnapshots(before, isolationSnapshot(destDb));
  if (moved.length) throw new Error(`STOP: the rebase changed other games' data: ${moved.join(", ")}`);
  if (apply) writeFileSync(path.join(dir, "rebase.json"), JSON.stringify({ from, to, applied_at: new Date().toISOString(), undo: `rebase --from ${to} --to ${from} --apply`, ...result }, null, 2) + "\n");
  return result;
}

// ---------------------------------------------------------------- rollback (destination only)

export async function rollback({ destDb, destApi = null, discardPlayers = false }) {
  assertLoopback(destDb, "destination database");
  const exists = schemaObjectCount(destDb) > 0;
  if (exists && !discardPlayers) {
    const personal = Number(psql(destDb, `select (select count(*) from ${DEST_SCHEMA}.players) + (select count(*) from ${DEST_SCHEMA}.game_records) + (select count(*) from ${DEST_SCHEMA}.accounts)`));
    if (personal) throw new Error(`REFUSING: the destination already holds ${personal} WTF player/play/account rows (activity after a switch?). Rolling back would discard them; pass --discard-destination-players only with the owner's approval.`);
  }
  const before = isolationSnapshot(destDb);
  let filesRemoved = 0;
  if (destApi) {
    assertLoopback(destApi, "destination API");
    const key = serviceKey();
    const names = await listBucket(destApi, key);
    for (let i = 0; i < names.length; i += 100) {
      const batch = names.slice(i, i + 100);
      const res = await fetch(`${destApi}/storage/v1/object/${ASSET_BUCKET}`, { method: "DELETE", headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ prefixes: batch }) });
      if (!res.ok) throw new Error(`delete files: HTTP ${res.status}`);
      filesRemoved += batch.length;
    }
    const res = await fetch(`${destApi}/storage/v1/bucket/${ASSET_BUCKET}`, { method: "DELETE", headers: { apikey: key, Authorization: `Bearer ${key}` } });
    if (!res.ok && res.status !== 404 && res.status !== 400) throw new Error(`delete bucket: HTTP ${res.status}`);
  }
  psqlScript(destDb, `
\\set ON_ERROR_STOP 1
begin;
drop policy if exists wtf_images_read on storage.objects;
drop policy if exists wtf_images_admin_insert on storage.objects;
drop policy if exists wtf_images_admin_update on storage.objects;
drop policy if exists wtf_images_admin_delete on storage.objects;
drop schema if exists ${DEST_SCHEMA} cascade;
-- An EMPTY placeholder stays: while the Data API's exposed schemas name \`${DEST_SCHEMA}\`,
-- dropping the schema itself would break the schema cache for every game in the
-- project. Remove ${DEST_SCHEMA} from the exposed schemas first, then drop it.
create schema ${DEST_SCHEMA};
revoke all on schema ${DEST_SCHEMA} from public;
comment on schema ${DEST_SCHEMA} is 'EMPTY placeholder left by the WTF staging-move rollback.';
commit;
notify pgrst, 'reload schema';
`);
  const moved = diffSnapshots(before, isolationSnapshot(destDb));
  if (moved.length) throw new Error(`STOP: rollback changed other games' data: ${moved.join(", ")}`);
  const leftover = Number(psql(destDb, `select count(*) from storage.objects where bucket_id = '${ASSET_BUCKET}'`));
  return { wtf_objects_removed: exists, empty_placeholder_schema_left: true, wtf_objects_left: schemaObjectCount(destDb), files_removed: filesRemoved, wtf_files_left: leftover, other_games_unchanged: true };
}

// ---------------------------------------------------------------- CLI

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const arg = (f) => { const i = rest.indexOf(f); return i >= 0 ? rest[i + 1] : undefined; };
  const need = (f) => { const v = arg(f); if (!v) throw new Error(`${cmd} needs ${f}`); return v; };
  let out;
  switch (cmd) {
    case "export": out = exportContent({ sourceDb: need("--source-db"), out: need("--out"), schema: arg("--schema") ?? "public" }); break;
    case "assets": out = buildAssetManifest({ srcDir: need("--src-dir"), listing: need("--listing"), out: need("--out") }); break;
    case "install": out = install({ destDb: need("--dest-db") }); break;
    case "plan": out = runImport({ dir: need("--in"), destDb: need("--dest-db"), apply: false }); break;
    case "import":
      if (!rest.includes("--apply")) throw new Error("import commits only with --apply; use plan for the dry run");
      out = runImport({ dir: need("--in"), destDb: need("--dest-db"), apply: true }); break;
    case "verify": {
      out = { content: verifyContent({ dir: need("--in"), destDb: need("--dest-db") }) };
      if (arg("--dest-api")) out.assets = await verifyAssets({ dir: need("--in"), destApi: arg("--dest-api") });
      if (!out.content.ok || (out.assets && !out.assets.ok)) process.exitCode = 2;
      break;
    }
    case "assets-upload": out = await uploadAssets({ dir: need("--in"), srcDir: need("--src-dir"), destApi: need("--dest-api") }); break;
    case "rebase": out = rebase({ dir: need("--in"), destDb: need("--dest-db"), from: need("--from"), to: need("--to"), apply: rest.includes("--apply") }); break;
    case "rollback": out = await rollback({ destDb: need("--dest-db"), destApi: arg("--dest-api") ?? null, discardPlayers: rest.includes("--discard-destination-players") }); break;
    default: throw new Error("usage: move.mjs export | assets | install | plan | import --apply | verify | assets-upload | rebase | rollback (see the header)");
  }
  console.log(JSON.stringify(out, null, 1));
}
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main().then(() => process.exit(process.exitCode ?? 0), (e) => { console.error(`\n${e.message}\n`); process.exit(1); });
