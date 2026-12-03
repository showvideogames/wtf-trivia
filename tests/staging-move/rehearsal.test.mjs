// The WTF staging move, rehearsed end to end on two LOCAL fixture stacks with
// SYNTHETIC content and made-up people (supabase/staging-move/README.md):
//
//   source       supabase/staging-move/source-fixture (558xx): WTF's own shape, Storage on
//   destination  supabase/staging-move/dest-fixture (557xx): shared auth, other games' sentinels
//
// Start both first: node tools/staging-move/fixture.mjs src-start && … dest-start
// Then: npm run test:staging-move
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";
import {
  addDestSentinels, destStack, loadSource, makeGuestClient, makePerson, resetDest, resetSource, signInPerson, sourceStack, writeTargets, ROOT, RUNTIME,
} from "../../tools/staging-move/fixture.mjs";
import {
  checkDestination, cutoverCheck, diffSnapshots, downloadAssets, exportContent, install, isolationSnapshot, rebase, rollback, runImport, schemaObjectCount, undo,
  uploadAssets, verifyAssets, verifyContent,
} from "../../tools/staging-move/move.mjs";
import { loadTargetFile } from "../../tools/staging-move/target.mjs";
import { GAMES_COLUMNS, fingerprintSql, psql, sha256 } from "../../tools/staging-move/lib.mjs";
import { EXTERNAL_ORIGINAL, EXTERNAL_REVEAL, PROVENANCE_TEXT } from "../../tools/staging-move/synthetic.mjs";
import puzzleHandler, { clearShellCache, loadPreviewGame, loadQuizSlugs } from "../../api/puzzle.js";
import shareHandler from "../../api/share.js";
import { resultCode } from "../../src/shareLink.js";

let S, D, sentinels, iso0, src0, files, source, dest;
const RUN = path.join(RUNTIME, "rehearsal-run");
const today = new Date().toISOString().slice(0, 10);
const opts = { auth: { persistSession: false, autoRefreshToken: false } };
const anonWtf = () => createClient(D.apiUrl, D.anonKey, { ...opts, db: { schema: "wtf" } });
const count = (db, table, where = "true") => Number(psql(db, `select count(*) from ${table} where ${where}`));
const receipts = () => readdirSync(path.join(RUN, "receipts")).sort();
const receipt = (op) => path.join(RUN, "receipts", receipts().filter((f) => new RegExp(`^\\d{3}-${op}\\.json$`).test(f)).pop());
const destFp = () => JSON.parse(psql(D.dbUrl, fingerprintSql("wtf", GAMES_COLUMNS))).content_fingerprint;
const OTHERS = ["public.accounts", "public.rainbow_scores", "public.rainbow_leaderboard", "cluevoyance.accounts", "cluevoyance.scores"];

/** Everything at the SOURCE that must never change: content, every personal row, every stored file. */
function sourceSnapshot() {
  const tables = ["public.games", "auth.users", "auth.identities", "public.players", "public.game_records", "public.player_stats", "public.puzzle_favorites",
    "public.accounts", "public.admins", "public.puzzle_stats", "public.puzzle_favorite_counts"];
  const snap = {};
  for (const t of tables) snap[t] = psql(S.dbUrl, `select count(*) || ':' || coalesce(md5(string_agg(md5(x::text), '|' order by md5(x::text))), 'empty') from ${t} x`);
  snap["storage.objects"] = psql(S.dbUrl, "select count(*) || ':' || md5(string_agg(name || coalesce(metadata->>'eTag',''), '|' order by name)) from storage.objects");
  return snap;
}
function runBrowser(out) {
  try {
    execFileSync(process.execPath, [path.join(ROOT, "tools/staging-move/browser-check.mjs"), "--dest", files.destination, "--in", RUN, "--out", out], { cwd: ROOT, stdio: ["ignore", "ignore", "ignore"] });
  } catch { /* exit 2 = failed check; the report says why */ }
  return JSON.parse(readFileSync(out, "utf8"));
}
function fakeRes() {
  return { statusCode: 0, headers: {}, body: null, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end(b = "") { this.body = b; } };
}
const SHELL = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
const shellThenNetwork = async (url, init) => (String(url).includes("/index.html") ? new Response(SHELL, { status: 200, headers: { "content-type": "text/html" } }) : fetch(url, init));

before(async () => {
  resetSource();
  resetDest();
  S = sourceStack();
  D = destStack();
  await loadSource();
  sentinels = await addDestSentinels();
  files = writeTargets();
  source = loadTargetFile(files.source, "source");
  dest = loadTargetFile(files.destination, "destination");
  iso0 = isolationSnapshot(dest);
  src0 = sourceSnapshot();
  rmSync(RUN, { recursive: true, force: true });
});

// ------------------------------------------------------------ source: read-only, content only

test("export: one read-only snapshot of games only; no personal data in any file", () => {
  const r = exportContent({ source, out: RUN });
  assert.equal(r.rows, 8);
  assert.equal(r.assets_listed, 17);
  assert.deepEqual(r.absent_at_source, []);
  const all = ["games.jsonl", "manifest.json", "storage-objects.jsonl"].map((f) => readFileSync(path.join(RUN, f), "utf8")).join("\n");
  for (const email of ["beta.fixture@", "member.fixture@", "admin.fixture@"]) assert.ok(!all.includes(email), email);
  for (const id of psql(S.dbUrl, "select id from auth.users").split("\n").filter(Boolean)) assert.ok(!all.includes(id), "auth user id in the export");
  assert.equal(readdirSync(RUN).sort().join(","), "games.jsonl,manifest.json,storage-objects.jsonl");
});

test("the source connection cannot write: the tool refuses, and so does the server", () => {
  assert.throws(() => source.readOnly(["insert into public.games (id) values ('x')"]), /must start with SELECT/);
  // nextval() passes the SELECT-only filter but writes; the READ ONLY transaction stops it.
  assert.throws(() => source.readOnly(["select nextval('public.game_records_id_seq')"]), /read-only transaction/);
  assert.throws(() => source.write("select 1"), /write\(\) is for the destination/);
});

test("export refuses: a non-empty directory, an unknown column, a source passed as a destination", () => {
  assert.throws(() => exportContent({ source, out: RUN }), /not empty/);
  psql(S.dbUrl, "alter table public.games add column zz_unlisted text");
  try {
    assert.throws(() => exportContent({ source, out: path.join(RUNTIME, "never-written") }), /allow-list does not know: zz_unlisted/);
  } finally {
    psql(S.dbUrl, "alter table public.games drop column zz_unlisted");
  }
  assert.throws(() => loadTargetFile(files.source, "destination"), /needs a destination/);
});

test("download: unauthenticated GETs only, every file size- and etag-checked; reruns never overwrite", async () => {
  const r = await downloadAssets({ source, dir: RUN });
  assert.equal(r.downloaded, 17);
  assert.equal(r.etag_checked, 17);
  const again = await downloadAssets({ source, dir: RUN });
  assert.equal(again.downloaded, 0);
  assert.equal(again.already_present, 17);
  const f = path.join(RUN, "assets/wtf-images/fx/today-wide.png");
  const original = readFileSync(f);
  writeFileSync(f, Buffer.concat([original, Buffer.from("x")]));
  try {
    await assert.rejects(downloadAssets({ source, dir: RUN }), /exists with different content/);
  } finally {
    writeFileSync(f, original);
  }
  assert.deepEqual(sourceSnapshot(), src0, "the source did not move");
});

// ------------------------------------------------------------ destination: identity, install, import

test("destination identity: WTF's own project and a project without the expected tables are refused", () => {
  const t = JSON.parse(readFileSync(files.source, "utf8"));
  const spec = { ...t, role: "destination", label: "pretend-destination" };
  const tmp = path.join(RUNTIME, "targets", "pretend.json");
  writeFileSync(tmp, JSON.stringify(spec));
  assert.throws(() => checkDestination(loadTargetFile(tmp, "destination")), /public\.games: that is WTF's own \(source\) shape/);
  const wrong = { ...JSON.parse(readFileSync(files.destination, "utf8")), expect_tables: ["public.not_rainbow"] };
  writeFileSync(tmp, JSON.stringify(wrong));
  assert.throws(() => checkDestination(loadTargetFile(tmp, "destination")), /lacks public\.not_rainbow/);
  rmSync(tmp);
});

test("install: dry run writes nothing; applied, other games are untouched; a second install is refused", () => {
  assert.equal(install({ dest, dir: RUN, apply: false }).mode, "dry-run");
  assert.equal(schemaObjectCount(dest), 0);
  const r = install({ dest, dir: RUN, apply: true });
  assert.equal(r.other_games_unchanged, true);
  assert.deepEqual(diffSnapshots(iso0, isolationSnapshot(dest)), []);
  assert.throws(() => install({ dest, dir: RUN, apply: true }), /already has objects/);
  assert.equal(psql(D.dbUrl, "select public.ensure_account()"), "rainbow-sentinel");
});

test("import: dry run, then exact rows with a receipt; repeat is a no-op; conflicts and tampering write nothing", () => {
  assert.equal(runImport({ dest, dir: RUN, apply: false }).inserted, 8);
  assert.equal(count(D.dbUrl, "wtf.games"), 0);
  const r = runImport({ dest, dir: RUN, apply: true });
  assert.equal(r.inserted, 8);
  assert.equal(r.matches_manifest, true);
  assert.equal(JSON.parse(readFileSync(receipt("import"), "utf8")).inserted_rows.length, 8);
  const row = (db, schema) => psql(db, `select jsonb_agg((select jsonb_object_agg(k, v) from jsonb_each(to_jsonb(g)) e(k, v) where k = any(array[${GAMES_COLUMNS.map((c) => `'${c}'`).join(",")}])) order by id)::text from ${schema}.games g`);
  assert.deepEqual(JSON.parse(row(D.dbUrl, "wtf")), JSON.parse(row(S.dbUrl, "public")));
  const again = runImport({ dest, dir: RUN, apply: true });
  assert.equal(again.inserted, 0);
  assert.equal(again.receipt, undefined);

  const before = destFp();
  psql(D.dbUrl, "alter table wtf.games disable trigger user; update wtf.games set category_a = 'edited at destination' where id = 'fx-002'; alter table wtf.games enable trigger user;");
  try {
    assert.throws(() => runImport({ dest, dir: RUN, apply: true }), /DIFFERENT content for: fx-002/);
  } finally {
    psql(D.dbUrl, "alter table wtf.games disable trigger user; update wtf.games set category_a = $$It's an apostrophe$$ where id = 'fx-002'; alter table wtf.games enable trigger user;");
  }
  const tmp = mkdtempSync(path.join(os.tmpdir(), "wtf-run-"));
  try {
    cpSync(RUN, tmp, { recursive: true });
    const manifest = JSON.parse(readFileSync(path.join(tmp, "manifest.json"), "utf8"));
    const lines = readFileSync(path.join(tmp, "games.jsonl"), "utf8").trim().split("\n");
    const rewrite = (docs) => {
      writeFileSync(path.join(tmp, "games.jsonl"), docs.join("\n") + "\n");
      manifest.games_jsonl_sha256 = sha256(readFileSync(path.join(tmp, "games.jsonl")));
      writeFileSync(path.join(tmp, "manifest.json"), JSON.stringify(manifest));
    };
    rewrite(lines.map((l, i) => (i === 0 ? JSON.stringify({ ...JSON.parse(l), email: "nobody@example.test" }) : l)));
    assert.throws(() => runImport({ dest, dir: tmp, apply: true }), /keys outside the allow-list: email/);
    rewrite(lines.map((l, i) => (i === 0 ? JSON.stringify({ ...JSON.parse(l), category_b: "tampered" }) : l)));
    assert.throws(() => runImport({ dest, dir: tmp, apply: true }), /do not match the manifest fingerprint after typing: fx-001/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  assert.equal(destFp(), before);
});

test("files: dry run uploads nothing; applied, a receipt; repeat is a no-op; bytes identical through the public URL", async () => {
  assert.equal((await uploadAssets({ dest, dir: RUN, apply: false })).to_upload, 17);
  assert.equal(count(D.dbUrl, "storage.objects", "bucket_id = 'wtf-images'"), 0);
  assert.equal((await uploadAssets({ dest, dir: RUN, apply: true })).uploaded, 17);
  assert.equal((await uploadAssets({ dest, dir: RUN, apply: true })).already_identical, 17);
  const v = await verifyAssets({ dest, dir: RUN });
  assert.deepEqual(v.failures, []);
  assert.deepEqual(v.unreferenced, ["fx/orphan-unused.svg"]);
  assert.deepEqual(diffSnapshots(iso0, isolationSnapshot(dest)), []);
  assert.deepEqual(sourceSnapshot(), src0);
});

// ------------------------------------------------------------ the mandatory rebase and the cutover gate

test("before the rebase it is NO-GO, and a fresh browser with the old storage blocked shows why", async () => {
  const gate = await cutoverCheck({ dest, dir: RUN });
  assert.equal(gate.decision, "NO-GO");
  assert.equal(gate.gates.no_source_storage_origin_anywhere.ok, false);
  assert.equal(gate.gates.rebase_recorded.ok, false);
  const report = runBrowser(path.join(RUNTIME, "browser-before-rebase.json"));
  assert.ok(report.old_origin_requests > 0, "the old origin was asked for images");
  assert.ok(report.slots_missing.length > 0);
});

test("rebase: dry run writes nothing; applied, every image slot moves and nothing else does", () => {
  const before = destFp();
  const dry = rebase({ dest, dir: RUN, apply: false });
  assert.equal(destFp(), before);
  assert.deepEqual(dry.rewritten, { header_image: 2, wide_image: 2, silhouette_image: 2, category_a_image: 2, category_b_image: 2, "questions.questionImage": 3, "questions.imageUrl": 3 });
  const r = rebase({ dest, dir: RUN, apply: true });
  assert.ok(r.receipt);
  assert.ok(Object.values(r.image_fields_with_source_origin_left).every((n) => n === 0));
  assert.deepEqual(r.source_origin_outside_image_fields, []);
  const B = `${D.apiUrl}/storage/v1/object/public/wtf-images/`;
  const q = (id, i) => JSON.parse(psql(D.dbUrl, `select questions->${i} from wtf.games where id = '${id}'`));
  assert.equal(q("fx-005", 1).imageUrl, EXTERNAL_REVEAL, "an intentional external reveal is untouched");
  assert.equal(q("fx-005", 1).imageSource, PROVENANCE_TEXT);
  assert.equal(q("fx-005", 2).originalImageUrl, EXTERNAL_ORIGINAL, "provenance is untouched");
  assert.ok(q("fx-005", 2).imageUrl.startsWith(B), "reveal rebased");
  assert.ok(q("fx-003", 0).questionImage.startsWith(B), "a dormant prompt (Picture Quiz off) is rebased too");
  assert.ok(q("fx-004", 0).questionImage.startsWith(B), "prompt rebased");
  assert.equal(psql(D.dbUrl, "select updated_at from wtf.games where id = 'fx-005'"), "2026-01-02 03:04:05.123456+00", "no trigger restamped it");
  assert.throws(() => rebase({ dest, dir: RUN, apply: true }), /already hold destination addresses/);
  const v = verifyContent({ dest, dir: RUN });
  assert.deepEqual(v.failures, []);
  assert.equal(v.rebased, true);
});

test("GO: a fresh browser with the old storage blocked sees every image slot from the destination; drafts untouched", async () => {
  const out = path.join(RUN, "browser-report.json");
  const report = runBrowser(out);
  assert.equal(report.old_origin_requests, 0);
  assert.deepEqual(report.slots_missing, []);
  assert.deepEqual(report.failed_images, []);
  assert.equal(report.drafts_untouched, true);
  assert.equal(report.fresh_context, true);
  const covered = new Set(report.slots.map((s) => s.slot.replace(/ q\d+$/, "").replace(/ \(.*\)$/, "")));
  for (const slot of ["home poster", "wide artwork", "category A image", "category B image", "reveal", "Tomorrow silhouette", "archive wide art", "archive category A", "archived puzzle poster", "picture-quiz prompt"]) {
    assert.ok([...covered].some((c) => c.startsWith(slot)), slot);
  }
  assert.deepEqual(report.dormant_requested, [], "a dormant prompt is not shown");
  assert.ok(report.external_blocked_hosts.includes("images.example.org"), "the external reveal is still requested from its own host");
  const gate = await cutoverCheck({ dest, dir: RUN, browserReport: out });
  assert.equal(gate.decision, "GO", JSON.stringify(gate.gates));
});

// ------------------------------------------------------------ receipts: exact, last-first undo, then redo

test("undo: strictly last first, each step proven, then the whole move is redone", async () => {
  await assert.rejects(undo({ dest, dir: RUN, receiptFile: receipt("import"), apply: true }), /not in the state this receipt left it in/);
  await assert.rejects(undo({ dest, dir: RUN, receiptFile: receipt("assets-upload"), apply: true }), /still refer to destination files/);
  await undo({ dest, dir: RUN, receiptFile: receipt("rebase"), apply: true });
  assert.equal(verifyContent({ dest, dir: RUN }).rebased, false);
  assert.deepEqual(verifyContent({ dest, dir: RUN }).failures, []);
  await undo({ dest, dir: RUN, receiptFile: receipt("assets-upload"), apply: true });
  assert.equal(count(D.dbUrl, "storage.objects", "bucket_id = 'wtf-images'"), 0);
  // The browser checks played today's puzzle as made-up guests: played content is never deleted by an undo.
  await assert.rejects(undo({ dest, dir: RUN, receiptFile: receipt("import"), apply: true }), /play\/favorite row\(s\) at the destination refer to these puzzles/);
  psql(D.dbUrl, "delete from wtf.puzzle_favorites; delete from wtf.game_records; delete from wtf.player_stats; delete from wtf.admins; delete from wtf.accounts; delete from wtf.players;");
  await undo({ dest, dir: RUN, receiptFile: receipt("import"), apply: true });
  assert.equal(count(D.dbUrl, "wtf.games"), 0);
  // (auth.users grew: the browser checks signed in made-up guests and admins.)
  for (const k of [...OTHERS, "storage.buckets(other)", "storage.objects(other)", "storage.policies(other)", "functions(other)"]) assert.equal(isolationSnapshot(dest)[k], iso0[k], k);
  // Redo: the same run directory, new receipts.
  assert.equal(runImport({ dest, dir: RUN, apply: true }).inserted, 8);
  assert.equal((await uploadAssets({ dest, dir: RUN, apply: true })).uploaded, 17);
  rebase({ dest, dir: RUN, apply: true });
  assert.equal((await cutoverCheck({ dest, dir: RUN, browserReport: path.join(RUN, "browser-report.json") })).decision, "GO");
});

// ------------------------------------------------------------ the game on the destination

test("links: puzzle, quiz and share previews resolve with the preserved ids and slugs and the destination's images", async () => {
  const env = { SUPABASE_URL: D.apiUrl, SUPABASE_ANON_KEY: D.anonKey, SUPABASE_DB_SCHEMA: "wtf" };
  const game = await loadPreviewGame("fx-004", { env, withQuestionCount: true });
  assert.equal(game.questionCount, 2);
  assert.equal((await loadQuizSlugs({ env })).get("fx-001"), "fixture-zorblax-or-fjord");
  clearShellCache();
  const quiz = fakeRes();
  await puzzleHandler({ url: "/quiz/fixture-today", query: {}, headers: { host: "localhost:5173" } }, quiz, { env, fetchImpl: shellThenNetwork });
  assert.equal(quiz.headers["x-puzzle-preview"], "puzzle");
  assert.ok(quiz.body.includes(`${D.apiUrl}/storage/v1/object/public/wtf-images/`), "the preview image is served by the destination");
  assert.ok(!quiz.body.includes(S.apiUrl), "the preview never names the old storage");
  clearShellCache();
  const unreleased = fakeRes();
  await puzzleHandler({ url: "/puzzle/fx-006", query: { id: "fx-006" }, headers: { host: "localhost:5173" } }, unreleased, { env, fetchImpl: shellThenNetwork });
  assert.equal(unreleased.headers["x-puzzle-preview"], "site");
  clearShellCache();
  const code = resultCode("fx-001", [{ correct: true }, { correct: false }, { correct: true }]);
  const share = fakeRes();
  await shareHandler({ url: `/s/${code}`, query: { code }, headers: { host: "localhost:5173" } }, share, { env, fetchImpl: shellThenNetwork });
  assert.equal(share.headers["x-share-preview"], "result");
});

let guestA;
test("guest: plays, finishes, favorites and sees only its own rows", async () => {
  guestA = await makeGuestClient(D, "wtf");
  const c = guestA.client;
  assert.equal((await c.from("players").insert({ id: guestA.id, email: null, is_guest: true })).error, null);
  assert.equal((await c.from("game_records").insert({ player_id: guestA.id, puzzle_id: "fx-001", game_date: "x", theme_title: "t", score: 0, total_questions: 3, answers: [], completed: false })).error, null);
  const fin = await c.rpc("complete_my_game", { _puzzle_id: "fx-001", _answers: [{ correct: true }, { correct: true }, { correct: false }], _score: 2 });
  assert.equal(fin.error, null);
  assert.equal((await c.rpc("set_puzzle_favorite", { target_puzzle_id: "fx-001", favorite: true })).error, null);
  const other = await makeGuestClient(D, "wtf");
  assert.deepEqual((await other.client.from("game_records").select("id")).data, []);
  assert.equal((await c.rpc("is_wtf_admin")).data, false);
});

test("member: a person who already plays Rainbow and Cluevoyance gets a WTF account without touching theirs", async () => {
  const c = await signInPerson(D, sentinels.shared, "wtf");
  assert.equal((await c.rpc("ensure_account")).data[0].outcome, "ok");
  const rainbow = await signInPerson(D, sentinels.shared, "public");
  assert.equal((await rainbow.rpc("ensure_account")).data, "rainbow-sentinel");
  for (const k of OTHERS) assert.equal(isolationSnapshot(dest)[k], iso0[k], k);
});

test("Studio: an admin writes; members, guests and anon cannot; images follow the same gate", async () => {
  const adminP = await makePerson(D, { email: "studio.admin@example.test", globalId: "user_FIXTURESTUDIOADMIN00000001" });
  const admin = await signInPerson(D, adminP, "wtf");
  assert.equal((await admin.rpc("ensure_account")).data[0].outcome, "ok");
  psql(D.dbUrl, `insert into wtf.admins (user_id) values ('${adminP.id}')`);
  const draft = { id: "fx-studio-probe", date: "", theme_title: "FIXTURE: Studio probe", category_a: "A", category_b: "B", status: "draft", questions: [] };
  assert.equal((await admin.from("games").insert(draft)).error, null);
  assert.equal((await admin.from("games").update({ theme_title: "FIXTURE: Studio probe, edited" }).eq("id", draft.id)).error, null);
  const member = await signInPerson(D, sentinels.shared, "wtf");
  assert.ok((await member.from("games").insert({ ...draft, id: "fx-member-probe" })).error);
  assert.ok((await guestA.client.from("games").insert({ ...draft, id: "fx-guest-probe" })).error);
  assert.ok((await anonWtf().from("games").insert({ ...draft, id: "fx-anon-probe" })).error);
  const png = readFileSync(path.join(RUN, "assets/wtf-images/fx/wide-fjord.png"));
  const token = async (cl) => (await cl.auth.getSession()).data.session.access_token;
  const put = async (cl, bucket, name) => fetch(`${D.apiUrl}/storage/v1/object/${bucket}/${name}`, { method: "POST", headers: { apikey: D.anonKey, Authorization: `Bearer ${await token(cl)}`, "Content-Type": "image/png" }, body: png });
  assert.equal((await put(admin, "wtf-images", "studio/probe.png")).ok, true);
  assert.equal((await put(member, "wtf-images", "studio/member.png")).ok, false);
  assert.equal((await put(admin, "rainbow-images", "studio/not-ours.png")).ok, false);
  await fetch(`${D.apiUrl}/storage/v1/object/wtf-images/studio/probe.png`, { method: "DELETE", headers: { apikey: D.anonKey, Authorization: `Bearer ${await token(admin)}` } });
  assert.equal((await admin.from("games").delete().eq("id", draft.id)).error, null);
  assert.deepEqual(verifyContent({ dest, dir: RUN }).failures, []);
});

test("guest → account and Delete account stay game-local: the shared auth user and other games' rows remain", async () => {
  const guest = await makeGuestClient(D, "wtf");
  await guest.client.from("players").insert({ id: guest.id, email: null, is_guest: true });
  await guest.client.from("game_records").insert({ player_id: guest.id, puzzle_id: "fx-003", game_date: "x", theme_title: "t", score: 0, total_questions: 2, answers: [], completed: false });
  await guest.client.rpc("complete_my_game", { _puzzle_id: "fx-003", _answers: [{ correct: true }, { correct: true }], _score: 2 });
  const offer = await guest.client.rpc("offer_guest_history");
  const member = await signInPerson(D, sentinels.shared, "wtf");
  assert.equal((await member.rpc("import_guest_history", { _code: offer.data[0].code })).data[0].outcome, "imported");
  assert.equal(count(D.dbUrl, "auth.users", `id = '${guest.id}'`), 1);
  assert.equal((await member.rpc("delete_my_account")).data, true);
  assert.equal(count(D.dbUrl, "wtf.accounts", `user_id = '${sentinels.shared.id}'`), 0);
  assert.equal(count(D.dbUrl, "auth.users", `id = '${sentinels.shared.id}'`), 1);
  for (const k of OTHERS) assert.equal(isolationSnapshot(dest)[k], iso0[k], k);
});

test("audit-shared-auth lists, read-only, what an anonymous WTF guest would also satisfy in other games", async () => {
  const { auditSharedAuth } = await import("../../tools/staging-move/move.mjs");
  const a = auditSharedAuth({ dest });
  const open = a.policies_satisfiable_by_anonymous_guests.filter((p) => p.reach.startsWith("ANY"));
  assert.deepEqual(open.map((p) => p.table), ["public.rainbow_leaderboard"]);
  assert.ok(a.policies_satisfiable_by_anonymous_guests.some((p) => p.table === "public.rainbow_scores" && p.reach.startsWith("own rows")));
});

// ------------------------------------------------------------ rollback and the untouched source

test("rollback: refuses while WTF player rows exist; with approval removes everything WTF added and nothing else", async () => {
  await assert.rejects(rollback({ dest, apply: true }), /player\/play\/account rows/);
  const r = await rollback({ dest, apply: true, discardPlayers: true });
  assert.equal(r.wtf_objects_left, 0);
  assert.equal(r.wtf_files_left, 0);
  for (const k of [...OTHERS, "storage.buckets(other)", "storage.policies(other)", "functions(other)"]) assert.equal(isolationSnapshot(dest)[k], iso0[k], k);
});

test("the source never moved: content, every personal row and every stored file are identical", () => {
  assert.deepEqual(sourceSnapshot(), src0);
});
