#!/usr/bin/env node
/**
 * The cutover's browser evidence. The game, built and served LOCALLY, pointed
 * at a DESTINATION target (schema `wtf`), driven in a FRESH Chromium (new
 * browser, new context, no cache) in which the SOURCE's storage origin is
 * blocked (in that browser alone; nothing else on the machine is affected):
 *
 *   node tools/staging-move/browser-check.mjs --dest D.json --in RUN_DIR [--out report.json]
 *
 * It plays the way a player does: Home (today's poster), Archive (past
 * posters), today's puzzle through to the score (both category images, every
 * reveal), finished Home (today's wide artwork, Tomorrow's silhouette), a
 * picture quiz from its quiz link (the prompt pictures) and Puzzle Studio
 * (every quiz, drafts included, with a made-up admin's local session). Every
 * image slot of the destination content must load from the destination with
 * 200 and render; ANY request to the old storage origin fails the check.
 * Requests to hosts other than this machine are aborted and listed (an
 * intentional external image shows up there, not as a failure).
 *
 * On-device Studio drafts: the fresh browser starts with made-up drafts under
 * the keys the Studio uses (src/admin/editorDraft.js); they must be byte-for-byte
 * unchanged at the end (the move never touches a device; this proves the new
 * build does not either).
 *
 * Writes the report (read by `move.mjs cutover-check --browser-report`) and screenshots.
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makePerson, signInPerson, ROOT } from "./fixture.mjs";
import { psql } from "./lib.mjs";
import { loadTargetFile } from "./target.mjs";
import { editorDraftKey } from "../../src/admin/editorDraft.js";

// Playwright is not a project dependency: the machine's own install is used.
const { chromium } = createRequire(import.meta.url)("playwright");
const DIST = path.join(os.tmpdir(), "wtf-staging-move-dist");
const PORT = 5174;
const LOCAL = /^(127\.0\.0\.1|localhost|\[::1\])$/;
const MARK = "/storage/v1/object/public/wtf-images/";

/** Made-up on-device drafts, exactly as the Studio stores them. */
export const DEVICE_DRAFTS = {
  [editorDraftKey("fx-007")]: JSON.stringify({ savedAt: 1764000000000, game: { id: "fx-007", themeTitle: "FIXTURE: on-device edit, never saved", status: "draft", questions: [] } }),
  [editorDraftKey(null)]: JSON.stringify({ savedAt: 1764000000001, game: { id: "", themeTitle: "FIXTURE: unsaved new puzzle", status: "draft", questions: [] } }),
};

const dayKey = (offset) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + offset); return d.toISOString().slice(0, 10); };
/** The wtf-images object a value refers to, on ANY origin (before a rebase it is the old one). */
const nameOf = (url) => (typeof url === "string" && url.includes(MARK) ? decodeURIComponent(url.slice(url.indexOf(MARK) + MARK.length).split(/[?#]/)[0]) : null);

/** The image slots players must see, read from the destination content itself. */
export function expectedSlots(rows) {
  const pub = rows.filter((r) => r.status === "published");
  const today = pub.find((r) => r.date === dayKey(0));
  const tomorrow = pub.find((r) => r.date === dayKey(1));
  const picture = pub.filter((r) => r.picture_quiz && r.date < dayKey(0)).sort((a, b) => (a.date < b.date ? 1 : -1))[0];
  const past = pub.filter((r) => r.date < dayKey(0) && r.header_image);
  const slots = [];
  const add = (slot, id, url) => { const n = nameOf(url); if (n) slots.push({ slot, id, name: n }); };
  if (today) {
    add("home poster", today.id, today.header_image);
    add("wide artwork (finished Home)", today.id, today.wide_image);
    add("category A image", today.id, today.category_a_image);
    add("category B image", today.id, today.category_b_image);
    (today.questions ?? []).forEach((q, i) => add(`reveal q${i + 1}`, today.id, q?.imageUrl));
  }
  if (tomorrow) add("Tomorrow silhouette", tomorrow.id, tomorrow.silhouette_image || tomorrow.wide_image);
  // The archive's default "Quiz Art" view shows wide art, else both category images
  // (its "Fudge Art" view shows only the category images).
  for (const r of pub.filter((x) => x.date < dayKey(0))) {
    if (r.wide_image) add("archive wide art", r.id, r.wide_image);
    else { add("archive category A", r.id, r.category_a_image); add("archive category B", r.id, r.category_b_image); }
  }
  const posterPages = past.filter((r) => r.slug && nameOf(r.header_image));
  for (const r of posterPages) add("archived puzzle poster (its quiz page)", r.id, r.header_image);
  if (picture) add("picture-quiz prompt q1", picture.id, picture.questions?.[0]?.questionImage);
  const dormant = rows.flatMap((r) => (r.picture_quiz ? [] : (r.questions ?? []).map((q) => nameOf(q?.questionImage)).filter(Boolean)));
  return { slots, dormant, todayId: today?.id ?? null, pictureSlug: picture?.slug ?? null, posterPages: posterPages.map((r) => ({ id: r.id, slug: r.slug })) };
}

async function main() {
  const args = process.argv.slice(2);
  const arg = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
  const dest = loadTargetFile(arg("--dest"), "destination", { confirm: arg("--confirm-target") ?? null });
  if (dest.remote) throw new Error("REFUSING: the browser check builds against a LOCAL destination only; check a hosted preview by hand (GO-NO-GO.md)");
  const runDir = path.resolve(arg("--in"));
  const manifest = JSON.parse(readFileSync(path.join(runDir, "manifest.json"), "utf8"));
  const blocked = manifest.source.storage_origin;
  const origin = dest.storageOrigin;
  const outFile = path.resolve(arg("--out") ?? path.join(runDir, "browser-report.json"));
  const shots = path.join(path.dirname(outFile), "browser-shots");
  mkdirSync(shots, { recursive: true });

  const rows = JSON.parse(dest.query(`select coalesce(jsonb_agg(to_jsonb(g) order by g.id), '[]'::jsonb)::text from wtf.games g`));
  const expect = expectedSlots(rows);

  const env = { ...process.env, VITE_SUPABASE_URL: origin, VITE_SUPABASE_ANON_KEY: dest.spec.anon_key, VITE_SUPABASE_DB_SCHEMA: "wtf", VITE_ADMIN_PASSWORD: "fixture-studio-password", VITE_PLATFORM_DISCOVERY_URL: "", VITE_GUEST_MODE: "device" };
  execFileSync("npx", ["vite", "build", "--outDir", DIST, "--emptyOutDir"], { cwd: ROOT, env, stdio: ["ignore", "ignore", "inherit"] });
  try { await fetch(`http://127.0.0.1:${PORT}/`); throw new Error(`port ${PORT} is already in use; stop that server first`); }
  catch (e) { if (String(e.message).includes("already in use")) throw e; }
  const server = spawn(process.execPath, [path.join(ROOT, "node_modules/vite/bin/vite.js"), "preview", "--outDir", DIST, "--port", String(PORT), "--strictPort", "--host", "127.0.0.1"], { cwd: ROOT, env, stdio: "ignore", detached: true });

  const report = {
    format: "wtf-staging-move-browser/1", at: new Date().toISOString(), destination_origin: origin, blocked_origin: blocked, schema: "wtf", fresh_context: false,
    old_origin_requests: 0, old_origin_urls: [], slots: [], slots_missing: [], failed_images: [], dormant_requested: [], external_blocked_hosts: [],
    rest_calls: 0, rest_calls_without_profile: 0, drafts_untouched: false, pages: {},
    // Device guests (VITE_GUEST_MODE=device): the journey a guest takes, then a sign-in.
    guest_mode: "device", anonymous_signin_requests: 0,
    guest: { resumed_after_refresh: false, finished_after_refresh: false, stats_on_device: false, handoff_prompt: false, handoff_added: false, server_matches_device: false, device_cleared: false },
    journey_failures: [],
  };
  const loaded = new Map();
  const browser = await chromium.launch();
  try {
    for (let i = 0; i < 50; i++) {
      try { if ((await fetch(`http://127.0.0.1:${PORT}/`)).ok) break; } catch { /* starting */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce" });
    report.fresh_context = (await context.cookies()).length === 0;
    const blockedOrigin = new URL(blocked).origin;
    await context.route("**/*", (route) => {
      const u = new URL(route.request().url());
      if (u.origin === blockedOrigin) { report.old_origin_requests++; report.old_origin_urls.push(u.pathname.slice(0, 120)); return route.abort("blockedbyclient"); }
      if (!LOCAL.test(u.hostname)) { report.external_blocked_hosts.push(u.hostname); return route.abort(); }
      // An anonymous sign-in is POST /auth/v1/signup with no email: a device guest never makes one.
      if (u.pathname === "/auth/v1/signup" && route.request().method() === "POST") report.anonymous_signin_requests++;
      if (u.pathname.startsWith("/rest/v1/")) {
        report.rest_calls++;
        const h = route.request().headers();
        if (h["accept-profile"] !== "wtf" && h["content-profile"] !== "wtf") report.rest_calls_without_profile++;
      }
      return route.continue();
    });
    // The device's Studio drafts exist before the new build ever loads.
    await context.addInitScript((drafts) => {
      if (sessionStorage.getItem("__fixture_seeded")) return;
      for (const [k, v] of Object.entries(drafts)) if (localStorage.getItem(k) === null) localStorage.setItem(k, v);
      sessionStorage.setItem("__fixture_seeded", "1");
    }, DEVICE_DRAFTS);
    const page = await context.newPage();
    // A slot counts only when the DESTINATION served it.
    page.on("response", (r) => {
      const n = r.url().startsWith(origin + MARK) ? nameOf(r.url()) : null;
      if (n) loaded.set(n, r.status());
    });
    const brokenImages = async () => page.evaluate((mark) => [...document.images].filter((i) => i.src.includes(mark) && i.complete && i.naturalWidth === 0).map((i) => i.src.split(mark)[1]), MARK);
    const shot = async (name) => { await page.screenshot({ path: path.join(shots, `${name}.png`) }); report.failed_images.push(...(await brokenImages())); };
    const go = async (name, p) => { await page.goto(`http://127.0.0.1:${PORT}${p}`, { waitUntil: "networkidle" }); await page.waitForTimeout(600); report.pages[name] = p; await shot(name); };

    await go("home", "/");
    await go("archive", "/archive");
    // Archive cards load their art lazily: scroll every card into view.
    for (let i = 0; i < 12; i++) { await page.mouse.wheel(0, 700); await page.waitForTimeout(250); }
    await page.waitForLoadState("networkidle");
    await shot("archive-scrolled");
    // An archived puzzle's own page (its quiz link, where Archive's Play lands) shows its poster.
    for (const r of expect.posterPages) await go(`poster-${r.id}`, `/quiz/${r.slug}`);
    // Today's puzzle as a DEVICE guest: one answer, a refresh, resume, then to the score
    // (category images and every reveal on the way).
    const todayRow = rows.find((r) => r.id === expect.todayId);
    const deviceRecord = async () => page.evaluate((id) => { try { return JSON.parse(localStorage.getItem("wtf-device-progress:v1") || "{}").records?.[id] ?? null; } catch { return null; } }, expect.todayId);
    const answerUntil = async (stopAfterFirst) => {
      for (let i = 0; i < 40; i++) {
        await page.waitForTimeout(500);
        const next = page.locator("button", { hasText: /next question|see my score/i });
        const choice = page.locator("button").filter({ hasText: todayRow?.category_a ?? "" }).last();
        if (await next.count()) {
          const label = await next.first().innerText();
          await shot(`today-${stopAfterFirst ? "first" : i}`);
          await next.first().click({ force: true });
          if (stopAfterFirst || /score/i.test(label)) return;
        } else if (await choice.count()) {
          await choice.click({ force: true });
        }
      }
    };
    await go("home-again", "/");
    await page.getByText(/play today/i).first().click({ force: true });
    await answerUntil(true);
    await page.waitForTimeout(800);
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForTimeout(800);
    await shot("after-refresh-mid-game");
    const resumeButton = page.locator("button").filter({ hasText: /keep going|continue|resume|play today/i }).first();
    if (await resumeButton.count()) await resumeButton.click({ force: true });
    await page.waitForTimeout(1000);
    report.guest.resumed_after_refresh = (await page.locator("body").innerText()).includes(`2 / ${todayRow?.questions?.length ?? 0}`) && (await deviceRecord())?.answers?.length === 1;
    await shot("resumed");
    await answerUntil(false);
    await page.waitForTimeout(800);
    await go("home-finished", "/");
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForTimeout(800);
    const finished = await deviceRecord();
    report.guest.finished_after_refresh = Boolean(finished?.completed) && /you got/i.test(await page.locator("body").innerText());
    await shot("home-finished-after-refresh");
    await go("stats", "/stats");
    report.guest.stats_on_device = (await page.locator("body").innerText()).includes("All stored on this device.");
    // A picture quiz from its public link: the prompt pictures.
    if (expect.pictureSlug) {
      await go("picture-quiz", `/quiz/${expect.pictureSlug}`);
      await page.getByText(/play this puzzle/i).first().click({ force: true });
      await page.waitForTimeout(1500);
      await shot("picture-quiz-q1");
    }
    // Sign-in, then "Bring your progress with you?" → Add my progress. The shared
    // sign-in cannot be automated: a made-up member gets a session from the LOCAL
    // GoTrue (password grant, as tests/db/helpers.mjs does) under supabase-js's key.
    const stamp = Date.now().toString(36).toUpperCase();
    const stack = { apiUrl: origin, anonKey: dest.spec.anon_key, serviceKey: dest.serviceKey, dbUrl: `postgresql://${dest.spec.db.user}:${encodeURIComponent(readFileSync(dest.spec.password_file, "utf8").trim())}@${dest.spec.db.host}:${dest.spec.db.port}/${dest.spec.db.database}` };
    const authKey = `sb-${new URL(origin).hostname.split(".")[0]}-auth-token`;
    const memberP = await makePerson(stack, { email: `browser.member.${stamp.toLowerCase()}@example.test`, globalId: `user_FIXTUREMEMBERB${stamp}`.padEnd(30, "0") });
    const memberClient = await signInPerson(stack, memberP, "wtf");
    await page.evaluate(([k, v]) => localStorage.setItem(k, v), [authKey, JSON.stringify((await memberClient.auth.getSession()).data.session)]);
    await go("signed-in", "/");
    const add = page.locator("button", { hasText: "Add my progress" });
    for (let i = 0; i < 20 && !(await add.count()); i++) await page.waitForTimeout(300);
    report.guest.handoff_prompt = (await add.count()) > 0;
    await shot("handoff-prompt");
    if (report.guest.handoff_prompt) {
      await add.first().click({ force: true });
      await page.waitForTimeout(2000);
      await shot("handoff-added");
      const server = psql(stack.dbUrl, `select score || '|' || case when completed then 't' else 'f' end from wtf.game_records where player_id = '${memberP.id}' and puzzle_id = '${expect.todayId}'`);
      report.guest.handoff_added = server !== "";
      report.guest.server_matches_device = server === `${finished?.score}|t`;
      report.guest_scores = { device: finished ? `${finished.score}|${finished.completed ? "t" : "f"}` : null, server };
      report.guest.device_cleared = (await deviceRecord()) === null;
    }
    // Studio with a made-up admin (same local technique).
    const adminP = await makePerson(stack, { email: `browser.admin.${stamp.toLowerCase()}@example.test`, globalId: `user_FIXTUREBROWSER${stamp}`.padEnd(30, "0") });
    const adminClient = await signInPerson(stack, adminP, "wtf");
    const ensured = await adminClient.rpc("ensure_account");
    if (ensured.error || ensured.data?.[0]?.outcome !== "ok") throw new Error("ensure_account failed for the made-up admin");
    psql(stack.dbUrl, `insert into wtf.admins (user_id) values ('${adminP.id}') on conflict do nothing`);
    const session = (await adminClient.auth.getSession()).data.session;
    await page.evaluate(([k, v]) => localStorage.setItem(k, v), [authKey, JSON.stringify(session)]);
    await go("studio", "/admin");
    const pw = page.locator("input[type=password]");
    if (await pw.count()) { await pw.first().fill(env.VITE_ADMIN_PASSWORD); await pw.first().press("Enter"); await page.waitForTimeout(1500); await shot("studio-unlocked"); }
    const studio = await page.locator("body").innerText();
    report.studio_lists = rows.filter((r) => studio.includes(r.theme_title)).length;
    report.studio_rows = rows.length;

    const drafts = await page.evaluate((keys) => Object.fromEntries(keys.map((k) => [k, localStorage.getItem(k)])), Object.keys(DEVICE_DRAFTS));
    report.drafts_untouched = Object.entries(DEVICE_DRAFTS).every(([k, v]) => drafts[k] === v);
    await context.close();
  } finally {
    await browser.close();
    try { process.kill(-server.pid, "SIGTERM"); } catch { /* already gone */ }
  }
  for (const s of expect.slots) {
    const status = loaded.get(s.name) ?? null;
    report.slots.push({ ...s, status });
    if (status !== 200) report.slots_missing.push(`${s.slot} (${s.id})`);
  }
  report.dormant_requested = expect.dormant.filter((n) => loaded.has(n));
  if (report.studio_lists !== report.studio_rows) report.slots_missing.push(`studio lists ${report.studio_lists}/${report.studio_rows} quizzes`);
  if (report.rest_calls === 0 || report.rest_calls_without_profile) report.slots_missing.push("Data API calls without the wtf profile");
  for (const [k, v] of Object.entries(report.guest)) if (v !== true) report.journey_failures.push(k);
  if (report.anonymous_signin_requests) report.journey_failures.push(`${report.anonymous_signin_requests} anonymous sign-in request(s)`);
  report.failed_images = [...new Set(report.failed_images)];
  report.external_blocked_hosts = [...new Set(report.external_blocked_hosts)].sort();
  report.old_origin_urls = [...new Set(report.old_origin_urls)];
  mkdirSync(path.dirname(outFile), { recursive: true });
  writeFileSync(outFile, JSON.stringify(report, null, 2) + "\n");
  const ok = report.fresh_context && report.old_origin_requests === 0 && !report.slots_missing.length && !report.failed_images.length && report.drafts_untouched && !report.journey_failures.length;
  console.log(JSON.stringify({ ok, slots: report.slots.map((s) => `${s.slot}:${s.status}`), old_origin_requests: report.old_origin_requests, failed_images: report.failed_images, slots_missing: report.slots_missing, drafts_untouched: report.drafts_untouched, guest: report.guest, anonymous_signin_requests: report.anonymous_signin_requests, journey_failures: report.journey_failures, external_blocked_hosts: report.external_blocked_hosts, dormant_requested: report.dormant_requested }, null, 1));
  if (!ok) process.exitCode = 2;
}
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main().then(() => process.exit(process.exitCode ?? 0), (e) => { console.error(`\n${e.stack}\n`); process.exit(1); });
