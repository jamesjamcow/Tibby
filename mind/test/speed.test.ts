// Speed and Decisions: the Responses WebSocket with its HTTP fallback and chaining, standalone
// Decisions for done checks and the end-of-task grade, the difficulty -> effort mapping, and the
// read-only prefetch on partial transcripts. Everything faked; no key needed.

import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, until, sleep } from "./helpers";
import { fakeOpenAI, actReply, action } from "../fakes/openai";
import { MAX_CHAIN, costOf, makeModel, modelOptionsFromEnv } from "../src/model";
import { DONE_NO, DONE_YES, RUBRIC, gradeOf, gradeQuestions, makeDecisions, notDoneLine } from "../src/decisions";
import { BANDS, profileFor } from "../src/difficulty";
import { Executor, type ExecDeps } from "../src/exec";
import type { Msg } from "../src/types";

const SCHEMA = { type: "object", properties: { status: { type: "string" } }, required: ["status"], additionalProperties: false };
const req = (purpose: string, user: string, extra: Record<string, unknown> = {}) => ({ purpose, role: purpose === "route" ? ("router" as const) : ("exec" as const), system: `SYSTEM ${purpose}`, user, schema: SCHEMA, ...extra });

function door(opts: { ws?: Record<string, unknown>; lines?: string[]; baseUrl?: string } = {}) {
  const ai = fakeOpenAI();
  const lines = opts.lines ?? [];
  const model = makeModel({ apiKey: "sk-test", log: (l) => lines.push(l), fetch: ai.fetch, baseUrl: opts.baseUrl, ws: { connect: ai.connect, ...(opts.ws ?? {}) } });
  return { ai, model, lines };
}

/** Lets the fake socket open. */
const opened = async (ai: ReturnType<typeof fakeOpenAI>, n = 1) => assert.ok(await until(() => ai.ws.opened >= n, 1000), "socket opened");

// ---------- the Responses WebSocket ----------

test("websocket: the first call goes over HTTP while it opens, then calls go over the socket", async () => {
  const { ai, model, lines } = door();
  try {
    const a = await model(req("exec", "screen one"));
    assert.equal(a.via, "http", "nothing waits for the socket to open");
    assert.equal(ai.http.length, 1);
    await opened(ai);
    await sleep(10);
    const b = await model(req("exec", "screen two"));
    assert.equal(b.via, "ws");
    assert.equal(ai.http.length, 1, "no second HTTP call");
    assert.equal(ai.ws.sent.length, 1);
    assert.equal(ai.ws.headers.Authorization, "Bearer sk-test");
    assert.equal(ai.ws.url, "wss://api.openai.com/v1/responses");
    const sent = ai.ws.sent[0].body;
    assert.equal(sent.type, "response.create");
    assert.equal(sent.service_tier, "default", "normal tier only");
    assert.equal(sent.store, false);
    assert.equal(ai.http[0].service_tier, "default");
    assert.ok(lines.some((l) => /via=ws/.test(l) && /\$0\.\d+/.test(l)), "logs the transport and a cost estimate");
    assert.ok(!lines.join("\n").includes("sk-test"), "the key is never logged");
  } finally {
    model.close?.();
  }
});

test("websocket: a sub-goal's turns chain with previous_response_id and only the new message", async () => {
  const { ai, model } = door();
  try {
    model.ensure?.();
    await opened(ai);
    await sleep(10);
    const r1 = await model(req("exec", "turn 1", { chain: "exec-1" }));
    const r2 = await model(req("exec", "turn 2", { chain: "exec-1" }));
    const other = await model(req("exec", "other run", { chain: "exec-2" }));
    assert.deepEqual([r1.via, r2.via, other.via], ["ws", "ws+chain", "ws"]);
    const [first, second, third] = ai.ws.sent.map((s) => s.body);
    assert.equal(first.previous_response_id, undefined);
    assert.equal(first.input.length, 2, "developer prefix + user message");
    assert.ok(second.previous_response_id, "continues the last response");
    assert.equal(second.input.length, 1, "only the new message");
    assert.equal(second.input[0].role, "user");
    assert.equal(third.previous_response_id, undefined, "another chain starts from the full request");
    // The pretend model still saw the right turn.
    assert.equal(ai.calls.at(-2)!.user, "turn 2");
    // A chain is bounded: after MAX_CHAIN turns it starts again from the full request.
    for (let i = 0; i < MAX_CHAIN; i++) await model(req("exec", `more ${i}`, { chain: "exec-3" }));
    const chain3 = ai.ws.sent.slice(3).map((s) => !!s.body.previous_response_id);
    assert.deepEqual(chain3, [false, ...Array(MAX_CHAIN - 1).fill(true)]);
    await model(req("exec", "past the bound", { chain: "exec-3" }));
    assert.equal(ai.ws.sent.at(-1)!.body.previous_response_id, undefined, "restarted");
  } finally {
    model.close?.();
  }
});

test("websocket: any error falls back to HTTP for that call, and a broken chain starts over", async () => {
  const { ai, model, lines } = door({ ws: { coolMs: 0 } });
  try {
    model.ensure?.();
    await opened(ai);
    await sleep(10);
    await model(req("exec", "a", { chain: "c" }));
    // The API answers with an error event: HTTP gets the full request.
    ai.ws.fail = "error";
    const b = await model(req("exec", "b", { chain: "c" }));
    assert.equal(b.via, "http");
    assert.ok(b.json, "the HTTP answer is used");
    assert.equal(ai.http.at(-1).previous_response_id, undefined, "HTTP never chains");
    assert.equal(ai.http.at(-1).input.length, 2);
    // The chain was dropped: the next socket call sends everything again.
    const c = await model(req("exec", "c", { chain: "c" }));
    assert.equal(c.via, "ws");
    assert.equal(ai.ws.sent.at(-1)!.body.previous_response_id, undefined);
    // The socket closes mid-call: HTTP, then the socket reopens in the background.
    ai.ws.fail = "drop";
    const d = await model(req("exec", "d"));
    assert.equal(d.via, "http");
    assert.ok(d.json);
    await opened(ai, 2);
    await sleep(10);
    // No reply in time: HTTP again.
    ai.ws.fail = "silent";
    const e = await model(req("exec", "e", { timeoutMs: 150 }));
    assert.equal(e.via, "http");
    assert.ok(e.json);
    assert.ok(lines.some((l) => /websocket .* going over HTTP/.test(l)));
  } finally {
    model.close?.();
  }
});

test("websocket: a failed open cools down to HTTP; a busy socket sends the second call over HTTP", async () => {
  const { ai, model } = door({ ws: { coolMs: 60_000 } });
  try {
    ai.ws.fail = "open";
    model.ensure?.();
    await sleep(20);
    const a = await model(req("exec", "a"));
    assert.equal(a.via, "http");
    await sleep(20);
    assert.equal(ai.ws.opened, 1, "not retried during the cool-down");
  } finally {
    model.close?.();
  }
  const two = door();
  try {
    two.model.ensure?.();
    await opened(two.ai);
    await sleep(10);
    two.ai.ws.delayMs = 60;
    const [x, y] = await Promise.all([two.model(req("exec", "x")), two.model(req("route", "y"))]);
    assert.equal(x.via, "ws");
    assert.equal(y.via, "http", "one response at a time on the socket; the other doesn't wait");
  } finally {
    two.model.close?.();
  }
});

test("websocket: rotated before the connection limit, while idle; chains don't cross connections", async () => {
  const { ai, model, lines } = door({ ws: { maxAgeMs: 120 } });
  try {
    model.ensure?.();
    await opened(ai);
    await sleep(10);
    await model(req("exec", "a", { chain: "c" }));
    assert.ok(await until(() => ai.ws.opened >= 2, 2000), "reopened after the age limit (used lately)");
    await sleep(20);
    const b = await model(req("exec", "b", { chain: "c" }));
    assert.equal(b.via, "ws");
    assert.equal(ai.ws.sent.at(-1)!.body.previous_response_id, undefined, "the old connection's response can't be continued");
    assert.ok(lines.some((l) => /rotating the connection/.test(l)));
  } finally {
    model.close?.();
  }
});

test("websocket: the socket goes where MIND_OPENAI_BASE_URL points, and only startMind turns it on", async () => {
  const { ai, model } = door({ baseUrl: "https://proxy.example/v1/" });
  try {
    model.ensure?.();
    await opened(ai);
    assert.equal(ai.ws.url, "wss://proxy.example/v1/responses", "the key goes only where HTTP calls go");
  } finally {
    model.close?.();
  }
  assert.equal(modelOptionsFromEnv({ OPENAI_API_KEY: "k" }).ws, undefined, "scripts building a door from env stay on HTTP");
});

test("websocket: warm-up sends generate:false for each prefix, once while it is fresh", async () => {
  const { ai, model, lines } = door();
  try {
    const prefixes = [
      { purpose: "route", role: "router" as const, system: "ROUTER PREFIX", schema: SCHEMA },
      { purpose: "exec", role: "exec" as const, system: "EXEC PREFIX", schema: SCHEMA },
    ];
    // A wake and two partial transcripts at once: each prefix is warmed once.
    model.warm!(prefixes);
    model.warm!(prefixes);
    model.warm!(prefixes);
    assert.ok(await until(() => ai.ws.sent.length >= 2, 2000), "two warm-ups");
    await sleep(100);
    assert.equal(ai.ws.sent.length, 2, "not one per caller");
    for (const s of ai.ws.sent) {
      assert.equal(s.body.generate, false);
      assert.equal(s.body.input.length, 1, "the prefix only");
      assert.equal(s.body.input[0].role, "developer");
    }
    assert.deepEqual(ai.ws.sent.map((s) => s.body.prompt_cache_key), ["bobby-mind-router", "bobby-mind-exec"]);
    assert.equal(ai.calls.length, 0, "no model reply generated");
    await sleep(20);
    model.warm!(prefixes);
    await sleep(50);
    assert.equal(ai.ws.sent.length, 2, "still warm: not sent again");
    assert.ok(lines.some((l) => /model warm route/.test(l)));
  } finally {
    model.close?.();
  }
});

test("cost estimate: standard-tier prices, cached input at a tenth", () => {
  assert.equal(costOf("gpt-6-luna", { input: 1_000_000, cached: 0, output: 0 }), 0.1);
  assert.equal(costOf("gpt-6-luna-2026-11-01", { input: 1_000_000, cached: 1_000_000, output: 1_000_000 }), 0.01 + 0.5);
  assert.equal(costOf("gpt-6.1-terra", { input: 2000, cached: 1000, output: 100 }), (1000 * 1 + 1000 * 0.05 + 100 * 5) / 1e6);
  assert.equal(costOf("some-other-model", { input: 1, cached: 0, output: 1 }), undefined);
});

// ---------- Decisions ----------

test("decisions: request shape (fixed rubric first, cache key, input_json, no image unless asked) and answers", async () => {
  const ai = fakeOpenAI();
  const lines: string[] = [];
  const decide = makeDecisions({ apiKey: "sk-test", log: (l) => lines.push(l), fetch: ai.fetch });
  const r = await decide({ purpose: "grade", questions: gradeQuestions(["Open the email", "Send the reply"]), text: "Task: x\n\nCurrent screen:\n\"Sent\"", json: { task: "x" } });
  assert.equal(r.error, undefined);
  assert.equal(r.answers.goal_met.probability, 0.95);
  assert.equal(r.answers.completion.score, 4);
  assert.equal(r.answers.left.choice, "nothing");
  assert.equal(gradeOf(r.answers, ["Open the email", "Send the reply"])!.left, undefined, "nothing left");
  const body = ai.decisions[0].body;
  assert.equal(body.model, "gpt-6-luna");
  assert.equal(body.input[0].role, "developer");
  assert.equal(body.input[0].content[0].text, RUBRIC);
  assert.equal(body.prompt_cache_key, "bobby-mind-decisions");
  assert.deepEqual(ai.decisions[0].json, { task: "x" });
  assert.equal(ai.decisions[0].image, false);
  assert.equal(body.service_tier, undefined, "the endpoint has no tier setting (rejected by the API)");
  assert.ok(lines.some((l) => /decide< grade \d+ ms .*goal_met=0\.95/.test(l)));
  // An HTTP error comes back as an error, never as an answer.
  const bad = makeDecisions({ apiKey: "k", log: () => {}, fetch: (async () => ({ ok: false, status: 400, text: async () => '{"error":{"message":"nope"}}' })) as any });
  const e = await bad({ purpose: "done", questions: [], text: "" });
  assert.match(e.error!, /HTTP 400/);
  assert.deepEqual(e.answers, {});
});

/** An Executor with only what isDone uses. */
function checker(opts: { p: (number | null)[]; image?: boolean; checkSays?: boolean }) {
  const ai = fakeOpenAI();
  const asked: { image: boolean }[] = [];
  let i = 0;
  const decide = (async (r: any) => {
    asked.push({ image: !!r.image });
    const p = opts.p[Math.min(i++, opts.p.length - 1)];
    return p === null ? { answers: {}, ms: 1, error: "HTTP 500" } : { answers: { subgoal_done: { type: "predicate", name: "subgoal_done", probability: p } }, ms: 1 };
  }) as any;
  ai.override("check", () => ({ done: opts.checkSays ?? true, why: "the check model looked" }));
  const counters = { exec: 0, escalate: 0, check: 0, decide: 0 };
  const screen: Msg = { type: "screen_result", app: "com.google.android.gm", nodes: Array.from({ length: 6 }, (_, n) => ({ n, text: `Row ${n}`, cls: "TextView" })) };
  const deps: ExecDeps = {
    model: makeModel({ apiKey: "k", log: () => {}, fetch: ai.fetch }),
    log: () => {},
    systems: { exec: "E", escalate: "X", check: "C" },
    readScreen: async (o) => (o?.image ? { ...screen, ...(opts.image === false ? { image_error: "secure" } : { image: "AAAA" }) } : screen),
    act: async () => ({ ok: true, screen }),
    narrate: () => {},
    gate: async () => "go",
    confirm: async () => true,
    ask: async () => ({ kind: "note", note: "" }),
    canAsk: () => false,
    escalations: { left: () => 0, take: () => {} },
    counters,
    race: (p) => p,
    decide,
  };
  // A planner's guess: code says "weak", so a judgement is needed.
  const dw = { describe: "The reply is sent", text_present: ["Row 1"], planned: true };
  return { ex: new Executor(deps), dw, screen, asked, ai, counters };
}

test("done check: Decisions decides at the thresholds; unsure adds one screenshot; no answer falls back to the check model", async () => {
  assert.ok(DONE_YES > 0.5 && DONE_NO < 0.5);
  let c = checker({ p: [0.92] });
  assert.equal(await c.ex.isDone(c.dw, c.screen), null, "sure yes: done");
  assert.equal(c.ai.count("check"), 0, "no check model call");
  assert.deepEqual(c.asked, [{ image: false }], "text only");

  c = checker({ p: [0.1] });
  assert.match((await c.ex.isDone(c.dw, c.screen))!, /not done \(Decisions 0\.10\)/);
  assert.equal(c.ai.count("check"), 0);

  c = checker({ p: [0.55, 0.9] });
  assert.equal(await c.ex.isDone(c.dw, c.screen), null, "unsure, then yes with the screenshot");
  assert.deepEqual(c.asked, [{ image: false }, { image: true }]);
  assert.equal(c.ai.count("check"), 0);

  c = checker({ p: [0.55, 0.65], checkSays: false });
  assert.match((await c.ex.isDone(c.dw, c.screen))!, /the check model looked/, "the screenshot doesn't lower the bar: still unsure goes to the check model");
  assert.equal(c.ai.count("check"), 1);

  c = checker({ p: [0.55, 0.2] });
  assert.match((await c.ex.isDone(c.dw, c.screen))!, /with a screenshot/);

  c = checker({ p: [0.55], image: false, checkSays: false });
  assert.match((await c.ex.isDone(c.dw, c.screen))!, /not done: the check model looked/, "no screenshot to be had: the check model decides");
  assert.equal(c.ai.count("check"), 1);

  c = checker({ p: [null], checkSays: true });
  assert.equal(await c.ex.isDone(c.dw, c.screen), null, "Decisions failed: the check model decides");
  assert.equal(c.ai.count("check"), 1);
  assert.equal(c.counters.check, 1);
  assert.equal(c.counters.decide, 1);

  // Proven in code: no judgement at all.
  c = checker({ p: [0.1] });
  assert.equal(await c.ex.isDone({ describe: "Row 1 shows", text_present: ["Row 1"] }, c.screen), null);
  assert.equal(c.asked.length, 0);
});

test("grade: goal_met decides; a low grade names what's left and never says done", () => {
  assert.equal(gradeOf({ goal_met: { type: "predicate", name: "goal_met", probability: 0.8 }, completion: { type: "score", name: "completion", score: 1 } })!.verdict, "yes");
  const low = gradeOf({ goal_met: { type: "predicate", name: "goal_met", probability: 0.1 }, completion: { type: "score", name: "completion", score: 2.1 }, left: { type: "choice", name: "left", choice: "2" } }, ["Open the email", "Send the reply"])!;
  assert.equal(low.verdict, "no");
  assert.equal(low.level, "half");
  const line = notDoneLine("Reply to Sarah", low);
  assert.equal(line, "I got partway with reply to Sarah, but it doesn't look done. Send the reply still needs doing.");
  assert.doesNotMatch(line, /^(Done|Sent)|I did it/);
  // "Nearly" with a clear no is the case the grade is for: a last Send or Save is missing.
  assert.equal(gradeOf({ goal_met: { type: "predicate", name: "goal_met", probability: 0.06 }, completion: { type: "score", name: "completion", score: 3 }, left: { type: "choice", name: "left", choice: "nothing" } })!.verdict, "no");
  // The real grade of an unsent reply draft (2026-12-05): not a yes, nearly, and the Send step named.
  const draft = gradeOf({ goal_met: { type: "predicate", name: "goal_met", probability: 0.48 }, completion: { type: "score", name: "completion", score: 2.99 }, left: { type: "choice", name: "left", choice: "3" } }, ["Open Gmail", "Write the reply", "Send the reply"])!;
  assert.equal(draft.verdict, "no");
  assert.equal(draft.left, "Send the reply");
  // The same middling goal_met with nothing named as missing stays unsure (a screenshot decides).
  assert.equal(gradeOf({ goal_met: { type: "predicate", name: "goal_met", probability: 0.48 }, completion: { type: "score", name: "completion", score: 2.99 }, left: { type: "choice", name: "left", choice: "nothing" } }, ["a", "b"])!.verdict, "unsure");
  // Two steps that read the same still make a valid question (values are step numbers).
  const same = gradeQuestions(["Tap Next", "Tap Next"]).find((q) => q.name === "left") as any;
  assert.deepEqual(same.choices.map((c: any) => c.value), ["1", "2", "nothing"]);
  // goal_met low but the screen looks complete: the two disagree, so a screenshot decides.
  assert.equal(gradeOf({ goal_met: { type: "predicate", name: "goal_met", probability: 0.2 }, completion: { type: "score", name: "completion", score: 3.8 } })!.verdict, "unsure");
  assert.equal(gradeOf({}), null);
  assert.deepEqual(gradeQuestions(["one step"]).map((q) => q.name), ["goal_met", "completion", "left"], "asked for one step too, so a named missing step can fail it");
});

const ended = (t: Awaited<ReturnType<typeof setup>>) => t.fromMind("task_update").filter((m) => ["done", "failed", "cancelled"].includes(m.status));

test("a low end-of-task grade: Bobby says what's left instead of done, and no recipe is saved", async () => {
  const t = await setup({ v2: true, decisions: true });
  try {
    t.ai.decide("goal_met", () => 0.1);
    t.ai.decide("completion", () => 2.8);
    t.ai.decide("left", (_t, q) => q.choices.find((c: any) => /Send/.test(c.description ?? ""))?.value ?? null);
    t.mouth!.request("reply to Sarah and tell her 3 works");
    assert.ok(await until(() => ended(t).length > 0, 8000), "ended");
    const end = ended(t)[0];
    assert.equal(end.status, "failed");
    assert.match(end.text, /almost got there .* doesn't look done\. Send the reply still needs doing\./);
    assert.ok(!t.fromMind("progress").some((m) => /Sent your reply/.test(m.text)), "never says it's done");
    assert.equal(t.brain.recipes.all().length, 0, "the run isn't kept as a recipe");
    assert.ok(t.ai.decisions.some((d) => d.purpose === "grade"));
  } finally {
    await t.close();
  }
  // The same run graded complete saves its recipes, as before.
  const ok = await setup({ v2: true, decisions: true });
  try {
    ok.mouth!.request("reply to Sarah and tell her 3 works");
    assert.ok(await until(() => ended(ok).length > 0, 8000));
    assert.equal(ended(ok)[0].status, "done");
    assert.equal(ok.brain.recipes.all().length, 3);
    assert.ok(ok.lines.some((l) => /task t1 grade: yes/.test(l)));
    assert.ok(ok.lines.some((l) => /task t1 spend since it started: \d+ calls, ~\$0\.\d+/.test(l)), "one cost line per task");
    // Replayed from those recipes, with no executor turn: nothing to grade.
    ok.hub.phone.reset();
    const grades = ok.ai.decisions.filter((d) => d.purpose === "grade").length;
    ok.mouth!.request("reply to Sarah and tell her 4 works");
    assert.ok(await until(() => ended(ok).length > 1, 8000));
    assert.equal(ended(ok)[1].status, "done");
    assert.equal(ok.brain.stats.recipe, 3);
    assert.equal(ok.ai.decisions.filter((d) => d.purpose === "grade").length, grades, "a replay isn't graded");
  } finally {
    await ok.close();
  }
});

test("a change made while the task is being graded runs the new plan instead of reporting the old one done", async () => {
  const t = await setup({ v2: true, decisions: true, latency: { "decide:grade": 400 } });
  try {
    t.mouth!.request("reply to Sarah and tell her 3 works");
    assert.ok(await until(() => t.ai.decisions.some((d) => d.purpose === "grade"), 8000), "being graded");
    t.mouth!.amend("actually make it 4");
    assert.ok(await until(() => ended(t).length > 0, 10_000), "ended");
    assert.ok(t.lines.some((l) => /was changed during its grade; running the new plan/.test(l)));
    assert.equal(ended(t).length, 1, "one terminal status, for the new plan");
    assert.equal(ended(t)[0].status, "done");
    assert.equal(t.hub.phone.sent?.text, "4 works for me.");
    assert.ok(t.lines.some((l) => /not saving \d+ recipes? \(.*plan was replaced\)/.test(l)), "the old plan's recipes are dropped");
    assert.equal(t.lines.filter((l) => /task t1 spend since it started/.test(l)).length, 1, "one task, one start, one cost line");
  } finally {
    await t.close();
  }
});

test("a change to a call made during the grade goes to the Caller, not the screen", async () => {
  const t = await setup({ v2: true, decisions: true, latency: { "decide:grade": 400 } });
  try {
    t.ai.override("route", (u) =>
      /Change the running task/.test(u)
        ? { question: "", options: [], whisper: "", teach: "", say: "Okay.", cancel_scope: "", route: "amend", tasks: [{ title: "Call Mom", goal: "Tell Mom I'm late.", done_say: "", shortcut_id: "call.ai", slots: [{ name: "to", value: "Mom" }, { name: "goal", value: "Tell Mom I'm late." }], app: "", subgoals: [] }] }
        : null,
    );
    t.mouth!.request("reply to Sarah and tell her 3 works");
    assert.ok(await until(() => t.ai.decisions.some((d) => d.purpose === "grade"), 8000), "being graded");
    t.mouth!.amend("actually just call Mom and tell her I'm late");
    assert.ok(await until(() => t.hub.wire.some((w) => w.from === "mind" && w.msg.type === "call"), 10_000), "the Caller got the call");
  } finally {
    await t.close();
  }
});

test("a shortcut's weak done check goes to Decisions instead of the check model, and the task isn't graded", async () => {
  const t = await setup({ v2: true, decisions: true });
  try {
    t.mouth!.request("set a timer for 5 minutes");
    assert.ok(await until(() => ended(t).length > 0, 8000));
    assert.equal(ended(t)[0].status, "done");
    assert.equal(t.ai.calls.length, 0, "local shortcut: zero model calls (no router, no check model)");
    assert.deepEqual(t.ai.decisions.map((d) => d.purpose), ["done"], "only its own done check (clock in front proves little)");
  } finally {
    await t.close();
  }
  const old = await setup({ v2: true });
  try {
    old.mouth!.request("set a timer for 5 minutes");
    assert.ok(await until(() => ended(old).length > 0, 8000));
    assert.equal(old.ai.count("check"), 1, "without Decisions the same check used the check model");
  } finally {
    await old.close();
  }
});

test("stuck check: a sub-goal going in circles escalates after a few actions, not after its whole budget", async () => {
  const circles = (u: string) => (/Sub-goal: Open Sarah Chen's email/.test(u) ? actReply([action({ do: "swipe", dir: "up" })], "Looking.") : null);
  const t = await setup({ v2: true, decisions: true });
  try {
    t.ai.override("exec", circles);
    t.ai.decide("stuck", (text) => (/Tried so far:\n(- .*\n){4}/.test(text) ? 0.9 : 0.1));
    t.mouth!.request("reply to Sarah and tell her 3 works");
    assert.ok(await until(() => t.ai.count("escalate") > 0, 8000), "escalated");
    assert.equal(t.ai.count("exec"), 4, "after four actions");
    assert.ok(t.ai.decisions.some((d) => d.purpose === "stuck"));
    assert.ok(t.lines.some((l) => /looks stuck \(0\.90\); escalating early/.test(l)));
  } finally {
    await t.close();
  }
});

// ---------- difficulty -> effort ----------

test("difficulty bands from the probe's scores: 1.01 easy, 1.64 few, 3.46 hard; no score keeps today's settings", () => {
  assert.equal(profileFor(1.01)!.band, "easy");
  assert.equal(profileFor(1.64)!.band, "few");
  assert.equal(profileFor(2.7)!.band, "multi");
  assert.equal(profileFor(3.46)!.band, "hard");
  assert.equal(profileFor(BANDS.hard)!.execTier, "escalate");
  assert.equal(profileFor(1.64)!.execTier, undefined, "the escalation model only for hard tasks");
  assert.equal(profileFor(3.46)!.shotFirst, true);
  assert.equal(profileFor(1.01)!.shotFirst, false);
  assert.equal(profileFor(undefined), null);
  assert.equal(profileFor("3"), null);
  assert.equal(profileFor(NaN), null);
  assert.equal(profileFor(9)!.band, "hard", "clamped");
});

test("a hard request: the router thinks a little, the executor runs on the escalation model with a screenshot first", async () => {
  const t = await setup({ v2: true });
  try {
    t.mouth!.raw({ type: "request", text: "reply to Sarah and tell her 3 works", heard: "reply to sarah and tell her 3 works", difficulty: 3.46, dg: "dg_1" });
    assert.ok(await until(() => ended(t).length > 0, 8000));
    assert.equal(ended(t)[0].status, "done");
    const route = t.ai.http.find((b) => b.text.format.name === "route");
    assert.equal(route.reasoning.effort, "low");
    const execs = t.ai.http.filter((b) => b.text.format.name === "exec");
    assert.ok(execs.length > 0);
    for (const b of execs) {
      assert.equal(b.model, "gpt-6.1-terra");
      assert.equal(b.reasoning.effort, "low");
    }
    const images = execs.map((b) => b.input[1].content.filter((p: any) => p.type === "input_image").length);
    assert.equal(images[0], 1, "the first turn sees the screen");
    assert.ok(images.slice(1).every((n) => n === 0), "only the first");
  } finally {
    await t.close();
  }
});

test("a hard task leaves the escalation model once it has spent 5 cents", async () => {
  const spent = { calls: 0, usd: 0, ms: 0 };
  const t = await setup({
    v2: true,
    model: (_hub, inner) => {
      const f: any = async (r: any) => {
        const rep = await inner(r);
        // Pretend the first executor turn was expensive.
        if (r.purpose === "exec") spent.usd += 0.06;
        return rep;
      };
      f.spent = spent;
      return f;
    },
  });
  try {
    t.mouth!.raw({ type: "request", text: "reply to Sarah and tell her 3 works", heard: "reply to sarah", difficulty: 3.46 });
    assert.ok(await until(() => ended(t).length > 0, 8000));
    const models = t.ai.http.filter((b) => b.text.format.name === "exec").map((b) => b.model);
    assert.equal(models[0], "gpt-6.1-terra");
    assert.ok(models.length > 1 && models.slice(1).every((m) => m === "gpt-6-luna"), `then the cheap model: ${models}`);
  } finally {
    await t.close();
  }
});

test("an easy request thinks less; no difficulty (the Realtime Mouth) keeps today's efforts and models", async () => {
  const t = await setup({ v2: true });
  try {
    t.mouth!.raw({ type: "request", text: "reply to Sarah and tell her 3 works", heard: "reply to sarah", difficulty: 1.01 });
    assert.ok(await until(() => ended(t).length > 0, 8000));
    const execs = t.ai.http.filter((b) => b.text.format.name === "exec");
    assert.ok(execs.every((b) => b.model === "gpt-6-luna" && b.reasoning.effort === "none"));
    assert.equal(t.ai.http.find((b) => b.text.format.name === "route").reasoning.effort, "none");
  } finally {
    await t.close();
  }
  const plain = await setup({ v2: true });
  try {
    plain.mouth!.request("reply to Sarah and tell her 3 works");
    assert.ok(await until(() => ended(plain).length > 0, 8000));
    const execs = plain.ai.http.filter((b) => b.text.format.name === "exec");
    assert.ok(execs.every((b) => b.model === "gpt-6-luna" && b.reasoning.effort === "low"));
    assert.ok(execs.every((b) => !b.input[1].content.some((p: any) => p.type === "input_image")));
    assert.equal(plain.ai.http.find((b) => b.text.format.name === "route").reasoning.effort, "none");
  } finally {
    await plain.close();
  }
});

test("a local shortcut wins with zero calls whatever the difficulty", async () => {
  const t = await setup({ v2: true, decisions: true });
  try {
    t.mouth!.raw({ type: "request", text: "set a timer for 5 minutes", heard: "set a timer for 5 minutes", difficulty: 3.9 });
    assert.ok(await until(() => ended(t).length > 0, 8000));
    assert.equal(ended(t)[0].status, "done");
    assert.equal(t.ai.calls.length, 0, "no router, no executor, not the escalation model");
    assert.ok(t.ai.decisions.every((d) => d.purpose === "done"), "at most the shortcut's own done check; no grade");
    assert.equal(t.brain.stats.local, 1);
  } finally {
    await t.close();
  }
});

// ---------- read-only prefetch on partial transcripts ----------

test("a partial transcript prefetches (screen, socket) and never acts", async () => {
  const t = await setup({ v2: true, ws: true });
  try {
    const readsBefore = t.hub.phone.reads.full + t.hub.phone.reads.same;
    t.mouth!.raw({ type: "heard", text: "set a timer for", partial: true });
    t.mouth!.raw({ type: "heard", text: "set a timer for 5 minutes", partial: true });
    await sleep(300);
    assert.equal(t.acts().length, 0, "nothing done on the phone");
    assert.equal(t.tasks().length, 0, "no task started");
    assert.equal(t.ai.calls.length, 0, "no model call answered");
    assert.ok(t.hub.phone.reads.full + t.hub.phone.reads.same > readsBefore, "the screen was read");
    assert.ok(t.ai.ws.opened >= 1, "the fast connection is open");
    assert.ok(t.ai.ws.sent.every((s) => s.body.generate === false), "only warm-ups went out");
    // The final words are matched afresh (microseconds) and run as usual.
    t.mouth!.request("set a timer for 5 minutes");
    assert.ok(await until(() => ended(t).length > 0, 8000));
    assert.equal(ended(t)[0].status, "done");
  } finally {
    await t.close();
  }
});

test("the final words are what run, not the partial ones", async () => {
  const t = await setup({ v2: true });
  try {
    t.mouth!.raw({ type: "heard", text: "text Alex are you coming", partial: true });
    await sleep(100);
    t.mouth!.request("text Alex are you coming?");
    assert.ok(await until(() => ended(t).length > 0, 8000));
    assert.ok(t.acts().some((a) => /are%20you%20coming%3F|are you coming\?/.test(String(a.uri ?? "")) || a.extras?.sms_body === "are you coming?"), "the question mark survives");
  } finally {
    await t.close();
  }
});

test("a partial transcript to a v1 Mouth is never taken as a command", async () => {
  const t = await setup({});
  try {
    t.mouth!.hear("open spotify");
    await sleep(50);
    t.mouth!.raw({ type: "heard", text: "and then call mom", partial: true });
    assert.ok(await until(() => ended(t).length > 0 || t.tasks().some((m) => m.status === "done"), 8000));
    await sleep(200);
    assert.ok(!t.lines.some((l) => /command: .*call mom/.test(l)), "the partial wasn't added to the command");
    assert.ok(!t.acts().some((a) => /tel:|call/.test(String(a.uri ?? ""))));
  } finally {
    await t.close();
  }
});
