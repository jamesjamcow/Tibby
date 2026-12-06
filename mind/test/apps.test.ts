// App or search: a request goes to an installed app made for it, to a web search when there is
// none, and to a plain spoken reason when the phone can't do it. The pretend model stands in for
// the real one's judgement (it reads the same "Installed apps" list); what these tests pin down is
// the Mind's side: the list reaches the router, names are settled against it, a missing app is
// caught and decided again, and looking for places can never start navigation.

import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, sleep, until, type T } from "./helpers";
import { AppInventory, parseApps } from "../src/apps";
import { ShortcutIndex } from "../src/shortcuts";
import { routerSystem } from "../src/prompts";

const ended = (t: T, status?: string) => t.tasks().filter((m) => m.status !== "started" && (!status || m.status === status));
/** One spoken turn, the way the Mouth sends it: a request. */
function speak(t: T, text: string) {
  t.mouth!.request(text);
}
const spoken = (t: T) => t.fromMind("progress").filter((m) => m.priority !== "silent").map((m) => String(m.text));
const whispered = (t: T) => t.fromMind("whisper").map((m) => String(m.text));
/** What was done on the phone, leaving out the pauses for a screen to load. */
const acts = (t: T) => t.acts().filter((a) => a.do !== "wait").map((a) => (a.do === "open" ? `open ${a.uri ?? a.action}` : a.do === "launch" ? `launch ${a.app}` : a.do));
const routerSaw = (t: T) => String((t.ai.calls.filter((c) => c.role === "route").pop() as any)?.system ?? "");
const tail = (t: T) => t.lines.slice(-30).join("\n");

// ---------- the inventory on its own ----------

test("inventory: MIND_APPS is parsed, names are settled, an app with no icon opens from its link", () => {
  assert.deepEqual(parseApps("Maps=com.google.android.apps.maps, Weather=com.sec.android.daemonapp|samsungweather://,junk,=x,Bad=notapackage"), [
    { pkg: "com.google.android.apps.maps", label: "Maps" },
    { pkg: "com.sec.android.daemonapp", label: "Weather", uri: "samsungweather://" },
  ]);
  const apps = new AppInventory("Maps=com.google.android.apps.maps,Weather=com.sec.android.daemonapp|samsungweather://,Uber=com.ubercab,Samsung Notes=com.samsung.android.app.notes,Gmail=com.google.android.gm");
  assert.equal(apps.complete, true);
  // The model's name for an app is not always the phone's label.
  assert.equal(apps.find("Google Maps")?.pkg, "com.google.android.apps.maps");
  assert.equal(apps.find("the Maps app")?.pkg, "com.google.android.apps.maps");
  assert.equal(apps.find("com.ubercab")?.label, "Uber");
  assert.equal(apps.find("notes")?.label, "Samsung Notes");
  // A different product is not the installed one, however alike the names.
  assert.equal(apps.find("Uber Eats"), null);
  assert.equal(apps.status("Uber Eats"), "missing");
  assert.equal(apps.status("Voice Recorder"), "missing");
  assert.deepEqual(apps.opener("Weather"), { do: "open", uri: "samsungweather://", pkg: "com.sec.android.daemonapp" });
  assert.deepEqual(apps.opener("Google Maps"), { do: "launch", app: "com.google.android.apps.maps" });
  assert.match(apps.block(), /An app that is not in this list is not installed/);
  assert.match(apps.block(), /^- Weather \(com\.sec\.android\.daemonapp\)$/m);
});

test("inventory: with no list from the phone, apps are learned as they are seen and tried", () => {
  const apps = new AppInventory();
  let changes = 0;
  apps.onChange = () => (changes += 1);
  assert.equal(apps.complete, false);
  assert.equal(apps.status("Weather"), "unknown");
  assert.match(apps.block(), /has not given its full app list/);
  apps.noteSeen("com.google.android.gm");
  apps.noteSeen("dev.tibby.app");
  apps.noteSeen("com.sec.android.app.launcher");
  assert.deepEqual(apps.list().map((a) => a.label), ["Gmail"]);
  apps.noteMissing("Voice Recorder");
  assert.equal(apps.status("Voice Recorder"), "missing");
  assert.match(apps.block(), /Not on this phone \(tried and not found\): Voice Recorder\./);
  // A launch by name that worked teaches the name of an app whose id says nothing.
  apps.noteSeen("com.sec.android.daemonapp", "Weather");
  assert.equal(apps.find("weather")?.pkg, "com.sec.android.daemonapp");
  assert.ok(changes >= 3);
  // The phone's own list replaces guesses and makes absence mean something.
  apps.setFromHands([{ pkg: "com.ubercab", label: "Uber" }]);
  assert.equal(apps.complete, true);
  assert.equal(apps.source, "hands");
  assert.equal(apps.status("Recorder"), "missing");
});

test("the router's instructions end with the installed apps, so the rest of them stays cached", () => {
  const cat = new ShortcutIndex().catalogue();
  const a = routerSystem(["hint one"], cat, new AppInventory("Uber=com.ubercab").block());
  const b = routerSystem(["hint one"], cat, new AppInventory("Uber=com.ubercab,Maps=com.google.android.apps.maps").block());
  const shared = a.slice(0, a.indexOf("# Installed apps"));
  assert.ok(shared.length > 2000);
  assert.ok(b.startsWith(shared), "everything before the app list is byte for byte the same");
  assert.match(a, /# Where a request goes/);
  assert.match(a, /A search is the fallback\. Never choose it while an installed app does the job/);
});

// ---------- shortcuts: places, navigation, web search, opening apps ----------

const idx = new ShortcutIndex();
const ctx = { contacts: [], now: new Date("2026-11-27T17:00:00") };

test("looking for places is a maps search; only asking to be taken somewhere is navigation", () => {
  for (const said of ["find coffee shops near me", "Find coffee shops near me.", "show me gas stations nearby", "find me an ATM close by"]) {
    const r = idx.matchUtterance(said, ctx);
    assert.ok(r, said);
    assert.equal(r!.matches[0].id, "maps.search", said);
    const open = r!.plans[0].subgoals[0].direct![0];
    assert.match(open.uri!, /^geo:0,0\?q=/, said);
    assert.equal(open.pkg, "com.google.android.apps.maps");
    assert.equal(r!.plans[0].said, said.replace(/\.$/, ""), "the plan keeps the user's words, for the checks below");
  }
  assert.equal(idx.matchOne("find coffee shops near me", ctx)!.slots.query, "coffee shops near me");
  for (const said of ["navigate to the airport", "take me to the nearest gas station", "start navigation to 20 King Street"]) {
    assert.equal(idx.matchOne(said, ctx)?.id, "maps.navigate", said);
  }
  // Asking for the way is the route preview, which starts nothing.
  for (const said of ["get directions to the CN Tower", "directions to 20 King Street", "how do I get to the CN Tower"]) {
    assert.equal(idx.matchOne(said, ctx)?.id, "maps.directions", said);
  }
  // "Get me X" is not "get me to X".
  assert.equal(idx.matchOne("get me a coffee", ctx), null);
  assert.equal(idx.matchOne("take me through my notifications", ctx), null);
  // The router chose navigation for words that never asked for it: the shortcut sends it to a
  // search, or to the route preview when the user asked for the way.
  assert.deepEqual(idx.checked("maps.navigate", { place: "coffee shops near me" }, "coffee shops near me"), { id: "maps.search", slots: { query: "coffee shops near me" } });
  assert.deepEqual(idx.checked("maps.navigate", { place: "CN Tower" }, "what's the best route to the CN Tower"), { id: "maps.directions", slots: { place: "CN Tower" } });
  assert.deepEqual(idx.checked("maps.navigate", { place: "the airport" }, "can you take me to the airport"), { id: "maps.navigate", slots: { place: "the airport" } });
  assert.deepEqual(idx.checked("maps.search", { query: "coffee" }, "coffee"), { id: "maps.search", slots: { query: "coffee" } });
});

test("web search is a link to the default browser, and matched in code only when the user names the web", () => {
  const p = idx.plan("web.search", { query: "today's weather" }, ctx) as any;
  assert.deepEqual(p.subgoals[0].direct, [{ do: "open", uri: "https://www.google.com/search?q=today's%20weather" }]);
  assert.equal(idx.matchOne("google best ramen near me", ctx)!.id, "web.search");
  assert.equal(idx.matchOne("search the web for sourdough recipes", ctx)!.slots.query, "sourdough recipes");
  assert.equal(idx.matchOne("look up the score online", ctx)!.slots.query, "the score");
  // Could belong in an app: the router decides, with the installed apps in view.
  assert.equal(idx.matchOne("search for the weather in Toronto", ctx), null);
  assert.equal(idx.matchOne("look up Sarah's number", ctx), null);
});

test("'open X' is instant for any app the phone has, and the router's for one it lacks", () => {
  const apps = new AppInventory("Bambu Handy=bbl.intl.bambulab.com,Maps=com.google.android.apps.maps,Uber=com.ubercab");
  const withApps = { ...ctx, apps };
  assert.deepEqual(idx.matchOne("open Bambu Handy", withApps), { id: "app.open", slots: { app: "Bambu Handy" }, confidence: "high" });
  const maps = idx.matchUtterance("open Google Maps", withApps)!.plans[0];
  assert.deepEqual(maps.subgoals[0].direct, [{ do: "launch", app: "com.google.android.apps.maps" }]);
  assert.equal(maps.title, "Open Maps");
  assert.equal(idx.matchOne("open Uber Eats", withApps), null, "not installed: the router may know an app that does the same job");
  assert.equal(idx.matchOne("open Voice Recorder", withApps), null);
  // No list: well-known names are still trusted, as before.
  assert.equal(idx.matchOne("open Spotify", ctx)!.id, "app.open");
});

// ---------- weather ----------

test("weather: a weather app is installed -> it is opened, and nothing is searched", async () => {
  const t = await setup({ v2: true });
  try {
    speak(t, "What's the weather like today?");
    assert.ok(await until(() => ended(t).length > 0, 6000), tail(t));
    assert.equal(ended(t)[0].status, "done", tail(t));
    assert.deepEqual(acts(t), ["launch com.example.weather"]);
    assert.equal(t.hub.phone.currentApp(), "com.example.weather");
    assert.equal(t.hub.phone.opens.length, 0, "no intent, so no search");
    assert.match(routerSaw(t), /^- Weather \(com\.example\.weather\)$/m, "the router was shown what is installed");
    assert.deepEqual(spoken(t), ["Opening Weather.", "Here's the weather."]);
  } finally {
    await t.close();
  }
});

test("weather: no weather app -> a web search in the browser, not Android's search chooser", async () => {
  const t = await setup({ v2: true, without: ["weather"] });
  try {
    speak(t, "What's the weather like today?");
    assert.ok(await until(() => ended(t).length > 0, 6000), tail(t));
    assert.equal(ended(t)[0].status, "done", tail(t));
    assert.deepEqual(acts(t), ["open https://www.google.com/search?q=weather%20today"]);
    assert.ok(!t.acts().some((a) => a.action === "android.intent.action.WEB_SEARCH"));
    assert.equal(t.hub.phone.query, "weather today");
    assert.equal(t.hub.phone.currentApp(), "com.android.chrome");
    assert.doesNotMatch(routerSaw(t), /Weather \(/);
    assert.equal(t.ai.count("exec"), 0);
  } finally {
    await t.close();
  }
});

test("weather: the model insists on an app the phone lacks -> caught, decided again, searched", async () => {
  const t = await setup({ v2: true, without: ["weather"] });
  let calls = 0;
  // First answer: a weather app, whatever the list says. The second call is the stock rule.
  t.ai.override("route", () => (++calls === 1 ? { route: "tasks", question: "", options: [], whisper: "", teach: "", say: "", cancel_scope: "", tasks: [{ title: "Show the weather", goal: "see today's weather", intent: "see today's weather", where: "the weather app", done_say: "Here's the weather.", shortcut_id: "", slots: [], app: "Weather", subgoals: [] }] } : null));
  try {
    speak(t, "What's the weather like today?");
    assert.ok(await until(() => ended(t).length > 0, 6000), tail(t));
    assert.equal(ended(t)[0].status, "done", tail(t));
    assert.deepEqual(acts(t), ["launch Weather", "open https://www.google.com/search?q=weather%20today"]);
    assert.equal(t.ai.count("route"), 2);
    assert.match(t.ai.calls.filter((c) => c.role === "route")[1].user, /but Weather is not on this phone/);
    assert.equal(t.ai.count("exec"), 0, "a missing app is not something to look for on the screen");
    assert.equal(ended(t)[0].title, 'Search "weather today"', "the task is renamed to what it became");
  } finally {
    await t.close();
  }
});

test("weather: an installed weather app with no icon (Samsung Weather) opens from its link in MIND_APPS", async () => {
  const t = await setup({ v2: true, noAppList: true, noIcon: ["weather"], env: { MIND_APPS: "Chrome=com.android.chrome,Maps=com.google.android.apps.maps,Weather=com.example.weather|weather://" } });
  try {
    assert.equal(t.brain.apps.source, "env");
    speak(t, "What's the weather like today?");
    assert.ok(await until(() => ended(t).length > 0, 6000), tail(t));
    assert.equal(ended(t)[0].status, "done", tail(t));
    assert.deepEqual(t.acts().map((a) => [a.do, a.uri, a.pkg]), [["open", "weather://", "com.example.weather"]]);
    assert.equal(t.hub.phone.currentApp(), "com.example.weather");
  } finally {
    await t.close();
  }
});

// ---------- food ----------

test("'I want some food' -> the installed app that delivers food, opened at food; nothing is ordered", async () => {
  const t = await setup({ v2: true });
  try {
    speak(t, "Hey, I want some food");
    assert.ok(await until(() => ended(t).length > 0, 6000), tail(t));
    assert.equal(ended(t)[0].status, "done", tail(t));
    assert.equal(acts(t)[0], "launch com.ubercab");
    assert.deepEqual(t.hub.phone.screen, { kind: "uber", tab: "food" });
    assert.equal(t.hub.phone.orders, 0, "ordering spends money: the user's step");
    assert.equal(t.fromMind("confirm_request").length, 0);
    assert.equal(t.fromMind("ask_request").length, 0, "no question: assume and act");
    assert.deepEqual(spoken(t), ["Opening Uber.", "Opening food.", "Here are places to order from."]);
  } finally {
    await t.close();
  }
});

test("food: the model names Uber Eats, which isn't installed -> decided again with what is: Uber", async () => {
  const t = await setup({ v2: true });
  let calls = 0;
  t.ai.override("route", () => (++calls === 1 ? { route: "tasks", question: "", options: [], whisper: "", teach: "", say: "", cancel_scope: "", tasks: [{ title: "Order food", goal: "get food delivered", intent: "get food delivered", where: "Uber Eats", done_say: "Uber Eats is open.", shortcut_id: "", slots: [], app: "Uber Eats", subgoals: [] }] } : null));
  try {
    speak(t, "Hey, I want some food");
    assert.ok(await until(() => ended(t).length > 0, 6000), tail(t));
    assert.equal(ended(t)[0].status, "done", tail(t));
    assert.deepEqual(acts(t).filter((a) => a.startsWith("launch")), ["launch Uber Eats", "launch com.ubercab"]);
    assert.deepEqual(t.hub.phone.screen, { kind: "uber", tab: "food" });
    assert.equal(t.hub.phone.orders, 0);
  } finally {
    await t.close();
  }
});

// ---------- coffee shops ----------

test("'find coffee shops near me' is a Maps search every time, with no model call, and never navigation", async () => {
  const t = await setup({ v2: true });
  try {
    for (let i = 0; i < 3; i++) {
      t.hub.phone.reset();
      speak(t, "Find coffee shops near me.");
      assert.ok(await until(() => ended(t).length === i + 1, 6000), tail(t));
      assert.equal(ended(t)[i].status, "done", tail(t));
      assert.equal(t.hub.phone.screen.kind, "map_search");
      assert.equal(t.hub.phone.mapQuery, "coffee shops near me");
    }
    assert.deepEqual(acts(t), Array(3).fill("open geo:0,0?q=coffee%20shops%20near%20me"));
    assert.ok(t.acts().every((a) => a.pkg === "com.google.android.apps.maps"));
    assert.equal(t.hub.phone.navStarts, 0, "navigation never started");
    assert.equal(t.ai.count("route"), 0, "matched in code: the same words always take the same route");
  } finally {
    await t.close();
  }
});

test("coffee shops: even when the model picks the directions shortcut, it becomes a search", async () => {
  const t = await setup({ v2: true });
  t.ai.override("route", () => ({ route: "tasks", question: "", options: [], whisper: "", teach: "", say: "", cancel_scope: "", tasks: [{ title: "Directions to coffee", goal: "coffee shops near me", intent: "find coffee nearby", where: "maps", done_say: "Nearby coffee shops found.", shortcut_id: "maps.navigate", slots: [{ name: "place", value: "coffee shops near me" }], app: "", subgoals: [] }] }));
  try {
    speak(t, "I could really use a coffee shop near me");
    assert.ok(await until(() => ended(t).length > 0, 6000), tail(t));
    assert.equal(ended(t)[0].status, "done", tail(t));
    assert.deepEqual(acts(t), ["open geo:0,0?q=coffee%20shops%20near%20me"]);
    assert.equal(t.hub.phone.navStarts, 0);
    // Asking to be taken somewhere still starts navigation.
    speak(t, "Take me to the CN Tower");
    assert.ok(await until(() => ended(t).length > 1, 6000), tail(t));
    assert.equal(t.hub.phone.navStarts, 1);
    assert.equal(t.hub.phone.navPlace, "the CN Tower");
  } finally {
    await t.close();
  }
});

// ---------- an app that isn't there ----------

test("no recorder app, and the phone listed its apps -> said plainly, with nothing tried", async () => {
  const t = await setup({ v2: true });
  try {
    speak(t, "Start recording this conversation.");
    // Nothing to do, so there is no task: the reason goes to the voice as its next line.
    assert.ok(await until(() => whispered(t).some((s) => /recorder/i.test(s)), 6000), tail(t));
    await sleep(100);
    assert.equal(whispered(t).pop(), "There's no voice recorder app on this phone.");
    assert.equal(t.tasks().length, 0);
    assert.equal(t.acts().length, 0);
    assert.equal(t.fromMind("ask_request").length, 0, "nothing to ask: there is no choice to make");
  } finally {
    await t.close();
  }
});

test("no recorder app, and Hands can't list apps (today's phone) -> one failed launch, then the plain reason", async () => {
  const t = await setup({ v2: true, noAppList: true });
  try {
    assert.equal(t.brain.apps.complete, false);
    speak(t, "Start recording this conversation.");
    assert.ok(await until(() => ended(t).length > 0, 6000), tail(t));
    assert.equal(ended(t)[0].status, "failed");
    assert.deepEqual(acts(t), ["launch Voice Recorder"]);
    assert.deepEqual(spoken(t), ["Opening Voice Recorder.", "There's no voice recorder app on this phone."]);
    assert.ok(!spoken(t).some((s) => /read this screen|stuck/i.test(s)), "the screen is not to blame");
    assert.equal(t.ai.count("exec") + t.ai.count("escalate"), 0);
    assert.equal(t.brain.apps.status("Voice Recorder"), "missing", "remembered for next time");
  } finally {
    await t.close();
  }
});

test("a model that keeps naming missing apps is stopped after two more tries, with the app named", async () => {
  for (const noAppList of [false, true]) {
    const t = await setup({ v2: true, noAppList });
    let n = 0;
    const names = ["Voice Recorder", "Recorder", "Easy Voice Recorder", "Dictaphone"];
    t.ai.override("route", () => ({ route: "tasks", question: "", options: [], whisper: "", teach: "", say: "", cancel_scope: "", tasks: [{ title: `Open ${names[n]}`, goal: "record audio", intent: "record audio", where: "", done_say: "", shortcut_id: "", slots: [], app: names[n++], subgoals: [] }] }));
    try {
      speak(t, "Start recording this conversation.");
      assert.ok(await until(() => ended(t).length > 0, 6000), tail(t));
      assert.equal(ended(t)[0].status, "failed");
      assert.deepEqual(acts(t), ["launch Voice Recorder", "launch Recorder", "launch Easy Voice Recorder"]);
      assert.equal(t.ai.count("route"), 3);
      assert.equal(spoken(t).pop(), noAppList ? "I couldn't find Easy Voice Recorder on this phone." : "Easy Voice Recorder isn't installed on this phone.");
      assert.equal(t.ai.count("exec") + t.ai.count("escalate"), 0);
    } finally {
      await t.close();
    }
  }
});

test("one request, two tasks: the one this phone can't do is said plainly, the other still runs", async () => {
  const t = await setup({ v2: true });
  const base = { done_say: "", shortcut_id: "", slots: [], app: "", subgoals: [], intent: "", where: "" };
  t.ai.override("route", () => ({ route: "tasks", question: "", options: [], whisper: "", teach: "", say: "", cancel_scope: "", tasks: [
    { ...base, title: "Record the meeting", goal: "record audio", cannot: "There's no voice recorder app on this phone." },
    { ...base, title: "Show the weather", goal: "see today's weather", cannot: "", app: "com.example.weather", done_say: "Here's the weather." },
  ] }));
  try {
    speak(t, "Record this and then show me the weather");
    assert.ok(await until(() => ended(t).length === 2, 6000), tail(t));
    assert.deepEqual(ended(t).map((m) => m.status), ["failed", "done"]);
    assert.deepEqual(spoken(t), ["There's no voice recorder app on this phone.", "Opening Weather.", "Here's the weather."]);
    assert.deepEqual(acts(t), ["launch com.example.weather"]);
    assert.equal(t.ai.count("exec"), 0, "no screen was driven looking for a recorder");
  } finally {
    await t.close();
  }
});

test("'open Google Maps': the phone calls it Maps; the name is settled in the Mind and it opens first time", async () => {
  const t = await setup({ v2: true });
  try {
    speak(t, "Open Google Maps");
    assert.ok(await until(() => ended(t).length > 0, 6000), tail(t));
    assert.equal(ended(t)[0].status, "done", tail(t));
    assert.deepEqual(acts(t), ["launch com.google.android.apps.maps"]);
    assert.equal(t.ai.count("route"), 0);
    assert.deepEqual(spoken(t), ["Opening Maps.", "Maps's open."]);
  } finally {
    await t.close();
  }
});

test("a Hands with no app list and no MIND_APPS: the usual app is tried by name and learned when it opens", async () => {
  const t = await setup({ v2: true, noAppList: true });
  try {
    assert.equal(t.brain.apps.source, "none");
    speak(t, "What's the weather like today?");
    assert.ok(await until(() => ended(t).length > 0, 6000), tail(t));
    assert.equal(ended(t)[0].status, "done", tail(t));
    assert.deepEqual(acts(t), ["launch Weather"]);
    assert.equal(t.brain.apps.find("Weather")?.pkg, "com.example.weather");
    assert.match(t.brain.apps.block(), /^- Weather \(com\.example\.weather\)$/m);
  } finally {
    await t.close();
  }
});
