// Who the owner is and where they are, for every request: the name from settings
// (MIND_OWNER_NAME, else CALLER_OWNER_NAME) and the phone's location from Hands' `where`
// (mind/PROTOCOL-V2.md "Owner context"). One line for the models, one for the voice model.
// Coordinates never go into a line: the router and executor prompts are logged, and the voice
// model's context goes over the watch stream. Nearby searches use the phone's own location.

import type { Msg } from "./types";

export type Where = {
  /** Hands rounds to 3 decimals (about 100 m). */
  lat: number;
  lng: number;
  /** "Uptown, Waterloo, Ontario, Canada", or "" when the geocoder had nothing. */
  place: string;
  /** When the fix was taken (ms since epoch). */
  at: number;
};

/** A `where_result` -> a fix, or the reason there is none ("no_permission", "off", ...). */
export function parseWhere(m: Msg | null, now: number): Where | { error: string } {
  if (!m || m.type !== "where_result") return { error: "no_reply" };
  if (m.ok !== true) return { error: String(m.error ?? "unavailable") };
  const lat = Number(m.lat);
  const lng = Number(m.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return { error: "bad_reply" };
  const age = Number(m.age_s);
  const at = Number(m.at) || (Number.isFinite(age) ? now - age * 1000 : now);
  return { lat, lng, place: typeof m.place === "string" ? m.place.trim() : "", at };
}

/** "a moment ago", "5 min ago", "2 h ago". */
export function age(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 90) return "a moment ago";
  if (s < 90 * 60) return `${Math.round(s / 60)} min ago`;
  return `${Math.round(s / 3600)} h ago`;
}

const WHY: Record<string, string> = {
  no_permission: "Bobby doesn't have location permission",
  off: "location is switched off on the phone",
};

export type OwnerState = { name: string; where: Where | null; whereError: string };

/** Older than this, a fix is "last known", not where the user is now (Hands may fall back to an old one). */
export const CURRENT_MS = 15 * 60_000;
const current = (w: Where, now: number) => now - w.at <= CURRENT_MS;

/** The line in the router's and the executor's input. */
export function ownerPrompt(o: OwnerState, now: number): string {
  const name = o.name ? `name ${o.name}` : "name not set";
  const w = o.where;
  const why = WHY[o.whereError];
  const where = w?.place
    ? `location ${current(w, now) ? "" : "last known "}${w.place} (phone location, ${age(w.at, now)})`
    : `location unknown${why ? ` (${why})` : ""}`;
  return `About the user: ${name}; ${where}. Directions and "near me" start from the phone's own location.`;
}

/** What the voice model is told at wake (a CONTEXT line), so "what's my name?" needs no tool call. */
export function ownerWhisper(o: OwnerState, now: number): string {
  const parts: string[] = [];
  parts.push(o.name ? `The user's name is ${o.name}.` : "The user hasn't told Bobby their name (it isn't set).");
  const w = o.where;
  if (w?.place && current(w, now)) parts.push(`They are in ${w.place} right now (from the phone's location, ${age(w.at, now)}).`);
  else if (w?.place) parts.push(`Their current location isn't available; the phone was last in ${w.place} (${age(w.at, now)}).`);
  else if (w) parts.push("The phone has a location fix but no place name for it; directions and nearby searches still work.");
  else {
    const why = WHY[o.whereError];
    parts.push(`Where they are isn't known${why ? ` (${why})` : ""}.`);
  }
  return `About the user: ${parts.join(" ")} Use this when they ask who or where they are.`;
}

/** What makes the voice model's line worth sending again: not its age. */
export function ownerKey(o: OwnerState, now: number): string {
  return `${o.name}|${o.where ? o.where.place || "fix" : `none:${o.whereError}`}|${o.where && !current(o.where, now) ? "old" : ""}`;
}
