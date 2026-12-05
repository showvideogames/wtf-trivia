import { describe, expect, it, vi } from "vitest";
import { DEVICE_PROGRESS_KEY, bestCombo, createDeviceProgress, isDevicePlayerId, withOwnResult } from "./deviceProgress.js";
import { createDeviceHandoff, DEVICE_HANDOFF_PREFIX } from "./deviceHandoff.js";
import { deviceGuests } from "../game/guestMode.js";

function memoryStorage(initial = {}) {
  const m = new Map(Object.entries(initial));
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), _m: m };
}
const game = (id, date, n = 3) => ({ id, date, themeTitle: `FIXTURE ${id}`, questions: Array.from({ length: n }, (_, i) => ({ id: `q${i}` })) });
const ans = (i, choice, correct) => ({ questionIndex: i, chosenCategory: choice, correct });

describe("guest mode switch", () => {
  it("is device mode only for the exact value", () => {
    expect(deviceGuests("device")).toBe(true);
    expect(deviceGuests(" device ")).toBe(true);
    for (const v of [undefined, "", "anonymous", "Device", "devices", "true"]) expect(deviceGuests(v)).toBe(false);
  });
});

describe("device progress", () => {
  it("keeps one device guest id, never a server id", () => {
    const storage = memoryStorage();
    const p = createDeviceProgress({ storage, newId: () => "abc" });
    expect(p.playerId()).toBe("device:abc");
    expect(createDeviceProgress({ storage, newId: () => "other" }).playerId()).toBe("device:abc");
    expect(isDevicePlayerId("device:abc")).toBe(true);
    expect(isDevicePlayerId("1b4e28ba-2fa1-11d2-883f-0016d3cca427")).toBe(false);
    expect(p.player()).toMatchObject({ id: "device:abc", isGuest: true, email: null });
  });

  it("plays, resumes after a refresh and finishes exactly like the server's rules", () => {
    const storage = memoryStorage();
    const p = createDeviceProgress({ storage, now: () => new Date("2026-12-03T10:00:00Z") });
    p.initRecord(game("fx-005", "2026-12-03"));
    expect(p.recordAnswer("fx-005", [ans(0, "B", true)], 1)).toBe(true);
    // A refresh: a new store over the same storage sees the game in progress.
    const after = createDeviceProgress({ storage });
    expect(after.record("fx-005")).toMatchObject({ currentIndex: 1, score: 1, completed: false });
    // A stale save never moves it backward.
    expect(after.recordAnswer("fx-005", [ans(0, "A", false)], 0)).toBe(false);
    after.completeGame("fx-005", [ans(0, "B", true), ans(1, "A", true), ans(2, "A", false)], 2, 3);
    expect(after.record("fx-005")).toMatchObject({ completed: true, score: 2, currentIndex: 3 });
    expect(after.stats()).toMatchObject({ currentStreak: 1, longestStreak: 1, totalPlayed: 1, totalCorrect: 2, totalQuestions: 3, bestCombo: 2, lastPlayedDate: "2026-12-03" });
    // Finishing again counts nothing twice.
    after.completeGame("fx-005", [ans(0, "B", true), ans(1, "A", true), ans(2, "B", true)], 3, 3);
    expect(after.stats().totalPlayed).toBe(1);
    expect(after.record("fx-005").score).toBe(2);
  });

  it("streaks follow puzzle days", () => {
    const p = createDeviceProgress({ storage: memoryStorage() });
    for (const [id, date] of [["a", "2026-12-01"], ["b", "2026-12-02"], ["c", "2026-12-03"]]) {
      p.initRecord(game(id, date, 1));
      p.completeGame(id, [ans(0, "A", true)], 1, 1);
    }
    expect(p.stats()).toMatchObject({ currentStreak: 3, longestStreak: 3, totalPlayed: 3 });
  });

  it("favorites, summary and the import payload (chosen categories only, no scores)", () => {
    const p = createDeviceProgress({ storage: memoryStorage() });
    expect(p.hasHistory()).toBe(false);
    p.initRecord(game("fx-001", "2026-11-28", 2));
    p.completeGame("fx-001", [ans(0, "A", true), ans(1, "B", false)], 1, 2);
    p.initRecord(game("fx-002", "2026-11-29", 2));
    p.recordAnswer("fx-002", [ans(0, "B", true)], 1);
    p.initRecord(game("fx-003", "2026-11-30", 2)); // opened, nothing answered: not a play
    p.setFavorite("fx-001", true);
    p.setFavorite("fx-009", true);
    p.setFavorite("fx-009", false);
    expect(p.hasHistory()).toBe(true);
    expect(p.summary()).toEqual({ plays: 2, finished: 1, currentStreak: 1, longestStreak: 1, favorites: 1 });
    const payload = p.importPayload();
    expect(payload.favorites).toEqual(["fx-001"]);
    expect(payload.records).toEqual([
      { puzzleId: "fx-001", answers: [{ questionIndex: 0, chosenCategory: "A" }, { questionIndex: 1, chosenCategory: "B" }] },
      { puzzleId: "fx-002", answers: [{ questionIndex: 0, chosenCategory: "B" }] },
    ]);
    expect(JSON.stringify(payload)).not.toMatch(/correct|score/);
    p.clear();
    expect(p.hasHistory()).toBe(false);
  });

  it("survives unreadable or blocked storage without breaking play", () => {
    const broken = { getItem: () => "{not json", setItem: () => { throw new Error("quota"); } };
    const p = createDeviceProgress({ storage: broken, newId: () => "x" });
    expect(p.records()).toEqual({});
    expect(p.playerId()).toBe("device:x");
    expect(() => p.initRecord(game("fx-1", "2026-12-03"))).not.toThrow();
  });

  it("only touches its own key", () => {
    const storage = memoryStorage({ "wtf-editor-draft:fx-007": "DRAFT", "sb-x-auth-token": "T" });
    const p = createDeviceProgress({ storage });
    p.initRecord(game("fx-1", "2026-12-03"));
    p.clear();
    expect(storage._m.get("wtf-editor-draft:fx-007")).toBe("DRAFT");
    expect(storage._m.get("sb-x-auth-token")).toBe("T");
    expect([...storage._m.keys()].sort()).toEqual([DEVICE_PROGRESS_KEY, "sb-x-auth-token", "wtf-editor-draft:fx-007"].sort());
  });

  it("bestCombo is the longest run of correct answers", () => {
    expect(bestCombo([ans(0, "A", true), ans(1, "A", true), ans(2, "A", false), ans(3, "A", true)])).toBe(2);
    expect(bestCombo(null)).toBe(0);
  });
});

describe("withOwnResult: the guest's own finish in its own Results", () => {
  const record = { completed: true, score: 2, totalQuestions: 3, answers: [ans(0, "B", true), ans(1, "A", true), ans(2, "A", false)] };
  it("adds the finish to the server row once", () => {
    const row = { total_finished: 4, total_score: 8, perfect_count: 1, total_questions: 3, question_correct_counts: [3, 2, 1], question_answer_counts: [4, 4, 4], score_histogram: { 1: 1, 2: 2, 3: 1 } };
    expect(withOwnResult(row, record)).toEqual({
      total_finished: 5, total_score: 10, perfect_count: 1, total_questions: 3,
      question_correct_counts: [4, 3, 1], question_answer_counts: [5, 5, 5], score_histogram: { 1: 1, 2: 3, 3: 1 },
    });
    expect(row.total_finished).toBe(4);
  });
  it("works with no server row yet, and leaves unfinished games out", () => {
    expect(withOwnResult(null, record)).toMatchObject({ total_finished: 1, score_histogram: { 2: 1 } });
    expect(withOwnResult(null, { ...record, completed: false })).toBeNull();
  });
});

describe("device handoff", () => {
  const signedIn = (id = "acct-1", extra = {}) => ({
    auth: { getSession: async () => ({ data: { session: { user: { id, is_anonymous: false } } } }) },
    from: () => ({ select: () => ({ eq: async () => ({ count: 0 }) }) }),
    rpc: vi.fn(async () => ({ data: [{ outcome: "imported", plays_added: 1, plays_kept: 0, plays_rejected: 0, favorites_added: 1 }], error: null })),
    ...extra,
  });
  const withPlay = (storage) => {
    const p = createDeviceProgress({ storage });
    p.initRecord(game("fx-001", "2026-11-28", 1));
    p.completeGame("fx-001", [ans(0, "A", true)], 1, 1);
    p.setFavorite("fx-001", true);
    return p;
  };

  it("asks an account once, sends chosen categories only, then clears the device", async () => {
    const storage = memoryStorage();
    const progress = withPlay(storage);
    const supabase = signedIn();
    const h = createDeviceHandoff({ supabase, progress, storage });
    expect(await h.resolve()).toMatchObject({ plays: 1, finished: 1, favorites: 1, accountHasHistory: false });
    const r = await h.importProgress();
    expect(r).toMatchObject({ ok: true, outcome: "imported", moved: 1 });
    expect(supabase.rpc).toHaveBeenCalledWith("import_device_history", { _records: [{ puzzleId: "fx-001", answers: [{ questionIndex: 0, chosenCategory: "A" }] }], _favorites: ["fx-001"] });
    expect(progress.hasHistory()).toBe(false);
    expect(storage._m.get(`${DEVICE_HANDOFF_PREFIX}acct-1`)).toBe("imported");
    expect(await h.resolve()).toBeNull();
  });

  it("Start fresh keeps the device's progress and does not ask that account again", async () => {
    const storage = memoryStorage();
    const progress = withPlay(storage);
    const h = createDeviceHandoff({ supabase: signedIn(), progress, storage });
    expect(await h.decline()).toBe("declined");
    expect(await h.resolve()).toBeNull();
    expect(progress.hasHistory()).toBe(true);
    // Another account on this device is still asked.
    expect(await createDeviceHandoff({ supabase: signedIn("acct-2"), progress, storage }).resolve()).not.toBeNull();
  });

  it("asks nothing of a guest or with nothing to add, and keeps the device copy when the server refuses", async () => {
    const storage = memoryStorage();
    const empty = createDeviceProgress({ storage: memoryStorage() });
    expect(await createDeviceHandoff({ supabase: signedIn(), progress: empty, storage }).resolve()).toBeNull();
    const progress = withPlay(storage);
    const anon = { ...signedIn(), auth: { getSession: async () => ({ data: { session: null } }) } };
    expect(await createDeviceHandoff({ supabase: anon, progress, storage }).resolve()).toBeNull();
    const refusing = signedIn("acct-3", { rpc: async () => ({ data: [{ outcome: "not_signed_in" }], error: null }) });
    const r = await createDeviceHandoff({ supabase: refusing, progress, storage }).importProgress();
    expect(r.ok).toBe(false);
    expect(progress.hasHistory()).toBe(true);
    const failing = signedIn("acct-4", { rpc: async () => ({ data: null, error: { message: "network" } }) });
    expect((await createDeviceHandoff({ supabase: failing, progress, storage }).importProgress()).outcome).toBe("unavailable");
    expect(progress.hasHistory()).toBe(true);
  });
});
