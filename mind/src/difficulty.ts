// How hard a request is -> how much thinking it gets. GPT Live's Decisions delegation scores each
// new task 0..4 (none, one_step, few_steps, multi_step, open_ended) and the Mouth sends it as
// `request.difficulty`. Measured 2026-12-05: "Text Hamza ..." 1.01, "Email Sarah ..." 1.64,
// "Find an Italian place ... book a table" 3.46.
//
// Speed is spent only where a person would notice: an easy task thinks less and answers sooner,
// a hard one gets the stronger model and a screenshot up front instead of failing twice first.
// Without a score (the Realtime Mouth) nothing changes. A local shortcut match makes no call at
// all, whatever the score.

export type Profile = {
  band: "easy" | "few" | "multi" | "hard";
  /** Reasoning effort for the router call that plans the task. */
  routerEffort: string;
  /** Reasoning effort for the executor's turns. */
  execEffort: string;
  /** "escalate": the executor runs on the escalation model from the start. */
  execTier?: "escalate";
  /** The executor's first turn of the task sees a screenshot as well as the element list. */
  shotFirst: boolean;
};

/** Lower bounds of each band on the 0..4 scale. */
export const BANDS = { few: 1.3, multi: 2.5, hard: 3.0 } as const;

const PROFILES: Record<Profile["band"], Profile> = {
  // One standard action (1.0): open an app, a timer, a text. Usually a shortcut; when it isn't,
  // the screen is simple enough to act on without reasoning.
  easy: { band: "easy", routerEffort: "none", execEffort: "none", shotFirst: false },
  // A few taps in one familiar app (email compose, 1.6): today's settings.
  few: { band: "few", routerEffort: "none", execEffort: "low", shotFirst: false },
  // Many screens or several apps: the plan matters, so the router thinks a little.
  multi: { band: "multi", routerEffort: "low", execEffort: "low", shotFirst: false },
  // Search and choose, book, compare (3.4): the stronger model throughout, with eyes on step 1.
  hard: { band: "hard", routerEffort: "low", execEffort: "low", execTier: "escalate", shotFirst: true },
};

/** The profile for a score, or null with no usable score (keep today's behaviour). */
export function profileFor(difficulty: unknown): Profile | null {
  if (typeof difficulty !== "number" || !Number.isFinite(difficulty)) return null;
  const d = Math.max(0, Math.min(4, difficulty));
  if (d >= BANDS.hard) return PROFILES.hard;
  if (d >= BANDS.multi) return PROFILES.multi;
  if (d >= BANDS.few) return PROFILES.few;
  return PROFILES.easy;
}
