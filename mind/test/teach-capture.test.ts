// What a lesson in Google Maps looked like on a real phone (S21, 2026-11-28): "find the nearest
// Tim Hortons and open it". Three of its six steps left no event: the keyboard's search key, the
// "Distance" choice in the Sort-by sheet (its click is lost with the sheet's window), and the
// result card. The frames below follow that session's wire log, with screens written out.

import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSkill, changeBetween, fallbackMeta, readDemo, screenNews } from "../src/teach";
import { runScript, type ScriptDeps } from "../src/script";
import { checkScreen } from "../src/screen";
import type { Msg, ScriptStep } from "../src/types";

const MAPS = "com.google.android.apps.maps";
const scr = (hash: string, nodes: any[], app = MAPS): Msg => ({ type: "screen_result", app, hash, nodes: nodes.map((n, i) => ({ n: i, ...n })) });
const field = (text = "") => ({ key: "kfield", id: "search_omnibox_edit_text", cls: "EditText", edit: true, tap: true, ...(text ? { text } : { hint: "Search here" }), bounds: [168, 100, 910, 235] });
const row = (key: string, text: string, top: number) => ({ key, text, cls: "LinearLayout", tap: true, bounds: [0, top, 1080, top + 300] });

const home = scr("h-home", [
  { key: "kbox", id: "search_omnibox_text_box", desc: "Try gas stations, ATMs", cls: "EditText", tap: true, bounds: [33, 100, 768, 235] },
  { key: "kr", text: "Restaurants", tap: true, bounds: [0, 260, 300, 340] },
  { key: "kx", text: "Explore", tap: true, bounds: [0, 2200, 200, 2300] },
]);
const searching = scr("h-search", [field(), { key: "krecent", text: "Recent" }]);
const suggest = scr("h-suggest", [
  field("Tim Hortons"),
  row("ks1", "750 m · Tim Hortons · University Avenue West, Waterloo, ON", 300),
  row("ks2", "1.2 km · Tim Hortons · King Street North, Waterloo, ON", 600),
  { key: "ks3", desc: "Activate to enter suggestion Tim Hortons into search bar", tap: true, bounds: [900, 300, 1080, 600] },
]);
const results = (hash: string, chip: string, first: any, second: any) =>
  scr(hash, [
    field("Tim Hortons"),
    { key: `kchip-${chip}`, desc: chip, cls: "Spinner", tap: true, bounds: [157, 929, 460, 1063] },
    { key: "kopen", text: "Open now", tap: true, bounds: [480, 929, 760, 1063] },
    first,
    second,
    { key: "kdir", text: "Directions", tap: true, bounds: [0, 1900, 400, 2000] },
  ]);
const king = row("kking", "Tim Hortons · Coffee shop · 247 King St N", 1100);
const univ = row("kuniv", "Tim Hortons · Coffee shop · 750 University Ave W", 1100);
const byRelevance = results("h-relevance", "Relevance", king, { ...univ, bounds: [0, 1400, 1080, 1700] });
const sheet = scr("h-sheet", [
  { key: "kout", id: "touch_outside", cls: "View", tap: true, bounds: [0, 77, 1080, 2358] },
  { key: "ksort", text: "Sort by" },
  { key: "krel", text: "Relevance", tap: true, checked: true, bounds: [0, 1700, 1080, 1850] },
  { key: "kdist", text: "Distance", tap: true, bounds: [0, 1850, 1080, 2000] },
  { key: "krat", text: "Rating", tap: true, bounds: [0, 2000, 1080, 2150] },
]);
// The page under the sheet comes back in two reads: half drawn, then whole.
const sortingHalf = scr("h-half", [field("Tim Hortons"), { key: "kchip-Distance", desc: "Distance", cls: "Spinner", tap: true }, { key: "kopen", text: "Open now", tap: true }]);
const byDistance = results("h-distance", "Distance", univ, { ...king, bounds: [0, 1400, 1080, 1700] });
const place = scr("h-place", [
  { key: "ktitle", text: "Tim Hortons" },
  { key: "kstars", text: "3.9 stars (2,571)" },
  { key: "kkind", text: "Coffee shop" },
  { key: "kaddr", text: "750 University Ave W, Waterloo, ON N2L 3G1" },
  { key: "kdir2", text: "Directions", tap: true },
  { key: "kstart", text: "Start", tap: true },
  { key: "kcall", text: "Call", tap: true },
  { key: "kshare", text: "Share", tap: true },
]);

function frames(handsEnter: boolean): Msg[] {
  let seq = 0;
  const f = (o: any): Msg => ({ type: "observed", seq: ++seq, ...o });
  return [
    f({ kind: "tap", app: MAPS, hash: "h-home", node: home.nodes[0] }),
    f({ kind: "screen", screen: searching }),
    f({ kind: "type", app: MAPS, hash: "h-search", node: searching.nodes[0], text: "Tim Hortons" }),
    f({ kind: "screen", screen: suggest }),
    // The suggestions list settling by itself.
    f({ kind: "scroll", app: MAPS, hash: "h-suggest", node: suggest.nodes[1], dir: "up" }),
    ...(handsEnter ? [f({ kind: "key", app: MAPS, hash: "h-suggest", name: "enter" })] : []),
    f({ kind: "screen", screen: byRelevance }),
    f({ kind: "tap", app: MAPS, hash: "h-relevance", node: byRelevance.nodes[1] }),
    f({ kind: "screen", screen: sheet }),
    // "Distance": only the sheet sliding away is reported.
    f({ kind: "scroll", app: MAPS, hash: "h-sheet", node: sheet.nodes[0] }),
    f({ kind: "screen", screen: sortingHalf }),
    f({ kind: "screen", screen: byDistance }),
    // The nearest result: nothing but the new page.
    f({ kind: "screen", screen: place }),
  ];
}

const words = (d: ReturnType<typeof readDemo>) => d.steps.map((s) => `${s.kind}:${s.text ?? s.node?.text ?? s.node?.desc ?? ""}`);

test("a Maps lesson whose taps and enter left no event: all six steps are recovered", () => {
  const demo = readDemo(frames(false), { initial: home });
  assert.deepEqual(words(demo), [
    "tap:Try gas stations, ATMs",
    "type:Tim Hortons",
    "key:enter",
    "tap:Relevance",
    "tap:Distance",
    "tap:Tim Hortons · Coffee shop · 750 University Ave W",
  ]);
  const [, , enter, relevance, distance, card] = demo.steps;
  assert.equal(enter.pre?.hash, "h-suggest");
  assert.equal(enter.post?.hash, "h-relevance");
  assert.equal(relevance.seek, undefined, "the suggestions list scrolling by itself, before the search, is not how Relevance was found");
  assert.equal(relevance.post?.hash, "h-sheet", "Relevance opened the sheet");
  assert.equal(distance.pre?.hash, "h-sheet");
  assert.equal(distance.post?.hash, "h-distance");
  assert.equal(card.pre?.hash, "h-distance", "the nearest one: the top row once sorted by distance");
  assert.equal(card.post?.hash, "h-place");
});

test("with a Hands that reports the enter itself, it is there once", () => {
  const demo = readDemo(frames(true), { initial: home });
  assert.deepEqual(words(demo).filter((w) => w === "key:enter"), ["key:enter"]);
  assert.equal(demo.steps.length, 6);
});

test("nothing is made up: a tap that was reported, the app redrawing, or going Back", () => {
  let seq = 0;
  const f = (o: any): Msg => ({ type: "observed", seq: ++seq, ...o });
  // Typing, then the user taps a suggestion that was already showing: no enter.
  const tapped = readDemo(
    [
      f({ kind: "type", app: MAPS, hash: "h-search", node: searching.nodes[0], text: "Tim Hortons" }),
      f({ kind: "screen", screen: suggest }),
      f({ kind: "tap", app: MAPS, hash: "h-suggest", node: suggest.nodes[1] }),
      f({ kind: "screen", screen: byRelevance }),
    ],
    { initial: searching },
  );
  assert.deepEqual(words(tapped), ["type:Tim Hortons", "tap:750 m · Tim Hortons · University Avenue West, Waterloo, ON"]);
  // The place page, then Back (no event) to the list it came from: not a tap on anything.
  const back = readDemo(
    [
      f({ kind: "tap", app: MAPS, hash: "h-distance", node: univ }),
      f({ kind: "screen", screen: place }),
      f({ kind: "screen", screen: byDistance }),
    ],
    { initial: byDistance },
  );
  assert.equal(back.steps.length, 1);
  // Half drawn, then whole: the same page, nothing tapped.
  const settling = readDemo([f({ kind: "tap", app: MAPS, hash: "h-relevance", node: byRelevance.nodes[2] }), f({ kind: "screen", screen: sortingHalf }), f({ kind: "screen", screen: byDistance })], { initial: byRelevance });
  assert.equal(settling.steps.length, 1);
});

test("the skill's end check names the opened place's page, not something the results list already shows", () => {
  const demo = readDemo(frames(false), { initial: home });
  const meta = { ...fallbackMeta(demo, { name: "find the nearest place" }), slots: [{ name: "place", required: true, desc: "the place", example: "Tim Hortons" }] };
  const skill = buildSkill(demo, meta, { heard: "" });
  const part = skill.parts[0];
  const fill = (s: Msg) => JSON.parse(JSON.stringify(s).replaceAll("Tim Hortons", "Starbucks"));
  assert.ok(part.done_when.text_present?.length, JSON.stringify(part.done_when));
  for (const s of [byRelevance, sortingHalf, byDistance, sheet]) {
    assert.notEqual(checkScreen(part.done_when, fill(s)), null, `done_when ${JSON.stringify(part.done_when.text_present)} must not hold on ${s.hash}`);
  }
  assert.equal(checkScreen(part.done_when, fill(place)), null, "it holds on the place's page");
  // The enter's own check is the results list; the card's is the place page, not the place's name
  // (which every row of the list holds too).
  const steps = part.steps;
  assert.equal(steps[2].act.do, "key");
  assert.ok(!(steps[5].expect.text_present ?? []).some((t) => /\{\{place\}\}/.test(t)), JSON.stringify(steps[5].expect));
});

test("a step's control isn't there: the replay swipes only while that shows something new", async () => {
  const list = scr("h-l", [{ key: "kl", cls: "RecyclerView", scroll: true, scrollDirs: ["down"] }, { key: "ka", text: "Alpha" }, { key: "kb", text: "Beta" }]);
  const acts: string[] = [];
  const ons: unknown[] = [];
  const deps: ScriptDeps = {
    act: async (a) => {
      acts.push(String(a.do));
      ons.push(a.on);
      return { ok: true, screen: list } as any;
    },
    read: async () => list,
    screen: () => list,
    narrate: () => {},
    gate: async () => "go",
    isDone: async () => null,
    log: () => {},
  };
  const step: ScriptStep = { act: { do: "tap" }, expect: {}, label: 'tap "Relevance"', want: { text: "Relevance" }, seek: "up" };
  const r = await runScript([step], {}, { done_when: { describe: "" } }, [], deps);
  assert.equal(r.ok, false);
  assert.deepEqual(acts, ["swipe"], "one swipe that changed nothing, not six");
  assert.deepEqual(ons, [{ key: "kl" }], "on the list that scrolls that way, not the middle of the screen");
  // Nothing on the screen scrolls that way: no swipe at all.
  acts.length = 0;
  const flat = scr("h-f", [{ key: "ka", text: "Alpha" }, { key: "kb", text: "Beta" }]);
  await runScript([step], {}, { done_when: { describe: "" } }, [], { ...deps, read: async () => flat, screen: () => flat });
  assert.deepEqual(acts, []);
});

test("while watching, a screen that changed is the user still at it; one that only ticks over isn't", () => {
  assert.equal(screenNews(byRelevance, sheet), true, "a sheet opened");
  assert.equal(screenNews(byDistance, place), true, "a new page");
  assert.equal(screenNews(home, scr("x", [{ text: "Launcher" }], "com.sec.android.app.launcher")), true, "another app");
  const ticked = scr("h-tick", [...home.nodes.map(({ n, ...x }: any) => x), { key: "kclock", text: "5:02" }]);
  assert.equal(screenNews(home, ticked), false, "one label changed");
});

test("asked for another place: the search's check holds on its results, whatever their addresses", () => {
  const demo = readDemo(frames(false), { initial: home });
  const meta = { ...fallbackMeta(demo, { name: "find the nearest place" }), slots: [{ name: "place", required: true, desc: "the place", example: "Tim Hortons" }] };
  const enter = buildSkill(demo, meta, { heard: "" }).parts[0].steps[2];
  const fill = (x: any) => JSON.parse(JSON.stringify(x).replaceAll("{{place}}", "Starbucks"));
  const starbucks = results("h-sb", "Relevance", row("k1", "Starbucks · Coffee shop · 10 Regina St", 1100), row("k2", "Starbucks · Coffee shop · 55 Erb St W", 1400));
  assert.equal(checkScreen(fill(enter.expect), starbucks), null, JSON.stringify(enter.expect));
});

test("sorting can bring other cards into view: the choice is still read off the chip", () => {
  const other = results("h-distance", "Distance", row("kfar1", "Tim Hortons · Coffee shop · 1 Weber St", 1100), row("kfar2", "Tim Hortons · Coffee shop · 2 Erb St", 1400));
  const fr = frames(false).map((f) => (f.screen?.hash === "h-distance" ? { ...f, screen: other } : f));
  assert.ok(words(readDemo(fr, { initial: home })).includes("tap:Distance"));
});

test("a list scrolling as the opened page comes up: the page is still the tap's", () => {
  let seq = 0;
  const f = (o: any): Msg => ({ type: "observed", seq: ++seq, ...o });
  const demo = readDemo(
    [f({ kind: "tap", app: MAPS, hash: "h-distance", node: univ }), f({ kind: "scroll", app: MAPS, hash: "h-distance", dir: "up" }), f({ kind: "screen", screen: place })],
    { initial: byDistance },
  );
  assert.equal(demo.steps.length, 1);
  assert.equal(demo.steps[0].post?.hash, "h-place");
});

test("an end check by absence must not already hold on a screen on the way", () => {
  const start = scr("a", [{ text: "Search here" }, { text: "Explore" }]);
  const middle = scr("b", [{ text: "Explore" }, { text: "Results" }]);
  const end = scr("c", [{ text: "Explore" }, { text: "Results" }]);
  assert.deepEqual(changeBetween(start, end, []).text_present, ["Results"]);
  const c = changeBetween(start, end, [], [middle]);
  assert.equal(c.text_absent, undefined, JSON.stringify(c));
});

test("the search's check skips result rows even when an address has no numbers", () => {
  const plain = results("h-plain", "Relevance", row("k1", "Tim Hortons · Coffee shop · University Avenue West", 1100), row("k2", "Tim Hortons · Coffee shop · King Street North", 1400));
  const c = changeBetween(suggest, plain, ["Tim Hortons"]);
  assert.ok(!(c.text_present ?? []).some((t) => t.includes("Tim Hortons")), JSON.stringify(c));
  // Short rows listed before the chip: not picked as plain new labels either.
  const short = scr("h-short", [field("Tim Hortons"), row("k1", "Tim Hortons · Cafe", 300), row("k2", "Tim Hortons · Bakery", 600), { key: "kc", desc: "Relevance", tap: true }]);
  const d = changeBetween(suggest, short, ["Tim Hortons"]);
  assert.deepEqual(d.text_present, ["Relevance"], JSON.stringify(d));
});

test("tap, a loading screen, the app scrolling, then the page: the page is the tap's", () => {
  let seq = 0;
  const f = (o: any): Msg => ({ type: "observed", seq: ++seq, ...o });
  const demo = readDemo(
    [
      f({ kind: "tap", app: MAPS, hash: "h-distance", node: univ }),
      f({ kind: "screen", screen: sortingHalf }),
      f({ kind: "scroll", app: MAPS, hash: "h-half", dir: "up" }),
      f({ kind: "screen", screen: place }),
    ],
    { initial: byDistance },
  );
  assert.equal(demo.steps[0].post?.hash, "h-place");
});
