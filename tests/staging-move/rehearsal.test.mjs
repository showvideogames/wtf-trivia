// The WTF staging move, rehearsed end to end on two LOCAL stacks with
// SYNTHETIC content and made-up people (supabase/staging-move/README.md):
//
//   source       the repo's own stack (npm run db:start), reloaded with the fx- fixture
//   destination  the shared-studio fixture stack (node tools/staging-move/fixture.mjs dest-start)
//
// npm run test:staging-move. Run `npm run db:reset` afterwards for the seed.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";
import {
  addDestSentinels, destStack, loadSource, makeGuestClient, makePerson, resetDest, signInPerson, sourceStack, RUNTIME, SOURCE_ASSETS,
} from "../../tools/staging-move/fixture.mjs";
import {
  buildAssetManifest, diffSnapshots, exportContent, install, isolationSnapshot, rebase, rollback, runImport, schemaObjectCount, uploadAssets, verifyAssets, verifyContent,
} from "../../tools/staging-move/move.mjs";
import { GAMES_COLUMNS, fingerprintSql, psql, sha256 } from "../../tools/staging-move/lib.mjs";
import puzzleHandler, { clearShellCache, loadPreviewGame, loadQuizSlugs } from "../../api/puzzle.js";
import shareHandler from "../../api/share.js";
import { resultCode } from "../../src/shareLink.js";

let S, D, sentinels, iso0, src0;
const OUT = path.join(RUNTIME, "rehearsal-export");
const today = new Date().toISOString().slice(0, 10);
const opts = { auth: { persistSession: false, autoRefreshToken: false } };
const anonWtf = () => createClient(D.apiUrl, D.anonKey, { ...opts, db: { schema: "wtf" } });
const count = (db, table, where = "true") => Number(psql(db, `select count(*) from ${table} where ${where}`));

/** Everything at the SOURCE that must never change: content and every personal row. */
function sourceSnapshot() {
  const personal = ["auth.users", "auth.identities", "public.players", "public.game_records", "public.player_stats", "public.puzzle_favorites",
    "public.accounts", "public.admins", "public.puzzle_stats", "public.puzzle_favorite_counts"];
  const snap = { content: JSON.parse(psql(S.dbUrl, fingerprintSql("public", GAMES_COLUMNS))).content_fingerprint };
  for (const t of personal) snap[t] = psql(S.dbUrl, `select count(*) || ':' || coalesce(md5(string_agg(md5(x::text), '|' order by md5(x::text))), 'empty') from ${t} x`);
  return snap;
}

function fakeRes() {
  return { statusCode: 0, headers: {}, body: null, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end(b = "") { this.body = b; } };
}
const SHELL = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
const shellThenNetwork = async (url, init) => (String(url).includes("/index.html") ? new Response(SHELL, { status: 200, headers: { "content-type": "text/html" } }) : fetch(url, init));

before(async () => {
  S = sourceStack();
  D = destStack();
  process.env.WTF_MOVE_DEST_SERVICE_KEY = D.serviceKey;
  await loadSource();
  resetDest();
  sentinels = await addDestSentinels();
  iso0 = isolationSnapshot(D.dbUrl);
  src0 = sourceSnapshot();
  rmSync(OUT, { recursive: true, force: true });
});

test("export: only the allow-listed games columns, and a column the allow-list does not know stops it", () => {
  const r = exportContent({ sourceDb: S.dbUrl, out: OUT });
  assert.equal(r.rows, 8);
  assert.equal(r.columns, GAMES_COLUMNS.length);
  psql(S.dbUrl, "alter table public.games add column zz_unlisted text");
  try {
    assert.throws(() => exportContent({ sourceDb: S.dbUrl, out: path.join(RUNTIME, "never") }), /allow-list does not know: zz_unlisted/);
  } finally {
    psql(S.dbUrl, "alter table public.games drop column zz_unlisted");
  }
  assert.throws(() => exportContent({ sourceDb: "postgresql://postgres:x@db.example.com:5432/postgres", out: OUT }), /not a loopback/);
});

test("export files hold no personal data: no fixture email, no auth user id", () => {
  const files = readFileSync(path.join(OUT, "games.jsonl"), "utf8") + readFileSync(path.join(OUT, "manifest.json"), "utf8");
  for (const email of ["beta.fixture@", "member.fixture@", "admin.fixture@"]) assert.ok(!files.includes(email), email);
  for (const id of psql(S.dbUrl, "select id from auth.users").split("\n").filter(Boolean)) assert.ok(!files.includes(id), "auth user id in export");
});

test("assets: the manifest checks every file and refuses unlisted, missing and badly named ones", () => {
  const r = buildAssetManifest({ srcDir: SOURCE_ASSETS, listing: path.join(SOURCE_ASSETS, "storage-objects.jsonl"), out: OUT });
  assert.equal(r.objects, 8);
  const tmp = mkdtempSync(path.join(os.tmpdir(), "wtf-assets-"));
  try {
    cpSync(SOURCE_ASSETS, tmp, { recursive: true });
    const listing = path.join(tmp, "storage-objects.jsonl");
    writeFileSync(path.join(tmp, "wtf-images/fx/stray.png"), "x");
    assert.throws(() => buildAssetManifest({ srcDir: tmp, listing, out: tmp }), /stray\.png: file present but not in the bucket listing/);
    unlinkSync(path.join(tmp, "wtf-images/fx/stray.png"));
    unlinkSync(path.join(tmp, "wtf-images/fx/wide-fjord.png"));
    assert.throws(() => buildAssetManifest({ srcDir: tmp, listing, out: tmp }), /wide-fjord\.png: listed but no file/);
    writeFileSync(listing, JSON.stringify({ name: "../escape.png", size: 1 }) + "\n");
    assert.throws(() => buildAssetManifest({ srcDir: tmp, listing, out: tmp }), /\.\.\/escape\.png/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("install: adds wtf, leaves every other game, auth user and policy as it was, and refuses to run twice", () => {
  const r = install({ destDb: D.dbUrl });
  assert.equal(r.other_games_unchanged, true);
  assert.deepEqual(diffSnapshots(iso0, isolationSnapshot(D.dbUrl)), []);
  assert.throws(() => install({ destDb: D.dbUrl }), /already has objects/);
  // No name collision: Rainbow's same-named functions and table are untouched and distinct.
  assert.equal(psql(D.dbUrl, "select public.ensure_account()"), "rainbow-sentinel");
  assert.equal(count(D.dbUrl, "pg_policies", "schemaname = 'storage' and policyname like 'wtf\\_images\\_%'"), 4);
});

test("dry run: reports the plan and writes nothing", () => {
  const r = runImport({ dir: OUT, destDb: D.dbUrl, apply: false });
  assert.equal(r.mode, "dry-run");
  assert.equal(r.inserted, 8);
  assert.equal(r.matches_manifest, true);
  assert.equal(count(D.dbUrl, "wtf.games"), 0);
});

test("import: ids, slugs, dates, statuses, drafts, archive and timestamps arrive exactly", () => {
  const r = runImport({ dir: OUT, destDb: D.dbUrl, apply: true });
  assert.equal(r.inserted, 8);
  assert.equal(r.matches_manifest, true);
  const v = verifyContent({ dir: OUT, destDb: D.dbUrl });
  assert.deepEqual(v.failures, []);
  assert.equal(v.destination.legacy_checked, true);
  const row = (db, schema) => psql(db, `select jsonb_agg(to_jsonb(g) order by id)::text from ${schema}.games g`);
  assert.deepEqual(JSON.parse(row(D.dbUrl, "wtf")), JSON.parse(row(S.dbUrl, "public")));
  assert.equal(psql(D.dbUrl, "select status || '|' || date || '|' || coalesce(slug, '-') from wtf.games where id = 'fx-007'"), "draft||-");
  assert.equal(psql(D.dbUrl, "select status from wtf.games where id = 'fx-008'"), "retired");
});

test("repeat import: identical rows are skipped and nothing changes", () => {
  const before = JSON.parse(psql(D.dbUrl, fingerprintSql("wtf", GAMES_COLUMNS))).content_fingerprint;
  const r = runImport({ dir: OUT, destDb: D.dbUrl, apply: true });
  assert.equal(r.inserted, 0);
  assert.equal(r.unchanged, 8);
  assert.equal(JSON.parse(psql(D.dbUrl, fingerprintSql("wtf", GAMES_COLUMNS))).content_fingerprint, before);
});

test("a differing destination row, a tampered file or an unknown key stops the import and writes nothing", () => {
  const fp = () => JSON.parse(psql(D.dbUrl, fingerprintSql("wtf", GAMES_COLUMNS))).content_fingerprint;
  const before = fp();
  const original = psql(D.dbUrl, "select theme_title from wtf.games where id = 'fx-002'");
  psql(D.dbUrl, "alter table wtf.games disable trigger user; update wtf.games set theme_title = 'FIXTURE: edited at destination' where id = 'fx-002'; alter table wtf.games enable trigger user;");
  try {
    assert.throws(() => runImport({ dir: OUT, destDb: D.dbUrl, apply: true }), /DIFFERENT content for: fx-002/);
  } finally {
    psql(D.dbUrl, `alter table wtf.games disable trigger user; update wtf.games set theme_title = $t$${original}$t$ where id = 'fx-002'; alter table wtf.games enable trigger user;`);
  }
  assert.equal(fp(), before);

  const tmp = mkdtempSync(path.join(os.tmpdir(), "wtf-export-"));
  try {
    cpSync(OUT, tmp, { recursive: true });
    const manifestFile = path.join(tmp, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
    const lines = readFileSync(path.join(tmp, "games.jsonl"), "utf8").trim().split("\n");
    const rewrite = (docs) => {
      writeFileSync(path.join(tmp, "games.jsonl"), docs.join("\n") + "\n");
      manifest.games_jsonl_sha256 = sha256(readFileSync(path.join(tmp, "games.jsonl")));
      writeFileSync(manifestFile, JSON.stringify(manifest));
    };
    writeFileSync(path.join(tmp, "games.jsonl"), lines.join("\n") + "\nX\n");
    assert.throws(() => runImport({ dir: tmp, destDb: D.dbUrl, apply: false }), /does not match its manifest/);
    rewrite(lines.map((l, i) => (i === 0 ? JSON.stringify({ ...JSON.parse(l), theme_title: "tampered" }) : l)));
    assert.throws(() => runImport({ dir: tmp, destDb: D.dbUrl, apply: true }), /do not match the manifest fingerprint after typing: fx-001/);
    rewrite(lines.map((l, i) => (i === 0 ? JSON.stringify({ ...JSON.parse(l), email: "nobody@example.test" }) : l)));
    assert.throws(() => runImport({ dir: tmp, destDb: D.dbUrl, apply: true }), /keys outside the allow-list: email/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  assert.equal(fp(), before);
});

test("assets: upload, byte-for-byte check through the public URL, repeat upload is a no-op", async () => {
  const up = await uploadAssets({ dir: OUT, srcDir: SOURCE_ASSETS, destApi: D.apiUrl });
  assert.equal(up.uploaded, 8);
  const again = await uploadAssets({ dir: OUT, srcDir: SOURCE_ASSETS, destApi: D.apiUrl });
  assert.deepEqual(again, { uploaded: 0, already_identical: 8 });
  const v = await verifyAssets({ dir: OUT, destApi: D.apiUrl });
  assert.deepEqual(v.failures, []);
  assert.deepEqual(v.unreferenced, ["fx/orphan-unused.svg"]);
});

test("isolation: after install, import and assets every other game's rows, auth users, buckets and policies are unchanged", () => {
  assert.deepEqual(diffSnapshots(iso0, isolationSnapshot(D.dbUrl)), []);
});

test("control: why game-local code must not delete the auth user (the old behaviour, inside BEGIN … ROLLBACK)", () => {
  // The source functions end with `delete from auth.users where id = …`. In a
  // shared project that one statement cascades into the other games' rows.
  const out = psql(D.dbUrl, `begin;
    delete from auth.users where id = '${sentinels.shared.id}';
    select (select count(*) from public.accounts where user_id = '${sentinels.shared.id}') || '|' ||
           (select count(*) from public.rainbow_scores where user_id = '${sentinels.shared.id}') || '|' ||
           (select count(*) from cluevoyance.scores where user_id = '${sentinels.shared.id}');
    rollback;`);
  assert.equal(out.split("\n").filter((l) => l.includes("|")).pop(), "0|0|0", "the old delete would have erased Rainbow and Cluevoyance rows");
  assert.deepEqual(diffSnapshots(iso0, isolationSnapshot(D.dbUrl)), [], "rolled back: nothing changed");
});

test("no personal data reached the destination, and the source still has all of it", () => {
  for (const t of ["players", "game_records", "player_stats", "puzzle_favorites", "accounts", "admins", "guest_handoffs", "puzzle_stats", "puzzle_favorite_counts"]) {
    assert.equal(count(D.dbUrl, `wtf.${t}`), 0, t);
  }
  assert.equal(count(D.dbUrl, "auth.users", "email like '%.fixture@example.test'"), 0);
  assert.deepEqual(sourceSnapshot(), src0);
});

test("daily, archive and the Data API: anonymous reads through the wtf schema", async () => {
  const { data, error } = await anonWtf().from("games").select("id,date,status,slug").eq("status", "published").order("date", { ascending: false });
  assert.equal(error, null);
  assert.equal(data.find((g) => g.date === today)?.id, "fx-005");
  assert.deepEqual(data.filter((g) => g.date < today).map((g) => g.id), ["fx-004", "fx-003", "fx-002", "fx-001"]);
  // Without the schema setting the game would read Rainbow's `public`, which has no games table.
  const plain = await createClient(D.apiUrl, D.anonKey, opts).from("games").select("id").limit(1);
  assert.ok(plain.error, "public.games must not exist at the destination");
});

test("puzzle, quiz and share links resolve against the destination with the preserved ids and slugs", async () => {
  const env = { SUPABASE_URL: D.apiUrl, SUPABASE_ANON_KEY: D.anonKey, SUPABASE_DB_SCHEMA: "wtf" };
  const game = await loadPreviewGame("fx-004", { env, withQuestionCount: true });
  assert.equal(game.themeTitle, "FIXTURE: Picture Quiz");
  assert.equal(game.questionCount, 2);
  const slugs = await loadQuizSlugs({ env });
  assert.equal(slugs.get("fx-001"), "fixture-zorblax-or-fjord");
  assert.equal(slugs.get("fx-005"), "fixture-today");

  clearShellCache();
  const quiz = fakeRes();
  await puzzleHandler({ url: "/quiz/fixture-zorblax-or-fjord", query: {}, headers: { host: "localhost:5173" } }, quiz, { env, fetchImpl: shellThenNetwork });
  assert.equal(quiz.headers["x-puzzle-preview"], "puzzle");
  assert.match(quiz.body, /FIXTURE: Zorblax or Fjord\?/);

  clearShellCache();
  const unreleased = fakeRes();
  await puzzleHandler({ url: "/puzzle/fx-006", query: { id: "fx-006" }, headers: { host: "localhost:5173" } }, unreleased, { env, fetchImpl: shellThenNetwork });
  assert.equal(unreleased.headers["x-puzzle-preview"], "site", "tomorrow's quiz must not preview");
  assert.ok(!unreleased.body.includes("Tomorrow (unreleased"));

  clearShellCache();
  const code = resultCode("fx-001", [{ correct: true }, { correct: false }, { correct: true }]);
  const share = fakeRes();
  await shareHandler({ url: `/s/${code}`, query: { code }, headers: { host: "localhost:5173" } }, share, { env, fetchImpl: shellThenNetwork });
  assert.equal(share.headers["x-share-preview"], "result");
  assert.match(share.body, /2\/3|2 out of 3|FIXTURE/);
});

let guestA;
test("guest: plays, finishes, favorites and sees only its own rows", async () => {
  guestA = await makeGuestClient(D, "wtf");
  const c = guestA.client;
  assert.equal((await c.from("players").insert({ id: guestA.id, email: null, is_guest: true })).error, null);
  const ins = await c.from("game_records").insert({ player_id: guestA.id, puzzle_id: "fx-005", game_date: today, theme_title: "t", score: 0, total_questions: 3, answers: [], completed: false });
  assert.equal(ins.error, null);
  const answers = [{ index: 0, choice: "B", correct: true }, { index: 1, choice: "A", correct: true }, { index: 2, choice: "A", correct: false }];
  const fin = await c.rpc("complete_my_game", { _puzzle_id: "fx-005", _answers: answers, _score: 2 });
  assert.equal(fin.error, null);
  assert.equal(fin.data.stats.total_played, 1);
  assert.equal((await c.rpc("set_puzzle_favorite", { target_puzzle_id: "fx-005", favorite: true })).error, null);
  const crowd = await anonWtf().from("puzzle_stats").select("total_finished").eq("puzzle_id", "fx-005").single();
  assert.equal(crowd.data.total_finished, 1);
  const other = await makeGuestClient(D, "wtf");
  const peek = await other.client.from("game_records").select("id");
  assert.deepEqual(peek.data, []);
  // A guest is not an account and not an admin.
  assert.equal((await c.rpc("is_wtf_admin")).data, false);
});

test("member: a person who already plays Rainbow and Cluevoyance gets a WTF account without touching theirs", async () => {
  const c = await signInPerson(D, sentinels.shared, "wtf");
  const r = await c.rpc("ensure_account");
  assert.equal(r.error, null);
  assert.equal(r.data[0].outcome, "ok");
  assert.equal(psql(D.dbUrl, `select user_id from wtf.accounts where global_user_id = '${sentinels.shared.globalId}'`), sentinels.shared.id);
  const rainbow = await signInPerson(D, sentinels.shared, "public");
  assert.equal((await rainbow.rpc("ensure_account")).data, "rainbow-sentinel");
  assert.equal((await rainbow.from("accounts").select("display_name").single()).data.display_name, "Shared Sentinel");
  for (const k of ["public.accounts", "public.rainbow_scores", "cluevoyance.accounts", "cluevoyance.scores"]) assert.equal(isolationSnapshot(D.dbUrl)[k], iso0[k], k);
});

test("Studio: an admin reads every quiz and writes a draft; members, guests and anon cannot; images follow the same gate", async () => {
  const adminP = await makePerson(D, { email: "studio.admin@example.test", globalId: "user_FIXTURESTUDIOADMIN00000001" });
  const admin = await signInPerson(D, adminP, "wtf");
  assert.equal((await admin.rpc("ensure_account")).data[0].outcome, "ok");
  psql(D.dbUrl, `insert into wtf.admins (user_id) values ('${adminP.id}')`);
  assert.equal((await admin.rpc("is_wtf_admin")).data, true);
  const all = await admin.from("games").select("id,status");
  assert.equal(all.data.length, 8);
  assert.ok(all.data.some((g) => g.status === "draft"));
  const draft = { id: "fx-studio-probe", date: "", theme_title: "FIXTURE: Studio probe", category_a: "A", category_b: "B", status: "draft", questions: [] };
  assert.equal((await admin.from("games").insert(draft)).error, null);
  assert.equal((await admin.from("games").update({ theme_title: "FIXTURE: Studio probe, edited" }).eq("id", draft.id)).error, null);
  assert.equal((await admin.rpc("wtf_beta_editing")).error, null);

  const member = await signInPerson(D, sentinels.shared, "wtf");
  assert.ok((await member.from("games").insert({ ...draft, id: "fx-member-probe" })).error, "a member must not write content");
  assert.ok((await guestA.client.from("games").insert({ ...draft, id: "fx-guest-probe" })).error, "a guest must not write content");
  assert.ok((await anonWtf().from("games").insert({ ...draft, id: "fx-anon-probe" })).error, "anon must not write content");
  const upd = await member.from("games").update({ theme_title: "hijack" }).eq("id", "fx-001").select();
  assert.deepEqual(upd.data ?? [], []);

  const png = Buffer.from(readFileSync(path.join(SOURCE_ASSETS, "wtf-images/fx/wide-fjord.png")));
  const token = async (cl) => (await cl.auth.getSession()).data.session.access_token;
  const put = async (cl, bucket, name) => fetch(`${D.apiUrl}/storage/v1/object/${bucket}/${name}`, { method: "POST", headers: { apikey: D.anonKey, Authorization: `Bearer ${await token(cl)}`, "Content-Type": "image/png" }, body: png });
  assert.equal((await put(admin, "wtf-images", "studio/probe.png")).ok, true);
  assert.equal((await put(member, "wtf-images", "studio/member.png")).ok, false);
  assert.equal((await put(admin, "rainbow-images", "studio/not-ours.png")).ok, false, "a WTF admin has no write on another game's bucket");
  const del = await fetch(`${D.apiUrl}/storage/v1/object/wtf-images/studio/probe.png`, { method: "DELETE", headers: { apikey: D.anonKey, Authorization: `Bearer ${await token(admin)}` } });
  assert.equal(del.ok, true);
  assert.equal((await admin.from("games").delete().eq("id", draft.id)).error, null);
  assert.equal(count(D.dbUrl, "wtf.games"), 8);
  assert.deepEqual(verifyContent({ dir: OUT, destDb: D.dbUrl }).failures, []);
});

test("guest → account: 'Add my progress' moves WTF rows and keeps the shared auth user", async () => {
  const guest = await makeGuestClient(D, "wtf");
  await guest.client.from("players").insert({ id: guest.id, email: null, is_guest: true });
  await guest.client.from("game_records").insert({ player_id: guest.id, puzzle_id: "fx-001", game_date: "x", theme_title: "t", score: 0, total_questions: 3, answers: [], completed: false });
  await guest.client.rpc("complete_my_game", { _puzzle_id: "fx-001", _answers: [{ correct: true }, { correct: true }, { correct: true }], _score: 3 });
  const offer = await guest.client.rpc("offer_guest_history");
  assert.equal(offer.data[0].outcome, "ok");
  const member = await signInPerson(D, sentinels.shared, "wtf");
  const imp = await member.rpc("import_guest_history", { _code: offer.data[0].code });
  assert.equal(imp.error, null);
  assert.equal(imp.data[0].outcome, "imported");
  assert.equal(count(D.dbUrl, "wtf.game_records", `player_id = '${sentinels.shared.id}'`), 1);
  assert.equal(count(D.dbUrl, "wtf.players", `id = '${guest.id}'`), 0);
  assert.equal(count(D.dbUrl, "auth.users", `id = '${guest.id}'`), 1, "the shared auth user is the studio's to delete, not WTF's");
  for (const k of ["public.accounts", "public.rainbow_scores", "cluevoyance.accounts", "cluevoyance.scores"]) assert.equal(isolationSnapshot(D.dbUrl)[k], iso0[k], k);
});

test("delete account (game-local): WTF rows go; the auth user, Rainbow and Cluevoyance rows stay", async () => {
  const member = await signInPerson(D, sentinels.shared, "wtf");
  const r = await member.rpc("delete_my_account");
  assert.equal(r.error, null);
  assert.equal(r.data, true);
  for (const [t, col] of [["wtf.accounts", "user_id"], ["wtf.players", "id"], ["wtf.game_records", "player_id"], ["wtf.player_stats", "player_id"], ["wtf.puzzle_favorites", "player_id"]]) {
    assert.equal(count(D.dbUrl, t, `${col} = '${sentinels.shared.id}'`), 0, t);
  }
  assert.equal(count(D.dbUrl, "auth.users", `id = '${sentinels.shared.id}'`), 1);
  for (const k of ["public.accounts", "public.rainbow_scores", "cluevoyance.accounts", "cluevoyance.scores"]) assert.equal(isolationSnapshot(D.dbUrl)[k], iso0[k], k);
  // The same person can still use Rainbow with the same sign-in.
  const rainbow = await signInPerson(D, sentinels.shared, "public");
  assert.equal((await rainbow.from("rainbow_scores").select("score")).data.length, 2);
});

test("studio-level deletion of an auth user (the separate governed operation) leaves no WTF rows behind", async () => {
  const p = await makePerson(D, { email: "leaver@example.test", globalId: "user_FIXTURELEAVER0000000000001" });
  const c = await signInPerson(D, p, "wtf");
  await c.rpc("ensure_account");
  await c.from("game_records").insert({ player_id: p.id, puzzle_id: "fx-003", game_date: "x", theme_title: "t", score: 0, total_questions: 2, answers: [], completed: false });
  await c.rpc("complete_my_game", { _puzzle_id: "fx-003", _answers: [{ correct: true }, { correct: false }], _score: 1 });
  assert.equal(psql(D.dbUrl, "select total_finished from wtf.puzzle_stats where puzzle_id = 'fx-003'"), "1");
  psql(D.dbUrl, `delete from auth.users where id = '${p.id}'`);
  for (const [t, col] of [["wtf.accounts", "user_id"], ["wtf.players", "id"], ["wtf.game_records", "player_id"], ["wtf.player_stats", "player_id"]]) assert.equal(count(D.dbUrl, t, `${col} = '${p.id}'`), 0, t);
  assert.equal(psql(D.dbUrl, "select coalesce((select total_finished from wtf.puzzle_stats where puzzle_id = 'fx-003'), 0)"), "0");
});

test("optional URL rebase: dry run writes nothing; applied, it is exactly reversible", () => {
  const from = S.apiUrl.replace(/\/+$/, "");
  const to = D.apiUrl.replace(/\/+$/, "");
  const dry = rebase({ dir: OUT, destDb: D.dbUrl, from, to, apply: false });
  assert.equal(dry.reversible, true);
  assert.equal(dry.rows_with_old_origin_left, 0);
  assert.deepEqual(verifyContent({ dir: OUT, destDb: D.dbUrl }).failures, []);
  const applied = rebase({ dir: OUT, destDb: D.dbUrl, from, to, apply: true });
  assert.equal(applied.reversible, true);
  assert.equal(psql(D.dbUrl, "select header_image from wtf.games where id = 'fx-001'"), `${to}/storage/v1/object/public/wtf-images/fx/header-zorblax.svg`);
  assert.equal(psql(D.dbUrl, `select position('${from}' in questions::text) from wtf.games where id = 'fx-004'`), "0");
  assert.equal(psql(D.dbUrl, "select updated_at from wtf.games where id = 'fx-001'"), "2026-01-02 03:04:05.123456+00", "no trigger restamped it");
  // Undo, then the destination matches the export again.
  psql(D.dbUrl, `alter table wtf.games disable trigger user;
    update wtf.games set header_image = replace(header_image, '${to}/storage', '${from}/storage'), category_a_image = replace(category_a_image, '${to}/storage', '${from}/storage'),
      category_b_image = replace(category_b_image, '${to}/storage', '${from}/storage'), wide_image = replace(wide_image, '${to}/storage', '${from}/storage'),
      silhouette_image = replace(silhouette_image, '${to}/storage', '${from}/storage'), questions = replace(questions::text, '${to}/storage', '${from}/storage')::jsonb;
    alter table wtf.games enable trigger user;`);
  assert.deepEqual(verifyContent({ dir: OUT, destDb: D.dbUrl }).failures, []);
});

test("rollback: refuses while WTF player rows exist; with approval it removes everything WTF added and nothing else", async () => {
  await assert.rejects(rollback({ destDb: D.dbUrl, destApi: D.apiUrl }), /player\/play\/account rows/);
  const before = isolationSnapshot(D.dbUrl);
  const r = await rollback({ destDb: D.dbUrl, destApi: D.apiUrl, discardPlayers: true });
  assert.equal(r.wtf_objects_left, 0);
  assert.equal(r.wtf_files_left, 0);
  assert.equal(count(D.dbUrl, "storage.buckets", "id = 'wtf-images'"), 0);
  assert.equal(count(D.dbUrl, "pg_policies", "schemaname = 'storage' and policyname like 'wtf\\_%'"), 0);
  assert.deepEqual(diffSnapshots(before, isolationSnapshot(D.dbUrl)), []);
  for (const k of ["public.accounts", "public.rainbow_scores", "cluevoyance.accounts", "cluevoyance.scores", "storage.buckets(other)", "storage.policies(other)", "functions(other)"]) {
    assert.equal(isolationSnapshot(D.dbUrl)[k], iso0[k], k);
  }
  // The Data API stays healthy for the other games (the empty schema is still there).
  const health = await createClient(D.apiUrl, D.anonKey, opts).rpc("ensure_account");
  assert.notEqual(health.error?.code, "PGRST002");
});

test("the whole move repeats cleanly after a rollback, and the source never moved", async () => {
  assert.equal(schemaObjectCount(D.dbUrl), 0);
  install({ destDb: D.dbUrl });
  assert.equal(runImport({ dir: OUT, destDb: D.dbUrl, apply: true }).inserted, 8);
  assert.equal((await uploadAssets({ dir: OUT, srcDir: SOURCE_ASSETS, destApi: D.apiUrl })).uploaded, 8);
  assert.deepEqual(verifyContent({ dir: OUT, destDb: D.dbUrl }).failures, []);
  assert.deepEqual((await verifyAssets({ dir: OUT, destApi: D.apiUrl })).failures, []);
  assert.deepEqual(sourceSnapshot(), src0);
});
