// Shared pieces of the WTF staging move (supabase/staging-move/README.md).
//
// Everything here works on LOOPBACK databases and APIs only. There is no
// switch that points it at a hosted project: the hosted steps are separate,
// approved operations listed in the README, not code paths in this tool.
//
// The transfer is an explicit allow-list. Content is exactly one table,
// `games` (questions embedded as JSON), with the columns in GAMES_COLUMNS,
// plus the files of the `wtf-images` bucket. Nothing that belongs to a person
// (auth users, identities, players, plays, counters, favorites, accounts,
// admins, handoffs) is ever read by the exporter: DENIED_TABLES documents the
// boundary and the tests prove the exporter's SQL never names them.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

/** Every column of `games` that is content, in the order the app knows them. */
export const GAMES_COLUMNS = Object.freeze([
  "id", "date", "theme_title", "category_a", "category_b",
  "category_a_color", "category_b_color", "category_a_image", "category_b_image", "header_image",
  "status", "questions", "created_at", "updated_at",
  "category_a_share_name", "category_b_share_name", "tags",
  "category_a_subtitle", "category_b_subtitle", "category_a_button_name", "category_b_button_name",
  "slug", "picture_quiz",
  // Added on the hosted project by the loose files supabase/wide_artwork.sql and
  // supabase/silhouette_artwork.sql, not by a migration: the destination has them.
  "wide_image", "silhouette_image",
]);

/**
 * Columns known to exist on some source but deliberately NOT transferred.
 * Empty: every content column moves. A source column that is in neither list
 * stops the export, so a new column can never be dropped silently.
 */
export const GAMES_IGNORED_COLUMNS = Object.freeze([]);

/** Columns whose values are image addresses (plus questions[].questionImage / imageUrl inside the JSON). */
export const IMAGE_COLUMNS = Object.freeze(["category_a_image", "category_b_image", "header_image", "wide_image", "silhouette_image"]);

/** Never read, never written by the transfer. Personal data and identities stay where they are. */
export const DENIED_TABLES = Object.freeze([
  "auth.users", "auth.identities", "auth.sessions", "auth.refresh_tokens",
  "players", "game_records", "player_stats", "puzzle_favorites",
  "accounts", "admins", "guest_handoffs",
  // Community aggregates are derived from personal plays and are rebuilt from
  // plays by rebuild_puzzle_stats_for(); copying them would be both personal-derived
  // and overwritten at the first new finish. They start empty at the destination.
  "puzzle_stats", "puzzle_favorite_counts",
  // Operational switch, re-seeded (off) by the destination install.
  "wtf_flags",
]);

export const ASSET_BUCKET = "wtf-images";
export const ASSET_EXTENSIONS = Object.freeze(["png", "jpg", "jpeg", "webp", "gif", "svg", "avif"]);
export const ASSET_MAX_BYTES = 50 * 1024 * 1024;

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** Throws unless `url` (postgres:// or http://) points at this machine. */
export function assertLoopback(url, what = "target") {
  let host;
  try {
    host = new URL(url).hostname;
  } catch {
    throw new Error(`REFUSING: ${what} is not a URL`);
  }
  if (!LOOPBACK.has(host)) {
    throw new Error(`REFUSING: ${what} ${host} is not a loopback address. This tool only works on local stacks; hosted steps are separate approved operations.`);
  }
  return url;
}

/** Schema names are interpolated into SQL; only plain identifiers are accepted. */
export function assertIdent(name, what = "identifier") {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(String(name))) throw new Error(`REFUSING: ${what} ${JSON.stringify(name)} is not a plain identifier`);
  return name;
}

const PG_ENV = { ...process.env, PGTZ: "UTC", PGOPTIONS: "-c timezone=UTC -c statement_timeout=120s", PGCONNECT_TIMEOUT: "10" };

/** One SQL command through the host psql; rows as text lines. */
export function psql(dbUrl, sql) {
  assertLoopback(dbUrl, "database");
  return execFileSync("psql", [dbUrl, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-At", "-c", sql], { encoding: "utf8", env: PG_ENV, maxBuffer: 256 * 1024 * 1024 }).trim();
}

/** A script (may use psql meta-commands such as \copy) through stdin; returns stdout. */
export function psqlScript(dbUrl, script) {
  assertLoopback(dbUrl, "database");
  return execFileSync("psql", [dbUrl, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-At"], { input: script, encoding: "utf8", env: PG_ENV, maxBuffer: 256 * 1024 * 1024 }).trim();
}

/** A single-row JSON result. */
export function psqlJson(dbUrl, sql) {
  const out = psql(dbUrl, sql);
  return out ? JSON.parse(out) : null;
}

export const sqlLiteral = (s) => "'" + String(s).replace(/'/g, "''") + "'";
export const sqlTextArray = (xs) => `array[${xs.map(sqlLiteral).join(",")}]::text[]`;

/** jsonb_build_object over the given columns of alias `g`: the canonical content of a row. */
export function canonicalRowSql(columns, alias = "g") {
  for (const c of columns) assertIdent(c, "column");
  // jsonb_build_object takes at most 100 arguments; 25 columns is 50.
  return `jsonb_build_object(${columns.map((c) => `'${c}', ${alias}.${c}`).join(", ")})`;
}

/**
 * The fingerprint query, identical on source and destination: per-row md5 of
 * the canonical JSON of the transferred columns, the whole-table md5 of those
 * in id order, and the id fingerprint with exactly the formula of
 * `tools/hosted.mjs counts` (so it can be compared with existing snapshots).
 * When `legacyOrder` is given, also md5(row(...)::text) in that column order,
 * which equals hosted.mjs's per-row `row_md5` (md5(g::text)) for a source whose
 * columns are exactly these, in this order.
 */
export function fingerprintSql(schema, columns, legacyOrder = null) {
  assertIdent(schema, "schema");
  const canon = canonicalRowSql(columns);
  const legacy = legacyOrder ? `, md5(row(${legacyOrder.map((c) => `g.${assertIdent(c, "column")}`).join(", ")})::text) as legacy_md5` : "";
  return `
    with r as (
      select g.id, g.date, g.status, g.slug_value as slug, md5(${canon}::text) as row_md5,
             jsonb_array_length(g.questions) as questions${legacy}
        from (select x.*, ${columns.includes("slug") ? "x.slug" : "null::text"} as slug_value from ${schema}.games x) g
    )
    select jsonb_build_object(
      'games', count(*),
      'published', count(*) filter (where status = 'published'),
      'drafts', count(*) filter (where status = 'draft'),
      'retired', count(*) filter (where status = 'retired'),
      'questions_total', coalesce(sum(questions), 0),
      'min_date', min(date), 'max_date', max(date),
      'content_fingerprint', coalesce(md5(string_agg(row_md5, '|' order by id)), 'empty'),
      'id_fingerprint', coalesce(md5(string_agg(id, '|' order by id)), 'empty'),
      'rows', coalesce(jsonb_agg(jsonb_build_object('id', id, 'date', date, 'status', status, 'slug', slug, 'questions', questions, 'row_md5', row_md5${legacyOrder ? ", 'legacy_md5', legacy_md5" : ""}) order by id), '[]'::jsonb)
    )::text from r`;
}

/** The columns `schema.games` actually has, in table order. */
export function tableColumns(dbUrl, schema, table = "games") {
  assertIdent(schema, "schema");
  assertIdent(table, "table");
  const out = psql(dbUrl, `select string_agg(column_name, ',' order by ordinal_position) from information_schema.columns where table_schema = '${schema}' and table_name = '${table}'`);
  return out ? out.split(",") : [];
}

/**
 * Decide the exported column set for a source with `sourceColumns`.
 * Throws when the source has a column the allow-list does not know.
 */
export function planColumns(sourceColumns) {
  const unknown = sourceColumns.filter((c) => !GAMES_COLUMNS.includes(c) && !GAMES_IGNORED_COLUMNS.includes(c));
  if (unknown.length) {
    throw new Error(`REFUSING: source games has column(s) the allow-list does not know: ${unknown.join(", ")}. Add each to GAMES_COLUMNS (transfer) or GAMES_IGNORED_COLUMNS (deliberately left behind) first.`);
  }
  const exported = GAMES_COLUMNS.filter((c) => sourceColumns.includes(c));
  const absent = GAMES_COLUMNS.filter((c) => !sourceColumns.includes(c));
  for (const required of ["id", "date", "status", "questions", "theme_title"]) {
    if (!exported.includes(required)) throw new Error(`REFUSING: source games has no ${required} column`);
  }
  const legacyCompatible = sourceColumns.every((c) => exported.includes(c));
  return { exported, absent, ignored: sourceColumns.filter((c) => GAMES_IGNORED_COLUMNS.includes(c)), legacyOrder: legacyCompatible ? sourceColumns : null };
}

// ---- assets ----

/** Is `name` an object name the transfer accepts? Returns a reason string, or null when fine. */
export function assetNameProblem(name) {
  if (typeof name !== "string" || !name) return "empty name";
  if (name.length > 255) return "name longer than 255";
  if (!/^[A-Za-z0-9][A-Za-z0-9._\-/]*$/.test(name)) return "name has characters outside [A-Za-z0-9._-/]";
  if (name.split("/").some((part) => part === "" || part === "." || part === "..")) return "name has an empty, . or .. segment";
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
  if (!ASSET_EXTENSIONS.includes(ext)) return `extension .${ext} is not an image type this game stores`;
  return null;
}

export const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

/** Every storage object name of `bucket` that a content value refers to (any host). */
export function referencedAssetNames(rows, bucket = ASSET_BUCKET) {
  const marker = `/storage/v1/object/public/${bucket}/`;
  const names = new Set();
  const visit = (v) => {
    if (typeof v === "string") {
      const i = v.indexOf(marker);
      if (i >= 0) names.add(decodeURIComponent(v.slice(i + marker.length).split(/[?#]/)[0]));
    } else if (Array.isArray(v)) v.forEach(visit);
    else if (v && typeof v === "object") Object.values(v).forEach(visit);
  };
  for (const row of rows) visit(row);
  return [...names].sort();
}

/** Every distinct `<origin>/storage/v1/object/public/<bucket>/` prefix used in the rows. */
export function referencedStorageOrigins(rows, bucket = ASSET_BUCKET) {
  const re = new RegExp(`(https?://[^/"\\s]+)/storage/v1/object/public/${bucket}/`, "g");
  const origins = new Set();
  for (const row of rows) for (const m of JSON.stringify(row).matchAll(re)) origins.add(m[1]);
  return [...origins].sort();
}

/** True only for Storage's "not found" (a 404, or its 400 that carries statusCode 404 / "not found"); auth or other errors are not "absent". */
export async function storageAbsent(r) {
  if (r.status === 404) return true;
  if (r.status !== 400) return false;
  const body = await r.clone().json().catch(() => ({}));
  return String(body.statusCode) === "404" || /not.?found/i.test(String(body.error ?? "") + " " + String(body.message ?? ""));
}
