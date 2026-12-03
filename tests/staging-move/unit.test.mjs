// Pure checks of the staging-move tooling: no database, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ASSET_BUCKET, DENIED_TABLES, GAMES_COLUMNS, assertIdent, assertLoopback, assetNameProblem, fingerprintSql, planColumns, referencedAssetNames, referencedStorageOrigins,
} from "../../tools/staging-move/lib.mjs";
import { exportSql, importScript } from "../../tools/staging-move/move.mjs";
import { transformDump } from "../../tools/staging-move/build-namespace.mjs";

test("only loopback databases and APIs are accepted", () => {
  for (const ok of ["postgresql://postgres:postgres@127.0.0.1:55622/postgres", "http://localhost:55721", "http://[::1]:1/"]) assert.equal(assertLoopback(ok), ok);
  for (const bad of ["postgresql://postgres@db.abcdefghijklmnopqrst.supabase.co:5432/postgres", "https://abcdefghijklmnopqrst.supabase.co", "http://10.0.0.5:5432", "not a url"]) {
    assert.throws(() => assertLoopback(bad), /REFUSING/);
  }
});

test("identifiers interpolated into SQL must be plain", () => {
  assert.equal(assertIdent("wtf"), "wtf");
  for (const bad of ["wtf;drop", "Public", "a b", "", "x".repeat(64)]) assert.throws(() => assertIdent(bad), /REFUSING/);
});

test("the column plan: unknown source columns stop the export, absent ones are reported", () => {
  const hosted = GAMES_COLUMNS.filter((c) => c !== "silhouette_image");
  const p = planColumns(hosted);
  assert.deepEqual(p.absent, ["silhouette_image"]);
  assert.deepEqual(p.legacyOrder, hosted);
  assert.throws(() => planColumns([...GAMES_COLUMNS, "owner_email"]), /allow-list does not know: owner_email/);
  assert.throws(() => planColumns(GAMES_COLUMNS.filter((c) => c !== "questions")), /no questions column/);
});

test("the exporter reads games and nothing else: no denied table appears in its SQL", () => {
  const sql = exportSql("public", GAMES_COLUMNS) + fingerprintSql("public", GAMES_COLUMNS, GAMES_COLUMNS);
  for (const t of DENIED_TABLES) {
    const name = t.includes(".") ? t : `.${t}`;
    assert.ok(!sql.includes(name), `${t} named in export SQL`);
  }
  assert.match(sql, /from public\.games/);
});

test("the import script never overwrites, never deletes and re-enables triggers before commit", () => {
  const manifest = { columns: { exported: GAMES_COLUMNS }, fingerprint: { rows: [{ id: "fx-1", row_md5: "x" }] } };
  for (const commit of [true, false]) {
    const s = importScript({ manifest, file: "/tmp/games.jsonl", commit });
    assert.ok(!/\bupdate\s+wtf\.games\b/i.test(s));
    assert.ok(!/\bdelete\s+from\b/i.test(s));
    assert.ok(!/on conflict/i.test(s));
    assert.ok(s.indexOf("enable trigger user") > s.indexOf("disable trigger user"));
    assert.ok(s.trimEnd().endsWith(commit ? "commit;" : "rollback;"));
  }
});

test("asset names: images under safe paths only", () => {
  for (const ok of ["fx/a.png", "headers/1759600000000-abc.webp", "a.SVG"]) assert.equal(assetNameProblem(ok), null, ok);
  for (const bad of ["../x.png", "a//b.png", "/abs.png", "x.html", "x", "sp ace.png", "a/./b.png", ""]) assert.notEqual(assetNameProblem(bad), null, bad);
});

test("referenced images are found in columns and inside questions, on any origin", () => {
  const rows = [
    { header_image: `https://old.example/storage/v1/object/public/${ASSET_BUCKET}/h/1.png?v=2`, questions: [{ questionImage: `http://127.0.0.1:1/storage/v1/object/public/${ASSET_BUCKET}/q/2%20b.png` }] },
    { category_a_image: "https://elsewhere.example/pic.png", questions: [] },
  ];
  assert.deepEqual(referencedAssetNames(rows), ["h/1.png", "q/2 b.png"]);
  assert.deepEqual(referencedStorageOrigins(rows), ["http://127.0.0.1:1", "https://old.example"]);
});

test("the generated namespace: everything in wtf, no auth deletes, no public references, namespaced storage policies", () => {
  const text = readFileSync(new URL("../../supabase/staging-move/wtf_namespace.generated.sql", import.meta.url), "utf8");
  assert.match(text, /CREATE SCHEMA IF NOT EXISTS wtf;/);
  assert.doesNotMatch(text, /\b(delete\s+from|update|insert\s+into|truncate)\s+auth\./i);
  assert.doesNotMatch(text.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n"), /\bpublic\.|SCHEMA public\b|search_path TO 'public'/);
  for (const t of ["games", "players", "game_records", "player_stats", "puzzle_stats", "puzzle_favorites", "puzzle_favorite_counts", "accounts", "admins", "guest_handoffs", "wtf_flags"]) {
    assert.match(text, new RegExp(`CREATE TABLE wtf\\.${t} \\(`), t);
  }
  for (const p of ["wtf_images_read", "wtf_images_admin_insert", "wtf_images_admin_update", "wtf_images_admin_delete"]) assert.match(text, new RegExp(`create policy ${p} on storage\\.objects`));
  assert.doesNotMatch(text, /create policy "(Anyone|Admins) can/);
  assert.match(text, /add column if not exists wide_image text/);
});

test("the namespace transformation refuses a dump it cannot fully move", () => {
  const minimal = "CREATE SCHEMA public;\nCREATE TABLE public.games (id text);\nCREATE TABLE public.accounts (user_id uuid);\n  delete from auth.users where id = _guest;\n  delete from auth.users where id = _user_id;\n";
  assert.match(transformDump(minimal), /CREATE TABLE wtf\.games/);
  assert.throws(() => transformDump(minimal.replace("  delete from auth.users where id = _guest;\n", "")), /exactly one guest auth-user delete/);
  assert.throws(() => transformDump(minimal + "select * from pg_policies where schemaname = 'public';\n"), /still name public/);
  assert.throws(() => transformDump(minimal + "  update auth.users set email = null;\n"), /writes to the auth schema/);
});
