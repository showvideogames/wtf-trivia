import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { gameDayKey, isReleased, releaseTime, shiftDay } from "./schedule.js";
import { statsAfterFinish } from "./playerStats.js";

// The game day is the player's LOCAL calendar day. The other tests run in
// whatever zone the machine has (UTC on CI), where local and UTC agree, so a
// UTC day or a "plus 24 hours" day would pass them. Here the clock is in New
// York, where the two disagree every evening and on both 2026 clock changes
// (Sunday Mar 8: 23-hour day; Sunday Nov 1: 25-hour day).

const ZONE = "America/New_York";
beforeAll(() => { vi.stubEnv("TZ", ZONE); });
afterAll(() => { vi.unstubAllEnvs(); });

const at = (iso) => new Date(iso);
const puzzle = (date) => ({ id: `p-${date}`, status: "published", date });
const fresh = { currentStreak: 0, longestStreak: 0, lastPlayedDate: null, totalPlayed: 0, totalCorrect: 0, totalQuestions: 0, bestCombo: 0 };
const finishAll = (dates) => dates.reduce((s, date) => statsAfterFinish(s, { date, score: 1, totalQuestions: 1, bestCombo: 1 }), fresh);

describe(`the game day in ${ZONE}`, () => {
  it("runs on this clock (guard: the zone really is in effect)", () => {
    expect(new Date(2026, 0, 15).getTimezoneOffset()).toBe(300);
    expect(new Date(2026, 6, 15).getTimezoneOffset()).toBe(240);
  });

  it("is still Oct 8 at 11:30pm local, when it is already Oct 9 in UTC", () => {
    const evening = at("2026-10-09T03:30:00Z");
    expect(gameDayKey(evening)).toBe("2026-10-08");
    expect(isReleased(puzzle("2026-10-09"), gameDayKey(evening))).toBe(false);
    expect(isReleased(puzzle("2026-10-08"), gameDayKey(evening))).toBe(true);
  });

  it("turns over at local midnight, not UTC midnight", () => {
    expect(releaseTime("2026-10-09").toISOString()).toBe("2026-10-09T04:00:00.000Z");
    expect(gameDayKey(at("2026-10-09T03:59:59Z"))).toBe("2026-10-08");
    expect(gameDayKey(at("2026-10-09T04:00:00Z"))).toBe("2026-10-09");
  });

  it("opens each puzzle at its own local midnight across both clock changes", () => {
    const hours = (a, b) => (releaseTime(b) - releaseTime(a)) / 3_600_000;
    expect(hours("2026-03-08", "2026-03-09")).toBe(23);
    expect(hours("2026-11-01", "2026-11-02")).toBe(25);
    expect(releaseTime("2026-03-09").toISOString()).toBe("2026-03-09T04:00:00.000Z");
    expect(releaseTime("2026-11-02").toISOString()).toBe("2026-11-02T05:00:00.000Z");
    // The last minutes of the long day are still Nov 1's.
    expect(gameDayKey(at("2026-11-02T04:30:00Z"))).toBe("2026-11-01");
  });

  it("steps whole calendar days across both clock changes", () => {
    expect(shiftDay("2026-03-07", 1)).toBe("2026-03-08");
    expect(shiftDay("2026-03-08", 1)).toBe("2026-03-09");
    expect(shiftDay("2026-03-09", -1)).toBe("2026-03-08");
    expect(shiftDay("2026-11-01", 1)).toBe("2026-11-02");
    expect(shiftDay("2026-11-02", -1)).toBe("2026-11-01");
    expect(shiftDay("2026-03-01", 14)).toBe("2026-03-15");
    expect(shiftDay("2026-11-15", -21)).toBe("2026-10-25");
  });
});

describe(`streaks in ${ZONE}`, () => {
  it("carry on through the spring-forward weekend", () => {
    const s = finishAll(["2026-03-06", "2026-03-07", "2026-03-08", "2026-03-09", "2026-03-10"]);
    expect(s).toMatchObject({ currentStreak: 5, longestStreak: 5, lastPlayedDate: "2026-03-10" });
  });

  it("carry on through the fall-back weekend", () => {
    const s = finishAll(["2026-10-30", "2026-10-31", "2026-11-01", "2026-11-02", "2026-11-03"]);
    expect(s).toMatchObject({ currentStreak: 5, longestStreak: 5, lastPlayedDate: "2026-11-03" });
  });

  it("still restart after a missed day next to a clock change", () => {
    const s = finishAll(["2026-10-31", "2026-11-02"]);
    expect(s).toMatchObject({ currentStreak: 1, longestStreak: 1 });
  });
});
