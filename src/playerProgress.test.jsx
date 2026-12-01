// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { demoGame } from "./dev/offlineBackend.js";

// A player's saved progress in the whole app, offline (the dev backend in
// localStorage, never a database). Puzzles: Oct 6 and Oct 7 (past), Oct 8,
// then NO puzzle on Oct 9, then Oct 10. Each case renders the whole app.

vi.stubEnv("VITE_SUPABASE_URL", "");
vi.stubEnv("VITE_SUPABASE_ANON_KEY", "");
vi.stubEnv("VITE_PLATFORM_DISCOVERY_URL", "");
vi.mock("./dev/offlineBackend.js", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    demoGames: () => {
      const base = real.demoGame();
      return [
        { ...base, id: "t-oct6", date: "2026-10-06", themeTitle: "Oct 6 Puzzle" },
        { ...base, id: "t-oct7", date: "2026-10-07", themeTitle: "Oct 7 Puzzle" },
        { ...base, id: "t-oct8", date: "2026-10-08", themeTitle: "Oct 8 Puzzle" },
        { ...base, id: "t-oct10", date: "2026-10-10", themeTitle: "Oct 10 Puzzle" },
      ];
    },
  };
});

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const RECORD_KEY = "wtf-dev-records-by-puzzle";
const STATS_KEY = "wtf-dev-stats";
const QUESTIONS = demoGame().questions;
const N = QUESTIONS.length;

let root = null;
let host = null;
let reload = null;
const realLocation = window.location;

async function flush(ms = 0) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}
// Mounting again after unmountApp is what a page reload does: everything
// comes back from storage.
async function mountApp() {
  const { default: App } = await import("./App.jsx");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(<App/>));
  await flush(50);
  await flush(500);
}
function unmountApp() {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
}
async function reloadPage() {
  unmountApp();
  await mountApp();
}

const text = () => host.textContent;
const click = (el) => act(() => el.click());
const button = (label) => [...host.querySelectorAll("button")].find((b) => b.textContent.includes(label));
const prompt = () => host.querySelector(".gp-prompt, .gp-clue-text")?.textContent;
const homeTitle = () => host.querySelector(".hm-artwork img")?.getAttribute("alt") || host.querySelector(".hm-title")?.textContent || "";
const nav = async (label) => {
  click([...host.querySelectorAll(".sh-link")].find((b) => b.textContent === label));
  await flush(1000);
};
const archiveCard = (title) => [...host.querySelectorAll(".arc-card")].find((c) => c.querySelector(".arc-card-title")?.textContent === title);
const stored = (key, fallback) => JSON.parse(localStorage.getItem(key) || "null") ?? fallback;
const records = () => stored(RECORD_KEY, {});
const wrong = (q) => (q.correctCategory === "A" ? "B" : "A");

// Answers the question on screen with `side` ("A" or "B"), then Next.
async function answer(side) {
  const boxes = host.querySelectorAll(".ans-box");
  click(boxes[side === "A" ? 0 : 1]);
  await flush(400);
  click(host.querySelector(".gp-next"));
  await flush(200);
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(2026, 9, 8, 12, 0, 0), toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  localStorage.clear();
  sessionStorage.clear();
  window.matchMedia = (q) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  globalThis.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.scrollTo = () => {};
  Element.prototype.scrollTo = () => {};
  Element.prototype.scrollIntoView = () => {};
  // Three right in a row fires the confetti canvas, which jsdom can't draw.
  const noop = () => {};
  HTMLCanvasElement.prototype.getContext = () => new Proxy({}, { get: () => noop, set: () => true });
  window.AudioContext = class {
    constructor() { this.currentTime = 0; this.destination = {}; this.state = "running"; }
    resume() { return Promise.resolve(); }
    createOscillator() { const p = { setValueAtTime() {}, exponentialRampToValueAtTime() {}, linearRampToValueAtTime() {} }; return { type: "", frequency: p, connect() {}, start() {}, stop() {} }; }
    createGain() { const p = { value: 1, setValueAtTime() {}, exponentialRampToValueAtTime() {}, linearRampToValueAtTime() {} }; return { gain: p, connect() {} }; }
  };
  reload = vi.fn();
  Object.defineProperty(window, "location", { configurable: true, value: { ...realLocation, href: realLocation.href, pathname: "/", search: "", hash: "", reload } });
});
afterEach(() => {
  unmountApp();
  Object.defineProperty(window, "location", { configurable: true, value: realLocation });
  vi.useRealTimers();
});

describe("today's quiz, reloaded mid-game and after finishing", () => {
  it("resumes at the next question with the score so far, counts every answer once, and stays finished", async () => {
    // Play Q1 right, Q2 wrong and Q3 right through the ordinary game controls.
    const before = [QUESTIONS[0].correctCategory, wrong(QUESTIONS[1]), QUESTIONS[2].correctCategory];
    await mountApp();
    click(button("PLAY TODAY’S PUZZLE"));
    await flush(200);
    expect(prompt()).toBe(QUESTIONS[0].itemText);
    for (const side of before) await answer(side);
    expect(prompt()).toBe(QUESTIONS[3].itemText);

    await reloadPage();
    expect(text()).toContain(`3 of ${N} answered`);
    expect(records()["t-oct8"]).toMatchObject({
      answers: before.map((side, i) => ({ questionIndex: i, chosenCategory: side, correct: side === QUESTIONS[i].correctCategory })),
      score: 2, totalQuestions: N, currentIndex: 3, completed: false,
    });
    click(button("KEEP GOING!"));
    await flush(200);
    expect(prompt()).toBe(QUESTIONS[3].itemText); // not back at the first question

    // The rest: wrong on Q4, right on everything after it.
    const after = QUESTIONS.slice(3).map((q, i) => (i === 0 ? wrong(q) : q.correctCategory));
    for (const side of after) await answer(side);
    await flush(1000);

    const sides = [...before, ...after];
    const expected = sides.filter((side, i) => side === QUESTIONS[i].correctCategory).length;
    expect(expected).toBe(N - 2);
    const saved = records()["t-oct8"];
    expect(saved).toMatchObject({ completed: true, score: expected, totalQuestions: N, currentIndex: N });
    expect(saved.answers.map((a) => a.questionIndex)).toEqual(QUESTIONS.map((_, i) => i));
    expect(saved.answers.map((a) => a.chosenCategory)).toEqual(sides);
    expect(saved.answers.map((a) => a.correct)).toEqual(sides.map((side, i) => side === QUESTIONS[i].correctCategory));
    expect(stored(STATS_KEY, {})).toMatchObject({ totalPlayed: 1, totalCorrect: expected, totalQuestions: N, lastPlayedDate: "2026-10-08" });
    expect(host.querySelector(".rs-score")?.textContent).toContain(`${expected}/${N}`);

    // Reload: the finished quiz stays finished, with nothing that plays it again.
    await reloadPage();
    expect(text()).toContain("Today’s puzzle · Completed");
    expect(text()).not.toContain("KEEP GOING!");
    expect(text()).not.toContain("PLAY TODAY’S PUZZLE");
    await nav("Archive");
    const today = archiveCard("Oct 8 Puzzle");
    expect(today.querySelector(".arc-tag")?.textContent).toBe("Today");
    expect(today.querySelector("button.arc-action")).toBeNull();
    expect(today.querySelector(".arc-action")?.textContent).toContain(`${expected} / ${N}`);
    click(today);
    await flush(500);
    expect(prompt()).toBeUndefined();
    expect(records()["t-oct8"]).toEqual(saved);
    expect(stored(STATS_KEY, {})).toMatchObject({ totalPlayed: 1, totalCorrect: expected });
  }, 60_000);
});

describe("a day with no quiz", () => {
  it("says so on Home instead of offering yesterday's quiz as today's, then opens the next quiz at its midnight", async () => {
    vi.setSystemTime(new Date(2026, 9, 9, 23, 59, 50)); // Oct 9: nothing scheduled
    await mountApp();
    expect(text()).toContain("No puzzle today");
    expect(text()).not.toContain("PLAY TODAY’S PUZZLE");
    expect(text()).not.toContain("Oct 8 Puzzle");
    expect(host.querySelector(".hm-next")?.textContent).toContain("Tomorrow’s puzzle");
    expect(host.querySelector('[role="timer"]')).not.toBeNull();

    // The Archive has no Today card; Oct 8 is an ordinary past quiz.
    await nav("Archive");
    expect([...host.querySelectorAll(".arc-tag")].map((t) => t.textContent)).not.toContain("Today");
    expect(archiveCard("Oct 8 Puzzle")).toBeTruthy();
    expect(archiveCard("Oct 10 Puzzle")).toBeUndefined();

    // Midnight: Oct 10 opens. PLAY NOW reloads into it.
    await nav("Play");
    await flush(11_000);
    expect(host.querySelector(".hm-next-play")?.textContent).toBe("Play now");
    click(host.querySelector(".hm-next-play"));
    expect(reload).toHaveBeenCalledTimes(1);
    await reloadPage();
    expect(homeTitle()).toContain("Oct 10");
    expect(text()).toContain("PLAY TODAY’S PUZZLE");
    expect(Object.keys(records())).toEqual([]);
  }, 30_000);
});

describe("Archive replays", () => {
  it("a replay of a finished past quiz never changes its saved score or the player's stats", async () => {
    const savedOct7 = {
      puzzleId: "t-oct7", date: "2026-10-07", themeTitle: "Oct 7 Puzzle",
      answers: QUESTIONS.map((q, i) => ({ questionIndex: i, chosenCategory: q.correctCategory, correct: true })),
      score: N, totalQuestions: N, currentIndex: N, completed: true,
      startedAt: "2026-10-07T15:00:00Z", completedAt: "2026-10-07T15:10:00Z",
    };
    const stats = { currentStreak: 2, longestStreak: 5, lastPlayedDate: "2026-10-07", totalPlayed: 9, totalCorrect: 60, totalQuestions: 72, bestCombo: 8 };
    localStorage.setItem(RECORD_KEY, JSON.stringify({ "t-oct7": savedOct7 }));
    localStorage.setItem(STATS_KEY, JSON.stringify(stats));
    await mountApp();
    await nav("Archive");
    click(archiveCard("Oct 7 Puzzle").querySelector("button.arc-action"));
    await flush(500);
    expect(prompt()).toBe(QUESTIONS[0].itemText);
    for (const q of QUESTIONS) await answer(wrong(q)); // a different, worse result
    await flush(1000);
    expect(text()).toContain("Replay — not saved to your stats");
    expect(host.querySelector(".rs-score")?.textContent).toContain(`0/${N}`);
    expect(records()).toEqual({ "t-oct7": savedOct7 });
    expect(stored(STATS_KEY, {})).toEqual(stats);

    // Still the original result after a reload.
    await reloadPage();
    await nav("Archive");
    expect(archiveCard("Oct 7 Puzzle").querySelector(".arc-action")?.textContent).toContain(`${N} / ${N}`);
  }, 60_000);
});
