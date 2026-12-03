// The follow-up schedule, and nothing else.
//
// A leaf module on purpose: followUpCadence.ts needs negotiationStatus.ts
// for providerHasResponded, and negotiationStatus.ts needs the number of
// follow-ups to know when a case may be closed. Importing one from the
// other closes a cycle, and a cycle around a `const` evaluated at module
// load is a TDZ crash at runtime rather than a type error at build. Both
// import this instead.

// The chase schedule: the gap before each follow-up, in hours.
//
// Was a single 72-hour gap repeated three times. It is now 72 hours and
// then four days, and there are two chases rather than three, after which
// the case is completed for non-response rather than waiting on a person
// to notice (2026-12-03).
//
// Indexed by how many have already gone out: nothing sent yet waits
// FOLLOW_UP_GAP_HOURS[0] after the dispute letter, one sent waits
// FOLLOW_UP_GAP_HOURS[1] after that one, and so on. Keep this identical
// to the engine's own schedule in server.py -- both halves decide the
// same question and a drift between them is invisible until a provider
// is chased twice in a day.
export const FOLLOW_UP_GAP_HOURS = [72, 96] as const;
export const MAX_FOLLOW_UPS = FOLLOW_UP_GAP_HOURS.length;

/** The gap owed before the follow-up after `sent` of them have gone out. */
export function gapHoursAfter(sent: number): number {
  return FOLLOW_UP_GAP_HOURS[Math.min(Math.max(sent, 0), FOLLOW_UP_GAP_HOURS.length - 1)];
}

// How long to wait after the last chase before completing a case the
// provider never answered. The same four days the final chase allowed:
// a provider that has ignored two letters over a week is not about to
// reply on the eighth day, and the customer is owed an ending.
export const FORCE_COMPLETE_AFTER_HOURS = 96;
