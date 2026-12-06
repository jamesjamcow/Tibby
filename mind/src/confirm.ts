// What needs the user's OK, and the one sentence that asks for it.
//
// Only critical steps are confirmed: contacting someone outside (email, text, message, call;
// known contacts too), posting publicly, sharing or attaching files, paying/buying/ordering/
// booking, and deleting for good. Notes, reminders, alarms, drafts, settings, opening apps,
// searches, maps, archiving and undoing Bobby's own work never ask.
//
// The question is built here from a template, never from the draft: the draft stays on the
// screen and is not read aloud.

import type { Confirm, Impact } from "./types";

export const IMPACTS: readonly Impact[] = ["email", "text", "message", "call", "post", "share", "pay", "buy", "order", "book", "delete"];

/** A model's "impact" value -> an Impact, or undefined for "none" or anything else. */
export function toImpact(v: unknown): Impact | undefined {
  const s = String(v ?? "").trim().toLowerCase();
  return (IMPACTS as readonly string[]).includes(s) ? (s as Impact) : undefined;
}

/**
 * A control whose label alone makes tapping it critical, a backstop for the models' own flag.
 * A bare "Delete" or "Remove" is left to the model: it is often a trash the user can restore
 * from, or Bobby undoing its own work.
 */
export const IRREVERSIBLE_LABEL =
  /^\s*(send|post|publish|pay|buy|purchase|place order|order now|confirm (purchase|order|booking|payment)|book now|reserve|delete (forever|permanently)|permanently delete|empty (trash|bin)|call)\b(?!\s+(settings|history|log|logs|details|options|forwarding|blocking|waiting|preferences)\b)/i;

/** The kind of step a critical control's label names, for the question's wording. */
export function impactOfLabel(label: string): Impact | undefined {
  const l = label.trim().toLowerCase();
  if (/^send\b/.test(l)) return "message";
  if (/^call\b/.test(l)) return "call";
  if (/^(post|publish)\b/.test(l)) return "post";
  if (/^share\b/.test(l)) return "share";
  if (/^(pay|confirm payment)\b/.test(l)) return "pay";
  if (/^(buy|purchase|confirm purchase)\b/.test(l)) return "buy";
  if (/^(place order|order now|confirm order)\b/.test(l)) return "order";
  if (/^(book now|reserve|confirm booking)\b/.test(l)) return "book";
  if (/^(delete|permanently delete|empty)\b/.test(l)) return "delete";
  return undefined;
}

/** Impacts whose question names the person, taken from the task's resolved contact when the step doesn't say. */
export function namesPerson(i: Impact | undefined): boolean {
  return i === "email" || i === "text" || i === "message" || i === "call";
}

/** The spoken question: "Here's the email to Hamza. Am I good to send?", "Am I good to call Mom?". */
export function confirmLine(c: Confirm): string {
  const to = c.to?.trim();
  switch (c.impact) {
    case "email":
    case "text":
    case "message":
      return `Here's the ${c.impact}${to ? ` to ${to}` : ""}. Am I good to send?`;
    case "call":
      return to ? `Am I good to call ${to}?` : "Am I good to make the call?";
    case "post":
      return "Am I good to post it?";
    case "share":
      return "Am I good to share it?";
    case "pay":
      return "Am I good to pay for it?";
    case "buy":
      return "Am I good to buy it?";
    case "order":
      return "Am I good to place the order?";
    case "book":
      return "Am I good to book it?";
    case "delete":
      return "Am I good to delete it?";
    default:
      return "Am I good to go ahead?";
  }
}
