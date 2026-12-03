#!/usr/bin/env node
/**
 * Generate supabase/staging-move/wtf_namespace.generated.sql: the WTF schema
 * as the migrations leave it (0001–0008), moved from `public` into its own
 * schema `wtf`, for a destination project that other games already share.
 *
 *   node tools/staging-move/build-namespace.mjs           write the file
 *   node tools/staging-move/build-namespace.mjs --check   exit 1 when the file is out of date
 *
 * Source of truth: the LOCAL stack (`npm run db:start` / `npm run db:reset`),
 * dumped schema-only with the stack's own pg_dump. Nothing hosted is read.
 *
 * Transformations, each asserted:
 *   1. schema public → wtf (objects, qualified references, function search paths, grants)
 *   2. Supabase's per-project default privileges on `public` are dropped
 *      (the destination's `public` belongs to the games already there)
 *   3. the two game-local functions that deleted the shared auth user stop doing so:
 *      import_guest_history() (the emptied guest) and delete_local_account()
 *      (Delete account). In a shared project that auth user can own another
 *      game's account and scores; removing it is the studio's separate,
 *      governed deletion, never a side effect of one game.
 * Then the hand-written overlay supabase/staging-move/wtf_shared_auth.sql
 * (schema grants, optional columns, flags row, namespaced storage policies).
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const OUT = path.join(ROOT, "supabase/staging-move/wtf_namespace.generated.sql");
const CONTAINER = "supabase_db_wtf-trivia";

export function dumpLocalPublicSchema() {
  // The rehearsal turns this stack into the synthetic source (and adds the two
  // loose-file columns); the namespace must come from the migrations alone.
  const fixtureRows = execFileSync("docker", ["exec", CONTAINER, "psql", "-U", "postgres", "-d", "postgres", "-At", "-c", "select count(*) from public.games where id like 'fx-%'"], { encoding: "utf8" }).trim();
  if (fixtureRows !== "0") throw new Error("build-namespace: the local stack holds the staging-move fixture; run `npm run db:reset` first");
  return execFileSync("docker", ["exec", CONTAINER, "pg_dump", "-U", "postgres", "-d", "postgres", "--schema-only", "--schema=public", "--no-owner"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function replaceExactlyOnce(text, find, replacement, what) {
  const n = text.split(find).length - 1;
  if (n !== 1) throw new Error(`build-namespace: expected exactly one ${what}, found ${n}`);
  return text.replace(find, replacement);
}

/** Pure transformation of a pg_dump of `public` into the `wtf` namespace. Exported for tests. */
export function transformDump(dump) {
  let lines = dump.replace(/\r\n/g, "\n").split("\n");
  // pg_dump 17.6+ guards its output with \restrict <random key>; the key changes per run.
  lines = lines.filter((l) => !/^\\(un)?restrict\b/.test(l));
  // Supabase's project-wide default privileges for `public` are not ours to copy.
  lines = lines.filter((l) => !/^ALTER DEFAULT PRIVILEGES\b.*\bIN SCHEMA public\b/.test(l));
  // pg_dump's comments name the schema and change with every object; strip them for a stable file.
  lines = lines.filter((l) => !/^-- (Name:|Dumped (from|by) )/.test(l) && l !== "--");
  // PostgreSQL 17 only; the destination may run an older major version.
  lines = lines.filter((l) => !/^SET transaction_timeout\b/.test(l));
  let text = lines.join("\n");

  // IF NOT EXISTS: the destination may hold an EMPTY placeholder `wtf` schema, because
  // the Data API's exposed-schemas setting must never name a schema that does not
  // exist (PostgREST then fails its schema cache for EVERY game in the project).
  text = replaceExactlyOnce(text, "CREATE SCHEMA public;", "CREATE SCHEMA IF NOT EXISTS wtf;", "CREATE SCHEMA public");
  text = text.replace(/^COMMENT ON SCHEMA public IS .*\n/m, "");
  text = text.replace(/\bSCHEMA public\b/g, "SCHEMA wtf");
  text = text.replace(/\bpublic\./g, "wtf.");
  text = text.replace(/SET search_path TO 'public'/g, "SET search_path TO 'wtf'");

  // Shared auth: game-local operations never delete the shared auth user.
  text = replaceExactlyOnce(
    text,
    "  delete from auth.users where id = _guest;\n",
    "  -- [staging-move] The anonymous auth user is NOT deleted here: in a shared\n  -- project it is studio identity, and removing it is the studio's governed job.\n",
    "guest auth-user delete in import_guest_history",
  );
  text = replaceExactlyOnce(
    text,
    "  delete from auth.users where id = _user_id;\n",
    "  -- [staging-move] The auth user is NOT deleted here: in a shared project it can\n  -- hold another game's account and scores. Only WTF's rows go; deleting the\n  -- studio identity is the studio's separate, governed operation.\n",
    "auth-user delete in delete_local_account",
  );

  // Assertions: nothing still names `public`, nothing writes to auth.
  const leftovers = text.split("\n").filter((l) => /\bpublic\s*\.|'public'|"public"|\bschema\s+public\b|schemaname\s*=\s*'public'/i.test(l) && !/^\s*--/.test(l));
  if (leftovers.length) throw new Error(`build-namespace: lines still name public:\n${leftovers.slice(0, 10).join("\n")}`);
  if (/\b(delete\s+from|update|insert\s+into|truncate)\s+auth\./i.test(text)) throw new Error("build-namespace: a function still writes to the auth schema");
  if (!/CREATE TABLE wtf\.games\b/.test(text) || !/CREATE TABLE wtf\.accounts\b/.test(text)) throw new Error("build-namespace: the dump does not look like the WTF schema");
  return text.replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

export function buildFile(dump) {
  const overlay = readFileSync(path.join(ROOT, "supabase/staging-move/wtf_shared_auth.sql"), "utf8");
  return [
    "-- ============================================================================",
    "--  GENERATED by tools/staging-move/build-namespace.mjs. Do not edit by hand.",
    "--  WTF Trivia's schema (migrations 0001-0008, final state) in its own schema",
    "--  `wtf`, for a Supabase project shared with other studio games, followed by",
    "--  the overlay supabase/staging-move/wtf_shared_auth.sql.",
    "--  CANDIDATE ONLY: applied to local fixture stacks by tools/staging-move/move.mjs",
    "--  install. Never applied to a hosted project without a separate approval.",
    "-- ============================================================================",
    "",
    transformDump(dump),
    "-- ============================================================================",
    "--  OVERLAY: supabase/staging-move/wtf_shared_auth.sql",
    "-- ============================================================================",
    overlay.trim(),
    "",
  ].join("\n");
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const next = buildFile(dumpLocalPublicSchema());
  if (process.argv.includes("--check")) {
    const current = existsSync(OUT) ? readFileSync(OUT, "utf8") : "";
    if (current !== next) {
      console.error(`${path.relative(ROOT, OUT)} is out of date: run node tools/staging-move/build-namespace.mjs`);
      process.exit(1);
    }
    console.log(`${path.relative(ROOT, OUT)} is up to date`);
  } else {
    writeFileSync(OUT, next);
    console.log(`written ${path.relative(ROOT, OUT)} (${next.split("\n").length} lines)`);
  }
}
