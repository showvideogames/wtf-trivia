// Device guests: WTF Trivia without anonymous sign-ins.
//
// In a Supabase project shared with other studio games, anonymous sign-ins
// are a project-wide setting, so WTF can't rely on them there. With
// VITE_GUEST_MODE=device (src/game/guestMode.js; preview first), a guest is
// this browser alone:
//
//   * puzzles, crowd stats and favorite totals are read with the public key,
//     exactly what anyone may read;
//   * the guest's own plays, answers, streak counters and favorites live in
//     this browser's localStorage (this module), keyed by puzzle id like
//     game_records, so refresh, resume, Results, Stats and share links all
//     work as before;
//   * nothing about the guest is written to the server. Its own finish is
//     shown in its own Results (withOwnResult) but is not in anyone else's
//     crowd numbers until it signs in and adds its progress;
//   * after a real sign-in, "Add my progress" sends the plays to
//     wtf.import_device_history, which re-scores every answer from the puzzle
//     itself (deviceHandoff.js). Nothing the device claims about correctness is
//     trusted.
//
// Pure: storage and clock are passed in, so every rule is unit-tested.

import { answerWriteApplies } from "../answerSync.js";
import { statsAfterFinish } from "../playerStats.js";

export const DEVICE_PROGRESS_KEY = "wtf-device-progress:v1";
export const DEVICE_GUEST_ID_KEY = "wtf-device-guest-id";
export const DEVICE_PLAYER_PREFIX = "device:";

const EMPTY_STATS = Object.freeze({ currentStreak: 0, longestStreak: 0, lastPlayedDate: null, totalPlayed: 0, totalCorrect: 0, totalQuestions: 0, bestCombo: 0 });
const emptyState = () => ({ version: 1, records: {}, favorites: [], stats: { ...EMPTY_STATS } });

export const isDevicePlayerId = (id) => typeof id === "string" && id.startsWith(DEVICE_PLAYER_PREFIX);

/** The longest run of correct answers (the same rule as App.jsx's calcBestCombo). */
export function bestCombo(answers) {
  let best = 0, cur = 0;
  for (const a of Array.isArray(answers) ? answers : []) {
    if (a?.correct) { cur++; best = Math.max(best, cur); } else cur = 0;
  }
  return best;
}

function randomId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export function createDeviceProgress({ storage = globalThis.localStorage, now = () => new Date(), newId = randomId } = {}) {
  const read = () => {
    try {
      const raw = storage?.getItem(DEVICE_PROGRESS_KEY);
      if (!raw) return emptyState();
      const v = JSON.parse(raw);
      if (!v || v.version !== 1 || typeof v.records !== "object" || !Array.isArray(v.favorites)) return emptyState();
      return { ...emptyState(), ...v, stats: { ...EMPTY_STATS, ...(v.stats || {}) } };
    } catch {
      return emptyState();
    }
  };
  const write = (state) => {
    try {
      storage?.setItem(DEVICE_PROGRESS_KEY, JSON.stringify(state));
      return true;
    } catch {
      return false; // storage full or blocked: the game still plays; the play is simply not kept
    }
  };

  return {
    /** This browser's guest id ("device:<random>"), created once. Never sent to the server. */
    playerId() {
      let id = null;
      try { id = storage?.getItem(DEVICE_GUEST_ID_KEY); } catch { id = null; }
      if (!isDevicePlayerId(id)) {
        id = `${DEVICE_PLAYER_PREFIX}${newId()}`;
        try { storage?.setItem(DEVICE_GUEST_ID_KEY, id); } catch { /* a fresh id next load; progress is keyed by puzzle, not by id */ }
      }
      return id;
    },
    player() {
      return { id: this.playerId(), email: null, isGuest: true, onDevice: true, createdAt: null };
    },
    records() {
      return read().records;
    },
    record(puzzleId) {
      return read().records[puzzleId] || null;
    },
    initRecord(game) {
      const state = read();
      if (state.records[game.id]) return state.records[game.id];
      const rec = { puzzleId: game.id, date: game.date, themeTitle: game.themeTitle, score: 0, totalQuestions: game.questions.length, currentIndex: 0, answers: [], completed: false, startedAt: now().toISOString(), completedAt: null };
      state.records[game.id] = rec;
      write(state);
      return rec;
    },
    /** The live save's rule (answerSync.js): only onto an unfinished record holding fewer answers. */
    recordAnswer(puzzleId, answers, score) {
      const state = read();
      if (!answerWriteApplies(state.records[puzzleId], answers)) return false;
      state.records[puzzleId] = { ...state.records[puzzleId], answers, score, currentIndex: answers.length };
      return write(state);
    },
    /** Finish a game. The first finish of a puzzle counts towards the counters; a repeat changes nothing. */
    completeGame(puzzleId, answers, score, totalQuestions) {
      const state = read();
      const prev = state.records[puzzleId];
      if (!prev) throw new Error("No saved game to finish on this device.");
      if (prev.completed) return true;
      state.records[puzzleId] = { ...prev, answers, score, totalQuestions, currentIndex: answers.length, completed: true, completedAt: now().toISOString() };
      state.stats = statsAfterFinish(state.stats, { date: prev.date, score, totalQuestions, bestCombo: bestCombo(answers) });
      if (!write(state)) throw new Error("This device could not keep the finished game.");
      return true;
    },
    stats() {
      return { ...read().stats };
    },
    favorites() {
      return new Set(read().favorites);
    },
    setFavorite(puzzleId, favorite) {
      const state = read();
      const set = new Set(state.favorites);
      if (favorite) set.add(puzzleId); else set.delete(puzzleId);
      state.favorites = [...set];
      write(state);
      return set.has(puzzleId);
    },
    hasHistory() {
      const s = read();
      return Object.values(s.records).some((r) => Array.isArray(r?.answers) && r.answers.length > 0) || s.favorites.length > 0;
    },
    /** What the "Bring your progress with you?" prompt shows. */
    summary() {
      const s = read();
      const recs = Object.values(s.records).filter((r) => Array.isArray(r?.answers) && r.answers.length > 0);
      return { plays: recs.length, finished: recs.filter((r) => r.completed).length, currentStreak: s.stats.currentStreak, longestStreak: s.stats.longestStreak, favorites: s.favorites.length };
    },
    /**
     * What "Add my progress" sends: puzzle ids and the CHOSEN categories only.
     * Scores, correctness and counters are recomputed by the server.
     */
    importPayload() {
      const s = read();
      const records = Object.values(s.records)
        .filter((r) => typeof r?.puzzleId === "string" && Array.isArray(r.answers) && r.answers.length > 0)
        .map((r) => ({ puzzleId: r.puzzleId, answers: r.answers.map((a, i) => ({ questionIndex: Number.isInteger(a?.questionIndex) ? a.questionIndex : i, chosenCategory: a?.chosenCategory })) }));
      return { records, favorites: s.favorites.filter((f) => typeof f === "string") };
    },
    /** After the progress is on the account. The guest id stays; the plays don't. */
    clear() {
      write(emptyState());
    },
  };
}

/**
 * The crowd numbers as THIS guest sees them: the server's stats row (everyone
 * whose progress is on the server) plus this device's own finished game,
 * which the server can't count yet. Pure; the row is the puzzle_stats shape.
 */
export function withOwnResult(row, record) {
  if (!record?.completed || !Array.isArray(record.answers)) return row || null;
  const base = row || { total_finished: 0, total_score: 0, perfect_count: 0, total_questions: 0, question_correct_counts: [], question_answer_counts: [], score_histogram: {} };
  const total = Math.max(Number(base.total_questions) || 0, Number(record.totalQuestions) || 0);
  const correct = [...(base.question_correct_counts || [])];
  const answered = [...(base.question_answer_counts || [])];
  record.answers.forEach((a, i) => {
    const idx = Number.isInteger(a?.questionIndex) ? a.questionIndex : i;
    answered[idx] = (Number(answered[idx]) || 0) + 1;
    correct[idx] = (Number(correct[idx]) || 0) + (a?.correct ? 1 : 0);
  });
  const histogram = { ...(base.score_histogram || {}) };
  histogram[record.score] = (Number(histogram[record.score]) || 0) + 1;
  return {
    ...base,
    total_finished: (Number(base.total_finished) || 0) + 1,
    total_score: (Number(base.total_score) || 0) + record.score,
    perfect_count: (Number(base.perfect_count) || 0) + (record.score === record.totalQuestions && record.totalQuestions > 0 ? 1 : 0),
    total_questions: total,
    question_correct_counts: correct,
    question_answer_counts: answered,
    score_histogram: histogram,
  };
}
