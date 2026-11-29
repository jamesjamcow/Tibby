// False success and lost text, from the 2026-11-28 device session: a task counts as done only
// when the screen shows the goal state, never on a screen still loading; `type` never wipes the
// user's own text; a declined send takes back the draft; a cancel says what was already done.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Executor, asksToChange, holdsOthersText, type ExecDeps, type SubgoalRun } from "../src/exec";
import { doneInCode, settling } from "../src/screen";
import type { HandsAct, ModelRequest, Msg, SubgoalSpec } from "../src/types";
import { setup, sleep, until } from "./helpers";

const node = (n: number, o: Record<string, unknown>) => ({ n, cls: "TextView", bounds: [0, n * 100, 1080, n * 100 + 90], ...o });
const scr = (app: string, nodes: any[]): Msg => ({ type: "screen_result", app, nodes });
const filler = (from: number) => [node(from, { text: "Menu", tap: true }), node(from + 1, { text: "Settings", tap: true }), node(from + 2, { text: "Help", tap: true })];

const act = (o: Record<string, unknown>) => ({ do: "tap", n: -1, target_text: "", text: "", mode: "", dir: "", key: "", app: "", ms: -1, irreversible: false, expect: { app: "", text_present: "", text_absent: "", field_label: "", field_value: "" }, ...o });

/** An Executor on a scripted phone: `onAct` returns the next screen; the model is a function per purpose. */
function rig(opts: { screen: Msg; onAct: (a: HandsAct, s: Msg) => Msg; model: Partial<Record<string, (req: ModelRequest) => any>> }) {
  let screen = opts.screen;
  const acts: HandsAct[] = [];
  const calls: ModelRequest[] = [];
  const deps: ExecDeps = {
    model: async (req) => {
      calls.push(req);
      const f = opts.model[req.purpose];
      return { json: f ? f(req) : null, stopReason: null, ms: 1 };
    },
    log: () => {},
    systems: { exec: "exec", escalate: "escalate", check: "check" },
    readScreen: async () => screen,
    act: async (a) => {
      acts.push(a);
      screen = opts.onAct(a, screen);
      return { ok: true, screen, app: screen.app };
    },
    narrate: () => {},
    gate: async () => "go",
    confirm: async () => true,
    ask: async () => ({ kind: "note", note: "" }),
    canAsk: () => false,
    escalations: { left: () => 0, take: () => {} },
    counters: { exec: 0, escalate: 0, check: 0 },
    race: (p) => p,
  };
  return { exec: new Executor(deps), acts, calls, screen: () => screen };
}

const run = (spec: SubgoalSpec, taskGoal: string, extra: Partial<SubgoalRun> = {}): SubgoalRun => ({ spec, taskGoal, scratch: [], confirmed: false, budget: 6, wrote: [], ...extra });

test("done_when in code: the right app alone, a planner's guess, or a loading screen don't prove done", () => {
  const inbox = scr("com.google.android.gm", [node(0, { text: "Promotions" }), node(1, { text: "WaterlooWorkingOn? Nov 25", tap: true }), ...filler(2)]);
  const gm = { app: "com.google.android.gm", describe: "Open the newest email", planned: true };
  assert.equal(doneInCode(gm, inbox, undefined, { goal: "Open the latest email in Gmail" }), "weak", "an email to open, not just Gmail");
  assert.equal(doneInCode(gm, inbox, undefined, { goal: "Open Gmail" }), null, "opening the app is the whole goal");
  assert.equal(doneInCode({ app: "com.google.android.calendar", describe: "", planned: true }, scr("com.google.android.calendar", filler(0)), undefined, { goal: "Open Google Calendar" }), null);
  assert.equal(doneInCode({ app: "com.google.android.calendar", describe: "", planned: true }, scr("com.google.android.calendar", filler(0)), undefined, { goal: "Open tomorrow in Calendar" }), "weak");
  assert.equal(doneInCode({ ...gm, planned: undefined }, inbox, undefined, { goal: "Open the latest email in Gmail" }), "weak", "same for a shortcut's check");
  const form = scr("com.google.android.calendar", [node(0, { text: "Save", cls: "Button", tap: true }), node(1, { text: "Call the dentist", cls: "EditText", edit: true }), node(2, { text: "Today" }), node(3, { text: "5:00 AM" })]);
  const cal = { app: "Calendar", text_present: ["Call the dentist"], describe: "Saved for tomorrow at 7:30", planned: true };
  assert.equal(doneInCode(cal, form, undefined, { goal: "Create the reminder" }), "weak", "the planner's text check holds, but only the model can say it's saved");
  assert.equal(doneInCode({ ...cal, planned: undefined }, form, undefined, { goal: "Create the reminder" }), null, "a check written in code is trusted");
  assert.equal(doneInCode({ ...cal, planned: undefined }, form, undefined, { goal: "x", strict: true }), "weak", "strict: improvising around a demo");
  const loading = scr("com.google.android.apps.maps", [node(0, { text: "Maps" }), node(1, { desc: "Loading" })]);
  assert.ok(settling(loading));
  assert.equal(doneInCode({ text_present: ["Maps"], describe: "route shown" }, loading, undefined, { goal: "Start navigation" }), "weak", "a screen still loading proves nothing");
});

test("Calendar: a typed title in an open form isn't 'saved'; the model check sends the executor on to Save", async () => {
  let saved = false;
  let title = "";
  const form = () =>
    scr("com.google.android.calendar", [
      node(0, { text: "Save", cls: "Button", tap: true }),
      node(1, { text: title, hint: title ? "" : "Add title", cls: "EditText", edit: true, tap: true }),
      node(2, { text: "Tomorrow" }),
      node(3, { text: "7:30 AM" }),
    ]);
  const list = () => scr("com.google.android.calendar", [node(0, { text: "Tomorrow" }), node(1, { text: "Call the dentist", tap: true }), node(2, { text: "7:30 AM" }), ...filler(3)]);
  const r = rig({
    screen: form(),
    onAct: (a) => {
      if (a.do === "type") title = String(a.text);
      if (a.do === "tap" && a.on?.n === 0) saved = true;
      return saved ? list() : form();
    },
    model: {
      exec: (req) => (/"Call the dentist" \(EditText\)/.test(req.user) ? { status: "act", say: "", note: "", question: "", options: [], actions: [act({ do: "tap", n: 0 })] } : { status: "act", say: "", note: "", question: "", options: [], actions: [act({ do: "type", n: 1, text: "Call the dentist", expect: { app: "", text_present: "Call the dentist", text_absent: "", field_label: "", field_value: "" } })] }),
      check: (req) => ({ done: !/"Save" \(Button\)/.test(req.user), why: /"Save" \(Button\)/.test(req.user) ? "the form is still open, not saved" : "saved" }),
    },
  });
  const spec: SubgoalSpec = { goal: "Create a reminder titled Call the dentist for tomorrow at 7:30 AM", risk: "safe", done_when: { app: "Calendar", text_present: ["Call the dentist"], describe: "The reminder is saved for tomorrow at 7:30 AM", planned: true } };
  const history: string[] = [];
  const out = await r.exec.runGrounded(run(spec, "Add a reminder to call the dentist at 7:30 tomorrow"), history);
  assert.ok(out.ok, JSON.stringify(out));
  assert.ok(saved, "Save was tapped before it counted as done");
  const checks = r.calls.filter((c) => c.purpose === "check");
  assert.equal(checks.length, 2, "the model check ran after typing (no) and after Save (yes)");
  assert.match(checks[0].user, /Whole task: Add a reminder/);
  assert.match(checks[0].user, /What a simple check found on screen/);
  assert.ok(history.some((h) => /not finished yet: not done: the form is still open/.test(h)), history.join("\n"));
});

test("a taught skill the executor improvises: the demo's check ('Relevance' visible) needs the model check too", async () => {
  const results = scr("com.google.android.apps.maps", [node(0, { text: "Relevance", tap: true }), node(1, { text: "Starbucks · 450 m", tap: true }), node(2, { text: "Starbucks · 800 m", tap: true }), ...filler(3)]);
  const place = scr("com.google.android.apps.maps", [node(0, { text: "Starbucks" }), node(1, { text: "Directions", tap: true }), node(2, { text: "Overview" }), ...filler(3)]);
  const r = rig({
    screen: results,
    onAct: () => place,
    model: {
      exec: (req) => (/Directions/.test(req.user) ? { status: "done", say: "", note: "", question: "", options: [], actions: [] } : { status: "act", say: "", note: "", question: "", options: [], actions: [act({ do: "tap", n: 1 })] }),
      check: (req) => ({ done: /Directions/.test(req.user), why: /Directions/.test(req.user) ? "the place is open" : "still the results list" }),
    },
  });
  const spec: SubgoalSpec = { goal: "Find nearest place (place: Starbucks)", risk: "safe", guide: '1. type "Starbucks"\n2. tap "Relevance"', done_when: { text_present: ["Relevance", "Distance"], describe: "Find nearest place has just been done" } };
  const out = await r.exec.runGrounded(run(spec, "Find and open the nearest Starbucks"), []);
  assert.ok(out.ok);
  assert.equal(r.acts.length, 1, "it didn't stop on the results list: the nearest one was opened");
  const checks = r.calls.filter((c) => c.purpose === "check");
  assert.equal(checks.length, 2, "results list (no), then the opened place (yes), though the demo's 'Relevance' is gone");
  assert.ok(!/Directions/.test(checks[0].user), "the first check saw the results list and said no");
});

test("a done check on a screen still loading waits on the phone and checks the loaded screen", async () => {
  let reads = 0;
  const empty = scr("com.google.android.apps.maps", [node(0, { desc: "Google Maps" }), node(1, { text: "" , tap: true })]);
  const route = scr("com.google.android.apps.maps", [node(0, { text: "Start", tap: true }), node(1, { text: "12 min (4.1 km)" }), node(2, { text: "via University Ave" }), ...filler(3)]);
  const r = rig({
    screen: empty,
    onAct: (a) => (a.do === "wait" && ++reads >= 2 ? route : empty),
    model: { check: (req) => ({ done: /Start/.test(req.user), why: /Start/.test(req.user) ? "route shown" : "nothing loaded" }) },
  });
  const spec: SubgoalSpec = { goal: "Start navigation to UW Place", risk: "safe", done_when: { app: "maps", describe: "Maps shows the route" }, direct: [{ do: "open", uri: "google.navigation:q=UW%20Place" }] };
  const out = await r.exec.runDirect(run(spec, "Directions to UW Place"));
  assert.ok(out.ok, JSON.stringify(out));
  assert.deepEqual(r.acts.map((a) => a.do), ["open", "wait", "wait"], "waited for the page to load");
  const checks = r.calls.filter((c) => c.purpose === "check");
  assert.equal(checks.length, 1);
  assert.match(checks[0].user, /12 min/, "the model saw the loaded screen, not the 2-node one");
});

test("type into a field holding the user's own text is refused unless it appends", async () => {
  const page = scr("notion.id", [node(0, { text: "New page" }), node(1, { text: "buy grocery and eggs", cls: "EditText", edit: true, focused: true }), ...filler(2)]);
  const r = rig({
    screen: page,
    onAct: (a, s) => (a.do === "type" ? scr("notion.id", [node(0, { text: "New page" }), node(1, { text: `buy grocery and eggs\n${a.text}`, cls: "EditText", edit: true }), node(5, { text: "Saved" }), ...filler(2)]) : s),
    model: {
      exec: (req) => ({ status: "act", say: "", note: "", question: "", options: [], actions: [act({ do: "type", n: 1, text: "Buy oat milk and batteries", mode: /refused/.test(req.user) ? "append" : "" })] }),
      check: () => ({ done: true, why: "added" }),
    },
  });
  const spec: SubgoalSpec = { goal: "Add the note text", risk: "safe", done_when: { text_present: ["Buy oat milk and batteries"], describe: "The note holds the text", planned: true } };
  const history: string[] = [];
  const out = await r.exec.runGrounded(run(spec, "Add a note to Notion saying buy oat milk and batteries"), history);
  assert.ok(out.ok);
  assert.ok(history.some((h) => /refused: the field already holds "buy grocery and eggs"/.test(h)), history.join("\n"));
  assert.equal(r.acts.length, 1, "nothing was typed over the user's text");
  assert.equal(r.acts[0].mode, "append");

  // What may be replaced: a search box, text Bobby wrote itself, an empty field, or when the user asked to change it.
  const t = (nd: any) => holdsOthersText({ do: "type", text: "x", on: { n: 0 } }, scr("a", [node(0, { cls: "EditText", edit: true, ...nd })]), ["Starbucks"]);
  assert.equal(t({ text: "Starbucks555555", hint: "Search here" }), null);
  assert.equal(t({ text: "Starbucks" }), null, "Bobby typed it");
  assert.equal(t({ text: "Thanks Starbucks" }), "Thanks Starbucks", "the user's text with Bobby's after it");
  assert.equal(t({ text: "", hint: "Title" }), null);
  assert.equal(t({ text: "Dinner with Sam" }), "Dinner with Sam");
  assert.equal(t({ text: "Original draft\nStarbucks" }), "Original draft\nStarbucks", "Bobby's text after the user's is still the user's field");
  assert.equal(asksToChange("Change the title to Lunch"), true);
  assert.equal(asksToChange("Add a note to Notion saying update the budget"), false, "a note's words aren't the request");
  assert.equal(asksToChange('Text Sam "please fix the sink"'), false);
  assert.equal(asksToChange("Add to my shopping note, don't replace it"), false);
  assert.equal(asksToChange("Add to my shopping note, don’t replace it"), false, "curly apostrophe");
  assert.equal(t({ text: "STARBUCKS" }), "STARBUCKS", "not exactly what Bobby wrote");
  const nested = scr("a", [node(0, { cls: "EditText", edit: true, text: "", bounds: [0, 0, 1080, 2000] }), node(1, { cls: "EditText", edit: true, text: "Dinner with Sam", bounds: [0, 0, 1080, 100] })]);
  assert.equal(holdsOthersText({ do: "type", text: "x", on: { x: 500, y: 50 } }, nested, []), "Dinner with Sam", "the innermost editor, like Hands");
  assert.equal(holdsOthersText({ do: "type", text: "x", on: { x: 500, y: 50 } }, scr("a", [node(0, { cls: "EditText", edit: true, text: "Dinner with Sam" })]), []), "Dinner with Sam", "a pixel target is the field under it");
});

test("every path types through one guard; a declined draft loses one copy of Bobby's text, not the user's", async () => {
  const t = await setup({ v2: true });
  try {
    const p = t.hub.phone;
    p.user.open("Projects");
    p.user.tap("New project");
    p.user.type("Thanks");
    await t.brain.readScreen();
    // A recipe or taught script replacing the user's text is refused at the dispatch.
    const r = await t.brain.act({ do: "type", text: "Bobby's words", on: { text: "Project name" } }, { fast: true });
    assert.equal(r.ok, false);
    assert.equal(r.error, "protected");
    assert.equal(p.projName, "Thanks");
    // Bobby appended "Thanks" to the user's "Thanks"; the user declined: one copy comes off.
    p.user.type("Thanks\nThanks");
    await t.brain.readScreen();
    const out = await (t.brain as any).clearDrafts({ wrote: ["Thanks"] });
    assert.equal(out, "cleared");
    assert.equal(p.projName, "Thanks");
  } finally {
    await t.close();
  }
});

test("Hands refuses to type over text it found behind a tap; Bobby's own text is replaced on a second try", async () => {
  const t = await setup({ v2: true });
  try {
    const p = t.hub.phone;
    p.user.open("Projects");
    p.user.tap("New project");
    p.user.type("Thanks");
    const sent: any[] = [];
    const real = p.act.bind(p);
    // The field only shows up once tapped, so the Mind's own guard can't see inside it. The fake
    // Hands answers like the real one, with the screen read after the tap.
    const protect = (held: string) => (p.act = async (m: any) => {
      sent.push(m);
      if (m.do === "type" && !m.mode) return { ok: false, error: "protected", why: "the field already holds", held };
      return m.do === "type" ? { ok: true } : real(m);
    });
    protect("Thanks");
    const r = await t.brain.act({ do: "type", text: "milk", on: { x: 540, y: 600 } }, { fast: true });
    assert.equal(r.error, "protected", "not Bobby's text (no task wrote it): no retry");
    assert.equal(sent.length, 1);
    // Bobby's own text: retried as an explicit replace, into the field the tap focused.
    sent.length = 0;
    const own = await t.brain.act({ do: "type", text: "", on: { x: 540, y: 600 } }, { fast: true, own: true });
    assert.equal(own.ok, true);
    assert.deepEqual(sent.map((m) => [m.mode ?? null, m.on ?? null, m.if_holds ?? null]), [[null, { x: 540, y: 600 }, null], ["replace", null, "Thanks"]]);
    // The focused field no longer holds what Hands saw: nothing is retried.
    sent.length = 0;
    protect("Thanks for lunch");
    const moved = await t.brain.act({ do: "type", text: "", on: { x: 540, y: 600 } }, { fast: true, own: true });
    assert.equal(moved.error, "protected");
    assert.equal(sent.length, 1);
  } finally {
    await t.close();
  }
});

test("a declined text clears the draft Bobby wrote, and says so", async () => {
  const t = await setup({ v2: true, autoConfirm: { ok: false, heard: "no, don't send it" } });
  try {
    t.mouth!.request("text Alex I'm late");
    assert.ok(await until(() => t.tasks().some((m) => m.status === "cancelled"), 6000));
    await until(() => t.fromMind("progress").some((p) => /won't send it/.test(p.text)), 3000);
    assert.equal(t.hub.phone.texts.length, 0, "nothing sent");
    assert.equal(t.hub.phone.sms.body, "", "the compose box is empty again");
    const lines = t.fromMind("progress").map((p) => p.text);
    assert.ok(lines.some((l) => /I've cleared what I wrote/.test(l)), lines.join(" | "));
    assert.ok(!lines.some((l) => /^Okay, I won't\. Nothing was sent\.$/.test(l)));
    const typed = t.acts().filter((a) => a.do === "type");
    assert.deepEqual(typed.map((a) => a.text), [""], "only Bobby's text was taken back");
  } finally {
    await t.close();
  }
});

test("a cancel after the app was opened doesn't say 'before any action'", async () => {
  const t = await setup({ v2: true, latency: { exec: 1500 } });
  try {
    t.mouth!.request("reply to Sarah and tell her 3 works");
    assert.ok(await until(() => t.acts().some((a) => a.do === "launch"), 6000));
    await sleep(100);
    t.mouth!.cancel("current");
    assert.ok(await until(() => t.tasks().some((m) => m.status === "cancelled"), 3000));
    await sleep(50);
    const lines = t.fromMind("progress").map((p) => p.text).filter((l) => /was cancelled by the user/.test(l));
    assert.equal(lines.length, 1, lines.join(" | "));
    assert.ok(!/before any action/.test(lines[0]), lines[0]);
    assert.match(lines[0], /after: opened Gmail/);
  } finally {
    await t.close();
  }
});
