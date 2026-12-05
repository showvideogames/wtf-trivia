// The handoff for DEVICE guests (src/account/deviceProgress.js): after a real
// sign-in, "Bring your progress with you?" offers this browser's plays and
// favorites to the account, once per account.
//
//   "Add my progress"  wtf.import_device_history(records, favorites)
//                      The server accepts only released, published puzzles,
//                      RE-SCORES every answer from the puzzle's own correct
//                      categories, keeps the better play where the account
//                      already has one, and rebuilds the counters. The device
//                      sends puzzle ids and chosen categories, nothing else.
//                      On success the device's copy is cleared.
//   "Start fresh"      nothing is sent; this browser keeps its progress and
//                      does not ask this account again.
//
// The same prompt (ImportPrompt.jsx), the same return shapes and the same
// (approved) messages as guestHandoff.js, so App.jsx only chooses which
// module to call and no new player-facing wording is introduced.

export const DEVICE_HANDOFF_PREFIX = "wtf-device-handoff:";

const row = (res) => (Array.isArray(res?.data) ? res.data[0] : res?.data) ?? null;

export function createDeviceHandoff({ supabase, progress, storage = globalThis.localStorage }) {
  const decisionKey = (accountId) => `${DEVICE_HANDOFF_PREFIX}${accountId}`;
  const decided = (accountId) => {
    try { return storage?.getItem(decisionKey(accountId)) || null; } catch { return null; }
  };
  const decide = (accountId, value) => {
    try { storage?.setItem(decisionKey(accountId), value); } catch { /* asked again next load */ }
  };
  const accountId = async () => {
    if (!supabase) return null;
    const { data } = await supabase.auth.getSession();
    const user = data?.session?.user;
    return user && !user.is_anonymous ? user.id : null;
  };

  return {
    /** The prompt's summary, or null when there is nothing to ask. */
    async resolve() {
      const id = await accountId();
      if (!id || decided(id) || !progress.hasHistory()) return null;
      let accountHasHistory = false;
      try {
        const res = await supabase.from("game_records").select("puzzle_id", { count: "exact", head: true }).eq("player_id", id);
        accountHasHistory = (res.count || 0) > 0;
      } catch { /* the prompt's wording only */ }
      return { ...progress.summary(), accountHasHistory };
    },
    /** "Add my progress". Resolves { ok, outcome, moved?, kept?, rejected?, favorites?, message? }. */
    async importProgress() {
      const id = await accountId();
      if (!id) return { ok: false, outcome: "not_signed_in", message: "Nothing to add." };
      const { records, favorites } = progress.importPayload();
      const res = await supabase.rpc("import_device_history", { _records: records, _favorites: favorites });
      if (res.error) return { ok: false, outcome: "unavailable", message: res.error.message };
      const r = row(res);
      if (r?.outcome !== "imported") return { ok: false, outcome: r?.outcome ?? "invalid", message: "Your guest progress could not be added." };
      decide(id, "imported");
      progress.clear();
      return { ok: true, outcome: "imported", moved: r.plays_added, kept: r.plays_kept, rejected: r.plays_rejected, favorites: r.favorites_added };
    },
    /** "Start fresh": nothing is sent; not asked again for this account. */
    async decline() {
      const id = await accountId();
      if (id) decide(id, "declined");
      return "declined";
    },
  };
}
