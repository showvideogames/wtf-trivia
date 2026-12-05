import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const desktop = process.argv.includes("--desktop");
const viewport = desktop ? { width: 1280, height: 800 } : { width: 375, height: 667 };
const activate = locator => desktop ? locator.click() : locator.tap();

function archiveBadgeScore(badge) {
  // The numeric fraction is direct text; the check icon and screen-reader label are children.
  return Array.from(badge.childNodes)
    .filter(node => node.nodeType === Node.TEXT_NODE)
    .map(node => node.textContent)
    .join("");
}

function assertArchiveScore(savedScore, archiveScore, total) {
  const saved = /^(\d+)\s*\/\s*(\d+)$/.exec(savedScore.trim());
  const archived = /^(\d+)\s*\/\s*(\d+)$/.exec(archiveScore.trim());
  assert.ok(saved && archived, "both screens display a complete score fraction");
  assert.equal(Number(saved[2]), total, "the saved score covers the complete game");
  assert.deepEqual(archived.slice(1), saved.slice(1), "the archive shows the exact saved score");
}

async function checkWidth(page, screen) {
  const dimensions = await page.evaluate(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
    content: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
  }));
  assert.equal(dimensions.width, viewport.width, screen);
  assert.equal(dimensions.height, viewport.height, screen);
  assert.ok(dimensions.content <= viewport.width, `${screen} overflows by ${dimensions.content - viewport.width}px`);
}

const server = await createServer({
  envDir: false,
  define: {
    "import.meta.env.VITE_SUPABASE_URL": JSON.stringify(""),
    "import.meta.env.VITE_SUPABASE_ANON_KEY": JSON.stringify(""),
    "import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY": JSON.stringify(""),
    "import.meta.env.VITE_PLATFORM_DISCOVERY_URL": JSON.stringify(""),
  },
  server: { host: "127.0.0.1", strictPort: false, hmr: false },
});
let browser;
try {
  await server.listen();
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await chromium.launch(process.env.CHROME_PATH
    ? { executablePath: process.env.CHROME_PATH }
    : { channel: "chrome" });
  const context = await browser.newContext({ viewport, hasTouch: !desktop, isMobile: !desktop, timezoneId: "America/New_York", serviceWorkers: "block" });
  await context.route(/^https?:/, (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  // The offline backend provides today's synthetic quiz in a fresh browser profile.
  await page.goto(origin);
  const play = page.getByRole("button", { name: /PLAY TODAY’S PUZZLE/i });
  await play.waitFor();
  await checkWidth(page, "home");
  const toggle = page.getByRole("button", { name: "Menu", exact: true });
  await activate(toggle);
  const menu = page.getByRole("navigation", { name: "Menu destinations" });
  await menu.getByText("Archive", { exact: true }).waitFor();
  await checkWidth(page, "menu");
  await activate(toggle);
  await menu.waitFor({ state: "hidden" });
  await activate(play);
  const total = await page.evaluate(async () => {
    const { demoGame } = await import("/src/dev/offlineBackend.js");
    return demoGame().questions.length;
  });
  assert.ok(total > 0);
  for (let index = 0; index < total; index++) {
    const choice = page.locator(".ans-box").nth(index % 2);
    await choice.waitFor();
    await checkWidth(page, "question");
    await activate(choice);
    const next = page.locator(".gp-next");
    await next.waitFor();
    await checkWidth(page, "reveal");
    await activate(next);
    if (index === 0) {
      const prompt = page.locator(".gp-prompt, .gp-clue-text").first();
      await prompt.waitFor();
      const nextQuestion = await prompt.textContent();
      await page.reload();
      await page.getByText(new RegExp(`1 of ${total} answered`, "i")).first().waitFor();
      await activate(page.getByRole("button", { name: /keep going/i }));
      await prompt.waitFor();
      assert.ok((await prompt.textContent()) === nextQuestion, "resume shows the same next question");
    }
  }
  const score = page.locator(".rs-score-face");
  await score.waitFor();
  assert.match(await score.innerText(), new RegExp(`\\d+\\s*/\\s*${total}\\b`));
  await checkWidth(page, "results");
  const finalScore = await score.innerText();
  await page.reload();
  await activate(page.getByRole("button", { name: /see my results/i }));
  await score.waitFor();
  assert.equal(await score.innerText(), finalScore, "the completed result survives reload");
  await activate(toggle);
  await activate(menu.getByText("Archive", { exact: true }));
  await page.locator(".arc-title").waitFor();
  await checkWidth(page, "archive");
  const cards = page.locator(".arc-card");
  assert.ok(await cards.count() > 1, "offline archive has current and past games");
  const today = cards.filter({ has: page.locator(".arc-tag").filter({ hasText: /^Today$/i }) });
  await today.waitFor();
  const archiveScore = await today.locator(".arc-action").evaluate(archiveBadgeScore);
  assertArchiveScore(finalScore, archiveScore, total);
  assert.deepEqual(errors, []);
  console.log(`PASS ${viewport.width}×${viewport.height} ${desktop ? "mouse" : "touch"}: start, one-answer reload/resume, finish, persisted score, archive, menu and horizontal bounds.`);
} finally {
  try {
    await browser?.close();
  } finally {
    await server.close();
  }
}
