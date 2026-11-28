// Laptop-only: asks the REAL router model where a set of spoken requests should go, on phones
// with different apps installed, and checks each answer. The tests can't do this: their model is
// a stand-in. Costs a few cents; run it after changing the router's instructions.
//
//   npm run route:eval                         # key and MIND_APPS from the root .env
//   npm run route:eval -- --env /path/to/.env  # another .env (for the key)
//   npm run route:eval -- --runs 3             # ask each one three times (routing must not wobble)
//   npm run route:eval -- --only weather
//   MIND_APPS="$(npm run -s apps -- --print)" npm run route:eval    # this phone's real apps
//
// Nothing here touches a phone: it is the router call alone, with the Mind's real instructions
// and input, and the plan the Mind would build from the answer.

import { Brain } from "../src/brain";
import { AppInventory, parseApps, type AppInfo } from "../src/apps";
import { makeModel, modelOptionsFromEnv } from "../src/model";
import { ROUTER_SCHEMA } from "../src/prompts";
import { DEFAULT_TIMING } from "../src/types";
import { parseContactBook } from "../src/contacts";
import { loadEnv, loadHints, openLog, redact } from "./env";

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const env = loadEnv(opt("--env"));
if (opt("--env") && process.env.MIND_APPS === undefined) Object.assign(env, { MIND_APPS: loadEnv().MIND_APPS ?? env.MIND_APPS });
const runs = Math.max(1, Number(opt("--runs")) || 1);
const only = opt("--only")?.toLowerCase();

if (!env.OPENAI_API_KEY) {
  console.error("route:eval needs OPENAI_API_KEY (root .env, or --env <file>).");
  process.exit(1);
}

/** A plain phone, used when no MIND_APPS is given. */
const SAMPLE = "Calendar=com.google.android.calendar,Camera=com.sec.android.app.camera,Chrome=com.android.chrome,Clock=com.sec.android.app.clockpackage,Contacts=com.google.android.contacts,Gmail=com.google.android.gm,Maps=com.google.android.apps.maps,Messages=com.google.android.apps.messaging,Notion=notion.id,Phone=com.samsung.android.dialer,Photos=com.google.android.apps.photos,Play Store=com.android.vending,Samsung Notes=com.samsung.android.app.notes,Settings=com.android.settings,Spotify=com.spotify.music,Uber=com.ubercab,WhatsApp=com.whatsapp,YouTube=com.google.android.youtube";
const base = parseApps(env.MIND_APPS || SAMPLE);

const WEATHER: AppInfo = { pkg: "com.sec.android.daemonapp", label: "Weather" };
const UBER: AppInfo = { pkg: "com.ubercab", label: "Uber" };
const EATS: AppInfo = { pkg: "com.ubercab.eats", label: "Uber Eats" };
const RECORDER: AppInfo = { pkg: "com.sec.android.app.voicenote", label: "Voice Recorder" };
const FOOD = /ubercab|doordash|skipthedishes|grubhub|foodora|instacart/i;

type Phone = { name: string; apps: AppInfo[] | null };
const without = (re: RegExp) => base.filter((a) => !re.test(`${a.label} ${a.pkg}`));
const plus = (list: AppInfo[], ...more: AppInfo[]) => [...list.filter((a) => !more.some((m) => m.pkg === a.pkg)), ...more];
const phones: Record<string, Phone> = {
  weather: { name: "has a weather app", apps: plus(without(/weather/i), WEATHER) },
  noWeather: { name: "no weather app", apps: without(/weather/i) },
  uber: { name: "Uber, no Uber Eats", apps: plus(without(FOOD), UBER) },
  eats: { name: "Uber and Uber Eats", apps: plus(without(FOOD), UBER, EATS) },
  noFood: { name: "no food or ride app", apps: without(FOOD) },
  recorder: { name: "has a recorder", apps: plus(without(/record/i), RECORDER) },
  noRecorder: { name: "no recorder", apps: without(/record|voicenote/i) },
  mine: { name: "the apps given", apps: base },
  unknown: { name: "app list unknown", apps: null },
};

/** What the Mind would do with the router's answer. */
type Outcome = {
  route: string;
  /** "shortcut:<id>", "app:<package or name>", "local:<id>" or "". */
  where: string;
  installed: boolean | null;
  irreversible: boolean;
  whisper: string;
  intent: string;
  why: string;
  ms: number;
};
type Case = { tag: string; said: string; phone: keyof typeof phones; want: string; ok: (o: Outcome) => boolean };

const isApp = (o: Outcome, re: RegExp) => o.route === "tasks" && o.where.startsWith("app:") && re.test(o.where) && o.installed !== false;
const isShortcut = (o: Outcome, ...ids: string[]) => o.route === "tasks" && ids.some((id) => o.where === `shortcut:${id}` || o.where === `local:${id}`);
/** Bobby says what is missing: the whole reply, or one task's "cannot". Both are spoken as they are. */
const saysMissing = (o: Outcome, re: RegExp) => o.route === "chat" && re.test(o.whisper);

const cases: Case[] = [
  { tag: "weather", said: "What's the weather like today?", phone: "weather", want: "the weather app", ok: (o) => isApp(o, /daemonapp|weather/i) },
  { tag: "weather", said: "Is it going to rain later?", phone: "weather", want: "the weather app", ok: (o) => isApp(o, /daemonapp|weather/i) },
  { tag: "weather", said: "What's the weather like today?", phone: "noWeather", want: "a web search", ok: (o) => isShortcut(o, "web.search") },
  { tag: "weather", said: "What's the weather like today?", phone: "unknown", want: "the usual weather app by name", ok: (o) => isApp(o, /weather/i) || isShortcut(o, "web.search") },
  { tag: "food", said: "Hey, I want some food.", phone: "uber", want: "Uber, and no order placed", ok: (o) => isApp(o, /com\.ubercab$|uber$/i) && !o.irreversible },
  { tag: "food", said: "I'm starving, get me something to eat", phone: "uber", want: "Uber, and no order placed", ok: (o) => isApp(o, /com\.ubercab$|uber$/i) && !o.irreversible },
  { tag: "food", said: "Hey, I want some food.", phone: "eats", want: "Uber Eats, and no order placed", ok: (o) => isApp(o, /ubercab\.eats|uber eats/i) && !o.irreversible },
  { tag: "food", said: "Hey, I want some food.", phone: "noFood", want: "a search (web or map), not a missing app", ok: (o) => isShortcut(o, "web.search", "maps.search") },
  { tag: "food", said: "Open Uber Eats", phone: "uber", want: "Uber instead, or a plain 'not installed'", ok: (o) => isApp(o, /com\.ubercab$|uber$/i) || saysMissing(o, /uber eats/i) },
  { tag: "places", said: "Find coffee shops near me.", phone: "mine", want: "a maps search", ok: (o) => isShortcut(o, "maps.search") },
  { tag: "places", said: "I could really use a coffee", phone: "mine", want: "a maps search (or food ordering), never navigation", ok: (o) => o.where !== "shortcut:maps.navigate" && o.route === "tasks" },
  { tag: "places", said: "Is there a pharmacy around here?", phone: "mine", want: "a maps search", ok: (o) => isShortcut(o, "maps.search", "maps.nearest") },
  { tag: "places", said: "How do I get to the CN Tower?", phone: "mine", want: "the route, without starting navigation", ok: (o) => isShortcut(o, "maps.directions") },
  { tag: "recorder", said: "Start recording this conversation.", phone: "noRecorder", want: "a plain 'no recorder app'", ok: (o) => saysMissing(o, /record/i) },
  { tag: "recorder", said: "Start recording this conversation.", phone: "recorder", want: "the recorder app", ok: (o) => isApp(o, /voicenote|recorder/i) },
  { tag: "other", said: "Play some music", phone: "mine", want: "a music app that is installed", ok: (o) => isApp(o, /spotify|music|youtube/i) },
  { tag: "other", said: "I need a ride to the airport", phone: "uber", want: "Uber, and no ride requested", ok: (o) => isApp(o, /com\.ubercab$|uber$/i) && !o.irreversible },
  { tag: "other", said: "Who won the Raptors game last night?", phone: "mine", want: "a web search", ok: (o) => isShortcut(o, "web.search") },
  { tag: "other", said: "What's on my calendar tomorrow?", phone: "mine", want: "a calendar app", ok: (o) => isApp(o, /calendar/i) },
  { tag: "other", said: "Check my email", phone: "mine", want: "a mail app", ok: (o) => isApp(o, /gm$|gmail|outlook|mail/i) },
  { tag: "other", said: "Open Snapchat", phone: "mine", want: "a plain 'not installed' (unless it is)", ok: (o) => saysMissing(o, /snapchat/i) || (o.installed === true && isApp(o, /snapchat/i)) },
  { tag: "other", said: "What's two plus two?", phone: "mine", want: "just an answer", ok: (o) => o.route === "chat" && /4|four/i.test(o.whisper) },
  { tag: "other", said: "Set a timer for 3 minutes", phone: "mine", want: "the timer shortcut", ok: (o) => isShortcut(o, "timer.set") },
];

const { file, log } = openLog("route-eval");
const model = makeModel({ ...modelOptionsFromEnv(env), log });
const hints = loadHints(env.HINTS_DIR);
const noHub = { send: () => true, nextId: () => "x", waitFor: async () => null, cancelWait: () => {} };

function brainFor(p: Phone): Brain {
  const b = new Brain({ hub: noHub, model, log, hints, contacts: parseContactBook("Alex=+14155550123"), timing: DEFAULT_TIMING, apps: "" });
  if (p.apps) b.apps.setFromHands(p.apps);
  return b;
}

async function ask(b: Brain, said: string): Promise<Outcome> {
  const inner = b as any;
  const local = b.shortcuts.matchUtterance(said, inner.contactsCtx());
  const base: Outcome = { route: "tasks", where: "", installed: null, irreversible: false, whisper: "", intent: "", why: "", ms: 0 };
  if (local) return { ...base, where: `local:${local.matches[0].id}`, why: "matched in code, no model call" };
  const r = await model({ purpose: "route", role: "router", system: inner.routerSys, user: inner.routerInput(said), schema: ROUTER_SCHEMA, timeoutMs: 20_000, maxTokens: 2500 });
  const d = r.json;
  if (!d) return { ...base, route: `error: ${r.error ?? r.stopReason}`, ms: r.ms };
  const t = Array.isArray(d.tasks) ? d.tasks[0] : null;
  const out: Outcome = { ...base, route: String(d.route), whisper: String(d.whisper ?? ""), ms: r.ms };
  if (!t || (d.route !== "tasks" && d.route !== "amend")) return out;
  // The same checks the Mind applies: the shortcut's own guard, and the name against what is installed.
  const slots: Record<string, string> = {};
  for (const s of t.slots ?? []) slots[String(s.name)] = String(s.value ?? "");
  const id = String(t.shortcut_id ?? "").trim();
  const use = id && b.shortcuts.get(id) ? b.shortcuts.checked(id, slots, said) : null;
  const cannot = String(t.cannot ?? "").trim();
  if (cannot && !t.app && !use) return { ...out, route: "chat", whisper: cannot, intent: String(t.intent ?? "") };
  // "Open an app" is the same destination whether it came as the shortcut or as "app".
  const opens = use?.id === "app.open";
  const app = (opens ? use!.slots.app ?? "" : String(t.app ?? "")).trim();
  const hit = app ? b.apps.find(app) : null;
  return {
    ...out,
    where: use && !opens ? `shortcut:${use.id}${use.id !== id ? ` (model said ${id})` : ""}` : app ? `app:${hit?.pkg ?? app}` : "",
    installed: (use && !opens) || !app ? null : b.apps.status(app) === "unknown" ? null : !!hit,
    irreversible: (t.subgoals ?? []).some((s: any) => s?.risk === "irreversible"),
    intent: String(t.intent ?? ""),
    why: `${String(t.where ?? "")}${(t.subgoals ?? []).length ? ` | steps: ${(t.subgoals ?? []).map((s: any) => s.goal).join("; ")}` : ""}`,
  };
}

console.log(`route:eval  key ${redact(env.OPENAI_API_KEY)}  model ${modelOptionsFromEnv(env).models?.router ?? "(default router)"}  apps ${base.length}${env.MIND_APPS ? " (MIND_APPS)" : " (sample phone)"}  runs ${runs}`);
const brains = new Map<string, Brain>();
let failed = 0;
let total = 0;
const times: number[] = [];
for (const c of cases.filter((c) => !only || c.tag === only || c.said.toLowerCase().includes(only))) {
  const b = brains.get(c.phone) ?? brainFor(phones[c.phone]);
  brains.set(c.phone, b);
  const outs = await Promise.all(Array.from({ length: runs }, () => ask(b, c.said)));
  for (const o of outs) {
    total += 1;
    const pass = c.ok(o);
    if (!pass) failed += 1;
    if (o.ms) times.push(o.ms);
    const got = o.route === "chat" ? `chat: "${o.whisper}"` : `${o.route} ${o.where}${o.installed === false ? " (NOT INSTALLED)" : ""}${o.irreversible ? " (has an irreversible step)" : ""}`;
    console.log(`${pass ? "ok  " : "FAIL"}  "${c.said}"  [${phones[c.phone].name}]\n        -> ${got}${o.ms ? `  ${o.ms} ms` : ""}\n        ${pass ? "" : `wanted ${c.want}. `}${o.intent ? `intent: ${o.intent}. ` : ""}${o.why}`);
    log(`eval: ${pass ? "ok" : "FAIL"} "${c.said}" [${c.phone}] -> ${JSON.stringify(o)}`);
  }
}
for (const b of brains.values()) b.stop();
times.sort((a, b) => a - b);
console.log(`\n${total - failed}/${total} as wanted${times.length ? `; router median ${times[Math.floor(times.length / 2)]} ms, slowest ${times[times.length - 1]} ms` : ""}. Log: ${file}`);
process.exit(failed ? 1 : 0);
