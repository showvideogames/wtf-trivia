// How a guest plays: "anonymous" (today: an anonymous Supabase sign-in with
// rows of its own) or "device" (no anonymous sign-in at all; the guest's own
// progress stays in this browser until it signs in and adds it to its
// account: src/account/deviceProgress.js). Device mode exists for a Supabase
// project shared with other studio games, where anonymous sign-ins are a
// project-wide setting. It is switched on per deployment with
// VITE_GUEST_MODE=device (a preview first); unset means today's behaviour.
// Its own module (not config.js) so tests that mock config.js are unaffected.

/** True only for the exact value "device". Anything else keeps today's guests. */
export function deviceGuests(value) {
  return typeof value === "string" && value.trim() === "device";
}

export const DEVICE_GUESTS = deviceGuests(import.meta.env?.VITE_GUEST_MODE);
