#!/usr/bin/env node
/**
 * The two disposable LOCAL stacks of the staging-move rehearsal, and the
 * target files that point the move tool at them.
 *
 *   node tools/staging-move/fixture.mjs src-start | src-reset | src-stop | src-load
 *   node tools/staging-move/fixture.mjs dest-start | dest-reset | dest-stop | dest-sentinels
 *   node tools/staging-move/fixture.mjs targets       write .runtime/staging-move/targets/{source,destination}.json
 *   node tools/staging-move/fixture.mjs status        both stacks' local URLs (demo keys are not printed)
 *
 * SOURCE  = supabase/staging-move/source-fixture/ (ports 558xx): the repo's migrations,
 *           Storage on, loaded with tools/staging-move/synthetic.mjs (fx- rows, made-up
 *           people, synthetic image files uploaded to its own wtf-images bucket).
 * DESTINATION = supabase/staging-move/dest-fixture/ (ports 557xx): shared auth,
 *           Rainbow/Cluevoyance sentinels, Storage on, `wtf` exposed.
 * Work directories live in .runtime/staging-move/ (git-ignored). The repo's own
 * dev stack (556xx, `npm run db:start`) is not touched.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";
import { assertLoopback, psql, psqlScript, sqlLiteral, GAMES_COLUMNS } from "./lib.mjs";
import { syntheticAssets, syntheticGames } from "./synthetic.mjs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const RUNTIME = path.join(ROOT, ".runtime/staging-move");
export const SRC_WORKDIR = path.join(RUNTIME, "src");
export const DEST_WORKDIR = path.join(RUNTIME, "dest");
export const ISO_WORKDIR = path.join(RUNTIME, "iso");
export const TARGETS = path.join(RUNTIME, "targets");

const EXCLUDED_SERVICES = "realtime,imgproxy,edge-runtime,logflare,vector,supavisor,studio";

function supabaseCli(args, opts = {}) {
  return execFileSync("npx", ["supabase", ...args], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", opts.quiet ? "ignore" : "inherit"], maxBuffer: 64 * 1024 * 1024 });
}

function statusOf(workdir) {
  const out = supabaseCli(["status", "-o", "json", "--workdir", workdir], { quiet: true });
  const json = JSON.parse(out.slice(out.indexOf("{")));
  const cfg = { apiUrl: json.API_URL.replace(/\/+$/, ""), dbUrl: json.DB_URL, anonKey: json.ANON_KEY, serviceKey: json.SERVICE_ROLE_KEY };
  assertLoopback(cfg.apiUrl, "API");
  assertLoopback(cfg.dbUrl, "database");
  return cfg;
}
export const sourceStack = () => statusOf(SRC_WORKDIR);
export const destStack = () => statusOf(DEST_WORKDIR);
export const isoStack = () => statusOf(ISO_WORKDIR);

export function prepareSrcWorkdir() {
  const sb = path.join(SRC_WORKDIR, "supabase");
  rmSync(path.join(sb, "migrations"), { recursive: true, force: true });
  mkdirSync(path.join(sb, "migrations"), { recursive: true });
  copyFileSync(path.join(ROOT, "supabase/staging-move/source-fixture/config.toml"), path.join(sb, "config.toml"));
  for (const f of readdirSync(path.join(ROOT, "supabase/migrations")).filter((f) => f.endsWith(".sql")).sort()) {
    copyFileSync(path.join(ROOT, "supabase/migrations", f), path.join(sb, "migrations", f));
  }
  // The hosted project's two columns that came from loose files, not migrations.
  const loose = ["wide_artwork.sql", "silhouette_artwork.sql"].map((f) => readFileSync(path.join(ROOT, "supabase", f), "utf8")).join("\n");
  writeFileSync(path.join(sb, "migrations", "9001_loose_artwork_columns.sql"), loose);
}

export function prepareDestWorkdir() {
  const sb = path.join(DEST_WORKDIR, "supabase");
  rmSync(path.join(sb, "migrations"), { recursive: true, force: true });
  mkdirSync(path.join(sb, "migrations"), { recursive: true });
  copyFileSync(path.join(ROOT, "supabase/staging-move/dest-fixture/config.toml"), path.join(sb, "config.toml"));
  copyFileSync(path.join(ROOT, "supabase/staging-move/dest-fixture/studio_shared_fixture.sql"), path.join(sb, "migrations/0001_studio_shared_fixture.sql"));
}

/** The ISOLATED auth fixture: an auth project serving WTF alone (supabase/staging-move/isolated-fixture). */
export function prepareIsoWorkdir() {
  const sb = path.join(ISO_WORKDIR, "supabase");
  rmSync(path.join(sb, "migrations"), { recursive: true, force: true });
  mkdirSync(path.join(sb, "migrations"), { recursive: true });
  copyFileSync(path.join(ROOT, "supabase/staging-move/isolated-fixture/config.toml"), path.join(sb, "config.toml"));
  copyFileSync(path.join(ROOT, "supabase/staging-move/isolated-fixture/0000_wtf_placeholder.sql"), path.join(sb, "migrations/0000_wtf_placeholder.sql"));
}
export function resetIso() {
  prepareIsoWorkdir();
  supabaseCli(["db", "reset", "--workdir", ISO_WORKDIR], { quiet: true });
}

export function resetSource() {
  prepareSrcWorkdir();
  supabaseCli(["db", "reset", "--workdir", SRC_WORKDIR], { quiet: true });
}
export function resetDest() {
  prepareDestWorkdir();
  supabaseCli(["db", "reset", "--workdir", DEST_WORKDIR], { quiet: true });
}

/** Wait until a stack's Storage answers after a reset (it restarts with the database). */
async function storageReady(stack) {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${stack.apiUrl}/storage/v1/bucket`, { headers: { apikey: stack.serviceKey, Authorization: `Bearer ${stack.serviceKey}` } });
      if (r.ok) return;
    } catch { /* restarting */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("storage did not come back");
}

const opts = { auth: { persistSession: false, autoRefreshToken: false } };

/** Synthetic people on a stack: email/password users (optionally with a custom:platform identity). */
export async function makePerson(stack, { email, globalId = null }) {
  const admin = createClient(stack.apiUrl, stack.serviceKey, opts);
  const password = `fixture-${Math.random().toString(36).slice(2)}-pw`;
  const created = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (created.error) throw created.error;
  const id = created.data.user.id;
  if (globalId) {
    const data = JSON.stringify({ sub: globalId, email, email_verified: true });
    psql(stack.dbUrl, `insert into auth.identities (id, user_id, identity_data, provider, provider_id, last_sign_in_at, created_at, updated_at)
      values (gen_random_uuid(), '${id}', ${sqlLiteral(data)}::jsonb, 'custom:platform', ${sqlLiteral(globalId)}, now(), now(), now())`);
  }
  return { id, email, password, globalId };
}

export async function signInPerson(stack, person, schema = "public") {
  const client = createClient(stack.apiUrl, stack.anonKey, { ...opts, db: { schema } });
  const res = await client.auth.signInWithPassword({ email: person.email, password: person.password });
  if (res.error) throw res.error;
  return client;
}

export async function makeGuestClient(stack, schema = "public") {
  const client = createClient(stack.apiUrl, stack.anonKey, { ...opts, db: { schema } });
  const res = await client.auth.signInAnonymously();
  if (res.error) throw res.error;
  return { id: res.data.user.id, client };
}

const today = () => new Date().toISOString().slice(0, 10);

/** Load the SOURCE stack with the synthetic content, image files and people (after resetSource). */
export async function loadSource() {
  const src = sourceStack();
  await storageReady(src);
  const games = syntheticGames(today(), src.apiUrl);
  const docs = games.map((g) => JSON.stringify(Object.fromEntries(GAMES_COLUMNS.map((c) => [c, g[c]]))));
  mkdirSync(RUNTIME, { recursive: true });
  const docFile = path.join(RUNTIME, "source-fixture-games.jsonl");
  writeFileSync(docFile, docs.join("\n") + "\n");
  psqlScript(src.dbUrl, `
    begin;
    create temp table incoming (doc jsonb) on commit drop;
    \\copy incoming (doc) from '${docFile}' with (format csv, quote e'\\x01', delimiter e'\\x02')
    alter table public.games disable trigger user;
    insert into public.games (${GAMES_COLUMNS.join(", ")})
      select ${GAMES_COLUMNS.map((c) => `r.${c}`).join(", ")} from incoming, jsonb_populate_record(null::public.games, doc) r;
    alter table public.games enable trigger user;
    commit;`);

  // The synthetic image files, uploaded to the source's own wtf-images bucket (fixture setup only).
  const auth = { apikey: src.serviceKey, Authorization: `Bearer ${src.serviceKey}` };
  const bucket = await fetch(`${src.apiUrl}/storage/v1/bucket`, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ id: "wtf-images", name: "wtf-images", public: true }) });
  if (!bucket.ok && bucket.status !== 409 && !(await bucket.text()).includes("already exists")) throw new Error(`source bucket: HTTP ${bucket.status}`);
  for (const [name, bytes] of syntheticAssets()) {
    const type = name.endsWith(".svg") ? "image/svg+xml" : "image/png";
    const r = await fetch(`${src.apiUrl}/storage/v1/object/wtf-images/${name}`, { method: "POST", headers: { ...auth, "Content-Type": type, "x-upsert": "true" }, body: bytes });
    if (!r.ok) throw new Error(`source upload ${name}: HTTP ${r.status}`);
  }

  // Made-up people with PERSONAL rows that must never move.
  const beta = await makePerson(src, { email: "beta.fixture@example.test" });
  const member = await makePerson(src, { email: "member.fixture@example.test", globalId: "user_FIXTUREMEMBER000000000001" });
  const adminP = await makePerson(src, { email: "admin.fixture@example.test", globalId: "user_FIXTUREADMIN0000000000001" });
  const guest = await makeGuestClient(src);
  psqlScript(src.dbUrl, `
    insert into public.players (id, email, is_guest) values
      ('${beta.id}', 'beta.fixture@example.test', false), ('${member.id}', 'member.fixture@example.test', false),
      ('${adminP.id}', 'admin.fixture@example.test', false), ('${guest.id}', null, true);
    insert into public.accounts (user_id, global_user_id) values ('${member.id}', '${member.globalId}'), ('${adminP.id}', '${adminP.globalId}');
    insert into public.admins (user_id) values ('${adminP.id}');
    insert into public.game_records (player_id, puzzle_id, game_date, theme_title, score, total_questions, answers, completed, completed_at)
      select p, 'fx-001', g.date, 'personal', 2, 3, '[{"index":0,"correct":true},{"index":1,"correct":true},{"index":2,"correct":false}]'::jsonb, true, now()
        from unnest(array['${beta.id}','${member.id}','${guest.id}']::uuid[]) p, public.games g where g.id = 'fx-001';
    insert into public.player_stats (player_id, total_played, total_correct, total_questions) values ('${beta.id}', 1, 2, 3), ('${guest.id}', 1, 2, 3);
    insert into public.puzzle_favorites (player_id, puzzle_id) values ('${guest.id}', 'fx-001'), ('${member.id}', 'fx-003');`);
  return { games: games.length, assets: syntheticAssets().size, people: 4 };
}

/** Synthetic other-game people on the destination: Rainbow-only, Cluevoyance-only, and one in both. */
export async function addDestSentinels() {
  const dst = destStack();
  await storageReady(dst);
  const rainbow = await makePerson(dst, { email: "rainbow.only@example.test", globalId: "user_SENTINELRAINBOW0000000001" });
  const clue = await makePerson(dst, { email: "clue.only@example.test", globalId: "user_SENTINELCLUE000000000001" });
  const shared = await makePerson(dst, { email: "shared.person@example.test", globalId: "user_SENTINELSHARED0000000001" });
  psqlScript(dst.dbUrl, `
    insert into public.accounts (user_id, global_user_id, display_name) values
      ('${rainbow.id}', '${rainbow.globalId}', 'Rainbow Sentinel'), ('${shared.id}', '${shared.globalId}', 'Shared Sentinel');
    insert into public.rainbow_scores (user_id, puzzle_date, score) values
      ('${rainbow.id}', '2026-11-01', 7), ('${shared.id}', '2026-11-01', 5), ('${shared.id}', '2026-11-02', 6);
    insert into cluevoyance.accounts (user_id, global_user_id) values ('${clue.id}', '${clue.globalId}'), ('${shared.id}', '${shared.globalId}');
    insert into cluevoyance.scores (user_id, puzzle_date, score) values ('${clue.id}', '2026-11-01', 3), ('${shared.id}', '2026-11-03', 4);`);
  return { rainbow, clue, shared };
}

function secretFile(name, value) {
  const file = path.join(TARGETS, name);
  rmSync(file, { force: true });
  writeFileSync(file, value + "\n", { mode: 0o600 });
  chmodSync(file, 0o600);
  return file;
}

const dbOf = (url) => { const u = new URL(url); return { host: u.hostname, port: Number(u.port), database: u.pathname.slice(1), user: decodeURIComponent(u.username), sslmode: "disable" }; };

/** The destination target alone (the synthetic preview needs no source stack). */
export function writeDestTarget() {
  mkdirSync(TARGETS, { recursive: true, mode: 0o700 });
  const dst = destStack();
  const destination = {
    role: "destination", label: "fixture-destination", db: dbOf(dst.dbUrl), password_file: secretFile("destination.password", decodeURIComponent(new URL(dst.dbUrl).password)),
    storage_origin: dst.apiUrl, service_key_file: secretFile("destination.service-key", dst.serviceKey), anon_key: dst.anonKey,
    expect_tables: ["public.accounts", "public.rainbow_scores", "cluevoyance.accounts"],
  };
  writeFileSync(path.join(TARGETS, "destination.json"), JSON.stringify(destination, null, 2) + "\n", { mode: 0o600 });
  return path.join(TARGETS, "destination.json");
}

/** The ISOLATED auth fixture's target (an auth project serving WTF alone). */
export function writeIsoTarget() {
  mkdirSync(TARGETS, { recursive: true, mode: 0o700 });
  const iso = isoStack();
  const target = {
    role: "destination", label: "fixture-isolated", db: dbOf(iso.dbUrl), password_file: secretFile("isolated.password", decodeURIComponent(new URL(iso.dbUrl).password)),
    storage_origin: iso.apiUrl, service_key_file: secretFile("isolated.service-key", iso.serviceKey), anon_key: iso.anonKey,
    // Proof of identity for an isolated project: Supabase's own Storage table (no other game here to name).
    expect_tables: ["storage.objects"],
  };
  writeFileSync(path.join(TARGETS, "isolated.json"), JSON.stringify(target, null, 2) + "\n", { mode: 0o600 });
  return path.join(TARGETS, "isolated.json");
}

/** Target files for the two local stacks (local demo credentials, files 0600 under .runtime/). */
export function writeTargets() {
  mkdirSync(TARGETS, { recursive: true, mode: 0o700 });
  const src = sourceStack();
  const dst = destStack();
  const db = (url) => { const u = new URL(url); return { host: u.hostname, port: Number(u.port), database: u.pathname.slice(1), user: decodeURIComponent(u.username), sslmode: "disable" }; };
  const source = { role: "source", label: "fixture-source", db: db(src.dbUrl), password_file: secretFile("source.password", decodeURIComponent(new URL(src.dbUrl).password)), storage_origin: src.apiUrl };
  const destination = {
    role: "destination", label: "fixture-destination", db: db(dst.dbUrl), password_file: secretFile("destination.password", decodeURIComponent(new URL(dst.dbUrl).password)),
    storage_origin: dst.apiUrl, service_key_file: secretFile("destination.service-key", dst.serviceKey), anon_key: dst.anonKey,
    expect_tables: ["public.accounts", "public.rainbow_scores", "cluevoyance.accounts"],
  };
  writeFileSync(path.join(TARGETS, "source.json"), JSON.stringify(source, null, 2) + "\n", { mode: 0o600 });
  writeFileSync(path.join(TARGETS, "destination.json"), JSON.stringify(destination, null, 2) + "\n", { mode: 0o600 });
  return { source: path.join(TARGETS, "source.json"), destination: path.join(TARGETS, "destination.json") };
}

async function main() {
  const cmd = process.argv[2];
  const start = (prep, workdir) => { prep(); supabaseCli(["start", "--workdir", workdir, "-x", EXCLUDED_SERVICES]); };
  switch (cmd) {
    case "src-start": start(prepareSrcWorkdir, SRC_WORKDIR); break;
    case "src-reset": resetSource(); break;
    case "src-stop": supabaseCli(["stop", "--workdir", SRC_WORKDIR]); break;
    case "src-load": console.log(JSON.stringify(await loadSource())); break;
    case "dest-start": start(prepareDestWorkdir, DEST_WORKDIR); break;
    case "dest-reset": resetDest(); break;
    case "dest-stop": supabaseCli(["stop", "--workdir", DEST_WORKDIR]); break;
    case "dest-sentinels": await addDestSentinels(); console.log("sentinels added"); break;
    case "iso-start": start(prepareIsoWorkdir, ISO_WORKDIR); break;
    case "iso-reset": resetIso(); break;
    case "iso-stop": supabaseCli(["stop", "--workdir", ISO_WORKDIR]); break;
    case "targets": console.log(JSON.stringify(writeTargets(), null, 1)); break;
    case "status": console.log(JSON.stringify({ source: sourceStack().apiUrl, destination: destStack().apiUrl })); break;
    default: throw new Error("usage: fixture.mjs src-start|src-reset|src-stop|src-load|dest-start|dest-reset|dest-stop|dest-sentinels|targets|status");
  }
}
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main().then(() => process.exit(0), (e) => { console.error(`\n${e.message}\n`); process.exit(1); });
