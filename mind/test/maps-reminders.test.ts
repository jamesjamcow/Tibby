// Findings from the 2026-11-28 device session: directions vs navigation, "the nearest X" that is
// only done once a place is open, reminders as labelled alarms (and what "tomorrow" means before
// dawn), and the router's "Phone shows" line going stale.

import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, sleep, until, type T } from "./helpers";
import { ShortcutIndex, alarmDays } from "../src/shortcuts";
import { checkScreen } from "../src/screen";
import { parseContactBook } from "../src/contacts";

const contacts = parseContactBook("Hamza=+14155550111");
const idx = new ShortcutIndex();
const at = (iso: string) => ({ contacts, now: new Date(iso) });
const ctx = at("2026-11-28T10:00:00");
const ended = (t: T) => t.fromMind("task_update").filter((m) => m.status === "done" || m.status === "failed");

test("'get me directions to UW Place' is the route preview to UW Place, not navigation", () => {
  const m = idx.matchOne("get me directions to UW Place", ctx)!;
  assert.deepEqual(m, { id: "maps.directions", slots: { place: "UW Place" }, confidence: "high" });
  const plan = idx.plan(m.id, m.slots, ctx) as any;
  assert.equal(plan.title, "Directions to UW Place");
  const open = plan.subgoals[0].direct[0];
  assert.equal(open.uri, "https://www.google.com/maps/dir/?api=1&destination=UW%20Place");
  assert.equal(open.pkg, "com.google.android.apps.maps");
  assert.ok(plan.subgoals[0].settleMs > 0, "waits for Maps to load before checking");

  for (const [said, place] of [
    ["directions to the airport on Google Maps", "the airport"],
    ["give me directions to Union Station please", "Union Station"],
    ["how do I get to the CN Tower", "the CN Tower"],
    ["show me the way to Waterloo Park", "Waterloo Park"],
  ]) {
    const r = idx.matchOne(said, ctx)!;
    assert.deepEqual([r.id, r.slots.place], ["maps.directions", place], said);
  }
  // The router's slots get the same cleaning ("directions to" never reaches the title).
  assert.equal((idx.plan("maps.directions", { place: "UW Place on Google Maps" }, ctx) as any).title, "Directions to UW Place");
});

test("only 'navigate' / 'start navigation' / 'take me to' start turn-by-turn navigation", () => {
  for (const said of ["navigate to the airport", "start navigation to the airport", "take me to the airport"]) {
    const r = idx.matchOne(said, ctx)!;
    assert.deepEqual([r.id, r.slots.place], ["maps.navigate", "the airport"], said);
  }
  for (const said of ["take me a photo", "navigate the settings", "start navigation to"]) assert.notEqual(idx.matchOne(said, ctx)?.id, "maps.navigate", said);
  const plan = idx.plan("maps.navigate", { place: "the airport" }, ctx) as any;
  assert.equal(plan.subgoals[0].direct[0].uri, "google.navigation:q=the%20airport");
});

test("'find the nearest Tim Hortons' searches, then opens the nearest non-sponsored one, checked by the model", () => {
  for (const said of ["find the nearest Tim Hortons", "where's the closest Tim Hortons", "nearest Tim Hortons near me"]) {
    const r = idx.matchOne(said, ctx)!;
    assert.deepEqual([r.id, r.slots.place], ["maps.nearest", "Tim Hortons"], said);
  }
  // What the router sent in the session.
  const plan = idx.plan("maps.nearest", { place: "Tim Hortons near me" }, ctx) as any;
  assert.equal(plan.title, "Nearest Tim Hortons");
  assert.equal(plan.subgoals.length, 2);
  assert.equal(plan.subgoals[0].direct[0].uri, "geo:0,0?q=Tim%20Hortons%20near%20me");
  assert.match(plan.subgoals[1].goal, /Sponsored/);
  assert.match(plan.subgoals[1].goal, /Distance/);
  assert.equal(plan.subgoals[1].noRecipe, true, "last time's row is no guide to the nearest one now");
  // The results list also shows the name and "Directions": code can't tell it from the place.
  assert.equal(checkScreen(plan.subgoals[1].done_when, { app: "com.google.android.apps.maps", nodes: [{ text: "Tim Hortons" }, { text: "Directions" }] }), "unknown");

  const s = idx.matchOne("find coffee near me", ctx)!;
  assert.deepEqual([s.id, s.slots.query], ["maps.search", "coffee near me"]);
  assert.equal(idx.matchOne("search maps for hardware stores", ctx)!.id, "maps.search");
  assert.equal(idx.matchOne("google best ramen near me", ctx)!.id, "web.search", "an explicit web search stays one");
});

test("a reminder with a time is a labelled alarm; without a time the router asks", () => {
  const cases: [string, Record<string, string>][] = [
    ["add a reminder for 7:30 tomorrow morning", { time: "7:30", label: "Reminder", day: "tomorrow" }],
    ["add a reminder to call the dentist at 7:30 tomorrow morning", { time: "7:30", label: "Call the dentist", day: "tomorrow" }],
    ["remind me to call Mom at 7 tonight", { time: "19:00", label: "Call Mom", day: "today" }],
    ["remind me at 9pm to take my pills", { time: "21:00", label: "Take my pills", day: "" }],
    ["set a reminder for 6:45 am: water the plants", { time: "6:45", label: "Water the plants", day: "" }],
    ["remind me tomorrow at 8:15 to move the car", { time: "8:15", label: "Move the car", day: "tomorrow" }],
    ["remind me to pay for 2 tickets at 7 pm", { time: "19:00", label: "Pay for 2 tickets", day: "" }],
    ["remind me at 9 pm to pack for tomorrow", { time: "21:00", label: "Pack for tomorrow", day: "" }],
    ["add a reminder for 7 tomorrow", { time: "7:00", label: "Reminder", day: "tomorrow" }],
    ["remind me about tomorrow's meeting at 7 pm", { time: "19:00", label: "Tomorrow's meeting", day: "" }],
    ["set a reminder for tomorrow at 7:30 am to water the plants", { time: "7:30", label: "Water the plants", day: "tomorrow" }],
  ];
  for (const [said, slots] of cases) {
    const r = idx.matchOne(said, ctx)!;
    assert.equal(r.id, "alarm.set", said);
    assert.equal(r.confidence, "high", said);
    assert.deepEqual(r.slots, slots, said);
  }
  for (const said of ["remind me to buy milk for 2 people", "remind me to buy milk", "add a reminder", "remind me on Friday at 3pm to call Sam", "remind me in 20 minutes to check the oven"]) {
    const r = idx.matchOne(said, ctx);
    assert.ok(r && r.confidence === "low", `${said}: left to the router`);
  }
  const plan = idx.plan("alarm.set", { time: "7:30", label: "Call the dentist" }, at("2026-11-27T21:00:00")) as any;
  assert.equal(plan.subgoals[0].direct[0].extras["android.intent.extra.alarm.MESSAGE"], "Call the dentist");
  assert.equal(plan.doneSay, "Alarm set for 7:30 tomorrow morning: Call the dentist.");
  // The working alarm phrasing from the session keeps working, and now knows the day.
  const al = idx.matchOne("set an alarm for 7:30 tomorrow morning called call the dentist", ctx)!;
  assert.deepEqual(al.slots, { time: "7:30", label: "call the dentist", day: "tomorrow" });
  assert.equal(idx.matchOne("wake me up at 6 in the morning", ctx)!.slots.time, "6:00");
});

test("'tomorrow' before dawn is the coming morning; after dawn a time still to come today gets its date moved", () => {
  // 04:53 on Sat Nov 28, as in the session: 7:30 "tomorrow morning" is 7:30 today, as the Clock sets it.
  const dawn = at("2026-11-28T04:53:00");
  const d = alarmDays(dawn.now, 7, 30, "tomorrow");
  assert.equal(d.ring.getDate(), 28);
  assert.equal(d.want!.getDate(), 28);
  const p1 = idx.plan("alarm.set", { time: "7:30", label: "Reminder", day: "tomorrow" }, dawn) as any;
  assert.equal(p1.subgoals.length, 1, "nothing to fix");
  assert.equal(p1.doneSay, "Alarm set for 7:30 in the morning.");

  // 06:00: the Clock would ring at 7:30 today, but the user means Sunday.
  const morning = at("2026-11-28T06:00:00");
  const p2 = idx.plan("alarm.set", { time: "7:30", label: "", day: "tomorrow" }, morning) as any;
  assert.equal(p2.subgoals.length, 2);
  assert.match(p2.subgoals[1].goal, /Sunday, November 29/);
  assert.equal(p2.subgoals[1].direct, undefined, "the date is changed on the screen");
  assert.match(p2.subgoals[1].failSay, /set for 7:30 today/, "a failed move says the alarm rings today");
  assert.equal(p2.doneSay, "Alarm set for 7:30 tomorrow morning.");

  // Evening: the next 7:30 is already tomorrow.
  const p3 = idx.plan("alarm.set", { time: "7:30", label: "", day: "tomorrow" }, at("2026-11-28T22:00:00")) as any;
  assert.equal(p3.subgoals.length, 1);
  assert.equal(p3.doneSay, "Alarm set for 7:30 tomorrow morning.");
  // No day said: whatever the Clock does, said plainly.
  assert.equal((idx.plan("alarm.set", { time: "19:30" }, ctx) as any).doneSay, "Alarm set for 7:30 tonight.");
});

test("directions on the phone: Maps still loading is waited for, then done with no model call", async () => {
  const t = await setup({ v2: true });
  try {
    // Hands waits for content after an open, but gives up first when Maps is this slow.
    t.hub.phone.mapsLoadMs = 1200;
    t.hub.phone.openReadyMaxMs = 300;
    t.mouth!.request("get me directions to UW Place");
    assert.ok(await until(() => ended(t).length > 0, 8000), "ended");
    assert.equal(ended(t)[0].status, "done");
    assert.equal(ended(t)[0].title, "Directions to UW Place");
    assert.equal(t.hub.phone.screen.kind, "maps_route");
    assert.ok(t.acts().some((a) => a.do === "wait"), "waited for Maps");
    assert.equal(t.ai.count("route") + t.ai.count("exec"), 0);
  } finally {
    await t.close();
  }
});

test("nearest Tim Hortons on the phone: not done on the results list, done once the nearest real one is open", async () => {
  const t = await setup({ v2: true });
  try {
    t.hub.phone.mapsLoadMs = 1000;
    t.hub.phone.mapsRows = [
      { name: "McDonald's", km: 0.2, ad: true },
      { name: "Tim Hortons", km: 1.4 },
      { name: "Tim Hortons", km: 0.6 },
    ];
    // The executor picks the row with the smallest distance that isn't sponsored.
    t.ai.override("exec", (user) => {
      if (!/open the nearest Tim Hortons/i.test(user)) return null;
      const rows = [...user.matchAll(/\[(\d+)\] "((?:Sponsored · )?[^"]*?) · ([\d.]+) km"/g)].filter((r) => !r[2].startsWith("Sponsored") && /Tim Hortons/.test(r[2]));
      if (!rows.length) return { status: "done", say: "", note: "", question: "", options: [], actions: [] };
      rows.sort((a, b) => Number(a[3]) - Number(b[3]));
      return { status: "act", say: "Opening the nearest one.", note: "", question: "", options: [], actions: [{ do: "tap", n: Number(rows[0][1]), expect: { app: "", text_present: "Open now", text_absent: "", field_label: "", field_value: "" } }] };
    });
    const checks: string[] = [];
    t.ai.override("check", (user) => {
      checks.push(user);
      // Judge the screen part only: the sub-goal line itself mentions the "Relevance" chip.
      const screen = user.split("Current screen:")[1] ?? user;
      const place = /Open now/.test(screen) && !/Relevance/.test(screen);
      return { done: place, why: place ? "a place page is open" : "this is the results list" };
    });
    t.mouth!.request("find the nearest Tim Hortons");
    assert.ok(await until(() => ended(t).length > 0, 10_000), "ended");
    assert.equal(ended(t)[0].status, "done");
    const s = t.hub.phone.screen as any;
    assert.deepEqual([s.kind, s.row], ["maps_place", 2], "the 0.6 km Tim Hortons, not the sponsored McDonald's");
    assert.ok(t.ai.count("exec") >= 1, "the results list was looked at, not taken as done");
    assert.ok(!t.lines.some((l) => /recipes: saved .*nearest/.test(l)), "the pick isn't saved for replay");
  } finally {
    await t.close();
  }
});

test("'tomorrow' after dawn on the phone: the alarm's date is moved in Clock's editor, then saved", async () => {
  const now = () => new Date(2026, 10, 28, 6, 0);
  const t = await setup({ v2: true, now });
  try {
    const n = (user: string, label: RegExp) => Number(new RegExp(`\\[(\\d+)\\] "${label.source}"`).exec(user.split("Current screen")[1] ?? user)?.[1] ?? -1);
    const tap = (k: number) => ({ do: "tap", n: k, expect: { app: "", text_present: "", text_absent: "", field_label: "", field_value: "" } });
    const act = (...actions: any[]) => ({ status: "act", say: "", note: "", question: "", options: [], actions });
    t.ai.override("exec", (user) => {
      if (!/change its date/.test(user)) return null;
      const screen = user.split("Current screen")[1] ?? user;
      if (/"Sun, Nov 29" \(TextView\)\s+\[\d+\] "AM"/.test(screen)) return { ...act(), status: "done" };
      if (/"Done"/.test(screen)) return act(tap(n(user, /Sun, Nov 29/)), tap(n(user, /Done/)));
      if (/Tomorrow-Sun, Nov 29/.test(screen)) return act(tap(n(user, /Save/)));
      if (/"Save"/.test(screen)) return act(tap(n(user, /Set date/)));
      return act(tap(n(user, /7:30/)));
    });
    t.ai.override("check", (user) => {
      if (!/saved for Sunday, November 29/.test(user)) return null;
      const screen = user.split("Current screen")[1] ?? "";
      const saved = /"Sun, Nov 29"/.test(screen) && !/"Save"/.test(screen);
      return { done: saved, why: saved ? "the alarm list shows it for Sunday" : "not saved for Sunday yet" };
    });
    t.mouth!.request("set an alarm for 7:30 tomorrow");
    assert.ok(await until(() => ended(t).length > 0, 10_000), "ended");
    assert.equal(ended(t)[0].status, "done", ended(t)[0].text);
    const a = t.hub.phone.alarms.at(-1)!;
    assert.equal(a.date.toDateString(), new Date(2026, 10, 29).toDateString(), "rings Sunday, not this morning");
    assert.equal(ended(t)[0].text, "Alarm set for 7:30 tomorrow morning.");
  } finally {
    await t.close();
  }
});

test("the router hears what the phone shows now, not an app from an old screen read", async () => {
  const t = await setup({ v2: true });
  const seen: string[] = [];
  t.ai.override("route", (user) => {
    seen.push(user);
    return { route: "chat", question: "", options: [], whisper: "Okay.", teach: "", say: "", cancel_scope: "", tasks: [] };
  });
  try {
    t.mouth!.request("open Spotify");
    assert.ok(await until(() => ended(t).length > 0, 5000), "Spotify opened");
    // The app is closed behind Tibby's back; the Mind's last read still says Spotify.
    t.hub.phone.reset();
    t.mouth!.request("what's the weather like");
    assert.ok(await until(() => seen.length === 1, 4000), "routed");
    assert.match(seen[0], /Phone shows: Home screen/);
    assert.doesNotMatch(seen[0], /Phone shows: Spotify/);
  } finally {
    await t.close();
  }
});

test("a routed alarm keeps its own done line (the day it really rings), not the router's", async () => {
  const t = await setup({ v2: true });
  t.ai.override("route", () => ({
    route: "tasks", question: "", options: [], whisper: "", teach: "", say: "On it.", cancel_scope: "",
    tasks: [{ title: "Reminder", goal: "Remind me to stretch at 7:30 tonight", done_say: "Reminder set for tomorrow morning.", shortcut_id: "alarm.set", slots: [{ name: "time", value: "19:30" }, { name: "label", value: "Stretch" }, { name: "day", value: "today" }], app: "", subgoals: [] }],
  }));
  try {
    t.mouth!.request("could you get me to stretch at half seven tonight");
    assert.ok(await until(() => ended(t).length > 0, 5000), "ended");
    assert.equal(ended(t)[0].status, "done");
    assert.match(ended(t)[0].text, /^Alarm set for 7:30 (tonight|tomorrow): Stretch\.$/);
    const a = t.hub.phone.alarms.at(-1)!;
    assert.deepEqual({ h: a.h, m: a.m, label: a.label }, { h: 19, m: 30, label: "Stretch" });
  } finally {
    await t.close();
  }
});
