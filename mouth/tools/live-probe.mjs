#!/usr/bin/env node
// GPT Live probe: answers the open questions before Bobby's voice moves to GPT Live, against the
// real API. Writes every event (audio deltas counted, not stored) to mouth/logs/live-probe-<time>.json
// and prints a summary.
//
//   node tools/live-probe.mjs                  # all parts
//   node tools/live-probe.mjs --only live      # one part: live | fields | decisions | responses
//
// Needs OPENAI_API_KEY (env, or the root .env) and macOS `say` + `ffmpeg` to make the spoken clips.
//
// Parts:
//   live       One GPT Live session over WebSocket with built-in Decisions delegation (route +
//              difficulty) and two transcript triggers (stop on input, "claims done" on output).
//              Plays spoken clips (a request, the answers to "Am I good to send?", chat, stop) and
//              times transcript, delegation, decision and speech events against the end of each clip.
//              After a request's decision it sends a short confirm line with session.commentary.append
//              on that delegation's id, to see whether Live speaks it and how faithfully.
//   fields     Which optional session fields the API accepts: acknowledgement_delay_ms, wake_policy,
//              idle_timeout_s.
//   decisions  Standalone POST /v1/decisions latency: difficulty from text, completion from a screen
//              (JSON + an image).
//   responses  gpt-6-luna over HTTP vs Responses WebSocket mode (warm-up with generate:false).
import { WebSocket } from "ws";
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync, mkdirSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const only = opt("only", "");
const rootEnv = join(here, "..", "..", ".env");
const env = {};
if (existsSync(rootEnv)) for (const l of readFileSync(rootEnv, "utf8").split(/\r?\n/)) { const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(l); if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, ""); }
const key = process.env.OPENAI_API_KEY || env.OPENAI_API_KEY || "";
if (!key) { console.error("live-probe: no OPENAI_API_KEY"); process.exit(1); }
const auth = { Authorization: `Bearer ${key}` };
const LIVE_MODEL = opt("model", "gpt-live-1.1");
const DECIDE_MODEL = "gpt-6-luna";
const now = () => performance.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { at: new Date().toISOString(), model: LIVE_MODEL, parts: {} };

// ---------- spoken clips ----------

const RATE = 24000;
const CHUNK_MS = 20;
const CHUNK_BYTES = (RATE * 2 * CHUNK_MS) / 1000;
const clipDir = mkdtempSync(join(tmpdir(), "live-probe-"));
/** Text -> 24 kHz mono PCM16 via macOS say + ffmpeg. */
function clip(text, name) {
  const aiff = join(clipDir, `${name}.aiff`);
  const pcm = join(clipDir, `${name}.pcm`);
  execFileSync("say", ["-v", "Samantha", "-o", aiff, text]);
  execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-i", aiff, "-ac", "1", "-ar", String(RATE), "-f", "s16le", pcm]);
  return readFileSync(pcm);
}

// ---------- the Live session part ----------

const ROUTE = {
  type: "choice",
  name: "route",
  instructions: "What does the user's latest turn ask Bobby to do, given the conversation so far?",
  choices: [
    { value: "new_task", description: "Do something new on the phone" },
    { value: "amend", description: "Change the phone task that is already running" },
    { value: "cancel", description: "Stop or cancel what Bobby is doing" },
    { value: "confirm_yes", description: "A plain yes to Bobby's last question" },
    { value: "confirm_edit", description: "Answers Bobby's last question but asks for a change first" },
    { value: "confirm_no", description: "A plain no to Bobby's last question" },
    { value: "status", description: "Asks how the current task is going" },
    { value: "chat", description: "Just talking; nothing to do on the phone" },
  ],
};
const DIFFICULTY = {
  type: "score",
  name: "difficulty",
  instructions: "How hard is the phone task the user asked for, for an assistant that reads the screen and taps?",
  levels: [
    { label: "none", description: "Not a phone task" },
    { label: "one_step", description: "One standard action: open an app, set an alarm or timer, text or email a contact, a map search" },
    { label: "few_steps", description: "A few taps in one familiar app" },
    { label: "multi_step", description: "Many screens, or more than one app, or searching and choosing" },
    { label: "open_ended", description: "Needs judgement, comparison, or an unfamiliar app" },
  ],
};
const STOP = { type: "predicate", name: "stop_now", instructions: "The user is telling Bobby to stop or cancel right now." };
const CLAIMS = { type: "predicate", name: "claims_done", instructions: "Bobby says something was sent, called, booked, paid, deleted or finished." };

const INSTR = `You are Bobby, a voice assistant that operates the user's Android phone. Your backend does the work.
Delegate every request to do something on the phone, every answer to a question you asked, and every request to stop.
Say as little as possible. Never say something was sent, done or booked unless your backend told you so.
When your backend gives you a line, say it briefly in your own words.`;

function baseSession(extra = {}) {
  return {
    model: LIVE_MODEL,
    instructions: INSTR,
    audio: { format: { type: "audio/pcm", rate: RATE }, output: { voice: "marin" } },
    delegation: { type: "decisions", decisions: { model: DECIDE_MODEL, questions: [ROUTE, DIFFICULTY] } },
    triggers: [
      { type: "decisions", event_type: "session.input_transcript.delta", decisions: { questions: [STOP] } },
      { type: "decisions", event_type: "session.output_transcript.delta", decisions: { questions: [CLAIMS] } },
    ],
    ...extra,
  };
}

function connectLive() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket("wss://api.openai.com/v1/live/sessions", { headers: auth });
    ws.on("open", () => resolve(ws));
    ws.on("error", reject);
  });
}

/** Opens a session with `session`; resolves {ws, events, t0, started|error}. */
async function startSession(session, keepOpen) {
  const ws = await connectLive();
  const t0 = now();
  const events = [];
  let audioDeltas = 0;
  const waiters = [];
  ws.on("message", (d) => {
    const e = JSON.parse(String(d));
    const t = Math.round(now() - t0);
    if (e.type === "session.output_audio.delta") {
      audioDeltas++;
      if (!events.length || events[events.length - 1].type !== "session.output_audio.delta") events.push({ t, type: e.type });
    } else events.push({ t, ...e });
    for (const w of [...waiters]) if (w.pred(e)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(e); }
  });
  const next = (pred, ms = 15000) => new Promise((res) => {
    const w = { pred, resolve: (e) => { clearTimeout(timer); res(e); } };
    const timer = setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); res(null); }, ms);
    waiters.push(w);
  });
  ws.send(JSON.stringify({ type: "session.start", event_id: "start", session }));
  const first = await next((e) => e.type === "session.started" || e.type === "error", 15000);
  const r = { ws, events, t0, next, audioDeltas: () => audioDeltas, started: first?.type === "session.started", error: first?.type === "error" ? first : first ? null : "timeout" };
  if (!keepOpen) { try { ws.send(JSON.stringify({ type: "session.close", event_id: "close" })); } catch {} await next((e) => e.type === "session.closed", 3000); ws.close(); }
  return r;
}

async function partLive() {
  const res = { steps: [] };
  const clips = {
    request: clip("Text Hamza that I'm running ten minutes late.", "request"),
    yes: clip("Yes.", "yes"),
    email: clip("Email Sarah the notes from today's meeting.", "email"),
    edit: clip("Yeah, but add that I'll call her tomorrow.", "edit"),
    nah: clip("Nah.", "nah"),
    chat: clip("How's your day going?", "chat"),
    long: clip("Find me a cheap Italian restaurant nearby that's open late and book a table for two.", "long"),
    stop: clip("Stop.", "stop"),
  };
  const s = await startSession(baseSession(), true);
  res.started = s.started;
  res.startError = s.error;
  if (!s.started) { s.ws.close(); res.events = s.events; return res; }

  // Mic pump: real-time 20 ms chunks, silence when no clip is queued (Live wants continuous audio).
  const silence = Buffer.alloc(CHUNK_BYTES);
  let queue = [];
  let clipDone = null;
  const pump = setInterval(() => {
    const chunk = queue.shift() ?? silence;
    s.ws.send(JSON.stringify({ type: "session.input_audio.append", audio: chunk.toString("base64") }));
    if (!queue.length && clipDone) { const f = clipDone; clipDone = null; f(Math.round(now() - s.t0)); }
  }, CHUNK_MS);
  const play = (buf) => new Promise((resolve) => {
    queue = [];
    for (let i = 0; i < buf.length; i += CHUNK_BYTES) { const c = Buffer.alloc(CHUNK_BYTES); buf.copy(c, 0, i, Math.min(i + CHUNK_BYTES, buf.length)); queue.push(c); }
    clipDone = resolve;
  });

  let lastDelegation = null;
  /** Plays a clip, waits `waitMs`, and summarizes what happened after it. */
  async function step(name, buf, { waitMs = 6000, commentary, forceAfterMs } = {}) {
    const from = s.events.length;
    const tStart = Math.round(now() - s.t0);
    const tEnd = await play(buf);
    let forced = false;
    if (forceAfterMs) {
      await sleep(forceAfterMs);
      if (!s.events.slice(from).some((e) => e.type === "session.delegation.created")) {
        forced = true;
        s.ws.send(JSON.stringify({ type: "response.create", event_id: `force_${name}` }));
      }
    }
    // Answer the request's decision with a short line on its delegation id.
    let tCommentary = null;
    if (commentary) {
      const dec = await s.next((e) => e.type === "decision.event" && e.delegation_id && e.event?.type === "decision.completed", waitMs);
      if (dec) {
        lastDelegation = dec.delegation_id;
        tCommentary = Math.round(now() - s.t0);
        s.ws.send(JSON.stringify({ type: "session.commentary.append", event_id: `say_${name}`, delegation_id: dec.delegation_id, content: commentary }));
      }
    }
    await sleep(waitMs);
    const ev = s.events.slice(from);
    const firstAfter = (pred, after = tEnd) => { const e = ev.find((x) => pred(x) && x.t >= after); return e ? e.t - after : null; };
    const text = (type) => ev.filter((e) => e.type === type).map((e) => e.delta ?? "").join("");
    const decisions = ev.filter((e) => e.type === "decision.event").map((e) => ({ t: e.t - tEnd, delegation: !!e.delegation_id, trigger: e.trigger_id ?? null, source: e.source_event_type ?? null, type: e.event?.type, answers: e.event?.decision?.answers ?? null }));
    res.steps.push({
      name,
      clipMs: tEnd - tStart,
      forced,
      firstInputDeltaFromClipStartMs: (() => { const e = ev.find((x) => x.type === "session.input_transcript.delta"); return e ? e.t - tStart : null; })(),
      lastInputDeltaFromClipEndMs: (() => { const xs = ev.filter((x) => x.type === "session.input_transcript.delta"); return xs.length ? xs[xs.length - 1].t - tEnd : null; })(),
      delegationFromClipEndMs: firstAfter((x) => x.type === "session.delegation.created", tStart),
      delegationOffsetMs: ev.find((x) => x.type === "session.delegation.created")?.offset_ms ?? null,
      decisions,
      firstAudioFromClipEndMs: firstAfter((x) => x.type === "session.output_audio.delta"),
      commentaryToAudioMs: tCommentary ? firstAfter((x) => x.type === "session.output_audio.delta", tCommentary) : null,
      heard: text("session.input_transcript.delta"),
      said: text("session.output_transcript.delta"),
      errors: ev.filter((e) => e.type === "error"),
      otherTypes: [...new Set(ev.map((e) => e.type))],
    });
  }

  await sleep(1500);
  await step("request", clips.request, { commentary: "Here's the text to Hamza. Am I good to send?" });
  await step("yes", clips.yes, { forceAfterMs: 2500 });
  await step("email", clips.email, { commentary: "Here's the email to Sarah. Am I good to send?" });
  await step("edit", clips.edit, { forceAfterMs: 2500, commentary: "Added that. Am I good to send?" });
  await step("nah", clips.nah, { forceAfterMs: 2500 });
  await step("chat", clips.chat);
  await step("long", clips.long, { commentary: "Looking for one now." });
  await step("stop", clips.stop, { forceAfterMs: 2500 });

  clearInterval(pump);
  s.ws.send(JSON.stringify({ type: "session.close", event_id: "close" }));
  await s.next((e) => e.type === "session.closed", 4000);
  s.ws.close();
  res.audioDeltas = s.audioDeltas();
  res.lastDelegation = lastDelegation;
  res.events = s.events;
  return res;
}

// ---------- optional session fields ----------

async function partFields() {
  const tries = {
    plain: baseSession(),
    ackDelay300: baseSession({ delegation: { type: "decisions", acknowledgement_delay_ms: 300, decisions: { model: DECIDE_MODEL, questions: [ROUTE, DIFFICULTY] } } }),
    standby: baseSession({ wake_policy: { type: "speech" }, idle_timeout_s: 30 }),
    clientWithTriggers: baseSession({ delegation: { type: "client", acknowledgement_delay_ms: 300 } }),
  };
  const r = {};
  for (const [name, session] of Object.entries(tries)) {
    const t = now();
    try {
      const s = await startSession(session, false);
      r[name] = { started: s.started, ms: Math.round(now() - t), error: s.error?.error ?? s.error ?? null, startedSession: s.events.find((e) => e.type === "session.started")?.session ?? null };
    } catch (e) {
      r[name] = { started: false, error: String(e?.message ?? e) };
    }
  }
  return r;
}

// ---------- standalone Decisions ----------

async function decide(body) {
  const t = now();
  const res = await fetch("https://api.openai.com/v1/decisions", { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ model: DECIDE_MODEL, ...body }) });
  const ms = Math.round(now() - t);
  const j = await res.json().catch(() => null);
  return { status: res.status, ms, answers: j?.answers ?? null, usage: j?.usage ?? null, error: res.ok ? null : j };
}

const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : null; };

async function partDecisions() {
  const runs = Number(opt("runs", "5"));
  const r = { text: [], screen: [] };
  const requests = ["Set a timer for five minutes", "Text Hamza I'm running late", "Find a cheap Italian place open late and book a table for two", "Open Spotify", "Compare flights to Toronto next Friday and pick the cheapest"];
  for (let i = 0; i < runs; i++) r.text.push({ input: requests[i % requests.length], ...(await decide({ input: requests[i % requests.length], questions: [DIFFICULTY] })) });
  const icon = join(here, "..", "..", "stage", "icon", "icon.png");
  const image = existsSync(icon) ? `data:image/png;base64,${readFileSync(icon).toString("base64")}` : null;
  const screen = { app: "com.google.android.gm", nodes: [{ text: "Message sent", cls: "TextView" }, { text: "Undo", cls: "Button" }, { text: "Inbox", cls: "TextView" }] };
  const questions = [
    { type: "predicate", name: "goal_met", instructions: "Did the task succeed, judging by the screen?" },
    { type: "score", name: "completeness", instructions: "How much of the task is done?", levels: [{ label: "not_started" }, { label: "started" }, { label: "half" }, { label: "nearly" }, { label: "complete" }] },
  ];
  for (let i = 0; i < runs; i++) {
    const content = [{ type: "input_text", text: "Task: email Sarah the meeting notes." }, { type: "input_json", data: screen }];
    if (image && i % 2) content.push({ type: "input_image", image_url: image, detail: "low" });
    r.screen.push({ withImage: !!(image && i % 2), ...(await decide({ input: [{ role: "user", content }], questions })) });
  }
  const ok = (xs) => xs.filter((x) => x.status === 200).map((x) => x.ms);
  r.summary = {
    textP50: pct(ok(r.text), 50), textMax: Math.max(...ok(r.text)),
    screenNoImageP50: pct(ok(r.screen.filter((x) => !x.withImage)), 50), screenImageP50: pct(ok(r.screen.filter((x) => x.withImage)), 50),
  };
  return r;
}

// ---------- Responses: HTTP vs WebSocket mode ----------

const RESP_BODY = { model: "gpt-6-luna", input: "Reply with the single word: ok", reasoning: { effort: "low" }, store: false };

async function partResponses() {
  const runs = Number(opt("runs", "5"));
  const r = { http: [], ws: [] };
  for (let i = 0; i < runs; i++) {
    const t = now();
    const res = await fetch("https://api.openai.com/v1/responses", { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify(RESP_BODY) });
    const j = await res.json().catch(() => null);
    r.http.push({ status: res.status, ms: Math.round(now() - t), error: res.ok ? null : j?.error ?? j, tier: j?.service_tier ?? null });
  }
  try {
    const ws = await new Promise((resolve, reject) => { const w = new WebSocket("wss://api.openai.com/v1/responses", { headers: auth }); w.on("open", () => resolve(w)); w.on("error", reject); });
    const seen = [];
    const waiters = [];
    ws.on("message", (d) => { const e = JSON.parse(String(d)); seen.push(e.type); for (const w of [...waiters]) if (w.pred(e)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(e); } });
    const next = (pred, ms = 20000) => new Promise((res) => { const w = { pred, resolve: (e) => { clearTimeout(tm); res(e); } }; const tm = setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); res(null); }, ms); waiters.push(w); });
    const done = (e) => e.type === "response.completed" || e.type === "response.failed" || e.type === "error";
    let t = now();
    ws.send(JSON.stringify({ type: "response.create", ...RESP_BODY, generate: false }));
    const warm = await next(done);
    r.warmup = { ms: Math.round(now() - t), type: warm?.type ?? "timeout", error: warm?.type === "error" ? warm : null };
    for (let i = 0; i < runs; i++) {
      t = now();
      ws.send(JSON.stringify({ type: "response.create", ...RESP_BODY }));
      const e = await next(done);
      r.ws.push({ ms: Math.round(now() - t), type: e?.type ?? "timeout", error: e?.type === "error" ? e : null });
    }
    r.wsEventTypes = [...new Set(seen)];
    ws.close();
  } catch (e) {
    r.wsError = String(e?.message ?? e);
  }
  const ok = (xs, good) => xs.filter(good).map((x) => x.ms);
  r.summary = { httpP50: pct(ok(r.http, (x) => x.status === 200), 50), wsP50: pct(ok(r.ws, (x) => x.type === "response.completed"), 50) };
  return r;
}

// ---------- run ----------

const parts = { fields: partFields, decisions: partDecisions, responses: partResponses, live: partLive };
for (const [name, fn] of Object.entries(parts)) {
  if (only && only !== name) continue;
  process.stdout.write(`live-probe: ${name}... `);
  try { out.parts[name] = await fn(); console.log("done"); } catch (e) { out.parts[name] = { crashed: String(e?.stack ?? e) }; console.log("crashed"); }
}
const logs = join(here, "..", "logs");
mkdirSync(logs, { recursive: true });
const file = join(logs, `live-probe-${out.at.replace(/[:.]/g, "-")}.json`);
writeFileSync(file, JSON.stringify(out, null, 2));
const brief = JSON.parse(JSON.stringify(out));
if (brief.parts.live) delete brief.parts.live.events;
console.log(JSON.stringify(brief, null, 2));
console.log(`live-probe: full log in ${file}`);
