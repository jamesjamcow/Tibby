// Turns a `screen_result` into a few compact lines for the model, and small helpers around it.

import type { Check, DoneWhen, ScreenNode, Target } from "./types";

/** Friendly names for common packages, so the model and Bobby see "Gmail", not a package id. */
export const APP_LABELS: Record<string, string> = {
  "com.google.android.gm": "Gmail",
  "com.google.android.apps.nexuslauncher": "Home screen",
  "com.android.launcher3": "Home screen",
  "com.sec.android.app.launcher": "Home screen",
  "com.android.systemui": "Notification shade",
  "com.whatsapp": "WhatsApp",
  "com.google.android.apps.messaging": "Messages",
  "com.android.chrome": "Chrome",
  "com.google.android.apps.maps": "Maps",
  "com.spotify.music": "Spotify",
  "com.android.settings": "Settings",
  "com.google.android.dialer": "Phone",
  "com.google.android.calendar": "Calendar",
  "com.google.android.youtube": "YouTube",
  "com.android.vending": "Play Store",
  "com.google.android.googlequicksearchbox": "Google",
  "com.instagram.android": "Instagram",
  "com.facebook.orca": "Messenger",
  "com.facebook.katana": "Facebook",
  "com.snapchat.android": "Snapchat",
  "com.discord": "Discord",
  "org.telegram.messenger": "Telegram",
  "com.twitter.android": "X",
  "com.zhiliaoapp.musically": "TikTok",
  "com.reddit.frontpage": "Reddit",
  "com.google.android.apps.photos": "Photos",
  "com.ubercab.eats": "Uber Eats",
};

export function appLabel(pkg: string | undefined): string {
  if (!pkg) return "unknown app";
  if (APP_LABELS[pkg]) return APP_LABELS[pkg];
  const last = pkg.split(".").pop() ?? pkg;
  return last.charAt(0).toUpperCase() + last.slice(1);
}

function clip(s: string, max: number) {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

/** Most node lines sent to the model for one screen. */
const MAX_LINES = 90;

/**
 * One line per useful node: `[n] "label" (Button) tap @540,1200`.
 * Nodes with neither a label nor a flag are dropped; long labels are clipped. `hint` is Hands'
 * extra field for an empty text field's placeholder. On a crowded screen, everything that can
 * be tapped, typed into or scrolled is kept and plain text is what gets trimmed, so a button
 * at the bottom of a long page is never lost.
 */
export function describeScreen(r: { [k: string]: any }): string {
  const nodes = Array.isArray(r.nodes) ? r.nodes : [];
  const head = `App: ${appLabel(r.app)} (${r.app ?? "?"})${r.size ? `, screen ${r.size[0]}x${r.size[1]}` : ""}`;
  const rows: { line: string; active: boolean }[] = [];
  for (const nd of nodes) {
    const text = clip(String(nd.text ?? ""), 120);
    const desc = clip(String(nd.desc ?? ""), 120);
    const hint = clip(String(nd.hint ?? ""), 80);
    const flags = [nd.tap && "tap", nd.edit && "edit", nd.scroll && "scroll"].filter(Boolean).join(" ");
    if (!text && !desc && !hint && !flags) continue;
    const parts: string[] = [];
    if (text) parts.push(`"${text}"`);
    if (desc && desc !== text) parts.push(text ? `desc="${desc}"` : `"${desc}"`);
    if (hint && hint !== text && hint !== desc) parts.push(`hint="${hint}"`);
    const label = parts.join(" ") || "(no label)";
    const cls = nd.cls ? ` (${String(nd.cls).split(".").pop()})` : "";
    const b = nd.bounds;
    const at = Array.isArray(b) && b.length === 4 ? ` @${Math.round((b[0] + b[2]) / 2)},${Math.round((b[1] + b[3]) / 2)}` : "";
    rows.push({ line: `[${nd.n}] ${label}${cls}${flags ? " " + flags : ""}${at}`, active: !!flags });
  }
  if (rows.length === 0) return `${head}\n(nothing readable on screen)`;
  let dropped = 0;
  let shown = rows;
  if (rows.length > MAX_LINES) {
    // Keep every actionable node; give what room is left to plain text, top of the screen first.
    let room = Math.max(0, MAX_LINES - rows.filter((x) => x.active).length);
    shown = rows.filter((x) => x.active || room-- > 0).slice(0, Math.max(MAX_LINES, 140));
    dropped = rows.length - shown.length;
  }
  const lines = [head, ...shown.map((x) => x.line)];
  if (dropped > 0) lines.push(`… ${dropped} more nodes not shown (plain text first)`);
  return lines.join("\n");
}

/** Longest single piece of text the router sees (a long message or post is kept whole up to here). */
const ROUTER_TEXT_MAX = 600;
/** Router screen budget: lines and characters. Over it, the top lines and the newest (bottom) lines are kept. */
const ROUTER_LINES_MAX = 220;
const ROUTER_CHARS_MAX = 14_000;
const ROUTER_HEAD_KEEP = 12;

/**
 * Everything the user can read on a screen, for the router: one line per piece of text, top to
 * bottom (then left to right), with no node numbers or pixels. Text that sits against one edge
 * is tagged `[left]` or `[right]`, which in a chat tells the other person's messages from the
 * user's own. A picture's own description is `(image: ...)`, a text field shows what is typed
 * in it. Status-bar clocks and repeated lines are dropped. On a very long screen the top lines
 * (who or what the screen is about) and the bottom lines (the newest messages) are kept.
 */
export function describeForRouter(r: { [k: string]: any } | null | undefined): string {
  if (!r) return "(no screen)";
  if (r.locked) return "(the phone is locked)";
  const nodes: any[] = Array.isArray(r.nodes) ? r.nodes : [];
  const width = Array.isArray(r.size) && Number(r.size[0]) > 0 ? Number(r.size[0]) : 0;
  const height = Array.isArray(r.size) && Number(r.size[1]) > 0 ? Number(r.size[1]) : 0;
  /** A control, not something to read: a Button class, or a small tappable icon (Compose sends those as plain Views). */
  const isButton = (nd: any, b: number[], cls: string, label: string) =>
    !!nd.tap && label.length <= 40 && (/button/i.test(cls) || (width > 0 && height > 0 && b[2] - b[0] <= width * 0.13 && b[3] - b[1] <= height * 0.08));
  const rows: { top: number; left: number; line: string }[] = [];
  nodes.forEach((nd, i) => {
    const b: number[] = Array.isArray(nd.bounds) && nd.bounds.length === 4 ? nd.bounds.map(Number) : [0, i, 0, i];
    const text = clip(String(nd.text ?? ""), ROUTER_TEXT_MAX);
    const desc = clip(String(nd.desc ?? ""), ROUTER_TEXT_MAX);
    const hint = clip(String(nd.hint ?? ""), 80);
    // The status-bar clock is not something the user is looking at.
    if (!desc && /^\d{1,2}:\d{2}(?:\s?[ap]m)?$/i.test(text) && b[1] < 100) return;
    const cls = String(nd.cls ?? "").split(".").pop() ?? "";
    let line = "";
    if (nd.edit) {
      if (nd.password) line = `(text field${hint ? `: ${hint}` : ""}, password)`;
      else line = text && text !== hint ? `(text field, holds: "${text}")` : `(text field${hint || desc ? `: ${hint || desc}` : ""}, empty)`;
    } else if (/image/i.test(cls) && !text) {
      if (!desc) return;
      line = isButton(nd, b, cls, desc) ? `(button: ${desc})` : `(image: ${desc})`;
    } else {
      const label = text || desc;
      if (!label) return;
      line = text && desc && desc !== text && !desc.includes(text) ? `${text} (${desc})` : desc.length > text.length && desc.includes(text) ? desc : label;
      if (isButton(nd, b, cls, label)) line = `(button: ${label})`;
    }
    if (width && !nd.edit && !line.startsWith("(button")) {
      const w = b[2] - b[0];
      const cx = (b[0] + b[2]) / 2;
      if (w > 0 && w <= width * 0.8) {
        if (cx < width * 0.42) line = `[left] ${line}`;
        else if (cx > width * 0.58) line = `[right] ${line}`;
      }
    }
    if (nd.selected) line += " (selected)";
    if (nd.checked === true) line += " (on)";
    rows.push({ top: b[1], left: b[0], line });
  });
  // Reading order. Chat lists are often laid out bottom-up in the tree; the screen is not.
  const order = rows.map((x, i) => ({ ...x, i })).sort((a, b) => a.top - b.top || a.left - b.left || a.i - b.i);
  const lines: string[] = [];
  for (const x of order) if (lines[lines.length - 1] !== x.line) lines.push(x.line);
  const head = `App: ${appLabel(r.app)} (${r.app ?? "?"})`;
  if (lines.length === 0) return `${head}\n(no readable text on screen: a picture, video, map or game)`;
  let shown = lines;
  let dropped = 0;
  const size = (ls: string[]) => ls.reduce((n, l) => n + l.length + 1, 0);
  if (lines.length > ROUTER_LINES_MAX || size(lines) > ROUTER_CHARS_MAX) {
    const top = lines.slice(0, ROUTER_HEAD_KEEP);
    const tail: string[] = [];
    let room = ROUTER_CHARS_MAX - size(top);
    for (let i = lines.length - 1; i >= ROUTER_HEAD_KEEP && tail.length < ROUTER_LINES_MAX - ROUTER_HEAD_KEEP; i--) {
      room -= lines[i].length + 1;
      if (room < 0) break;
      tail.unshift(lines[i]);
    }
    dropped = lines.length - top.length - tail.length;
    shown = [...top, `… ${dropped} lines in between not shown`, ...tail];
  }
  return [head, ...shown].join("\n");
}

/** A short fingerprint of a screen, to notice when an action changed nothing. */
export function screenKey(r: { [k: string]: any }): string {
  const nodes = Array.isArray(r.nodes) ? r.nodes : [];
  return (r.app ?? "") + "|" + nodes.map((n: any) => `${n.text ?? ""}/${n.desc ?? ""}/${n.hint ?? ""}`).join("|");
}

// ---------- v2: compact screens, fingerprints, code checks, stable targets ----------

const LABEL = (nd: any): string[] => [nd.text, nd.desc, nd.hint].map((s) => String(s ?? "")).filter(Boolean);

/** Hands' `hash`, or our own fingerprint of app + labels + flags (old Hands send none). */
export function fingerprint(r: { [k: string]: any }): string {
  if (typeof r.hash === "string" && r.hash) return r.hash;
  const nodes: any[] = Array.isArray(r.nodes) ? r.nodes : [];
  const s = screenKey(r) + "|" + nodes.map((n) => `${n.tap ? 1 : 0}${n.edit ? 1 : 0}${n.checked ? 1 : 0}`).join("");
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return "f" + (h >>> 0).toString(16);
}

/** True when the tree has nothing the executor can use (web view, canvas, empty). */
export function unreadable(r: { [k: string]: any }): boolean {
  if (r.locked) return false;
  const nodes: any[] = Array.isArray(r.nodes) ? r.nodes : [];
  const labelled = nodes.filter((n) => LABEL(n).length > 0 && !/^\d{1,2}:\d{2}$/.test(String(n.text ?? "")));
  return labelled.length === 0;
}

/**
 * The executor's view of a screen: one line per useful node, no pixel coordinates (the model
 * can't use them), v2 state flags when Hands sends them.
 *   [3] "Reply" (Button) tap     [7] hint="Compose email" (EditText) edit focused
 */
export function describeCompact(r: { [k: string]: any }, maxLines = 80): string {
  const nodes: any[] = Array.isArray(r.nodes) ? r.nodes : [];
  const head = `App: ${appLabel(r.app)} (${r.app ?? "?"})`;
  const rows: { line: string; active: boolean }[] = [];
  for (const nd of nodes) {
    const text = clip(String(nd.text ?? ""), 100);
    const desc = clip(String(nd.desc ?? ""), 100);
    const hint = clip(String(nd.hint ?? ""), 60);
    const flags = [
      nd.tap && "tap",
      nd.edit && "edit",
      nd.scroll && (Array.isArray(nd.scrollDirs) && nd.scrollDirs.length ? `scroll:${nd.scrollDirs.join("/")}` : "scroll"),
      nd.checked === true && "checked",
      nd.selected && "selected",
      nd.focused && "focused",
      nd.disabled && "disabled",
      nd.password && "password",
    ]
      .filter(Boolean)
      .join(" ");
    if (!text && !desc && !hint && !flags) continue;
    const parts: string[] = [];
    if (text) parts.push(`"${text}"`);
    if (desc && desc !== text) parts.push(text ? `desc="${desc}"` : `"${desc}"`);
    if (hint && hint !== text && hint !== desc) parts.push(`hint="${hint}"`);
    const cls = nd.cls ? ` (${String(nd.cls).split(".").pop()})` : "";
    rows.push({ line: `[${nd.n}] ${parts.join(" ") || "(no label)"}${cls}${flags ? " " + flags : ""}`, active: /tap|edit|scroll/.test(flags) });
  }
  if (rows.length === 0) return `${head}\n(nothing readable on screen)`;
  let shown = rows;
  let dropped = 0;
  if (rows.length > maxLines) {
    let room = Math.max(0, maxLines - rows.filter((x) => x.active).length);
    shown = rows.filter((x) => x.active || room-- > 0);
    dropped = rows.length - shown.length;
  }
  return [head, ...shown.map((x) => x.line), ...(dropped ? [`… ${dropped} plain-text nodes not shown`] : [])].join("\n");
}

function visibleLabels(r: { [k: string]: any }): string[] {
  const nodes: any[] = Array.isArray(r.nodes) ? r.nodes : [];
  return nodes.flatMap((n) => LABEL(n).map((s) => s.toLowerCase()));
}

/** Is `want` (package or label) the app in front? */
export function appMatches(app: string | undefined, want: string): boolean {
  if (!app) return false;
  const w = want.trim().toLowerCase();
  if (!w) return true;
  const label = appLabel(app).toLowerCase();
  return app.toLowerCase().includes(w) || label === w || label.includes(w);
}

/** Finds a node by a stable selector (key, id, label). */
export function findNode(r: { [k: string]: any }, sel: { key?: string; id?: string; text?: string }): ScreenNode | null {
  const nodes: any[] = Array.isArray(r.nodes) ? r.nodes : [];
  if (sel.key) return nodes.find((n) => n.key === sel.key) ?? null;
  if (sel.id) {
    const id = sel.id;
    return nodes.find((n) => n.id === id || String(n.id ?? "").endsWith(`:id/${id}`)) ?? null;
  }
  if (sel.text) {
    const q = sel.text.toLowerCase();
    return (
      nodes.find((n) => LABEL(n).some((s) => s.toLowerCase() === q)) ??
      nodes.find((n) => LABEL(n).some((s) => s.toLowerCase().includes(q))) ??
      null
    );
  }
  return null;
}

/**
 * Checks a condition in code. Returns null when it holds, else a short reason. Returns
 * "unknown" when the check has nothing code can test (then a cheap model call decides).
 */
export function checkScreen(c: Check | undefined, r: { [k: string]: any } | null, actApp?: string): string | null {
  if (!c) return null;
  const has = (c.app ? 1 : 0) + (c.text_present?.length ? 1 : 0) + (c.text_absent?.filter(Boolean).length ? 1 : 0) + (c.field ? 1 : 0);
  if (has === 0) return "unknown";
  if (!r) return "no screen";
  if (r.locked) return "the phone is locked";
  const app = r.app ?? actApp;
  if (c.app && !appMatches(app, c.app)) return `expected ${c.app} in front, got ${appLabel(app)}`;
  const seen = visibleLabels(r);
  const wants = (c.text_present ?? []).map((t) => t.toLowerCase()).filter(Boolean);
  if (wants.length && !wants.some((w) => seen.some((s) => s.includes(w)))) return `"${c.text_present![0]}" is not on screen`;
  for (const t of c.text_absent ?? []) {
    if (t && seen.some((s) => s.includes(t.toLowerCase()))) return `"${t}" is still on screen`;
  }
  if (c.field) {
    const nd: any = findNode(r, c.field);
    if (!nd) return `field ${c.field.key ?? c.field.id ?? c.field.text} not found`;
    const val = String(nd.text ?? "").trim().toLowerCase();
    const want = c.field.value.trim().toLowerCase();
    if (val !== want && !(want && val.includes(want))) return `field holds "${nd.text ?? ""}", not "${c.field.value}"`;
  }
  return null;
}

/** Fewer useful nodes than this: the app is still loading or between pages. */
const SPARSE_NODES = 4;

/** A screen with almost nothing on it yet (an app still loading, a page mid-transition). */
export function settling(r: { [k: string]: any } | null): boolean {
  if (!r || r.locked) return false;
  const nodes: any[] = Array.isArray(r.nodes) ? r.nodes : [];
  return nodes.filter((n) => LABEL(n).length > 0 || n.tap || n.edit).length < SPARSE_NODES;
}

/** Is `goal` only about bringing `app` to the front ("Open Gmail")? */
export function opensApp(goal: string | undefined, app: string | undefined): boolean {
  if (!goal || !app) return false;
  const m = /^\s*(?:open|launch|start|switch to|go to|bring up)\s+(?:the\s+)?(.+?)(?:\s+app)?[\s.!]*$/i.exec(goal);
  if (!m) return false;
  const name = m[1].trim().toLowerCase();
  if (appMatches(app, name)) return true;
  // "Google Calendar" for Calendar: only a maker's name may be left once the app's name is taken out.
  const label = appLabel(app).toLowerCase();
  const i = name.indexOf(label);
  return label.length > 2 && i >= 0 && /^(?:\s|google|samsung|android|my|the|app)*$/.test(name.slice(0, i) + " " + name.slice(i + label.length));
}

export type DoneCtx = {
  /** The sub-goal's own words ("Open the latest email"). */
  goal?: string;
  /** The whole task, for the model check ("Reply to the latest email with ..."). */
  task?: string;
  /** Code alone decides nothing (the executor is improvising around a taught skill's demo-made check). */
  strict?: boolean;
};

/**
 * A sub-goal's `done_when`, in code. Returns null when that alone shows the sub-goal finished, a
 * reason when it shows it isn't, "unknown" when code has nothing to test, and "weak" when the
 * code check holds but doesn't prove the goal: only the app in front for a goal that is more than
 * opening it, a check the planner model guessed, or a screen that is still loading. On "weak"
 * and "unknown" the cheap model check decides.
 */
export function doneInCode(dw: DoneWhen | undefined, r: { [k: string]: any } | null, actApp?: string, ctx: DoneCtx = {}): string | null {
  const why = checkScreen(dw, r, actApp);
  // A check made from one demo is only a hint, either way, once the executor does it differently.
  if (why !== null && ctx.strict && r && !r.locked) return "unknown";
  if (why !== null || !dw) return why;
  if (appOnly(dw)) {
    // Opening the app is the whole goal: the app in front is the proof (Hands waits for it to load).
    if (ctx.goal === undefined || opensApp(ctx.goal, dw.app)) return ctx.strict ? "weak" : null;
    return "weak";
  }
  if (settling(r)) return "weak";
  return dw.planned || ctx.strict ? "weak" : null;
}

/** The check names only the app in front. */
export function appOnly(dw: DoneWhen): boolean {
  return !!dw.app && !dw.text_present?.length && !dw.text_absent?.filter(Boolean).length && !dw.field;
}

/** A done check that needs no waiting for the screen to load: an app-only check of an "Open <app>" goal. */
export function opensOnly(dw: DoneWhen, ctx: DoneCtx): boolean {
  return appOnly(dw) && (ctx.goal === undefined || opensApp(ctx.goal, dw.app));
}

/**
 * A selector for node `n` of `screen` that survives the next screen read: key, then resource
 * id, then a label that is unique on the screen. Null when the node can only be named by `n`.
 */
export function stableTarget(screen: { [k: string]: any }, n: number): Target | null {
  const nodes: any[] = Array.isArray(screen.nodes) ? screen.nodes : [];
  const nd = nodes.find((x) => x.n === n);
  if (!nd) return null;
  if (nd.key) return { key: nd.key };
  if (nd.id) return { id: nd.id };
  for (const label of LABEL(nd)) {
    const same = nodes.filter((x) => LABEL(x).some((s) => s.toLowerCase() === label.toLowerCase()));
    if (same.length === 1) return { text: label };
  }
  return null;
}

/** Label of node n, for logs and recipes. */
export function nodeLabel(screen: { [k: string]: any }, n: number): string {
  const nodes: any[] = Array.isArray(screen.nodes) ? screen.nodes : [];
  const nd = nodes.find((x) => x.n === n);
  return nd ? LABEL(nd)[0] ?? String(nd.cls ?? "") : "";
}
