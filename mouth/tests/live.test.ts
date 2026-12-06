// The GPT Live Mouth (src/live.ts) against a scripted fake Live event stream shaped like the real
// one (mouth/tools/live-probe.mjs, 2026-12-05): input/output transcript deltas with start_ms/end_ms,
// session.delegation.created with offset_ms, decision.event for delegations and triggers.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import type { Frame } from "../src/hub";
import {
  LiveMouth,
  cancelScope,
  confirmLine,
  createLiveSession,
  joinDeltas,
  lineEvent,
  liveCreateBody,
  liveSession,
  readAnswers,
  routeFrame,
  type LiveCallbacks,
  type LiveMouthDeps,
  type Route,
} from "../src/live";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A fake Live session: what the Mouth sent, and helpers that play server events. */
class FakeLive {
  cb!: LiveCallbacks;
  sent: any[] = [];
  mic: boolean[] = [];
  parks: boolean[] = [];
  closed = 0;
  private n = 0;
  private dgN = 0;
  /** Audio clock, in ms. */
  t = 1000;
  ev(e: object) {
    this.cb.onEvent({ event_id: `event_${++this.n}`, ...e });
    return `event_${this.n}`;
  }
  /** The user says `text`, one word per 200 ms delta. Returns the delta event ids. */
  user(text: string): string[] {
    return text.split(" ").map((w) => {
      const id = this.ev({ type: "session.input_transcript.delta", start_ms: this.t, end_ms: this.t + 200, delta: ` ${w}` });
      this.t += 200;
      return id;
    });
  }
  tibby(text: string): string[] {
    return text.split(" ").map((w) => {
      const id = this.ev({ type: "session.output_transcript.delta", start_ms: this.t, end_ms: this.t + 200, delta: ` ${w}` });
      this.t += 200;
      return id;
    });
  }
  /** session.delegation.created at the end of speech (audio offset `offset`, default now). */
  delegate(offset = this.t): string {
    const dg = `item_${++this.dgN}`;
    this.ev({ type: "session.delegation.created", delegation: { id: dg, type: "delegation", target: "decisions" }, offset_ms: offset });
    return dg;
  }
  decide(dg: string, route: Route, difficulty = 1.01) {
    this.ev({
      type: "decision.event",
      delegation_id: dg,
      event: { type: "decision.completed", decision: { model: "gpt-6-luna", answers: [{ type: "choice", name: "route", choice: route, confidence: 0.9 }, { type: "score", name: "difficulty", score: difficulty }] } },
    });
  }
  trigger(src: string, name: "stop_now", probability: number) {
    this.ev({
      type: "decision.event",
      delegation_id: null,
      source_event_id: src,
      source_event_type: "session.input_transcript.delta",
      trigger_id: `trg_${this.n}`,
      event: { type: "decision.completed", decision: { answers: [{ type: "predicate", name, probability }] } },
    });
  }
  /** A whole turn: words, delegation, decision. */
  turn(text: string, route: Route, difficulty?: number): string {
    this.user(text);
    const dg = this.delegate();
    this.decide(dg, route, difficulty);
    return dg;
  }
  of(type: string) {
    return this.sent.filter((e) => e.type === type);
  }
}

const made: LiveMouth[] = [];
afterEach(async () => {
  for (const m of made.splice(0)) await m.stop();
});

async function live(opts: Partial<LiveMouthDeps> = {}) {
  const sent: Frame[] = [];
  const logs: string[] = [];
  const v = new FakeLive();
  const m = new LiveMouth({
    send: (f) => sent.push(f),
    connect: Object.assign(async (cb: LiveCallbacks) => {
      v.cb = cb;
      return { send: (e: object) => void v.sent.push(e), setMic: (o: boolean) => void v.mic.push(o), park: (p: boolean) => void v.parks.push(p), close: async () => void v.closed++ };
    }),
    log: (l) => logs.push(l),
    partialMs: 5,
    holdMs: 40,
    outFlushMs: 20,
    ackDelayMs: 0,
    ...opts,
  });
  made.push(m);
  await m.wake();
  const of = (t: string) => sent.filter((f) => f.type === t);
  const frames = () => sent.filter((f) => !["heard", "spoke", "voice_caps", "wake"].includes(f.type));
  return { m, v, sent, logs, of, frames };
}

// ---------- the session ----------

test("session body: Decisions delegation (route + difficulty), the stop trigger, ack delay, no standby", () => {
  assert.equal("wake_policy" in liveSession(), false);
  assert.equal("idle_timeout_s" in liveSession(), false);
  const s: any = liveSession({ ackDelayMs: 450 });
  assert.equal(s.model, "gpt-live-1.1");
  assert.equal(s.audio.format, undefined); // WebRTC carries audio as media
  assert.equal(s.delegation.type, "decisions");
  assert.equal(s.delegation.acknowledgement_delay_ms, 450);
  assert.equal(s.delegation.decisions.model, "gpt-6-luna");
  assert.deepEqual(s.delegation.decisions.questions.map((q: any) => q.name), ["route", "difficulty"]);
  assert.deepEqual(s.delegation.decisions.questions[0].choices.map((c: any) => c.value), ["new_task", "amend", "cancel", "confirm_yes", "confirm_edit", "confirm_no", "status", "chat"]);
  // stop_now on the user's words only; claims_done was too noisy on Tibby's (see live.ts).
  assert.deepEqual(s.triggers.map((t: any) => [t.event_type, t.decisions.questions[0].name]), [["session.input_transcript.delta", "stop_now"]]);
  assert.equal((liveSession({ ackDelayMs: 5000 }) as any).delegation.acknowledgement_delay_ms, 800);
  assert.equal(s.service_tier, undefined); // normal tier only
});

test("create: the offer goes straight to /v1/live/sessions with the pre-negotiated dcid; the answer SDP comes back", async () => {
  const calls: any[] = [];
  const f = async (url: string, init: any) => {
    calls.push({ url, init });
    return { ok: true, status: 201, text: async () => JSON.stringify({ session: { id: "live_1" }, transport: { type: "webrtc", sdp: "v=0 answer" } }) };
  };
  const body = liveCreateBody(liveSession(), "v=0 offer");
  assert.deepEqual(body.transport, { type: "webrtc", sdp: "v=0 offer", dcid: 4 });
  assert.deepEqual(await createLiveSession("sk-test", body, f), { id: "live_1", sdp: "v=0 answer" });
  assert.equal(calls[0].url, "https://api.openai.com/v1/live/sessions");
  assert.equal(calls[0].init.headers.Authorization, "Bearer sk-test");
  assert.equal(calls[0].init.headers["Content-Type"], "application/json");
  assert.equal(JSON.parse(calls[0].init.body).session.delegation.type, "decisions");
  const bad = async () => ({ ok: false, status: 401, text: async () => '{"error":{"message":"bad key"}}' });
  await assert.rejects(createLiveSession("k", body, bad), /live\/sessions 401/);
});

test("readAnswers and joinDeltas", () => {
  assert.deepEqual(readAnswers([{ name: "route", choice: "confirm_edit" }, { name: "difficulty", score: 1.456 }]), { route: "confirm_edit", difficulty: 1.46 });
  assert.deepEqual(readAnswers([{ name: "route", choice: "nonsense" }]), {});
  assert.deepEqual(readAnswers([{ name: "stop_now", probability: 0.93 }]), { stop: 0.93 });
  assert.equal(joinDeltas([{ text: " Text" }, { text: " Hamza" }, { text: "?" }]), "Text Hamza?");
});

// ---------- route -> frame ----------

test("each route -> its frame for the Mind", () => {
  const c = { text: "send it", dg: "d1", difficulty: 1.2, statusId: "st9" };
  assert.deepEqual(routeFrame("new_task", c), { type: "request", text: "send it", heard: "send it", difficulty: 1.2, dg: "d1" });
  assert.deepEqual(routeFrame("amend", c), { type: "amend", text: "send it", heard: "send it", dg: "d1" });
  assert.deepEqual(routeFrame("cancel", c), { type: "cancel", scope: "current", dg: "d1" });
  // A bare stop also drops the queued rest of a chained request.
  assert.deepEqual(routeFrame("cancel", { ...c, text: "Stop." }), { type: "cancel", scope: "all", dg: "d1" });
  for (const t of ["stop", "Cancel that", "never mind", "okay stop everything", "forget it"]) assert.equal(cancelScope(t), "all", t);
  for (const t of ["stop the alarm one", "cancel the text to Sarah", "stop playing music"]) assert.equal(cancelScope(t), "current", t);
  assert.deepEqual(routeFrame("status", c), { type: "status", id: "st9", dg: "d1" });
  assert.equal(routeFrame("chat", c), null);
  // Confirmation answers need a confirmation out.
  assert.equal(routeFrame("confirm_yes", c), null);
  assert.equal(routeFrame("confirm_no", c), null);
  const k = { ...c, confirmId: "m7" };
  assert.deepEqual(routeFrame("confirm_yes", k), { type: "confirm_reply", re: "m7", ok: true, heard: "send it", dg: "d1" });
  assert.deepEqual(routeFrame("confirm_no", k), { type: "confirm_reply", re: "m7", ok: false, heard: "send it", dg: "d1" });
  assert.deepEqual(routeFrame("confirm_edit", k), { type: "confirm_reply", re: "m7", ok: false, edit: true, text: "send it", heard: "send it", dg: "d1" });
  // "Change it to 5" while a confirmation is out is an edit of that draft.
  assert.deepEqual(routeFrame("amend", k), routeFrame("confirm_edit", k));
  // With no confirmation out, "yeah but add X" changes the running task.
  assert.deepEqual(routeFrame("confirm_edit", c), { type: "amend", text: "send it", heard: "send it", dg: "d1" });
  // An open question takes the next turn as its answer; cancel still cancels.
  assert.deepEqual(routeFrame("new_task", { ...c, askId: "m8" }), { type: "ask_reply", re: "m8", option: 0, text: "send it", heard: "send it", dg: "d1" });
  assert.equal(routeFrame("cancel", { ...c, askId: "m8" })!.type, "cancel");
});

test("each route arrives at the Mind as its frame, after a final heard, with the delegation id", async () => {
  const s = await live();
  s.m.onHub({ type: "task_update", task: "t1", status: "running" });
  const cases: [Route, string][] = [
    ["new_task", "request"],
    ["amend", "amend"],
    ["status", "status"],
    ["cancel", "cancel"],
  ];
  for (const [route, type] of cases) {
    const dg = s.v.turn(`words for ${route}`, route, 2.5);
    const f = s.frames().pop()!;
    assert.equal(f.type, type, route);
    assert.equal(f.dg, dg);
    assert.deepEqual(s.of("heard").filter((h) => !h.partial).pop(), { type: "heard", text: `words for ${route}` });
  }
  assert.equal(s.of("request")[0].difficulty, 2.5);
  // Chat: nothing for the Mind; Live is told to answer itself (no "on it").
  const before = s.frames().length;
  const dg = s.v.turn("how's your day", "chat");
  assert.equal(s.frames().length, before);
  assert.ok(s.v.of("session.thinking.append").some((e) => e.delegation_id === dg && /answer the user yourself/i.test(e.content)));
});

test("a chat turn Live answers without delegating goes to the Mind as heard only, once the transcript settles", async () => {
  const s = await live({ chatSettleMs: 30 });
  s.v.user("How's your day");
  s.v.tibby("Pretty steady,"); // Live may start answering before the user's last delta
  s.v.user("going?");
  await sleep(15);
  assert.equal(s.of("heard").filter((h) => h.partial).length > 0, true);
  assert.equal(s.of("heard").filter((h) => !h.partial).length, 0);
  s.v.tibby("helping out where I can.");
  await sleep(50);
  assert.deepEqual(s.of("heard").filter((h) => !h.partial), [{ type: "heard", text: "How's your day going?" }]);
  assert.deepEqual(s.of("spoke").map((f) => f.text), ["Pretty steady,", "helping out where I can."]);
  assert.equal(s.frames().length, 0);
});

test("a yes said over the tail of Tibby's question is still routed as the answer", async () => {
  const s = await live();
  s.m.onHub({ type: "confirm_request", id: "m7", task: "t1", summary: "Here's the text to Sarah. Am I good to send?" });
  s.v.tibby("Here's the text to Sarah. Am I");
  s.v.user("yes");
  const end = s.v.t;
  s.v.tibby("good to send?");
  const dg = s.v.delegate(end);
  s.v.decide(dg, "confirm_yes");
  assert.deepEqual(s.of("confirm_reply")[0], { type: "confirm_reply", re: "m7", ok: true, heard: "yes", dg });
});

test("voice_caps says decisions, then wake; the mic opens", async () => {
  const s = await live();
  assert.deepEqual(s.sent.slice(0, 2), [{ type: "voice_caps", v: 2, tools: ["request", "amend", "cancel", "confirm", "status", "answer"], decisions: true }, { type: "wake" }]);
  assert.deepEqual(s.v.mic, [true]);
});

// ---------- transcript assembly ----------

test("a delegation before the last transcript delta waits for the turn's last words", async () => {
  const s = await live();
  s.v.user("Text Hamza that I'm");
  const end = s.v.t + 400; // two words still to come
  const dg = s.v.delegate(end);
  s.v.decide(dg, "new_task");
  assert.equal(s.of("request").length, 0, "holds for the rest of the transcript");
  s.v.user("running late");
  assert.deepEqual(s.of("request")[0], { type: "request", text: "Text Hamza that I'm running late", heard: "Text Hamza that I'm running late", difficulty: 1.01, dg });
  // The next turn's words are not this turn's.
  s.v.user("also");
  assert.equal(s.of("request").length, 1);
});

test("a decision whose late words never come goes out with what was heard once the transcript settles", async () => {
  const s = await live({ settledMs: 20 });
  s.v.user("Text Hamza");
  const dg = s.v.delegate(s.v.t + 2000);
  s.v.decide(dg, "new_task");
  assert.equal(s.of("request").length, 0);
  await sleep(80);
  assert.equal(s.of("request")[0].text, "Text Hamza");
});

test("a turn whose words are still coming after holdMs is incomplete: a stop stops only the current task, anything else is asked again", async () => {
  const s = await live({ settledMs: 10_000 });
  s.m.onHub({ type: "task_update", task: "t1", status: "running" });
  s.v.user("stop");
  const d1 = s.v.delegate(s.v.t + 1000); // "the alarm one" not transcribed yet
  s.v.decide(d1, "cancel");
  await sleep(80);
  assert.deepEqual(s.of("cancel"), [{ type: "cancel", scope: "current", dg: d1 }]);
  s.v.user("the alarm one"); // late: part of the turn already handled
  assert.equal(s.of("cancel").length, 1);
  s.v.t += 1000;
  s.v.user("Text");
  const d2 = s.v.delegate(s.v.t + 1000);
  s.v.decide(d2, "new_task");
  await sleep(80);
  assert.equal(s.of("request").length, 0);
  assert.match(s.v.of("session.thinking.append").pop().content, /say it again/);
});

test("a short answer that ends well before the delegation offset (\"Nah\") routes at once when the transcript is settled", async () => {
  const s = await live({ settledMs: 20 });
  s.m.onHub({ type: "confirm_request", id: "m7", task: "t1", summary: "Here's the text to Sarah. Am I good to send?" });
  s.v.tibby("Am I good to send?");
  s.v.user("Nah");
  await sleep(30); // the real gap: last delta ~0.9 s before the decision
  const dg = s.v.delegate(s.v.t + 600);
  s.v.decide(dg, "confirm_no");
  assert.deepEqual(s.of("confirm_reply")[0], { type: "confirm_reply", re: "m7", ok: false, heard: "Nah", dg });
});

test("two delegations: each takes only its own words, even when the second decides first", async () => {
  const s = await live();
  s.v.user("Open Spotify");
  const d1 = s.v.delegate();
  s.v.user("and set a timer");
  const d2 = s.v.delegate();
  s.v.decide(d2, "new_task");
  assert.equal(s.of("request").length, 0, "the later turn waits for the earlier one");
  s.v.decide(d1, "new_task");
  const r = s.of("request");
  assert.deepEqual(r.map((f) => [f.dg, f.text]), [
    [d1, "Open Spotify"],
    [d2, "and set a timer"],
  ]);
});

test("turns go to the Mind in speech order: \"Open Spotify. Stop.\" never cancels first and launches after", async () => {
  const s = await live();
  s.m.onHub({ type: "task_update", task: "t0", status: "running" });
  s.v.user("Open Spotify");
  const d1 = s.v.delegate();
  s.v.user("Stop");
  const d2 = s.v.delegate();
  s.v.decide(d2, "cancel");
  s.v.decide(d1, "new_task");
  assert.deepEqual(s.frames().filter((f) => f.type !== "barge_in").map((f) => f.type), ["request", "cancel"]);
});

test("a later turn doesn't wait forever for an earlier one that's never decided", async () => {
  const s = await live({ orderMs: 30 });
  s.v.user("Open Spotify");
  s.v.delegate();
  s.v.user("set a timer");
  const d2 = s.v.delegate();
  s.v.decide(d2, "new_task");
  await sleep(100);
  assert.deepEqual(s.of("request").map((f) => [f.dg, f.text]), [[d2, "set a timer"]]);
});

test("an earlier turn dropped for never deciding stays dropped when its decision comes late", async () => {
  const s = await live({ orderMs: 30 });
  s.m.onHub({ type: "task_update", task: "t0", status: "running" });
  s.v.user("Open Spotify");
  const d1 = s.v.delegate();
  s.v.user("Stop");
  const d2 = s.v.delegate();
  s.v.decide(d2, "cancel");
  await sleep(100);
  s.v.decide(d1, "new_task");
  await sleep(60);
  assert.equal(s.of("request").length, 0);
  assert.deepEqual(s.of("cancel").map((f) => f.dg), [d2]);
});

test("\"Open Spotify. Stop the Spotify one.\": no early cancel while the earlier turn hasn't gone out", async () => {
  const s = await live();
  s.m.onHub({ type: "task_update", task: "t0", status: "running" });
  s.v.user("Open Spotify");
  const d1 = s.v.delegate();
  const [stop] = s.v.user("Stop the Spotify one");
  s.v.trigger(stop, "stop_now", 0.95);
  assert.equal(s.of("cancel").length, 0);
  const d2 = s.v.delegate();
  s.v.decide(d1, "new_task");
  s.v.decide(d2, "cancel");
  assert.deepEqual(s.frames().filter((f) => f.type !== "barge_in").map((f) => [f.type, f.dg]), [["request", d1], ["cancel", d2]]);
});

test("partial transcripts go to the Mind debounced, marked partial", async () => {
  const s = await live({ partialMs: 30 });
  s.v.user("Text");
  await sleep(5);
  s.v.user("Hamza");
  await sleep(50);
  assert.deepEqual(s.of("heard"), [{ type: "heard", text: "Text Hamza", partial: true }]);
});

// ---------- triggers ----------

test("stop trigger mid-task: the current task is cancelled at once; a bare \"Stop\" then clears the queue too", async () => {
  const s = await live();
  s.m.onHub({ type: "task_update", task: "t1", status: "running" });
  const [id] = s.v.user("Stop");
  assert.deepEqual(s.of("barge_in"), [{ type: "barge_in" }]);
  s.v.trigger(id, "stop_now", 0.93);
  assert.deepEqual(s.of("cancel"), [{ type: "cancel", scope: "current" }]);
  const dg = s.v.delegate();
  s.v.decide(dg, "cancel");
  assert.deepEqual(s.of("cancel")[1], { type: "cancel", scope: "all", dg });
  // The next stop is a new turn.
  s.m.onHub({ type: "task_update", task: "t2", status: "running" });
  const [id2] = s.v.user("Stop");
  s.v.trigger(id2, "stop_now", 0.95);
  assert.equal(s.of("cancel").length, 3);
});

test("a stop trigger on \"Stop\" doesn't clear the queue before \"the alarm one\" arrives", async () => {
  const s = await live();
  s.m.onHub({ type: "task_update", task: "t1", status: "running" });
  const [id] = s.v.user("Stop");
  s.v.trigger(id, "stop_now", 0.92);
  s.v.user("the alarm one");
  const dg = s.v.delegate();
  s.v.decide(dg, "cancel");
  // The early cancel is "current"; the routed one is also "current" (not a bare stop), and isn't sent twice.
  assert.deepEqual(s.of("cancel"), [{ type: "cancel", scope: "current" }]);
});

test("with tasks queued, a stop score waits for the routed turn (cancelling the current one would start the next)", async () => {
  const s = await live();
  s.m.onHub({ type: "task_update", task: "t1", status: "running" });
  s.m.onHub({ type: "task_update", task: "t2", status: "queued" });
  const [id] = s.v.user("Stop");
  s.v.trigger(id, "stop_now", 0.95);
  assert.equal(s.of("cancel").length, 0);
  assert.deepEqual(s.of("barge_in"), [{ type: "barge_in" }]); // the Mind pauses t1 meanwhile
  const dg = s.v.delegate();
  s.v.decide(dg, "cancel");
  assert.deepEqual(s.of("cancel"), [{ type: "cancel", scope: "all", dg }]);
});

test("a stop score doesn't cancel a task that started after the user began talking", async () => {
  const s = await live();
  s.m.onHub({ type: "task_update", task: "t1", status: "running" });
  const [id] = s.v.user("Stop");
  s.m.onHub({ type: "task_update", task: "t1", status: "done" });
  s.m.onHub({ type: "task_update", task: "t2", status: "running" });
  s.v.trigger(id, "stop_now", 0.97);
  assert.equal(s.of("cancel").length, 0);
});

test("out-of-order trigger results: low and stale scores do nothing; a late score for a routed turn is ignored", async () => {
  const s = await live();
  s.m.onHub({ type: "task_update", task: "t1", status: "running" });
  const ids = s.v.user("stop the music please");
  s.v.trigger(ids[2], "stop_now", 0.2); // later delta's score first
  s.v.trigger(ids[0], "stop_now", 0.5);
  assert.equal(s.of("cancel").length, 0);
  const dg = s.v.delegate();
  s.v.decide(dg, "new_task");
  s.v.trigger(ids[1], "stop_now", 0.97); // arrives after the turn was routed
  assert.equal(s.of("cancel").length, 0);
  assert.equal(s.of("request")[0].text, "stop the music please");
  // Nothing running: a stop score has nothing to cancel.
  s.m.onHub({ type: "task_update", task: "t1", status: "done" });
  const [x] = s.v.user("Stop");
  s.v.trigger(x, "stop_now", 0.99);
  assert.equal(s.of("cancel").length, 0);
});

test("a yes said to one confirmation never approves the next one", async () => {
  const s = await live();
  s.m.onHub({ type: "task_update", task: "t1", status: "running" });
  s.m.onHub({ type: "confirm_request", id: "m7", task: "t1", summary: "Here's the text to Sarah. Am I good to send?" });
  s.v.user("yes");
  const dg = s.v.delegate(s.v.t + 400); // decided before its words caught up
  // Meanwhile m7 is answered elsewhere and a different confirmation opens.
  s.m.onHub({ type: "task_update", task: "t1", status: "done" });
  s.m.onHub({ type: "task_update", task: "t2", status: "running" });
  s.m.onHub({ type: "confirm_request", id: "m9", task: "t2", summary: "Here's the email to Hamza. Am I good to send?" });
  s.v.decide(dg, "confirm_yes");
  await sleep(60);
  assert.equal(s.of("confirm_reply").length, 0);
});

test("a yes begun before a newer confirmation isn't sent even as a request (the Mind would take it as the answer)", async () => {
  const s = await live();
  s.m.onHub({ type: "task_update", task: "t1", status: "running" });
  s.m.onHub({ type: "confirm_request", id: "m7", task: "t1", summary: "Here's the text to Sarah. Am I good to send?" });
  s.v.user("yes");
  const dg = s.v.delegate(s.v.t + 400);
  s.m.onHub({ type: "task_update", task: "t1", status: "done" });
  s.m.onHub({ type: "task_update", task: "t2", status: "running" });
  s.m.onHub({ type: "confirm_request", id: "m9", task: "t2", summary: "Here's the email to Hamza. Am I good to send?" });
  s.v.decide(dg, "new_task");
  await sleep(60);
  assert.deepEqual(s.frames().filter((f) => f.type !== "barge_in"), []);
  assert.match(s.v.of("session.thinking.append").pop().content, /ask the user that question again/);
});

test("an old yes whose words arrive after a newer confirmation opened isn't bound to it", async () => {
  const s = await live();
  s.m.onHub({ type: "task_update", task: "t1", status: "running" });
  s.m.onHub({ type: "confirm_request", id: "m7", task: "t1", summary: "Here's the text to Sarah. Am I good to send?" });
  const dg = s.v.delegate(s.v.t + 200); // Live delegated on m7's answer; its words are late
  s.m.onHub({ type: "task_update", task: "t1", status: "done" });
  s.m.onHub({ type: "task_update", task: "t2", status: "running" });
  s.m.onHub({ type: "confirm_request", id: "m9", task: "t2", summary: "Here's the email to Hamza. Am I good to send?" });
  s.v.user("yes");
  s.v.decide(dg, "confirm_yes");
  assert.equal(s.of("confirm_reply").length, 0);
  assert.equal(s.of("request").length, 0);
});

test("an old yes whose audio comes before Tibby asked the newer confirmation isn't bound to it, however late it arrives", async () => {
  const s = await live();
  s.m.onHub({ type: "task_update", task: "t1", status: "running" });
  s.m.onHub({ type: "confirm_request", id: "m7", task: "t1", summary: "Here's the text to Sarah. Am I good to send?" });
  s.v.tibby("Am I good to send?");
  const yesAt = s.v.t; // the user says yes to m7 here; its events are late
  s.v.t += 400;
  s.m.onHub({ type: "task_update", task: "t1", status: "done" });
  s.m.onHub({ type: "task_update", task: "t2", status: "running" });
  s.m.onHub({ type: "confirm_request", id: "m9", task: "t2", summary: "Here's the email to Hamza. Am I good to send?" });
  s.v.tibby("Here's the email to Hamza");
  const end = s.v.t;
  s.v.t = yesAt;
  s.v.user("yes");
  const dg = s.v.delegate(yesAt + 200);
  s.v.t = end;
  s.v.decide(dg, "confirm_yes");
  await sleep(60);
  assert.equal(s.of("confirm_reply").length, 0);
});

test("a new request said while a confirmation is out still goes ahead; a stale short yes doesn't", async () => {
  const s = await live();
  s.m.onHub({ type: "task_update", task: "t1", status: "running" });
  s.m.onHub({ type: "confirm_request", id: "m7", task: "t1", summary: "Here's the text to Sarah. Am I good to send?" });
  const d1 = s.v.turn("Also set a timer for five minutes", "new_task"); // before Tibby asked
  assert.equal(s.of("request")[0].dg, d1);
  s.v.turn("yes", "new_task");
  assert.equal(s.of("request").length, 1);
});

test("a yes whose words arrive before Tibby's transcript of the question still answers it (audio time decides)", async () => {
  const s = await live();
  s.m.onHub({ type: "task_update", task: "t1", status: "running" });
  s.m.onHub({ type: "confirm_request", id: "m7", task: "t1", summary: "Am I good to send?" });
  const askAt = s.v.t;
  s.v.t += 1000;
  s.v.user("yes"); // said after the question, but its event comes first
  const dg = s.v.delegate();
  const end = s.v.t;
  s.v.t = askAt;
  s.v.tibby("Am I good to send?");
  s.v.t = end;
  s.v.decide(dg, "confirm_yes");
  assert.deepEqual(s.of("confirm_reply")[0], { type: "confirm_reply", re: "m7", ok: true, heard: "yes", dg });
});

test("an explicit cancel goes through even while an unasked confirmation is out", async () => {
  const s = await live();
  s.m.onHub({ type: "task_update", task: "t1", status: "running" });
  s.m.onHub({ type: "confirm_request", id: "m7", task: "t1", summary: "Am I good to send?" });
  const dg = s.v.turn("No stop everything", "cancel");
  assert.deepEqual(s.of("cancel"), [{ type: "cancel", scope: "all", dg }]);
});

test("an incomplete turn's words don't reach the Mind as final heard", async () => {
  const s = await live({ settledMs: 10_000 });
  s.v.user("Set a timer for five");
  const dg = s.v.delegate(s.v.t + 1000);
  s.v.decide(dg, "new_task");
  await sleep(80);
  assert.equal(s.of("request").length, 0);
  assert.equal(s.of("heard").filter((f) => !f.partial).length, 0);
});

test("a delegation arriving while the session is parked is ignored", async () => {
  const s = await live({ chatSettleMs: 20 });
  s.m.onHub({ type: "sleep" });
  const dg = s.v.delegate();
  s.v.decide(dg, "new_task");
  await s.m.wake();
  s.v.user("hello there");
  await sleep(40);
  assert.deepEqual(s.of("heard").filter((f) => !f.partial).map((f) => f.text), ["hello there"]);
});

test("a later delegation doesn't take late words from a turn already routed", async () => {
  const s = await live({ settledMs: 20 });
  s.v.user("Open");
  const d1 = s.v.delegate(s.v.t + 400);
  s.v.decide(d1, "new_task");
  await sleep(80); // settled: routes with what was heard
  s.v.t += 400;
  s.v.user("set a timer");
  const d2 = s.v.delegate();
  s.v.t = 1000;
  s.v.user("Spotify"); // late, from the routed turn
  s.v.decide(d2, "new_task");
  assert.deepEqual(s.of("request").map((f) => f.text), ["Open", "set a timer"]);
});

test("late words for a turn already routed are dropped, not glued onto the next turn", async () => {
  const s = await live({ settledMs: 20 });
  s.v.user("Open");
  const dg = s.v.delegate(s.v.t + 400); // the delegation is ahead of the words that arrived
  s.v.decide(dg, "new_task");
  await sleep(80); // settled: routes with what was heard
  assert.equal(s.of("request")[0].text, "Open");
  s.v.t -= 200;
  s.v.user("Spotify"); // the late fragment of the routed turn
  s.v.t += 400;
  s.v.turn("set a timer", "new_task");
  assert.deepEqual(s.of("request").map((f) => f.text), ["Open", "set a timer"]);
});

// ---------- the confirm flow, with dg ----------

test("confirm flow: request -> confirm_request spoken on the task's delegation -> yes / edit / no carry the answering dg", async () => {
  const s = await live();
  const d1 = s.v.turn("Email Hamza that I'm late", "new_task", 1.64);
  assert.equal(s.of("request")[0].dg, d1);
  s.m.onHub({ type: "task_update", task: "t1", title: "Email Hamza", status: "running" });
  s.m.onHub({ type: "confirm_request", id: "m7", task: "t1", summary: "Here's the email to Hamza. Am I good to send?", risk: "irreversible" });
  const say = s.v.of("session.commentary.append").pop();
  assert.deepEqual([say.delegation_id, say.content], [d1, "Here's the email to Hamza. Am I good to send?"]);
  assert.deepEqual(s.v.mic.slice(-1), [true], "the mic opens for the answer");
  s.v.tibby("Am I good to send?"); // Live speaks it; answers come after

  // Edit: "Yeah, but add that I'll call her tomorrow" -> edit + ask again on the edit's delegation.
  const d2 = s.v.turn("Yeah but add that I'll call tomorrow", "confirm_edit");
  assert.deepEqual(s.of("confirm_reply")[0], { type: "confirm_reply", re: "m7", ok: false, edit: true, text: "Yeah but add that I'll call tomorrow", heard: "Yeah but add that I'll call tomorrow", dg: d2 });
  assert.equal(s.of("barge_in").length, 0, "answering a confirmation is not a barge-in");
  s.m.onHub({ type: "confirm_request", id: "m8", task: "t1", summary: "Here's the email to Hamza. Am I good to send?" });
  assert.equal(s.v.of("session.commentary.append").pop().delegation_id, d2);
  s.v.tibby("Am I good to send?");

  // Yes -> ok:true with the yes's delegation; the outcome line goes there too.
  const d3 = s.v.turn("Yes", "confirm_yes");
  assert.deepEqual(s.of("confirm_reply")[1], { type: "confirm_reply", re: "m8", ok: true, heard: "Yes", dg: d3 });
  s.m.onHub({ type: "progress", task: "t1", text: "Sent it to Hamza.", priority: "when_idle" });
  assert.deepEqual(s.v.of("session.commentary.append").pop(), { type: "session.commentary.append", event_id: s.v.of("session.commentary.append").pop().event_id, delegation_id: d3, content: "Sent it to Hamza." });
  s.m.onHub({ type: "task_update", task: "t1", status: "done", text: "Sent it to Hamza." });

  // A yes with nothing to confirm sends nothing and cancels Live's automatic "on it".
  const d4 = s.v.turn("Yes", "confirm_yes");
  assert.equal(s.of("confirm_reply").length, 2);
  assert.ok(s.v.of("session.thinking.append").some((e) => e.delegation_id === d4 && e.content === ""));
  // Live delegating with no words of the user's (it once answered its own question): nothing goes
  // to the Mind, and Live is told nothing happened.
  s.m.onHub({ type: "confirm_request", id: "m10", task: "t1", summary: "Am I good to send?" });
  const dw = s.v.delegate();
  s.v.decide(dw, "confirm_yes");
  await sleep(60);
  assert.equal(s.of("confirm_reply").length, 2);
  assert.ok(s.v.of("session.thinking.append").some((e) => e.delegation_id === dw && /hasn't said anything/.test(e.content)));
  s.m.onHub({ type: "task_update", task: "t1", status: "cancelled" });

  // No -> ok:false.
  s.v.turn("Text Sarah I'm late", "new_task");
  s.m.onHub({ type: "task_update", task: "t2", status: "running" });
  s.m.onHub({ type: "confirm_request", id: "m9", task: "t2", summary: "Here's the text to Sarah. Am I good to send?" });
  s.v.tibby("Am I good to send?");
  const d5 = s.v.turn("Nah", "confirm_no");
  assert.deepEqual(s.of("confirm_reply")[2], { type: "confirm_reply", re: "m9", ok: false, heard: "Nah", dg: d5 });
});

test("a Mind line carrying its own dg goes to that delegation; an id from an earlier session goes to none", async () => {
  const s = await live();
  const d1 = s.v.turn("Open Spotify", "new_task");
  s.v.turn("what's going on", "status");
  s.m.onHub({ type: "progress", task: "t1", text: "Opening Spotify.", priority: "when_idle", dg: d1 });
  assert.equal(s.v.of("session.commentary.append").pop().delegation_id, d1);
  s.m.onHub({ type: "progress", task: "t1", text: "Done.", priority: "when_idle" });
  assert.equal(s.v.of("session.commentary.append").pop().delegation_id, d1);
  s.m.onHub({ type: "progress", task: "t2", text: "Timer set.", priority: "when_idle", dg: "item_old" });
  assert.equal(s.v.of("session.commentary.append").pop().delegation_id, null);
});

test("a task line we can't place gets no delegation, not another turn's; a new session forgets the old ids", async () => {
  const s = await live();
  const d1 = s.v.turn("Open Spotify", "new_task");
  s.m.onHub({ type: "progress", task: "t1", text: "Opening Spotify.", priority: "when_idle" });
  assert.equal(s.v.of("session.commentary.append").pop().delegation_id, d1);
  s.v.turn("what's going on", "status");
  s.m.onHub({ type: "progress", task: "t2", text: "Timer set.", priority: "when_idle" });
  assert.equal(s.v.of("session.commentary.append").pop().delegation_id, null);
  // Live ends the session; the next one doesn't know the old delegation ids.
  s.v.ev({ type: "session.closed", reason: "expired" });
  await sleep(1);
  await s.m.wake();
  s.m.onHub({ type: "progress", task: "t1", text: "Still playing.", priority: "when_idle" });
  assert.equal(s.v.of("session.commentary.append").pop().delegation_id, null);
});

test("status: the Mind's answer is spoken on the status turn's delegation", async () => {
  const s = await live();
  const dg = s.v.turn("how's it going", "status");
  const st = s.of("status")[0];
  s.m.onHub({ type: "status_result", re: st.id, text: "Email Hamza: waiting for your OK." });
  const c = s.v.of("session.commentary.append").pop();
  assert.deepEqual([c.delegation_id, c.content], [dg, "Email Hamza: waiting for your OK."]);
});

test("a question from the Mind: spoken, and the next turn is its answer", async () => {
  const s = await live();
  s.m.onHub({ type: "ask_request", id: "q1", task: "", question: "Which Sam?", options: ["Sam Lee", "Sam Park"], say: "Which Sam? Option one: Sam Lee. Option two: Sam Park." });
  assert.equal(s.v.of("session.commentary.append").pop().content, "Which Sam? Option one: Sam Lee. Option two: Sam Park.");
  const dg = s.v.turn("the second one", "new_task");
  assert.deepEqual(s.of("ask_reply")[0], { type: "ask_reply", re: "q1", option: 0, text: "the second one", heard: "the second one", dg });
  assert.equal(s.of("request").length, 0);
});

// ---------- Mind lines -> Live ----------

test("Mind line -> Live event mapping", () => {
  assert.deepEqual(pick(lineEvent({ type: "progress", text: "noted", priority: "silent" }, "d1")), ["session.thinking.append", "d1", "noted"]);
  assert.deepEqual(pick(lineEvent({ type: "progress", text: "Writing to Hamza.", priority: "when_idle" }, "d1")), ["session.commentary.append", "d1", "Writing to Hamza."]);
  const i: any = lineEvent({ type: "progress", text: "Your phone is locked.", priority: "interrupt" }, "d1");
  assert.deepEqual([i.type, i.delegation_id], ["session.instructions.append", null]);
  assert.match(i.content, /Your phone is locked\./);
  assert.deepEqual(pick(lineEvent({ type: "confirm_request", id: "m7", summary: "Am I good to call Mom?" }, "d2")), ["session.commentary.append", "d2", "Am I good to call Mom?"]);
  const t: any = lineEvent({ type: "task_update", task: "t1", title: "Email Hamza", status: "done", text: "Sent." }, "d2");
  assert.deepEqual([t.type, t.delegation_id, t.content], ["session.thinking.append", "d2", 'Task "Email Hamza" is done: Sent..']);
  assert.equal(lineEvent({ type: "progress", text: "" }, "d1"), null);
  assert.equal(lineEvent({ type: "wire" }, "d1"), null);
  // An older Mind's bare summary gets a short question; the template sentence is kept as is.
  assert.equal(confirmLine("Email to Hamza: \"I'm late\""), "Email to Hamza: \"I'm late\". Am I good to go ahead?");
  assert.equal(confirmLine("Am I good to delete it?"), "Am I good to delete it?");
});

function pick(e: any) {
  return [e.type, e.delegation_id, e.content];
}

test("quiet lines wait for Live's automatic acknowledgement; a spoken line releases them", async () => {
  const s = await live({ ackDelayMs: 0 });
  s.v.turn("Find an Italian place and book a table", "new_task", 3.46);
  s.m.onHub({ type: "task_update", task: "t1", title: "Book a table", status: "running" });
  assert.equal(s.v.of("session.thinking.append").length, 0, "held: it would cancel Live's own 'on it'");
  await sleep(340);
  assert.equal(s.v.of("session.thinking.append").length, 1);
  s.v.turn("Text Hamza", "new_task");
  s.m.onHub({ type: "task_update", task: "t2", status: "running" });
  assert.equal(s.v.of("session.thinking.append").length, 1);
  s.m.onHub({ type: "progress", task: "t2", text: "Writing to Hamza.", priority: "when_idle" });
  assert.equal(s.v.of("session.thinking.append").length, 2);
});

// ---------- typed turns (test bridge) ----------

test("test_user_turn: typed text becomes the turn, routed by standalone Decisions; Live speaks Tibby's lines", async () => {
  const asked: { text: string; context: string[] }[] = [];
  const s = await live({
    decide: async (text, context) => {
      asked.push({ text, context });
      return [{ name: "route", choice: /yes/i.test(text) ? "confirm_yes" : "new_task" }, { name: "difficulty", score: 1.1 }];
    },
  });
  s.m.onHub({ type: "test_user_turn", text: "Text Hamza I'm late" });
  await sleep(5);
  assert.deepEqual(s.of("request")[0], { type: "request", text: "Text Hamza I'm late", heard: "Text Hamza I'm late", difficulty: 1.1, dg: "typed_1" });
  assert.ok(s.v.of("session.thinking.append").some((e) => /don't delegate it: Text Hamza/.test(e.content)));
  // Live delegating on that note by itself: a delegation with no words is never a command.
  const dg = s.v.delegate();
  s.v.decide(dg, "new_task");
  await sleep(60);
  assert.equal(s.of("request").length, 1);
  s.m.onHub({ type: "task_update", task: "t1", status: "running" });
  s.m.onHub({ type: "confirm_request", id: "m7", task: "t1", summary: "Here's the text to Hamza. Am I good to send?" });
  // No Live delegation for a typed turn: its lines go with a null delegation id.
  assert.equal(s.v.of("session.commentary.append").pop().delegation_id, null);
  s.m.onHub({ type: "test_user_turn", text: "yes" });
  await sleep(5);
  assert.deepEqual(s.of("confirm_reply")[0], { type: "confirm_reply", re: "m7", ok: true, heard: "yes", dg: "typed_2" });
  assert.deepEqual(asked[1].context, ["User: Text Hamza I'm late"]);
});

test("test_user_turn without standalone Decisions falls back to simple rules", async () => {
  const s = await live({ decide: async () => null });
  s.m.onHub({ type: "task_update", task: "t1", status: "running" });
  s.m.onHub({ type: "confirm_request", id: "m7", task: "t1", summary: "Am I good to send?" });
  s.m.onHub({ type: "test_user_turn", text: "no, change it to 5pm" });
  await sleep(5);
  assert.equal(s.of("confirm_reply")[0].edit, true);
  s.m.onHub({ type: "test_user_turn", text: "stop" });
  await sleep(5);
  assert.equal(s.of("cancel").length, 1);
});

// ---------- warm session, sleeping ----------

test("sleep parks the warm session; the next wake reuses it; it closes after parkMs", async () => {
  let connects = 0;
  const s = await live({ parkMs: 40 });
  const connect = (s.m as any).d.connect;
  (s.m as any).d.connect = Object.assign(async (cb: LiveCallbacks) => (connects++, connect(cb)), { prepare: () => void (connects += 100) });
  s.m.onHub({ type: "sleep" });
  await sleep(1);
  assert.equal(s.m.status, "asleep");
  assert.deepEqual(s.of("asleep"), [{ type: "asleep" }]);
  assert.deepEqual(s.v.parks, [true]);
  assert.deepEqual(s.v.mic.slice(-1), [false]);
  // Asleep: a say gets say_done spoken:false; a question gets an empty answer at once.
  s.m.onHub({ type: "say", id: "m1", text: "hi" });
  s.m.onHub({ type: "ask_request", id: "q1", question: "Which?" });
  assert.deepEqual(s.of("say_done")[0], { type: "say_done", re: "m1", spoken: false });
  assert.deepEqual(s.of("ask_reply")[0], { type: "ask_reply", re: "q1", option: 0, text: "", heard: "" });
  await s.m.wake();
  assert.equal(connects, 0, "no reconnect");
  assert.deepEqual(s.v.parks, [true, false]);
  assert.equal(s.of("wake").length, 2);
  s.m.onHub({ type: "sleep" });
  await sleep(60);
  assert.equal(s.v.closed, 1);
  assert.equal(s.v.of("session.close").length, 1);
  assert.equal(connects, 100, "the next session's offer is pre-built");
  await s.m.wake();
  assert.equal(connects, 101, "a new session after the park ran out");
});

test("the session ending on Live's side puts Tibby to sleep", async () => {
  const s = await live();
  s.v.ev({ type: "session.closed", reason: "expired" });
  await sleep(1);
  assert.equal(s.m.status, "asleep");
  assert.deepEqual(s.of("asleep"), [{ type: "asleep" }]);
});

test("push-to-talk: the mic closes after the command; a confirmation reopens it", async () => {
  const s = await live({ micCloseMs: 10 });
  s.v.turn("Open Spotify", "new_task");
  await sleep(30);
  assert.deepEqual(s.v.mic, [true, false]);
  s.m.onHub({ type: "confirm_request", id: "m7", task: "t1", summary: "Am I good to post it?" });
  assert.deepEqual(s.v.mic, [true, false, true]);
});

test("an undelegated yes/no after Tibby asks still sends confirm_reply; words before asking or unrelated chat keep the mic open", async () => {
  const s = await live({ chatSettleMs: 20, micCloseMs: 15 });
  s.m.onHub({ type: "task_update", task: "t1", status: "running" });
  s.m.onHub({ type: "confirm_request", id: "m7", task: "t1", summary: "Here's the email to yourself. Am I good to send?" });
  // Spoken BEFORE Tibby started asking: must not approve and must not close the mic.
  s.v.user("Yeah");
  await sleep(50);
  assert.equal(s.of("confirm_reply").length, 0);
  assert.equal(s.v.mic.at(-1), true, "mic stays open while confirmation is still pending");

  // Tibby asks; unrelated chat does not answer or close the mic.
  s.v.tibby("All set — send it?");
  s.v.user("hmm wait a second");
  await sleep(50);
  assert.equal(s.of("confirm_reply").length, 0);
  assert.equal(s.v.mic.at(-1), true, "mic stays open after unrelated speech during confirmation");

  // Plain "Yeah" without a Decisions delegation settles into confirm_reply ok:true and then closes mic.
  s.v.user("Yeah");
  await sleep(50);
  assert.deepEqual(s.of("confirm_reply")[0], { type: "confirm_reply", re: "m7", ok: true, heard: "Yeah" });
  assert.equal(s.v.mic.at(-1), false, "mic closes once confirmation is answered");

  // Plain "No" without a Decisions delegation settles into confirm_reply ok:false.
  s.m.onHub({ type: "confirm_request", id: "m8", task: "t1", summary: "Am I good to send?" });
  assert.equal(s.v.mic.at(-1), true);
  s.v.tibby("Ready to send?");
  s.v.user("No");
  await sleep(50);
  assert.deepEqual(s.of("confirm_reply")[1], { type: "confirm_reply", re: "m8", ok: false, heard: "No" });
});
