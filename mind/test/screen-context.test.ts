// The router sees what the user sees: every piece of text on their screen (chat messages tagged
// left/right, newest at the bottom), and a look at the screenshot when they point at a picture.

import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, until, sleep, type T } from "./helpers";
import { describeForRouter } from "../src/screen";
import { isBobbyApp, mentionsScreen, pointsAtScreen } from "../src/brain";
import type { PNode } from "../fakes/phone";

const IG = "com.instagram.android";
const NONE = { question: "", options: [] as string[], whisper: "", teach: "", look: "", say: "", cancel_scope: "", tasks: [] as any[] };
const ended = (t: T) => t.fromMind("task_update").filter((m) => m.status === "done" || m.status === "failed");

/** An Instagram DM with Jordan. The list is in the tree newest first, as reversed chat lists are. */
function chat(): PNode[] {
  const msgs: { text: string; me: boolean }[] = [
    { text: "you coming tonight?", me: false },
    { text: "yeah where at", me: true },
    { text: "we were at Kinton earlier but moved", me: false },
    { text: "yo pull up to Lazeez on King St", me: false },
  ];
  const rows: PNode[] = msgs.map((m, i) => ({
    key: `msg${i}`,
    text: m.text,
    cls: "TextView",
    bounds: m.me ? [560, 600 + i * 160, 1040, 700 + i * 160] : [40, 600 + i * 160, 600, 700 + i * 160],
  }));
  return [
    { key: "back", desc: "Back", cls: "ImageButton", bounds: [20, 120, 120, 220], tap: true },
    { key: "title", text: "Jordan Lee", cls: "TextView", bounds: [140, 120, 700, 220] },
    ...rows.reverse(),
    { key: "input", hint: "Message...", cls: "EditText", bounds: [40, 2200, 900, 2300], tap: true, edit: true },
  ];
}

test("describeForRouter: all the text, in reading order, chat sides, fields and pictures", () => {
  const s = describeForRouter({
    app: IG,
    size: [1080, 2400],
    nodes: [
      { n: 0, text: "10:45", cls: "TextView", bounds: [40, 10, 160, 70] },
      { n: 1, text: "Newest from them", cls: "TextView", bounds: [40, 900, 600, 1000] },
      { n: 2, text: "Older from me", cls: "TextView", bounds: [560, 700, 1040, 800] },
      { n: 3, text: "Jordan Lee", cls: "TextView", bounds: [140, 120, 700, 220] },
      { n: 4, desc: "Photo by Jordan. May be an image of ramen", cls: "ImageView", bounds: [40, 1100, 1040, 1800] },
      { n: 5, desc: "Like", cls: "ImageButton", bounds: [40, 1820, 120, 1900], tap: true },
      { n: 6, text: "omw", hint: "Message...", cls: "EditText", bounds: [40, 2200, 900, 2300], edit: true },
    ],
  });
  const lines = s.split("\n");
  assert.equal(lines[0], `App: Instagram (${IG})`);
  assert.ok(!s.includes("10:45"), "status-bar clock dropped");
  assert.deepEqual(lines.slice(1), [
    "[left] Jordan Lee",
    "[right] Older from me",
    "[left] Newest from them",
    "(image: Photo by Jordan. May be an image of ramen)",
    "(button: Like)",
    '(text field, holds: "omw")',
  ]);
  assert.match(describeForRouter({ app: IG, nodes: [] }), /no readable text on screen/);
  assert.equal(describeForRouter({ locked: true }), "(the phone is locked)");
});

test("describeForRouter: a very long screen keeps the top and the newest lines", () => {
  const nodes = Array.from({ length: 400 }, (_, i) => ({ n: i, text: `message number ${i}`, cls: "TextView", bounds: [0, i * 10, 1080, i * 10 + 9] }));
  const s = describeForRouter({ app: IG, size: [1080, 2400], nodes });
  assert.match(s, /message number 0\n/);
  assert.match(s, /message number 399$/);
  assert.match(s, /lines in between not shown/);
  assert.ok(s.length < 15_000);
});

test("pointing words: which slots and requests point at the screen", () => {
  for (const v of ["here", "there", "this place", "that food near me", "where he said"]) assert.ok(pointsAtScreen(v), v);
  for (const v of ["Lazeez", "pizza places around here", "coffee near me", "UW Place"]) assert.ok(!pointsAtScreen(v), v);
  assert.ok(mentionsScreen("what's in this picture"));
  assert.ok(mentionsScreen("find me a place to get some of this food"));
  assert.ok(!mentionsScreen("open Spotify"));
  assert.ok(isBobbyApp("dev.bobby.app") && isBobbyApp("dev.bobby.mind.example") && !isBobbyApp("com.instagram.android"));
});

test("directions to here: the router reads every message on screen and fills in the place", async () => {
  const t = await setup({ v2: true });
  const seen: string[] = [];
  t.ai.override("route", (user) => {
    seen.push(user);
    return { ...NONE, route: "tasks", say: "On it.", tasks: [{ title: "Directions to Lazeez", goal: "Show the route to Lazeez on King St", done_say: "", shortcut_id: "maps.directions", slots: [{ name: "place", value: "Lazeez King St" }], app: "", subgoals: [] }] };
  });
  try {
    // Shown after the wake: the user opened the chat, and the request still sees it.
    t.hub.phone.show(IG, chat(), "Instagram chat");
    t.mouth!.request("get me directions to here");
    assert.ok(await until(() => ended(t).length > 0, 6000), "ended");
    assert.equal(t.brain.stats.local, 0, "the local shortcut didn't take 'here' as the place");
    assert.equal(seen.length, 1);
    const input = seen[0];
    assert.match(input, /The screen the user is looking at:/);
    assert.match(input, /\[left\] Jordan Lee/);
    // Every message, oldest first, with who said it.
    const order = ["[left] you coming tonight?", "[right] yeah where at", "[left] we were at Kinton earlier but moved", "[left] yo pull up to Lazeez on King St"].map((l) => input.indexOf(l));
    assert.ok(order.every((i) => i > 0), "all messages are there");
    assert.deepEqual([...order].sort((a, b) => a - b), order, "in reading order");
    assert.match(input, /\(text field: Message\.\.\., empty\)/);
    const open = t.acts().find((a) => a.do === "open");
    assert.ok(open && /Lazeez/.test(String(open.uri)), `opened Maps for Lazeez: ${open?.uri}`);
  } finally {
    await t.close();
  }
});

test("a picture the text doesn't describe: the router asks to look, then decides with what Bobby saw", async () => {
  const t = await setup({ v2: true });
  const routed: string[] = [];
  t.ai.override("route", (user) => {
    routed.push(user);
    if (!/Bobby looked at the screen/.test(user)) return { ...NONE, route: "look", look: "What food is in the photo?", say: "Let me see." };
    return { ...NONE, route: "tasks", say: "On it.", tasks: [{ title: "Ramen near me", goal: "Find ramen places nearby", done_say: "", shortcut_id: "maps.search", slots: [{ name: "query", value: "ramen near me" }], app: "", subgoals: [] }] };
  });
  try {
    let detail = "";
    t.ai.override("look", (_user, body) => {
      detail = String(body?.input?.[1]?.content?.find((p: any) => p.type === "input_image")?.detail ?? "");
      return null;
    });
    t.hub.phone.show(IG, [{ key: "photo", desc: "Photo", cls: "ImageView", bounds: [0, 300, 1080, 1500] }, { key: "user", text: "jordan.eats", cls: "TextView", bounds: [140, 120, 700, 220] }], "a photo of a bowl of ramen");
    t.mouth!.request("find me a place to get some of this food");
    assert.ok(await until(() => ended(t).length > 0, 6000), "ended");
    assert.equal(routed.length, 2, "routed twice: look, then decide");
    const look = t.ai.calls.find((c) => c.role === "look");
    assert.ok(look, "one look call");
    assert.equal(look!.images, 1, "with the screenshot");
    assert.equal(detail, "low", "at low detail: enough to tell what a photo shows, far fewer tokens");
    assert.match(look!.user, /What to find out: What food is in the photo\?/);
    assert.match(look!.user, /\(image: Photo\)/, "and the screen text");
    assert.match(routed[1], /saw: The screenshot shows a photo of a bowl of ramen\./);
    assert.match(routed[1], /Don't look again/);
    const open = t.acts().find((a) => a.do === "open");
    assert.ok(open && /ramen/.test(String(open.uri)));
  } finally {
    await t.close();
  }
});

test("no readable text and the user points at it: Bobby looks before the one router call", async () => {
  const t = await setup({ v2: true });
  const routed: string[] = [];
  t.ai.override("route", (user) => {
    routed.push(user);
    return { ...NONE, route: "chat", whisper: "That's tonkotsu ramen." };
  });
  try {
    t.hub.phone.show("com.google.android.apps.photos", [], "a photo of a bowl of ramen");
    t.mouth!.request("what food is this");
    assert.ok(await until(() => routed.length === 1, 6000), "routed");
    await sleep(100);
    assert.equal(routed.length, 1, "one router call");
    const roles = t.ai.calls.map((c) => c.role);
    assert.ok(roles.indexOf("look") >= 0 && roles.indexOf("look") < roles.indexOf("route"), `look first: ${roles.join(",")}`);
    assert.match(routed[0], /no readable text on screen/);
    assert.match(routed[0], /saw: The screenshot shows a photo of a bowl of ramen\./);
  } finally {
    await t.close();
  }
});

test("after Bobby acts, the router still gets the screen the user called him from", async () => {
  const t = await setup({ v2: true });
  const routed: string[] = [];
  t.ai.override("route", (user) => {
    routed.push(user);
    return { ...NONE, route: "chat", whisper: "He said pull up to Lazeez." };
  });
  try {
    t.mouth!.asleep();
    await sleep(50);
    t.hub.phone.show(IG, chat(), "Instagram chat");
    t.mouth!.wake();
    assert.ok(await until(() => t.lines.some((l) => /wake screen: Instagram, \d+ nodes, screenshot kept/.test(l)), 3000), "the wake read kept the chat and its screenshot");
    t.mouth!.request("open Spotify");
    assert.ok(await until(() => ended(t).length > 0, 6000), "Spotify opened");
    t.mouth!.request("wait what did he say again");
    assert.ok(await until(() => routed.length === 1, 4000), "routed");
    assert.match(routed[0], /The screen the user was looking at when they called Bobby/);
    assert.match(routed[0], /\[left\] yo pull up to Lazeez on King St/);
    assert.match(routed[0], /Phone shows now:\n<<<[^\n]*\nApp: Spotify/);
  } finally {
    await t.close();
  }
});

test("the kept screenshot goes when Bobby goes to sleep", async () => {
  const t = await setup({ v2: true });
  try {
    t.mouth!.asleep();
    await sleep(50);
    t.hub.phone.show(IG, chat(), "Instagram chat");
    t.mouth!.wake();
    assert.ok(await until(() => !!(t.brain as any).wakeShot, 3000), "kept on wake");
    assert.equal(t.brain["lastScreen" as keyof typeof t.brain] && (t.brain as any).lastScreen.image, undefined, "not left in the executor's screen");
    t.mouth!.asleep();
    assert.ok(await until(() => !(t.brain as any).wakeShot && !(t.brain as any).wakeScreen, 2000), "dropped on asleep");
  } finally {
    await t.close();
  }
});
