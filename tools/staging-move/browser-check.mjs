#!/usr/bin/env node
/**
 * The game, built and served LOCALLY, pointed at the DESTINATION fixture stack
 * (schema `wtf`), driven in Chromium: daily, archive, a quiz link, a shared
 * result and Puzzle Studio's dashboard. Every request to a host other than
 * this machine is aborted and reported, so nothing can reach the live site or
 * a hosted project.
 *
 *   node tools/staging-move/browser-check.mjs        (after the rehearsal left the destination imported)
 *
 * Writes .runtime/staging-move/browser/report.json and screenshots (synthetic content only).
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { destStack, makePerson, signInPerson, RUNTIME, ROOT } from "./fixture.mjs";
import { psql } from "./lib.mjs";

const OUT = path.join(RUNTIME, "browser");
// Outside the repository, so the bundle is never linted or committed.
const DIST = path.join(os.tmpdir(), "wtf-staging-move-dist");
const PORT = 5174;
const ADMIN_PASSWORD = "fixture-studio-password";
// Playwright is not a project dependency: the machine's own install is used
// (resolved like `require`, so a global install found through NODE_PATH works).
const { chromium } = createRequire(import.meta.url)("playwright");
const LOCAL = /^(127\.0\.0\.1|localhost|\[::1\])$/;

async function main() {
  const D = destStack();
  mkdirSync(OUT, { recursive: true });
  const env = { ...process.env, VITE_SUPABASE_URL: D.apiUrl, VITE_SUPABASE_ANON_KEY: D.anonKey, VITE_SUPABASE_DB_SCHEMA: "wtf", VITE_ADMIN_PASSWORD: ADMIN_PASSWORD, VITE_PLATFORM_DISCOVERY_URL: "" };
  execFileSync("npx", ["vite", "build", "--outDir", DIST, "--emptyOutDir"], { cwd: ROOT, env, stdio: ["ignore", "ignore", "inherit"] });
  // A server left over from an earlier run would serve an old build: refuse.
  try { await fetch(`http://127.0.0.1:${PORT}/`); throw new Error(`port ${PORT} is already in use; stop that server first`); }
  catch (e) { if (String(e.message).includes("already in use")) throw e; }
  // Vite itself (not through npx), in its own process group, so the whole group is stopped afterwards.
  const server = spawn(process.execPath, [path.join(ROOT, "node_modules/vite/bin/vite.js"), "preview", "--outDir", DIST, "--port", String(PORT), "--strictPort", "--host", "127.0.0.1"], { cwd: ROOT, env, stdio: "ignore", detached: true });
  const report = { built_against: D.apiUrl, schema: "wtf", pages: {}, blocked_hosts: [], rest_calls: 0, rest_calls_without_profile: [], console_errors: [] };
  try {
    for (let i = 0; i < 50; i++) {
      try { if ((await fetch(`http://127.0.0.1:${PORT}/`)).ok) break; } catch { /* starting */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    const browser = await chromium.launch();
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
    await context.route("**/*", (route) => {
      const host = new URL(route.request().url()).hostname;
      if (!LOCAL.test(host)) { report.blocked_hosts.push(host); return route.abort(); }
      const url = route.request().url();
      if (url.includes("/rest/v1/")) {
        report.rest_calls++;
        const h = route.request().headers();
        if (h["accept-profile"] !== "wtf" && h["content-profile"] !== "wtf") report.rest_calls_without_profile.push(`${route.request().method()} ${url.replace(D.apiUrl, "")}`);
      }
      return route.continue();
    });
    const page = await context.newPage();
    page.on("console", (m) => { if (m.type() === "error") report.console_errors.push(m.text().slice(0, 300)); });
    const visit = async (name, urlPath, expectText, absentText = []) => {
      await page.goto(`http://127.0.0.1:${PORT}${urlPath}`, { waitUntil: "networkidle" });
      await page.waitForTimeout(800);
      const text = await page.locator("body").innerText();
      const found = expectText.filter((t) => text.includes(t));
      const leaked = absentText.filter((t) => text.includes(t));
      await page.screenshot({ path: path.join(OUT, `${name}.png`) });
      report.pages[name] = { path: urlPath, expected: expectText.length, found: found.length, missing: expectText.filter((t) => !found.includes(t)), must_not_show_but_did: leaked };
      return page;
    };
    await visit("daily", "/", ["FIXTURE: Today's Made-Up Quiz"], ["Tomorrow (unreleased"]);
    await visit("archive", "/archive", ["FIXTURE: Zorblax or Fjord?", "FIXTURE: Picture Quiz", "FIXTURE: Wide Art Day"], ["Tomorrow (unreleased", "Draft without a date"]);
    await visit("quiz-link", "/quiz/fixture-zorblax-or-fjord", ["FIXTURE: Zorblax or Fjord?"]);
    await visit("share-link", "/s/fx-001.101", ["FIXTURE: Zorblax or Fjord?"]);
    // Studio needs a signed-in WTF admin. The shared sign-in cannot be automated,
    // so a made-up admin gets a session from the LOCAL GoTrue (password grant, as
    // tests/db/helpers.mjs does) and the browser starts with it stored under the
    // key supabase-js uses (src/game/config.js authStorageKey).
    const stamp = Date.now().toString(36).toUpperCase();
    const adminP = await makePerson(D, { email: `browser.admin.${stamp.toLowerCase()}@example.test`, globalId: `user_FIXTUREBROWSER${stamp}`.padEnd(30, "0") });
    const adminClient = await signInPerson(D, adminP, "wtf");
    const ensured = await adminClient.rpc("ensure_account");
    if (ensured.error || ensured.data?.[0]?.outcome !== "ok") throw new Error(`ensure_account: ${ensured.error?.message ?? ensured.data?.[0]?.outcome}`);
    psql(D.dbUrl, `insert into wtf.admins (user_id) values ('${adminP.id}') on conflict do nothing`);
    const session = (await adminClient.auth.getSession()).data.session;
    const storageKey = `sb-${new URL(D.apiUrl).hostname.split(".")[0]}-auth-token`;
    await page.evaluate(([k, v]) => localStorage.setItem(k, v), [storageKey, JSON.stringify(session)]);
    await page.goto(`http://127.0.0.1:${PORT}/admin`, { waitUntil: "networkidle" });
    const pw = page.locator("input[type=password]");
    if (await pw.count()) {
      await pw.first().fill(ADMIN_PASSWORD);
      await pw.first().press("Enter");
      await page.waitForTimeout(1500);
    }
    const studio = await page.locator("body").innerText();
    await page.screenshot({ path: path.join(OUT, "studio.png") });
    const studioTitles = ["FIXTURE: Draft without a date", "FIXTURE: Today's Made-Up Quiz", "FIXTURE: Retired"];
    report.pages.studio = { path: "/admin", expected: studioTitles.length, found: studioTitles.filter((t) => studio.includes(t)).length, missing: studioTitles.filter((t) => !studio.includes(t)) };
    await browser.close();
  } finally {
    try { process.kill(-server.pid, "SIGTERM"); } catch { /* already gone */ }
  }
  report.blocked_hosts = [...new Set(report.blocked_hosts)].sort();
  writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 1));
  const failed = Object.values(report.pages).some((p) => p.missing.length || p.must_not_show_but_did?.length) || report.rest_calls_without_profile.length > 0 || report.rest_calls === 0;
  if (failed) process.exitCode = 2;
}
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main().then(() => process.exit(process.exitCode ?? 0), (e) => { console.error(`\n${e.stack}\n`); process.exit(1); });
