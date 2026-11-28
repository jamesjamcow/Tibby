// Owner context: who the user is (MIND_OWNER_NAME) and where (Hands' `where`), in the voice
// model's context at wake, in the router's and executor's input, and never as exact coordinates.

import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, sleep, until } from "./helpers";
import { age, ownerKey, ownerPrompt, ownerWhisper, parseWhere } from "../src/owner";
import { ShortcutIndex } from "../src/shortcuts";

const NOW = 1790000000000;
const WATERLOO = { lat: 43.472, lng: -80.545, place: "Uptown, Waterloo, Ontario, Canada", at: NOW - 30_000 };

test("owner lines: name and place; no coordinates when there is a place name", () => {
  const o = { name: "James", where: WATERLOO, whereError: "" };
  const p = ownerPrompt(o, NOW);
  assert.match(p, /^About the user: name James; location Uptown, Waterloo, Ontario, Canada \(phone location, a moment ago\)/);
  assert.doesNotMatch(p, /43\.|80\./);
  const w = ownerWhisper(o, NOW);
  assert.match(w, /The user's name is James\. They are in Uptown, Waterloo, Ontario, Canada right now/);
  assert.doesNotMatch(w, /43\.|80\./);
});

test("owner lines: no place name -> no coordinates either; an old fix is 'last known'; nothing known -> says why", () => {
  const fix = { name: "", where: { ...WATERLOO, lat: 43.47234, lng: -80.54468, place: "" }, whereError: "" };
  assert.match(ownerPrompt(fix, NOW), /name not set; location unknown\./);
  assert.doesNotMatch(ownerPrompt(fix, NOW) + ownerWhisper(fix, NOW), /\d+\.\d/, "no coordinates in prompts or whispers");
  const old = { name: "James", where: { ...WATERLOO, at: NOW - 3 * 3600_000 }, whereError: "" };
  assert.match(ownerPrompt(old, NOW), /location last known Uptown, Waterloo, Ontario, Canada \(phone location, 3 h ago\)/);
  assert.match(ownerWhisper(old, NOW), /current location isn't available; the phone was last in Uptown/);
  assert.doesNotMatch(ownerWhisper(old, NOW), /right now/);
  const off = { name: "James", where: null, whereError: "no_permission" };
  assert.match(ownerPrompt(off, NOW), /location unknown \(Bobby doesn't have location permission\)/);
  assert.match(ownerWhisper(off, NOW), /Where they are isn't known \(Bobby doesn't have location permission\)/);
  assert.match(ownerWhisper({ name: "", where: null, whereError: "" }, NOW), /hasn't told Bobby their name/);
  // The key ignores how old the fix is, so the voice model isn't told the same thing twice.
  assert.equal(ownerKey({ name: "James", where: WATERLOO, whereError: "" }, NOW), ownerKey({ name: "James", where: { ...WATERLOO, at: NOW - 600_000 }, whereError: "" }, NOW));
  assert.equal(age(NOW - 5 * 60_000, NOW), "5 min ago");
});

test("parseWhere: ok, refusals and junk", () => {
  assert.deepEqual(parseWhere({ type: "where_result", ok: true, lat: 43.472, lng: -80.545, at: NOW, place: " Waterloo " }, NOW), { lat: 43.472, lng: -80.545, place: "Waterloo", at: NOW });
  assert.equal((parseWhere({ type: "where_result", ok: true, lat: 1, lng: 2, age_s: 10 }, NOW) as any).at, NOW - 10_000);
  assert.deepEqual(parseWhere({ type: "where_result", ok: false, error: "off" }, NOW), { error: "off" });
  assert.deepEqual(parseWhere({ type: "where_result", ok: true, lat: 200, lng: 0 }, NOW), { error: "bad_reply" });
  assert.deepEqual(parseWhere(null, NOW), { error: "no_reply" });
});

test("wake: the voice model gets who and where as context; Hands is asked for the location", async () => {
  const t = await setup({ v2: true, env: { MIND_OWNER_NAME: "James" } });
  try {
    assert.ok(await until(() => t.fromMind("whisper").some((w) => /^About the user:/.test(w.text))), "owner line whispered");
    const line = t.fromMind("whisper").find((w) => /^About the user:/.test(w.text))!.text;
    assert.match(line, /name is James\. They are in Uptown, Waterloo, Ontario, Canada right now/);
    assert.ok(t.hub.wire.some((w) => w.from === "mind" && w.msg.type === "where" && w.msg.to === "hands"), "where asked");
    // Same session, nothing changed: not repeated on the next press.
    const n = t.fromMind("whisper").filter((w) => /^About the user:/.test(w.text)).length;
    t.mouth!.wake();
    await sleep(300);
    assert.equal(t.fromMind("whisper").filter((w) => /^About the user:/.test(w.text)).length, n);
    for (const l of t.lines.filter((l) => /mind: (where|whisper)/.test(l))) assert.doesNotMatch(l, /43\.4|80\.5/, `no coordinates in the log: ${l}`);
  } finally {
    await t.close();
  }
});

test("router and executor see the owner line; 'where am I' is answered as chat", async () => {
  const t = await setup({ v2: true, env: { MIND_OWNER_NAME: "James" } });
  t.ai.override("route", (user) =>
    /^The user just said: "what's my name/.test(user) ? { route: "chat", question: "", options: [], whisper: "You're James, in Uptown Waterloo.", teach: "", say: "", cancel_scope: "", tasks: [] } : null,
  );
  try {
    await until(() => !!t.brain.where);
    t.mouth!.request("what's my name, and where am I right now?");
    // The voice model handed the question over, so the answer is spoken, not just context.
    assert.ok(await until(() => t.fromMind("progress").some((m) => /You're James/.test(m.text) && m.priority === "when_idle")), "chat answer spoken");
    const route = t.ai.calls.find((c) => c.role === "route")!;
    assert.match(route.user, /About the user: name James; location Uptown, Waterloo, Ontario, Canada/);
    t.mouth!.request("reply to Sarah and tell her 3 works");
    assert.ok(await until(() => t.ai.calls.some((c) => c.role === "exec")), "exec ran");
    assert.match(t.ai.calls.find((c) => c.role === "exec")!.user, /^Task: .*\nAbout the user: name James;/m);
  } finally {
    await t.close();
  }
});

test("no location permission: the line says so; asked again at a wake a minute later, not at every press", async () => {
  const t = await setup({ v2: true, mouth: true });
  t.hub.phone.whereReply = { ok: false, error: "no_permission" };
  try {
    t.mouth!.asleep();
    await sleep(50);
    (t.brain as any).where = null;
    (t.brain as any).whereAskedAt = 0;
    const asked = t.hub.wire.filter((w) => w.msg.type === "where").length;
    t.mouth!.wake();
    assert.ok(await until(() => t.fromMind("whisper").some((w) => /location permission/.test(w.text))), "says why");
    assert.ok(t.hub.wire.filter((w) => w.msg.type === "where").length > asked, "asked again at wake");
    assert.equal(t.brain.where, null);
    const n = t.hub.wire.filter((w) => w.msg.type === "where").length;
    t.mouth!.wake();
    t.mouth!.asleep();
    t.mouth!.wake();
    await sleep(200);
    assert.equal(t.hub.wire.filter((w) => w.msg.type === "where").length, n, "a refusal is throttled like a fix");
  } finally {
    await t.close();
  }
});

test("an older Hands that never answers where: the router doesn't wait for it", async () => {
  const t = await setup({ v2: true, legacy: true });
  try {
    const t0 = Date.now();
    t.mouth!.request("what's the weather like");
    assert.ok(await until(() => t.ai.count("route") > 0, 3000));
    assert.ok(Date.now() - t0 < 1500, `routed in ${Date.now() - t0} ms`);
    assert.match(t.ai.calls.find((c) => c.role === "route")!.user, /location unknown/);
  } finally {
    await t.close();
  }
});

test("shortcuts: 'nearest X' / 'X near me' -> maps.search around the phone; 'get me directions to' strips the verb", () => {
  const idx = new ShortcutIndex();
  const ctx = { contacts: [], now: new Date(NOW) };
  for (const [said, q] of [
    ["find the nearest Tim Hortons", "Tim Hortons"],
    ["nearest Tim Hortons", "Tim Hortons"],
    ["where's the closest gas station", "gas station"],
    ["find coffee near me", "coffee"],
    ["show me a pharmacy nearby", "pharmacy"],
    ["coffee near me", "coffee"],
    ["find coffee near me?", "coffee"],
    ["get me coffee near me", "coffee"],
  ]) {
    const m = idx.matchOne(said, ctx);
    assert.equal(m?.id, "maps.search", said);
    assert.equal(m!.slots.query, q, said);
  }
  const plan = idx.plan("maps.search", { query: "Tim Hortons" }, ctx) as any;
  assert.equal(plan.subgoals[0].direct[0].uri, "geo:0,0?q=Tim%20Hortons");
  assert.equal(idx.matchOne("get me directions to UW Place", ctx)!.slots.place, "UW Place");
  assert.equal(idx.matchOne("directions to UW Place", ctx)!.slots.place, "UW Place");
  assert.equal(idx.matchOne("take me to UW Place", ctx)!.slots.place, "UW Place");
  assert.equal(idx.matchOne("google best ramen near me", ctx)!.id, "web.search");
  assert.equal(idx.matchOne("please google coffee near me", ctx)!.id, "web.search");
  assert.equal(idx.matchOne("get me directions to a coffee shop near me", ctx)!.id, "maps.navigate");
  assert.equal(idx.matchOne("what happened near me?", ctx), null, "a question goes to the router");
  assert.equal(idx.matchOne("Have there been any break-ins near me?", ctx), null);
  assert.equal(idx.matchOne("get directions to a coffee shop near me", ctx)!.id, "maps.navigate");
  assert.equal(idx.matchOne("search for power outages near me", ctx)!.id, "web.search");
  assert.equal(idx.matchOne("search for the nearest coffee shop", ctx)!.id, "maps.search");
  assert.equal(idx.matchOne("is there a pharmacy near me?", ctx)!.slots.query, "pharmacy");
});
