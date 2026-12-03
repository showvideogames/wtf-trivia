#!/usr/bin/env node
/**
 * The two disposable local stacks of the staging-move rehearsal.
 *
 *   node tools/staging-move/fixture.mjs dest-start     start the DESTINATION fixture stack (ports 557xx)
 *   node tools/staging-move/fixture.mjs dest-reset     back to the bare shared fixture (no wtf schema)
 *   node tools/staging-move/fixture.mjs dest-stop
 *   node tools/staging-move/fixture.mjs dest-status    API/DB URLs and local demo keys as JSON
 *   node tools/staging-move/fixture.mjs dest-sentinels add the synthetic other-game people and rows
 *   node tools/staging-move/fixture.mjs source-load    turn the repo's local stack (556xx) into the SOURCE
 *                                                      fixture: synthetic games, assets and people
 *
 * SOURCE = the repo's own local stack (`npm run db:start`), with its seed puzzles
 * replaced by tools/staging-move/synthetic.mjs (run `npm run db:reset` afterwards
 * to get the seed back). DESTINATION = a second local stack built from
 * supabase/staging-move/dest-fixture/ in .runtime/staging-move/dest (git-ignored):
 * shared auth, Rainbow/Cluevoyance sentinels, storage on, `wtf` exposed.
 * Both refuse anything that is not loopback.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";
import { assertLoopback, psql, psqlScript, sqlLiteral, GAMES_COLUMNS } from "./lib.mjs";
import { syntheticAssets, syntheticGames } from "./synthetic.mjs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const RUNTIME = path.join(ROOT, ".runtime/staging-move");
export const DEST_WORKDIR = path.join(RUNTIME, "dest");
export const SOURCE_ASSETS = path.join(RUNTIME, "source-assets");

const EXCLUDED_SERVICES = "realtime,imgproxy,edge-runtime,logflare,vector,supavisor,studio";

function supabaseCli(args, opts = {}) {
  return execFileSync("npx", ["supabase", ...args], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", opts.quiet ? "ignore" : "inherit"], maxBuffer: 64 * 1024 * 1024 });
}

function statusOf(workdirArgs) {
  const out = supabaseCli(["status", "-o", "json", ...workdirArgs], { quiet: true });
  const json = JSON.parse(out.slice(out.indexOf("{")));
  const cfg = { apiUrl: json.API_URL, dbUrl: json.DB_URL, anonKey: json.ANON_KEY, serviceKey: json.SERVICE_ROLE_KEY };
  assertLoopback(cfg.apiUrl, "API");
  assertLoopback(cfg.dbUrl, "database");
  return cfg;
}
export const sourceStack = () => statusOf([]);
export const destStack = () => statusOf(["--workdir", DEST_WORKDIR]);

export function prepareDestWorkdir() {
  const sb = path.join(DEST_WORKDIR, "supabase");
  rmSync(path.join(sb, "migrations"), { recursive: true, force: true });
  mkdirSync(path.join(sb, "migrations"), { recursive: true });
  copyFileSync(path.join(ROOT, "supabase/staging-move/dest-fixture/config.toml"), path.join(sb, "config.toml"));
  copyFileSync(path.join(ROOT, "supabase/staging-move/dest-fixture/studio_shared_fixture.sql"), path.join(sb, "migrations/0001_studio_shared_fixture.sql"));
}

/** Back to the bare shared fixture: the CLI re-runs the fixture migration on a fresh database. */
export function resetDest() {
  prepareDestWorkdir();
  supabaseCli(["db", "reset", "--workdir", DEST_WORKDIR], { quiet: true });
}

const opts = { auth: { persistSession: false, autoRefreshToken: false } };

/** Synthetic people on a stack: email/password users (optionally with a custom:platform identity) and guests. */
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

/** Replace the source stack's content with the synthetic fixture and add synthetic people with personal rows. */
export async function loadSource() {
  const src = sourceStack();
  const games = syntheticGames(today(), src.apiUrl.replace(/\/+$/, ""));
  const cols = GAMES_COLUMNS.filter((c) => psql(src.dbUrl, `select count(*) from information_schema.columns where table_schema='public' and table_name='games' and column_name='${c}'`) === "1");
  // The optional columns the hosted project has from loose files.
  psql(src.dbUrl, "alter table public.games add column if not exists wide_image text; alter table public.games add column if not exists silhouette_image text;");
  const allCols = GAMES_COLUMNS.filter((c) => cols.includes(c) || c === "wide_image" || c === "silhouette_image");
  const docs = games.map((g) => JSON.stringify(Object.fromEntries(allCols.map((c) => [c, g[c]]))));
  mkdirSync(RUNTIME, { recursive: true });
  const docFile = path.join(RUNTIME, "source-fixture-games.jsonl");
  writeFileSync(docFile, docs.join("\n") + "\n");
  psqlScript(src.dbUrl, `
    begin;
    -- The seed's demo puzzles and everything that hangs off them go: the source
    -- fixture holds ONLY the synthetic fx- rows (run npm run db:reset to undo).
    delete from public.puzzle_favorites; delete from public.game_records; delete from public.player_stats;
    delete from public.guest_handoffs; delete from public.admins; delete from public.accounts; delete from public.players;
    delete from public.puzzle_stats; delete from public.puzzle_favorite_counts;
    delete from auth.users;
    delete from public.games;
    create temp table incoming (doc jsonb) on commit drop;
    \\copy incoming (doc) from '${docFile}' with (format csv, quote e'\\x01', delimiter e'\\x02')
    alter table public.games disable trigger user;
    insert into public.games (${allCols.join(", ")})
      select ${allCols.map((c) => `r.${c}`).join(", ")} from incoming, jsonb_populate_record(null::public.games, doc) r;
    alter table public.games enable trigger user;
    commit;`);

  // Synthetic assets as files plus the bucket listing in the format of `tools/hosted.mjs export`.
  rmSync(SOURCE_ASSETS, { recursive: true, force: true });
  const listing = [];
  for (const [name, bytes] of syntheticAssets()) {
    const file = path.join(SOURCE_ASSETS, "wtf-images", name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, bytes);
    listing.push(JSON.stringify({ name, size: bytes.length, created_at: "2026-01-02 03:04:05+00" }));
  }
  writeFileSync(path.join(SOURCE_ASSETS, "storage-objects.jsonl"), listing.join("\n") + "\n");

  // Synthetic people with PERSONAL rows that must never move: an old email/password
  // beta user, a guest, a member, an admin. Plays and favorites on fixture puzzles.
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
  return { games: games.length, assets: listing.length, people: 4 };
}

/** Synthetic other-game people on the destination: one Rainbow-only, one Cluevoyance-only, one in both and later in WTF. */
export async function addDestSentinels() {
  const dst = destStack();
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
  writeFileSync(path.join(RUNTIME, "dest-sentinels.json"), JSON.stringify({ rainbow, clue, shared }, null, 2));
  return { rainbow, clue, shared };
}

async function main() {
  const cmd = process.argv[2];
  switch (cmd) {
    case "dest-start":
      prepareDestWorkdir();
      supabaseCli(["start", "--workdir", DEST_WORKDIR, "-x", EXCLUDED_SERVICES]);
      console.log(JSON.stringify(destStack(), null, 1));
      return;
    case "dest-reset":
      resetDest();
      return;
    case "dest-stop":
      supabaseCli(["stop", "--workdir", DEST_WORKDIR]);
      return;
    case "dest-status":
      console.log(JSON.stringify(destStack(), null, 1));
      return;
    case "dest-sentinels":
      console.log(JSON.stringify(await addDestSentinels(), null, 1));
      return;
    case "source-load":
      console.log(JSON.stringify(await loadSource(), null, 1));
      return;
    default:
      throw new Error("usage: fixture.mjs dest-start | dest-reset | dest-stop | dest-status | dest-sentinels | source-load");
  }
}
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main().then(() => process.exit(0), (e) => { console.error(`\n${e.message}\n`); process.exit(1); });
