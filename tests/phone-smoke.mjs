import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const phone = { width: 375, height: 667 };

async function checkWidth(page, screen) {
  const dimensions = await page.evaluate(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
    content: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
  }));
  assert.equal(dimensions.width, phone.width, screen);
  assert.equal(dimensions.height, phone.height, screen);
  assert.ok(dimensions.content <= phone.width, `${screen} overflows by ${dimensions.content - phone.width}px`);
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
  const context = await browser.newContext({ viewport: phone, hasTouch: true, isMobile: true, serviceWorkers: "block" });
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
  await toggle.tap();
  const menu = page.getByRole("navigation", { name: "Menu destinations" });
  await menu.getByText("Archive", { exact: true }).waitFor();
  await checkWidth(page, "menu");
  await toggle.tap();
  await menu.waitFor({ state: "hidden" });
  await play.tap();
  const total = await page.evaluate(async () => {
    const { demoGame } = await import("/src/dev/offlineBackend.js");
    return demoGame().questions.length;
  });
  assert.ok(total > 0);
  for (let index = 0; index < total; index++) {
    const choice = page.locator(".ans-box").nth(index % 2);
    await choice.waitFor();
    await checkWidth(page, "question");
    await choice.tap();
    const next = page.locator(".gp-next");
    await next.waitFor();
    await checkWidth(page, "reveal");
    await next.tap();
  }
  const score = page.locator(".rs-score");
  await score.waitFor();
  assert.match(await score.innerText(), new RegExp(`\\d+\\s*/\\s*${total}\\b`));
  await checkWidth(page, "results");
  assert.deepEqual(errors, []);
  console.log("PASS 375×667 touch viewport: game, results, menu and horizontal bounds.");
} finally {
  try {
    await browser?.close();
  } finally {
    await server.close();
  }
}
