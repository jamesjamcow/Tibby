// What is installed on this phone, as far as the Mind knows. The router reasons from this list
// ("is there an app made for what the user wants?"), and every `launch` is resolved against it, so
// a name the model made up ("Google Maps" for an app labelled "Maps") still opens the right app
// and an app that isn't there is reported in plain words instead of being hunted for.
//
// Three sources, best first:
//   1. Hands: `apps_result` (or `caps_result.apps`), the phone's own list. See PROTOCOL-V2.md.
//   2. `MIND_APPS` in the env, written from a laptop by `npm run apps` until Hands sends the list.
//   3. What the Mind has seen: an app in front, an app that sent a notification.
// With 1 or 2 the list is complete: an app that isn't in it is not installed. With only 3 the
// Mind can't know that, so a missing app is found out by trying to launch it.

import { APP_LABELS, appLabel } from "./screen";

export type AppInfo = {
  pkg: string;
  label: string;
  /** A link the app answers, for apps with no icon in the app drawer (Samsung Weather). */
  uri?: string;
};

/** Never offered to the router: Bobby himself, home screens, the system. */
const HIDDEN = /^(?:dev\.bobby\.|android$|com\.android\.systemui$)|launcher/i;
const MAX_LISTED = 160;

/** "Google Maps" and "Maps", "the Notes app" and "Samsung Notes" are the same name. */
function plain(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9+ ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:the|my) /, "")
    .replace(/ app$/, "")
    .replace(/^(?:google|samsung|microsoft) (?=\S)/, "");
}

const looksLikePackage = (s: string) => /^[a-z][\w]*(\.[\w]+)+$/i.test(s.trim());

/** How to say an app's name: its label, never a package id. */
export function spokenApp(name: string, apps?: AppInventory): string {
  const hit = apps?.find(name);
  if (hit) return hit.label;
  const t = name.trim();
  return looksLikePackage(t) ? appLabel(t) : t;
}

/**
 * `MIND_APPS`: "Label=package" pairs separated by commas, with an optional link after a bar for
 * an app that has no launcher icon: `Maps=com.google.android.apps.maps,Weather=com.sec.android.daemonapp|samsungweather://`.
 */
export function parseApps(text: string | undefined): AppInfo[] {
  const out: AppInfo[] = [];
  for (const part of (text ?? "").split(",")) {
    const i = part.indexOf("=");
    if (i <= 0) continue;
    const label = part.slice(0, i).trim();
    const [pkg, uri] = part.slice(i + 1).split("|").map((s) => s.trim());
    if (!label || !looksLikePackage(pkg)) continue;
    out.push({ pkg, label, ...(uri ? { uri } : {}) });
  }
  return out;
}

/** Reads Hands' list: `[{pkg, label, uri?}]`. Anything malformed is skipped. */
export function appsFromHands(list: unknown): AppInfo[] {
  if (!Array.isArray(list)) return [];
  const out: AppInfo[] = [];
  for (const a of list) {
    const pkg = typeof a?.pkg === "string" ? a.pkg.trim() : "";
    if (!pkg) continue;
    const label = typeof a?.label === "string" && a.label.trim() ? a.label.trim() : appLabel(pkg);
    out.push({ pkg, label, ...(typeof a?.uri === "string" && a.uri ? { uri: a.uri } : {}) });
  }
  return out;
}

export class AppInventory {
  private fromHands: AppInfo[] | null = null;
  private fromEnv: AppInfo[] = [];
  private seen = new Map<string, AppInfo>();
  /** Names a launch couldn't find, as said and in plain form. Only matters while the list is incomplete. */
  private notFound = new Map<string, string>();
  private byPkg = new Map<string, AppInfo>();
  /** Called when what the router should be told changes. */
  onChange: () => void = () => {};

  constructor(env?: string) {
    this.fromEnv = parseApps(env);
    this.rebuild();
  }

  /** True when the list came from the phone itself: an app that isn't in it is not installed. */
  get complete(): boolean {
    return this.fromHands !== null || this.fromEnv.length > 0;
  }

  get source(): "hands" | "env" | "seen" | "none" {
    return this.fromHands ? "hands" : this.fromEnv.length ? "env" : this.seen.size ? "seen" : "none";
  }

  private rebuild() {
    const m = new Map<string, AppInfo>();
    // Later sources win on the label; a link from the env survives (Hands doesn't send one yet).
    for (const a of [...this.seen.values(), ...this.fromEnv, ...(this.fromHands ?? [])]) {
      const old = m.get(a.pkg);
      m.set(a.pkg, { ...old, ...a, ...(a.uri ?? old?.uri ? { uri: a.uri ?? old?.uri } : {}) });
    }
    this.byPkg = m;
  }

  /** The phone's own list. Replaces the last one. */
  setFromHands(list: AppInfo[]) {
    const before = this.block();
    this.fromHands = list;
    this.notFound.clear();
    this.rebuild();
    if (this.block() !== before) this.onChange();
  }

  /**
   * An app was in front or sent a notification: it is installed. `label` is the name a launch
   * found it by ("Weather" for com.sec.android.daemonapp), which beats a label guessed from the id.
   */
  noteSeen(pkg: string | undefined, label?: string) {
    if (!pkg || HIDDEN.test(pkg)) return;
    const name = label && !looksLikePackage(label) ? label.trim() : "";
    const known = this.byPkg.get(pkg);
    if (known && (!name || !this.seen.has(pkg) || known.label === name || this.complete)) return;
    this.seen.set(pkg, { pkg, label: name || appLabel(pkg) });
    if (name) this.notFound.delete(plain(name));
    this.rebuild();
    this.onChange();
  }

  /** A launch by this name found nothing. */
  noteMissing(name: string) {
    const key = plain(name);
    if (!key || this.find(name) || this.notFound.has(key)) return;
    this.notFound.set(key, spokenApp(name));
    if (!this.complete) this.onChange();
  }

  list(): AppInfo[] {
    return [...this.byPkg.values()].filter((a) => !HIDDEN.test(a.pkg)).sort((a, b) => a.label.localeCompare(b.label));
  }

  /** The installed app a name or package means, or null. */
  find(name: string): AppInfo | null {
    const q = name.trim();
    if (!q) return null;
    const direct = this.byPkg.get(q);
    if (direct) return direct;
    const all = this.list();
    const lower = q.toLowerCase();
    const want = plain(q);
    const famous = Object.entries(APP_LABELS).find(([, l]) => l.toLowerCase() === lower)?.[0];
    return (
      all.find((a) => a.label.toLowerCase() === lower) ??
      (want ? all.find((a) => plain(a.label) === want) : undefined) ??
      (famous ? this.byPkg.get(famous) : undefined) ??
      null
    );
  }

  /** "missing" is only ever said with a reason: the phone's list lacks it, or a launch failed. */
  status(name: string): "installed" | "missing" | "unknown" {
    if (this.find(name)) return "installed";
    if (this.complete || this.notFound.has(plain(name))) return "missing";
    return "unknown";
  }

  /** How to bring an app to the front: its link when it has no launcher icon, else a launch by package. */
  opener(name: string): { do: "launch"; app: string } | { do: "open"; uri: string; pkg: string } | null {
    const hit = this.find(name);
    if (!hit) return null;
    return hit.uri ? { do: "open", uri: hit.uri, pkg: hit.pkg } : { do: "launch", app: hit.pkg };
  }

  /** The section of the router's instructions that says what this phone has. */
  block(): string {
    const apps = this.list().slice(0, MAX_LISTED);
    const lines = apps.map((a) => `- ${a.label} (${a.pkg})`);
    const tried = [...this.notFound.values()];
    if (this.complete) {
      return `# Installed apps\nEvery app the user can open on this phone, as "Label (package)". An app that is not in this list is not installed.\n${lines.join("\n")}`;
    }
    const seen = lines.length ? `Seen on it so far:\n${lines.join("\n")}\nOther apps may be installed too.` : "Nothing is known about it yet.";
    return `# Installed apps\nThe phone has not given its full app list. ${seen} Name the usual app for the job by its common name; you will be told if it turns out to be missing.${tried.length ? `\nNot on this phone (tried and not found): ${tried.join(", ")}.` : ""}`;
  }
}
