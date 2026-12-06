// Protocol v2 in the Mouth (mind/PROTOCOL-V2.md): the voice model's tool calls become
// request/amend/cancel/confirm_reply/status; progress/confirm_request/task_update from the Mind;
// barge_in; and the OpenAI Realtime plain-TS half (session config, client secret, SDP, events).
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Mouth } from "../src/mouth";
import type { Frame } from "../src/hub";
import type { VoiceCallbacks, VoiceSession } from "../src/voice";
import { BOBBY_TOOLS, ev, exchangeSdp, mintClientSecret, sessionConfig, translator } from "../src/realtime";
import { voiceChoice } from "../src/vendors";

class ToolVoice implements VoiceSession {
  cb!: VoiceCallbacks;
  spoken: string[] = [];
  context: string[] = [];
  results: { callId: string; output: any; respond: boolean }[] = [];
  userMessages: string[] = [];
  interrupts = 0;
  mic: boolean[] = [];
  sendUserMessage(t: string) { this.userMessages.push(t); }
  sendContextualUpdate(t: string) { this.context.push(t); }
  speak(t: string) { this.spoken.push(t); }
  toolResult(callId: string, output: string, respond: boolean) { this.results.push({ callId, output: JSON.parse(output), respond }); }
  interrupt() { this.interrupts++; }
  setMicMuted(m: boolean) { this.mic.push(m); }
  async end() {}
}

const made: Mouth[] = [];
afterEach(async () => {
  for (const m of made.splice(0)) await m.sleep();
});

async function live() {
  const sent: Frame[] = [];
  const v = new ToolVoice();
  const m = new Mouth({ send: (f) => sent.push(f), voice: async (cb) => ((v.cb = cb), v), log: () => {}, listenSettleMs: 0 });
  made.push(m);
  await m.wake();
  return { m, v, sent, of: (t: string) => sent.filter((f) => f.type === t) };
}

test("wake announces voice_caps v2 (tools) before wake", async () => {
  const s = await live();
  assert.deepEqual(s.sent.slice(0, 2).map((f) => f.type), ["voice_caps", "wake"]);
  assert.equal(s.sent[0].v, 2);
  assert.deepEqual(s.sent[0].tools, ["request", "amend", "cancel", "confirm", "status", "teach", "answer"]);
});

test("teach tool -> `teach` start/done/cancel with the raw transcript; Bobby invites the demo", async () => {
  const s = await live();
  s.v.cb.onUserTranscript("hey tibby i'm going to show you how to add a new project i'll type test test");
  s.v.cb.onToolCall!("teach", { action: "start", text: "add a new project; they'll type test test" }, "t1");
  assert.deepEqual(s.of("teach")[0], { type: "teach", action: "start", text: "add a new project; they'll type test test", heard: "hey tibby i'm going to show you how to add a new project i'll type test test" });
  assert.equal(s.v.results[0].respond, true);
  assert.match(s.v.results[0].output.note, /show me/i);
  s.v.cb.onUserTranscript("okay done");
  s.v.cb.onToolCall!("teach", { action: "done", text: "" }, "t2");
  assert.deepEqual(s.of("teach")[1], { type: "teach", action: "done", heard: "okay done" });
  s.v.cb.onToolCall!("teach", { action: "cancel", text: "" }, "t3");
  assert.equal(s.of("teach")[2].action, "cancel");
  assert.equal(s.of("request").length, 0, "a lesson is not a request");
  assert.ok(BOBBY_TOOLS.some((t) => t.name === "teach"), "the voice model is offered the tool");
});

test("request tool -> `request` with the raw transcript; the model may acknowledge (respond:true)", async () => {
  const s = await live();
  s.v.cb.onUserTranscript("uh send an email to hamza saying i'm late");
  s.v.cb.onToolCall!("request", { text: "Send an email to Hamza saying I'm late" }, "c1");
  const r = s.of("request")[0];
  assert.equal(r.text, "Send an email to Hamza saying I'm late");
  assert.equal(r.heard, "uh send an email to hamza saying i'm late");
  assert.equal(s.v.results[0].callId, "c1");
  assert.equal(s.v.results[0].respond, true);
  assert.equal(s.v.results[0].output.accepted, true);
});

test("amend, cancel(scope) and status tools", async () => {
  const s = await live();
  s.v.cb.onToolCall!("amend", { text: "make it 4" }, "c1");
  s.v.cb.onToolCall!("cancel", { scope: "current" }, "c2");
  s.v.cb.onToolCall!("status", {}, "c3");
  assert.equal(s.of("amend")[0].text, "make it 4");
  assert.equal(s.of("cancel")[0].scope, "current");
  const st = s.of("status")[0];
  s.m.onHub({ type: "status_result", re: st.id, to: "mouth", text: "Reply to Sarah: on step 2 of 4." });
  const res = s.v.results.find((x) => x.callId === "c3")!;
  assert.match(res.output.status, /step 2 of 4/);
});

test("confirm_request: the Mind's templated question is spoken as it is", async () => {
  const s = await live();
  s.m.onHub({ type: "confirm_request", to: "mouth", id: "m7", task: "t1", summary: "Here's the email to Hamza. Am I good to send?", risk: "irreversible" });
  assert.equal(s.v.spoken[0], "Here's the email to Hamza. Am I good to send?");
});

test("confirm_request: asked aloud, mic opened, confirm tool -> confirm_reply with ok and the raw transcript", async () => {
  const s = await live();
  s.m.onHub({ type: "confirm_request", to: "mouth", id: "m7", task: "t1", summary: 'Email to Hamza: "I\'m late"', risk: "irreversible" });
  assert.match(s.v.spoken[0], /Email to Hamza: "I'm late"\. Should I go ahead\?/);
  assert.ok(s.v.context.some((c) => /CONFIRM id=m7/.test(c)));
  assert.equal(s.v.mic[s.v.mic.length - 1], false, "mic open for the answer");
  s.v.cb.onUserTranscript("yeah go ahead");
  s.v.cb.onToolCall!("confirm", { id: "m7", answer: "yes" }, "c9");
  assert.deepEqual(s.of("confirm_reply")[0], { type: "confirm_reply", re: "m7", ok: true, heard: "yeah go ahead" });
  assert.equal(s.v.results[0].respond, false, "no speech until the Mind's update");
});

test("progress: silent is context, when_idle queues, interrupt hushes first; no say_done for them", async () => {
  const s = await live();
  s.m.onHub({ type: "progress", to: "mouth", task: "t1", text: "Gmail is open.", priority: "silent" });
  assert.deepEqual(s.v.context, ["UPDATE: Gmail is open."]);
  s.m.onHub({ type: "progress", to: "mouth", task: "t1", text: "Writing to Hamza.", priority: "when_idle" });
  assert.deepEqual(s.v.spoken, ["Writing to Hamza."]);
  s.v.cb.onModeChange("speaking");
  s.m.onHub({ type: "progress", to: "mouth", task: "t1", text: "Sent it.", priority: "when_idle" });
  assert.equal(s.v.spoken.length, 1, "waits while speaking");
  s.v.cb.onModeChange("listening");
  assert.deepEqual(s.v.spoken, ["Writing to Hamza.", "Sent it."]);
  s.v.cb.onModeChange("speaking");
  s.m.onHub({ type: "progress", to: "mouth", task: "t1", text: "Stopped.", priority: "interrupt" });
  assert.ok(s.v.interrupts >= 1);
  assert.equal(s.of("say_done").length, 0);
  assert.equal(s.of("say_started").length, 0);
});

test("a progress line stuck behind a line that never started is dropped once stale, not spoken minutes late", async () => {
  // Device session 2026-11-28: "Getting directions..." hit a voice error and never started; once
  // timers ran again, "Directions are up." from a task done 7 minutes earlier was spoken.
  let t = 1_000;
  const v = new ToolVoice();
  const m = new Mouth({ send: () => {}, voice: async (cb) => ((v.cb = cb), v), log: () => {}, listenSettleMs: 0, now: () => t, sayStartTimeoutMs: 20, lineStaleMs: 15_000 });
  made.push(m);
  await m.wake();
  m.onHub({ type: "progress", to: "mouth", task: "t1", text: "Getting directions.", priority: "when_idle" });
  m.onHub({ type: "progress", to: "mouth", task: "t1", text: "Directions are up.", priority: "when_idle" });
  assert.deepEqual(v.spoken, ["Getting directions."], "the second waits for the first");
  t += 7 * 60_000; // the first never starts speaking
  await new Promise((r) => setTimeout(r, 40)); // its start timeout gives up on it
  assert.deepEqual(v.spoken, ["Getting directions."], "the stale line is not spoken");
  assert.deepEqual(v.context, ["UPDATE: Directions are up."], "but the voice model still knows it");
  m.onHub({ type: "progress", to: "mouth", task: "t2", text: "Opening Reminders.", priority: "when_idle" });
  assert.deepEqual(v.spoken, ["Getting directions.", "Opening Reminders."], "a fresh line is spoken at once");
});

test("a progress line delayed less than lineStaleMs is still spoken", async () => {
  let t = 1_000;
  const v = new ToolVoice();
  const m = new Mouth({ send: () => {}, voice: async (cb) => ((v.cb = cb), v), log: () => {}, listenSettleMs: 0, now: () => t });
  made.push(m);
  await m.wake();
  v.cb.onModeChange("speaking"); // Bobby is chatting with the user
  m.onHub({ type: "progress", to: "mouth", task: "t1", text: "Here's the nearest Tim Hortons.", priority: "when_idle" });
  t += 10_000;
  v.cb.onModeChange("listening");
  assert.deepEqual(v.spoken, ["Here's the nearest Tim Hortons."]);
  assert.deepEqual(v.context, []);
});

test("barge_in: speech while a task runs (not while confirming), at most every 2 s", async () => {
  const s = await live();
  s.v.cb.onSpeechStarted!();
  assert.equal(s.of("barge_in").length, 0, "no task running");
  s.m.onHub({ type: "task_update", to: "mouth", task: "t1", status: "running" });
  s.v.cb.onSpeechStarted!();
  s.v.cb.onSpeechStarted!();
  assert.equal(s.of("barge_in").length, 1);
  s.m.onHub({ type: "task_update", to: "mouth", task: "t1", status: "done" });
  s.v.cb.onSpeechStarted!();
  assert.equal(s.of("barge_in").length, 1);
});

test("v1 still works: say gets say_started/say_done and is spoken through speak()", async () => {
  const s = await live();
  s.m.onHub({ type: "say", to: "mouth", id: "m1", text: "Finding Gmail." });
  assert.deepEqual(s.v.spoken, ["Finding Gmail."]);
  s.v.cb.onModeChange("speaking");
  s.v.cb.onModeChange("listening");
  assert.deepEqual(s.sent.filter((f) => f.re === "m1").map((f) => f.type), ["say_started", "say_done"]);
});

// ---------- OpenAI Realtime, plain-TS half ----------

test("session config: model from env, semantic VAD, transcription, Bobby's six tools, voice", () => {
  const c = sessionConfig({ model: "gpt-realtime-2.1", voice: "cedar" });
  assert.equal(c.type, "realtime");
  assert.equal(c.model, "gpt-realtime-2.1");
  assert.equal(c.audio.output.voice, "cedar");
  assert.equal(c.audio.input.turn_detection.type, "semantic_vad");
  assert.ok(c.audio.input.transcription.model);
  assert.deepEqual(c.tools.map((t) => t.name), ["request", "amend", "cancel", "confirm", "answer", "status", "teach"]);
  for (const t of BOBBY_TOOLS) assert.equal(t.type, "function");
  assert.match(c.instructions, /Never say a task is done/);
  assert.equal(sessionConfig().model, "gpt-realtime-2.1-mini");
});

test("client secret and SDP exchange: URLs, headers, errors (fetch stubbed)", async () => {
  const seen: any[] = [];
  const f = async (url: string, init: any) => {
    seen.push({ url, init });
    if (url.endsWith("/client_secrets")) return { ok: true, status: 200, text: async () => JSON.stringify({ value: "ek_123", expires_at: 1 }) };
    return { ok: true, status: 201, text: async () => "v=0 answer" };
  };
  assert.equal(await mintClientSecret("sk-x", sessionConfig(), f), "ek_123");
  assert.equal(seen[0].url, "https://api.openai.com/v1/realtime/client_secrets");
  assert.equal(seen[0].init.headers.Authorization, "Bearer sk-x");
  assert.equal(JSON.parse(seen[0].init.body).session.type, "realtime");
  assert.equal(await exchangeSdp("ek_123", "v=0 offer", f), "v=0 answer");
  assert.equal(seen[1].url, "https://api.openai.com/v1/realtime/calls");
  assert.equal(seen[1].init.headers["Content-Type"], "application/sdp");
  assert.equal(seen[1].init.headers.Authorization, "Bearer ek_123");
  const bad = async () => ({ ok: false, status: 401, text: async () => "nope" });
  await assert.rejects(mintClientSecret("sk-x", {}, bad), /401/);
});

test("server events -> callbacks: transcripts, speaking/listening, tool calls once, speech start", () => {
  const got: string[] = [];
  const cb: VoiceCallbacks = {
    onConnect: () => got.push("connect"),
    onDisconnect: () => got.push("disconnect"),
    onUserTranscript: (t) => got.push(`user:${t}`),
    onAgentResponse: (t) => got.push(`agent:${t}`),
    onModeChange: (m) => got.push(`mode:${m}`),
    onError: (m) => got.push(`error:${m}`),
    onToolCall: (n, a, id) => got.push(`tool:${n}:${JSON.stringify(a)}:${id}`),
    onSpeechStarted: () => got.push("speech"),
  };
  const on = translator(cb);
  on({ type: "session.created" });
  on({ type: "input_audio_buffer.speech_started" });
  on({ type: "conversation.item.input_audio_transcription.completed", transcript: "text alex" });
  on({ type: "response.output_item.done", item: { type: "function_call", name: "request", arguments: '{"text":"Text Alex"}', call_id: "c1" } });
  on({ type: "response.output_item.done", item: { type: "function_call", name: "request", arguments: '{"text":"Text Alex"}', call_id: "c1" } });
  on({ type: "output_audio_buffer.started" });
  on({ type: "response.output_audio_transcript.done", transcript: "On it." });
  on({ type: "output_audio_buffer.stopped" });
  on({ type: "error", error: { message: "boom" } });
  on({ type: "something.new" });
  assert.deepEqual(got, ["connect", "speech", "user:text alex", 'tool:request:{"text":"Text Alex"}:c1', "mode:speaking", "agent:On it.", "mode:listening", "error:boom"]);
  assert.equal(ev.say("Hi").type, "response.create");
  assert.equal(ev.toolOutput("c1", "{}").item.type, "function_call_output");
  assert.equal(ev.context("x").item.role, "system");
});

test("voice model choice from env", () => {
  assert.deepEqual(voiceChoice({ OPENAI_API_KEY: "k", MOUTH_ENGINE: "realtime" }), { engine: "realtime", model: "gpt-realtime-2.1-mini", missing: null });
  assert.deepEqual(voiceChoice({ MOUTH_ENGINE: "Realtime", MOUTH_VOICE_MODEL: "gpt-realtime-2.1" }), { engine: "realtime", model: "gpt-realtime-2.1", missing: "OPENAI_API_KEY" });
  // GPT Live is the default engine.
  assert.deepEqual(voiceChoice({ OPENAI_API_KEY: "k" }), { engine: "live", model: "gpt-live-1.1", missing: null });
  assert.deepEqual(voiceChoice({ OPENAI_API_KEY: "k", MOUTH_ENGINE: "live", MOUTH_LIVE_MODEL: "gpt-live-1" }), { engine: "live", model: "gpt-live-1", missing: null });
});

test("a confirmation is dropped when its task finishes, so speech can barge in again", async () => {
  const s = await live();
  s.m.onHub({ type: "task_update", task: "t1", status: "running" });
  s.m.onHub({ type: "confirm_request", id: "c1", task: "t1", summary: "Send it" });
  s.m.onHub({ type: "task_update", task: "t1", status: "failed" });
  s.m.onHub({ type: "task_update", task: "t2", status: "running" });
  s.v.cb.onSpeechStarted!();
  assert.equal(s.of("barge_in").length, 1);
});

// ---------- questions from the Mind (ask_request / the answer tool) ----------

const ASK = { type: "ask_request", to: "mouth", id: "m8", task: "t1", question: "Which Alex?", options: ["Alex Chen", "Alex Kim"], say: "Which Alex? Option one: Alex Chen. Option two: Alex Kim." };

test("ask_request: the question and its options are read out, the mic opens, answer tool -> ask_reply", async () => {
  const s = await live();
  s.m.onHub(ASK);
  assert.deepEqual(s.v.spoken, ["Which Alex? Option one: Alex Chen. Option two: Alex Kim."]);
  assert.ok(s.v.context.some((c) => /QUESTION id=m8: Which Alex\? Options: 1\) Alex Chen; 2\) Alex Kim\./.test(c)));
  assert.equal(s.v.mic[s.v.mic.length - 1], false, "mic open for the answer");
  s.v.cb.onUserTranscript("uh yeah the second one works");
  s.v.cb.onToolCall!("answer", { id: "m8", option: 2, text: "the second one" }, "c5");
  assert.deepEqual(s.of("ask_reply")[0], { type: "ask_reply", re: "m8", option: 2, text: "the second one", heard: "uh yeah the second one works" });
  assert.equal(s.v.results[0].respond, false, "no speech until the Mind's update");
  s.v.cb.onToolCall!("answer", { id: "", option: 1, text: "one" }, "c6");
  assert.match(s.v.results[1].output.error, /no question/);
});

test("ask_reply carries only what was said after the question, never the original request", async () => {
  const s = await live();
  s.v.cb.onUserTranscript("text alex i'm late");
  s.m.onHub(ASK);
  // The tool call can arrive before the transcript of the answer does.
  s.v.cb.onToolCall!("answer", { id: "m8", option: 0, text: "oh you know what, call him instead" }, "c5");
  assert.deepEqual(s.of("ask_reply")[0], { type: "ask_reply", re: "m8", option: 0, text: "oh you know what, call him instead", heard: "" });
});

test("a question without a `say` line falls back to the bare question; the mic reopens once it has been read", async () => {
  const s = await live();
  s.m.onHub({ type: "ask_request", to: "mouth", id: "m9", task: "", question: "What should the subject be?", options: [] });
  assert.deepEqual(s.v.spoken, ["What should the subject be?"]);
  const opens = () => s.v.mic.filter((m) => m === false).length;
  const before = opens();
  s.v.cb.onModeChange("speaking");
  s.v.cb.onModeChange("listening");
  assert.equal(opens(), before + 1, "reopened after the question was spoken");
});

test("no barge_in while a question is out; a question ends with its task", async () => {
  const s = await live();
  s.m.onHub({ type: "task_update", to: "mouth", task: "t1", status: "waiting_answer" });
  s.m.onHub(ASK);
  s.v.cb.onSpeechStarted!();
  assert.equal(s.of("barge_in").length, 0, "answering is not a barge-in");
  s.m.onHub({ type: "task_update", to: "mouth", task: "t1", status: "cancelled" });
  s.m.onHub({ type: "task_update", to: "mouth", task: "t2", status: "running" });
  s.v.cb.onSpeechStarted!();
  assert.equal(s.of("barge_in").length, 1);
});

test("a question the Mind gave up on is closed: barge-in works again and a late answer is refused", async () => {
  const s = await live();
  s.m.onHub({ type: "task_update", to: "mouth", task: "t1", status: "waiting_answer" });
  s.m.onHub(ASK);
  // 30 s with no answer: the Mind takes its first option and the task runs on.
  s.m.onHub({ type: "task_update", to: "mouth", task: "t1", status: "running" });
  s.v.cb.onSpeechStarted!();
  assert.equal(s.of("barge_in").length, 1, "the rest of the task can be interrupted");
  s.v.cb.onToolCall!("answer", { id: "m8", option: 1, text: "Alex Chen" }, "c7");
  assert.equal(s.of("ask_reply").length, 0, "no answer to a dead question");
  assert.match(s.v.results.at(-1)!.output.error, /request/, "the voice model is told to send it as a request");
  // One asked before any task ends with ask_closed.
  s.m.onHub({ ...ASK, id: "m9", task: "" });
  s.m.onHub({ type: "task_update", to: "mouth", task: "t1", status: "done" });
  s.v.cb.onToolCall!("answer", { id: "m9", option: 1, text: "Alex Chen" }, "c8");
  assert.equal(s.of("ask_reply").length, 1, "another task's update doesn't close it");
  s.m.onHub({ ...ASK, id: "m10", task: "" });
  s.m.onHub({ type: "ask_closed", to: "mouth", re: "m10" });
  s.v.cb.onToolCall!("answer", { id: "m10", option: 1, text: "Alex Chen" }, "c9");
  assert.equal(s.of("ask_reply").length, 1);
});

test("a closed question that is still waiting to be read out is never read", async () => {
  const s = await live();
  s.m.onHub({ type: "progress", to: "mouth", task: "t1", text: "Writing to Alex.", priority: "when_idle" });
  s.v.cb.onModeChange("speaking");
  s.m.onHub({ ...ASK, task: "" });
  assert.deepEqual(s.v.spoken, ["Writing to Alex."], "the question waits behind the line being spoken");
  s.m.onHub({ type: "ask_closed", to: "mouth", re: "m8" });
  s.v.cb.onModeChange("listening");
  assert.deepEqual(s.v.spoken, ["Writing to Alex."]);
});

test("an answer before the question is read out drops its queued line", async () => {
  const s = await live();
  s.m.onHub({ type: "progress", to: "mouth", task: "t1", text: "Writing to Alex.", priority: "when_idle" });
  s.v.cb.onModeChange("speaking");
  s.m.onHub({ ...ASK, task: "" });
  s.v.cb.onToolCall!("answer", { id: "m8", option: 2, text: "Kim" }, "c1");
  s.v.cb.onModeChange("listening");
  assert.deepEqual(s.v.spoken, ["Writing to Alex."]);
});

test("an answer to a question the Mind closed after the user spoke isn't sent again as a request", async () => {
  const s = await live();
  s.m.onHub({ ...ASK, task: "" });
  s.v.cb.onUserTranscript("the second one");
  // The Mind took the transcript itself and closed the question; the voice model's call comes late.
  s.m.onHub({ type: "ask_closed", to: "mouth", re: "m8" });
  s.v.cb.onToolCall!("answer", { id: "m8", option: 2, text: "the second one" }, "c1");
  assert.equal(s.of("ask_reply").length, 0);
  const out = s.v.results.at(-1)!;
  assert.equal(out.output.recorded, true, JSON.stringify(out.output));
  assert.equal(out.respond, false);
  // A new turn that reuses the old id is not swallowed: it is told to go out as a request.
  s.v.cb.onUserTranscript("open spotify");
  s.v.cb.onToolCall!("answer", { id: "m8", option: 0, text: "open spotify" }, "c2");
  assert.match(s.v.results.at(-1)!.output.error, /request/);
});

test("new words end a closed question's late acknowledgement, even with another question out", async () => {
  const s = await live();
  s.m.onHub({ ...ASK, task: "" });
  s.v.cb.onUserTranscript("the second one");
  s.m.onHub({ type: "ask_closed", to: "mouth", re: "m8" });
  s.m.onHub({ ...ASK, id: "m9", task: "" });
  s.v.cb.onUserTranscript("open spotify");
  s.v.cb.onToolCall!("answer", { id: "m8", option: 0, text: "open spotify" }, "c1");
  assert.match(s.v.results.at(-1)!.output.error, /request/);
});

test("gated: an answer to a closed question gets the voice model a turn, to send it as a request", async () => {
  const s = await gated();
  s.m.onHub({ ...ASK, task: "" });
  s.m.onHub({ type: "ask_closed", to: "mouth", re: "m8" });
  const before = s.v.responds;
  s.v.cb.onToolCall!("answer", { id: "m8", option: 1, text: "Alex Chen" }, "c1");
  assert.equal(s.of("ask_reply").length, 0);
  // The question line is still being spoken: the turn comes once it ends, even though it spoke.
  assert.equal(s.v.responds, before);
  assert.deepEqual((s.m as any).replyWanted, { skipIfSpoke: false });
});

test("asleep, a question is answered with nothing at once, so the Mind doesn't wait 30 s", () => {
  const sent: Frame[] = [];
  const m = new Mouth({ send: (f) => sent.push(f), voice: async () => new ToolVoice(), log: () => {}, listenSettleMs: 0 });
  m.onHub(ASK);
  assert.deepEqual(sent.filter((f) => f.type === "ask_reply"), [{ type: "ask_reply", re: "m8", option: 0, text: "", heard: "" }]);
});

// ---------- one response at a time, real words only (OpenAI Realtime sessions have respond()) ----------

class GatedVoice extends ToolVoice {
  responds = 0;
  respond() { this.responds++; }
}

async function gated() {
  const sent: Frame[] = [];
  const v = new GatedVoice();
  const m = new Mouth({ send: (f) => sent.push(f), voice: async (cb) => ((v.cb = cb), v), log: () => {}, listenSettleMs: 0 });
  made.push(m);
  await m.wake();
  const res = (phase: "created" | "done", id: string, extra: object = {}) => v.cb.onResponse!({ phase, id, ...extra });
  return { m, v, sent, res, of: (t: string) => sent.filter((f) => f.type === t) };
}

test("a progress line that arrives during the model's own response waits for response.done (no second response.create)", async () => {
  const s = await gated();
  s.v.cb.onUserTranscript("get me directions to uw place");
  assert.equal(s.v.responds, 1, "real words get a reply (create_response is off)");
  s.res("created", "r1");
  s.v.cb.onToolCall!("request", { text: "Directions to UW Place" }, "c1");
  assert.equal(s.v.results[0].respond, false, "the tool output alone; the reply waits for r1 to finish");
  assert.equal(s.v.responds, 1);
  s.m.onHub({ type: "progress", to: "mouth", task: "t1", text: "Getting directions.", priority: "when_idle" });
  assert.deepEqual(s.v.spoken, [], "not while r1 is active");
  s.res("done", "r1", { status: "completed", spoke: false });
  assert.equal(s.v.responds, 2, "the acknowledgement");
  assert.deepEqual(s.v.spoken, [], "not while the acknowledgement is active");
  s.res("created", "r2");
  s.v.cb.onModeChange("speaking");
  s.res("done", "r2", { status: "completed", spoke: true });
  assert.deepEqual(s.v.spoken, [], "not while it plays");
  s.v.cb.onModeChange("listening");
  assert.deepEqual(s.v.spoken, ["Getting directions."]);
  s.m.onHub({ type: "progress", to: "mouth", task: "t1", text: "Directions are up.", priority: "when_idle" });
  assert.equal(s.v.spoken.length, 1, "the line's response is still active");
  s.res("created", "r3");
  s.v.cb.onModeChange("speaking");
  s.res("done", "r3", { status: "completed", spoke: true });
  assert.equal(s.v.spoken.length, 1, "the first line is still playing");
  s.v.cb.onModeChange("listening");
  assert.deepEqual(s.v.spoken, ["Getting directions.", "Directions are up."]);
});

test("the model acknowledged before calling the tool: no second acknowledgement", async () => {
  const s = await gated();
  s.v.cb.onUserTranscript("find the nearest starbucks");
  s.res("created", "r1");
  s.v.cb.onToolCall!("request", { text: "Find the nearest Starbucks" }, "c1");
  s.res("done", "r1", { status: "completed", spoke: true });
  assert.equal(s.v.responds, 1, "only the reply to the user");
  s.m.onHub({ type: "progress", to: "mouth", task: "t1", text: "Opening Maps.", priority: "when_idle" });
  assert.deepEqual(s.v.spoken, ["Opening Maps."]);
});

test("a line turned down (active response) or cut off before it played is said again, once", async () => {
  const s = await gated();
  s.m.onHub({ type: "progress", to: "mouth", task: "t1", text: "Opening Gmail.", priority: "when_idle" });
  assert.deepEqual(s.v.spoken, ["Opening Gmail."]);
  s.v.cb.onError("Conversation already has an active response in progress: resp_x. Wait until the response is finished before creating a new one.");
  s.res("done", "rx", { status: "completed", spoke: true });
  assert.deepEqual(s.v.spoken, ["Opening Gmail.", "Opening Gmail."], "re-sent after the other response");
  s.res("created", "r2");
  // The user talks before a word of it plays: VAD cancels it, the user gets the reply first.
  s.v.cb.onUserTranscript("wait which account");
  s.res("done", "r2", { status: "cancelled", spoke: false });
  assert.equal(s.v.responds, 1, "the reply to the user");
  assert.equal(s.v.spoken.length, 2, "the line waits behind it");
  s.res("created", "r3");
  s.res("done", "r3", { status: "completed", spoke: true });
  assert.deepEqual(s.v.spoken, ["Opening Gmail.", "Opening Gmail.", "Opening Gmail."]);
  s.res("created", "r4");
  s.v.cb.onModeChange("speaking");
  s.res("done", "r4", { status: "completed", spoke: true });
  s.v.cb.onModeChange("listening");
  assert.equal(s.v.spoken.length, 3, "spoken once it played; nothing more");
});

test("no reply to noise, or to room talk long after the mic closed", async () => {
  let t = 1_000_000;
  const sent: Frame[] = [];
  const v = new GatedVoice();
  const m = new Mouth({ send: (f) => sent.push(f), voice: async (cb) => ((v.cb = cb), v), log: () => {}, listenSettleMs: 0, now: () => t, micCloseMs: 0 });
  made.push(m);
  await m.wake();
  v.cb.onUserTranscript("...");
  v.cb.onUserTranscript("  ");
  assert.equal(v.responds, 0, "noise-only transcripts: Bobby says nothing");
  v.cb.onUserTranscript("open spotify");
  assert.equal(v.responds, 1);
  v.cb.onResponse!({ phase: "done", id: "r1", status: "completed", spoke: true });
  await new Promise((r) => setTimeout(r, 5)); // the mic closes after the command
  t += 10_000;
  v.cb.onUserTranscript("so anyway i told him");
  assert.equal(v.responds, 1, "room talk after the mic closed gets no reply");
});

test("barge_in: speech while Bobby speaks counts only if real words follow", async () => {
  const s = await gated();
  s.m.onHub({ type: "task_update", to: "mouth", task: "t1", status: "running" });
  s.m.onHub({ type: "progress", to: "mouth", task: "t1", text: "Checking the Clock options.", priority: "when_idle" });
  s.res("created", "r1");
  s.v.cb.onModeChange("speaking");
  s.v.cb.onSpeechStarted!();
  assert.equal(s.of("barge_in").length, 0, "maybe Bobby's own voice from the speaker");
  s.v.cb.onUserTranscript("...");
  assert.equal(s.of("barge_in").length, 0, "noise is not the user");
  s.v.cb.onUserTranscript("wait use the other app");
  assert.equal(s.of("barge_in").length, 1, "the user really talked over him");
});

test("translator: response lifecycle, one transcript per item, a line that repeats itself is cut", () => {
  const got: string[] = [];
  const out: any[] = [];
  const cb: VoiceCallbacks = {
    onConnect() {}, onDisconnect() {}, onUserTranscript() {}, onModeChange() {}, onError() {}, onToolCall() {}, onSpeechStarted() {},
    onAgentResponse: (t) => got.push(`agent:${t}`),
    onResponse: (e) => got.push(`${e.phase}:${e.id}${e.phase === "done" ? `:${e.status}:${e.spoke}` : ""}`),
  };
  const on = translator(cb, () => {}, (e) => out.push(e));
  on({ type: "response.created", response: { id: "r1", metadata: { bobby: "line" } } });
  on({ type: "response.output_item.added", response_id: "r1", item: { id: "i1", type: "message" } });
  on({ type: "response.output_audio_transcript.done", response_id: "r1", item_id: "i1", content_index: 0, transcript: "Opening Gmail." });
  on({ type: "response.output_audio_transcript.done", response_id: "r1", item_id: "i1", content_index: 0, transcript: "Opening Gmail." });
  on({ type: "response.output_item.added", response_id: "r1", item: { id: "i2", type: "message" } });
  on({ type: "response.output_audio_transcript.done", response_id: "r1", item_id: "i2", content_index: 0, transcript: "Opening Gmail." });
  on({ type: "response.done", response: { id: "r1", status: "cancelled", output: [] } });
  on({ type: "response.created", response: { id: "r2" } });
  on({ type: "response.output_item.added", response_id: "r2", item: { id: "i3", type: "function_call" } });
  on({ type: "response.done", response: { id: "r2", status: "completed", output: [{ type: "function_call" }] } });
  assert.deepEqual(got, ["created:r1", "agent:Opening Gmail.", "done:r1:cancelled:true", "created:r2", "done:r2:completed:false"]);
  assert.deepEqual(out, [{ type: "response.cancel" }], "the second message of a line is cancelled");
});

test("session config answers only on request; a line is said word for word, with no tools", () => {
  const c = sessionConfig();
  assert.equal(c.audio.input.turn_detection.create_response, false);
  assert.equal(c.audio.input.turn_detection.interrupt_response, true);
  const say = ev.say("Opening Maps.") as any;
  assert.equal(say.response.tool_choice, "none");
  assert.equal(say.response.metadata.bobby, "line");
  assert.match(say.response.instructions, /word for word/);
  assert.match(say.response.instructions, /"Opening Maps\."/);
  assert.match(c.instructions, /Never greet the user or start talking on your own/);
});

test("Bobby's own line heard back from the speaker is not the user: no heard, no reply, no barge_in", async () => {
  const s = await gated();
  s.m.onHub({ type: "task_update", to: "mouth", task: "t1", status: "running" });
  s.m.onHub({ type: "progress", to: "mouth", task: "t1", text: "Opening Gmail.", priority: "when_idle" });
  s.res("created", "r1");
  s.v.cb.onModeChange("speaking");
  s.v.cb.onSpeechStarted!();
  s.v.cb.onAgentResponse("Opening Gmail.");
  s.v.cb.onUserTranscript("opening gmail");
  assert.equal(s.of("barge_in").length, 0);
  assert.equal(s.of("heard").length, 0);
  assert.equal(s.v.responds, 0);
});

test("hush drops a pending acknowledgement; a failed response.cancel is not a turned-down line", async () => {
  const s = await gated();
  s.v.cb.onUserTranscript("open notion");
  s.res("created", "r1");
  s.v.cb.onToolCall!("request", { text: "Open Notion" }, "c1");
  s.m.onHub({ type: "progress", to: "mouth", task: "t1", text: "Stopped.", priority: "interrupt" });
  s.res("done", "r1", { status: "cancelled", spoke: false });
  assert.equal(s.v.responds, 1, "no acknowledgement after the hush");
  assert.deepEqual(s.v.spoken, ["Stopped."]);
  s.v.cb.onError("Cancellation failed: no active response found");
  s.res("created", "r2");
  s.v.cb.onModeChange("speaking");
  s.res("done", "r2", { status: "completed", spoke: true });
  s.v.cb.onModeChange("listening");
  assert.deepEqual(s.v.spoken, ["Stopped."], "said once");
});

test("an answer that repeats words of the question is not echo", async () => {
  const s = await gated();
  s.m.onHub({ type: "confirm_request", to: "mouth", id: "m7", task: "t1", summary: "Text to Hamza", risk: "irreversible" });
  s.v.cb.onAgentResponse("Text to Hamza. Should I go ahead?");
  s.v.cb.onUserTranscript("go ahead");
  assert.equal(s.of("heard").length, 1);
});

test("echo: only speech that started over Bobby; it never becomes heard; history ends with the session", async () => {
  const s = await gated();
  s.m.onHub({ type: "ask_request", to: "mouth", id: "m8", task: "", question: "Which Alex should I text?", options: [] });
  s.res("created", "r1");
  s.v.cb.onModeChange("speaking");
  s.v.cb.onSpeechStarted!();
  s.v.cb.onAgentResponse("Which Alex should I text?");
  s.v.cb.onUserTranscript("which alex should i text");
  assert.equal(s.of("heard").length, 0, "the question heard back is not an answer");
  s.v.cb.onToolCall!("answer", { id: "m8", option: 0, text: "" }, "c1");
  assert.equal(s.of("ask_reply")[0].heard, "", "nor part of the answer's transcript");
  await s.m.sleep();
  await s.m.wake();
  s.v.cb.onUserTranscript("which alex should i text");
  assert.equal(s.of("heard").length, 1, "a fresh wake: the user's own words");
});

test("echo: judged per utterance; repeating an offered option is an answer", async () => {
  const s = await gated();
  s.m.onHub({ type: "progress", to: "mouth", task: "t1", text: "Opening the next email now.", priority: "when_idle" });
  s.res("created", "r1");
  s.v.cb.onModeChange("speaking");
  s.v.cb.onSpeechStarted!();
  s.v.cb.onAgentResponse("Opening the next email now.");
  s.v.cb.onUserTranscript("opening the next email now");
  s.res("done", "r1", { status: "completed", spoke: true });
  s.v.cb.onModeChange("listening");
  await new Promise((r) => setTimeout(r, 1_100));
  s.v.cb.onSpeechStarted!(); // in silence: the user
  s.v.cb.onUserTranscript("opening the next email now");
  assert.equal(s.of("heard").length, 1);
  s.m.onHub({ type: "ask_request", to: "mouth", id: "m9", task: "", question: "Which page? Waterloo Winter Term Notes or Groceries?", options: ["Waterloo Winter Term Notes", "Groceries"] });
  s.v.cb.onModeChange("speaking");
  s.v.cb.onAgentResponse("Which page? Waterloo Winter Term Notes or Groceries?");
  s.v.cb.onModeChange("listening");
  s.v.cb.onSpeechStarted!(); // right after he stopped
  s.v.cb.onUserTranscript("Waterloo Winter Term Notes");
  assert.equal(s.of("heard").length, 2, "the option the user picked");
});

test("echo: a clipped echo of a pending question is still echo", async () => {
  const s = await gated();
  s.m.onHub({ type: "ask_request", to: "mouth", id: "m9", task: "", question: "Which page should I open? Notes or Groceries?", options: ["Notes", "Groceries"] });
  s.v.cb.onModeChange("speaking");
  s.v.cb.onAgentResponse("Which page should I open? Notes or Groceries?");
  s.v.cb.onSpeechStarted!();
  s.v.cb.onUserTranscript("which page should I open");
  assert.equal(s.of("heard").length, 0);
  assert.equal(s.v.responds, 0);
});
