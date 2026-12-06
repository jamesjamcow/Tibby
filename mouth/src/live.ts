// Tibby's voice on OpenAI GPT Live, the plain-TypeScript half (runs in Node tests and React Native):
// the session body with built-in Decisions delegation and triggers, the client events, the route ->
// frame and Mind line -> Live event mappings, and LiveMouth, the Mouth's logic for a Live session
// (transcript assembly, the event reducer, push-to-talk, a warm session between presses).
// The WebRTC half (peer connection, microphone, data channel) is in live-webrtc.ts.
//
// Docs (checked 2026-12-05): developers.openai.com/api/docs/guides/voice-webrtc, /live-delegation,
// /realtime-webrtc-warp, /api/reference/resources/live. Probe: mouth/tools/live-probe.mjs (PR #20).
// Contract: mind/PROTOCOL-V2.md plus the GPT Live additions (voice_caps.decisions, dg, difficulty,
// confirm_reply.edit, heard.partial).

import type { Frame } from "./hub";

export const OPENAI_API = "https://api.openai.com/v1";
export const DEFAULT_LIVE_MODEL = "gpt-live-1.1";
export const DEFAULT_DECIDE_MODEL = "gpt-6-luna";
export const DEFAULT_LIVE_VOICE = "marin";
/** The pre-negotiated events data channel (WARP): same id on both sides, no in-band DCEP open. */
export const LIVE_DCID = 4;

// ---------- the session ----------

export const ROUTES = ["new_task", "amend", "cancel", "confirm_yes", "confirm_edit", "confirm_no", "status", "chat"] as const;
export type Route = (typeof ROUTES)[number];

export const ROUTE_Q = {
  type: "choice",
  name: "route",
  instructions: "What does the user's latest turn ask Tibby to do, given the conversation so far?",
  choices: [
    { value: "new_task", description: "Do something new on the phone" },
    { value: "amend", description: "Change the phone task that is already running" },
    { value: "cancel", description: "Stop or cancel what Tibby is doing" },
    { value: "confirm_yes", description: "A plain yes to Tibby's last question" },
    { value: "confirm_edit", description: "Answers Tibby's last question but asks for a change first" },
    { value: "confirm_no", description: "A plain no to Tibby's last question" },
    { value: "status", description: "Asks how the current task is going" },
    { value: "chat", description: "Just talking; nothing to do on the phone" },
  ],
};
export const DIFFICULTY_Q = {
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
export const STOP_Q = { type: "predicate", name: "stop_now", instructions: "The user is telling Tibby to stop or cancel right now." };
// No claims_done trigger on Tibby's words: on the emulator (2026-12-05) it scored 0.86 on a chat
// line ("Pretty mellow, honestly."), after 0.58 on "Good to send?" in the probe, so a correction
// at >= 0.8 still talked over good answers. The instructions forbid claiming outcomes instead.

export const LIVE_INSTRUCTIONS = `You are Tibby, a friendly voice assistant who operates the user's Android phone for them. The user talks to you through earbuds while doing something else. Talk like a friend: warm, casual, a few words at a time. No customer-service phrases.
Your backend does the work on the phone. Delegate every request to do something on the phone, every answer to a question you asked, every change to what is being done, every question about how it is going, and every request to stop.
Say as little as possible. Never say something was sent, called, booked, paid, deleted or done unless your backend told you so. Never read a draft message out loud; it is on the screen.
When your backend gives you a line, say it briefly in your own words, and nothing more. Never greet the user or fill a silence.
After you ask the user something, stop and wait for their answer. Never answer for them.
If the user is just chatting, chat back in a sentence. Speech that isn't meant for you, noise, or something you didn't catch: stay quiet.`;

export type LiveOptions = {
  model?: string;
  voice?: string;
  decideModel?: string;
  instructions?: string;
  /** Extra non-secret instruction text, e.g. the user's name. */
  extra?: string;
  /** delegation.acknowledgement_delay_ms (0-800). Live says its own "on it" this long after a
   *  delegation unless a commentary or thinking line arrives first. */
  ackDelayMs?: number;
};
// No standby (wake_policy speech + idle_timeout_s): the server accepts it over WebRTC, but in
// standby Live doesn't speak commentary until the user talks again, so an outcome arriving after
// idle_timeout_s of silence is never heard (emulator, 2026-12-05). A parked session closes instead.

export const DEFAULT_ACK_DELAY_MS = 500;

/** The `session` object for POST /v1/live/sessions. No audio.format: WebRTC carries audio as media. */
export function liveSession(o: LiveOptions = {}) {
  const s: Record<string, unknown> = {
    model: o.model || DEFAULT_LIVE_MODEL,
    instructions: [o.instructions ?? LIVE_INSTRUCTIONS, o.extra ?? ""].filter(Boolean).join("\n\n"),
    audio: { output: { voice: o.voice || DEFAULT_LIVE_VOICE } },
    delegation: {
      type: "decisions",
      acknowledgement_delay_ms: clamp(o.ackDelayMs ?? DEFAULT_ACK_DELAY_MS, 0, 800),
      decisions: { model: o.decideModel || DEFAULT_DECIDE_MODEL, questions: [ROUTE_Q, DIFFICULTY_Q] },
    },
    triggers: [{ type: "decisions", event_type: "session.input_transcript.delta", decisions: { questions: [STOP_Q] } }],
  };
  return s;
}

/** The body for POST /v1/live/sessions over WebRTC. `dcid`: the pre-negotiated data channel. */
export function liveCreateBody(session: object, sdp: string, dcid: number | null = LIVE_DCID) {
  return { session, transport: { type: "webrtc", sdp, ...(dcid === null ? {} : { dcid }) } };
}

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

/** Creates the session straight from the phone with the Settings key (Live has no client secret).
 *  Returns the session id and the answer SDP. Never logs the key. */
export async function createLiveSession(apiKey: string, body: object, f: Fetch): Promise<{ id: string; sdp: string }> {
  const res = await f(`${OPENAI_API}/live/sessions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`live/sessions ${res.status}: ${text.slice(0, 300)}`);
  const j = JSON.parse(text);
  const sdp = j?.transport?.sdp;
  if (typeof sdp !== "string" || !sdp) throw new Error("live/sessions: no answer SDP in the reply");
  return { id: String(j?.session?.id ?? ""), sdp };
}

/** Standalone Decisions (POST /v1/decisions) for a typed turn, which Live never hears. */
export async function decideTurn(apiKey: string, text: string, context: string[], f: Fetch, model = DEFAULT_DECIDE_MODEL): Promise<unknown[] | null> {
  const convo = context.length ? `Conversation so far:\n${context.join("\n")}\n\n` : "";
  const res = await f(`${OPENAI_API}/decisions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model, input: `${convo}The user's latest turn: ${text}`, questions: [ROUTE_Q, DIFFICULTY_Q] }),
  });
  if (!res.ok) return null;
  const j = JSON.parse(await res.text());
  return Array.isArray(j?.answers) ? j.answers : null;
}

// ---------- client events ----------

let seq = 0;
const eid = (p: string) => `${p}_${Date.now().toString(36)}_${++seq}`;

export const liveEv = {
  /** Spoken by Live, in its own words. `dg`: the delegation it answers, or null. */
  commentary: (dg: string | null, content: string, event_id = eid("say")) => ({ type: "session.commentary.append", event_id, delegation_id: dg, content }),
  /** Quiet knowledge for Live. An empty one cancels pending automatic acknowledgements. */
  thinking: (dg: string | null, content: string, event_id = eid("think")) => ({ type: "session.thinking.append", event_id, delegation_id: dg, content }),
  /** Steers Live now; can interrupt speech in progress. */
  instructions: (content: string, event_id = eid("steer")) => ({ type: "session.instructions.append", event_id, delegation_id: null, content }),
  close: () => ({ type: "session.close", event_id: eid("close") }),
};

// ---------- Decisions answers ----------

export type Answers = { route?: Route; difficulty?: number; stop?: number };

/** decision.completed answers -> the fields Tibby uses. */
export function readAnswers(answers: unknown): Answers {
  const out: Answers = {};
  if (!Array.isArray(answers)) return out;
  for (const a of answers as any[]) {
    if (a?.name === "route" && (ROUTES as readonly string[]).includes(a.choice)) out.route = a.choice;
    else if (a?.name === "difficulty" && typeof a.score === "number") out.difficulty = Math.round(a.score * 100) / 100;
    else if (a?.name === "stop_now" && typeof a.probability === "number") out.stop = a.probability;
  }
  return out;
}

// ---------- route -> frame to the Mind ----------

export type TurnCtx = {
  text: string;
  dg: string;
  difficulty?: number;
  /** The confirm_request waiting for the user, if any. */
  confirmId?: string | null;
  /** The ask_request waiting for the user, if any. */
  askId?: string | null;
  statusId?: string;
};

/** One routed user turn -> the frame for the Mind (null: nothing to send; Live answers itself).
 *  `text` and `heard` are both Live's input transcript. */
export function routeFrame(route: Route, c: TurnCtx): Frame | null {
  const heard = c.text;
  const dg = c.dg;
  // An open question takes whatever the user says next as its answer (the Mind reads `heard`).
  if (c.askId && route !== "cancel" && route !== "chat" && route !== "status") return { type: "ask_reply", re: c.askId, option: 0, text: c.text, heard, dg };
  switch (route) {
    case "new_task":
      return { type: "request", text: c.text, heard, ...(c.difficulty === undefined ? {} : { difficulty: c.difficulty }), dg };
    case "amend":
    case "confirm_edit":
      // "Yeah, but change X" (or a plain change while a confirmation is out): edit the draft, ask again.
      if (c.confirmId) return { type: "confirm_reply", re: c.confirmId, ok: false, edit: true, text: c.text, heard, dg };
      return { type: "amend", text: c.text, heard, dg };
    case "cancel":
      return { type: "cancel", scope: cancelScope(c.text), dg };
    case "status":
      return { type: "status", id: c.statusId ?? "st", dg };
    case "confirm_yes":
      return c.confirmId ? { type: "confirm_reply", re: c.confirmId, ok: true, heard, dg } : null;
    case "confirm_no":
      return c.confirmId ? { type: "confirm_reply", re: c.confirmId, ok: false, heard, dg } : null;
    case "chat":
    default:
      return null;
  }
}

// ---------- Mind line -> Live event ----------

/** The spoken ask for a confirm_request: the Mind's template sentence ("Here's the email to Hamza.
 *  Am I good to send?"). An older Mind's bare summary gets a question added. */
export function confirmLine(summary: string): string {
  const s = summary.trim();
  if (/\?\s*$/.test(s)) return s;
  return `${s.replace(/[.!\s]+$/, "")}. Am I good to go ahead?`;
}

/** A Mind frame -> the Live client event that carries it (null: nothing for Live). */
export function lineEvent(msg: Frame, dg: string | null): object | null {
  const text = typeof msg.text === "string" ? msg.text.trim() : "";
  switch (msg.type) {
    case "progress": {
      if (!text) return null;
      const p = String(msg.priority ?? "when_idle");
      if (p === "silent") return liveEv.thinking(dg, text);
      if (p === "interrupt") return liveEv.instructions(`Stop what you are saying and tell the user this now, briefly, in your own words: ${text}`);
      return liveEv.commentary(dg, text);
    }
    case "confirm_request":
      return liveEv.commentary(dg, confirmLine(String(msg.summary ?? "")));
    case "ask_request": {
      const say = typeof msg.say === "string" && msg.say ? msg.say : String(msg.question ?? "");
      return say ? liveEv.commentary(dg, say) : null;
    }
    case "task_update": {
      const title = String(msg.title ?? msg.task ?? "the task");
      return liveEv.thinking(dg, `Task "${title}" is ${String(msg.status ?? "")}${text ? `: ${text}` : ""}.`);
    }
    case "status_result":
      return liveEv.commentary(dg, text || "Nothing's running right now.");
    case "whisper":
      return text ? liveEv.thinking(null, text) : null;
    case "correct":
      return text ? liveEv.instructions(`You said something wrong. Correct yourself out loud, briefly: ${text}`) : null;
    default:
      return null;
  }
}

// ---------- the transport ----------

export interface LiveCallbacks {
  /** A server event from the data channel (parsed JSON). */
  onEvent(e: any): void;
  /** The session or the connection ended, other than by our own close(). */
  onClosed(reason: string): void;
}

export interface LiveLink {
  /** Sends a client event (queued until the data channel opens). */
  send(e: object): void;
  /** Push-to-talk: open (true) or close (false) the microphone. */
  setMic(open: boolean): void;
  /** Between presses: release (true) or take back (false) the phone's call audio, keeping the session. */
  park?(parked: boolean): void;
  close(): Promise<void>;
}

/** prepare(): build the next session's offer ahead. dispose(): drop it for good (the Mouth stopped). */
export type LiveConnector = ((cb: LiveCallbacks) => Promise<LiveLink>) & { prepare?(): void; dispose?(): void };

// ---------- LiveMouth ----------

export interface LiveMouthDeps {
  send(msg: Frame): void; // to the hub (goes to the Mind)
  connect: LiveConnector;
  log(line: string): void;
  now?: () => number;
  /** Route + difficulty for a typed test turn, which Live never hears (standalone Decisions). */
  decide?: (text: string, context: string[]) => Promise<unknown[] | null>;
  ackDelayMs?: number;
  /** Timeouts, in ms. */
  partialMs?: number; // debounce for heard {partial:true}
  holdMs?: number; // a decision whose turn's words still haven't caught up after this long is incomplete: nothing acts on it
  settledMs?: number; // the words have caught up when no delta came for this long (the transcriber is done; "Nah" ends ~0.6 s before the offset)
  orderMs?: number; // turns go to the Mind in speech order; a later one waits this long at most for an earlier one's decision
  chatSettleMs?: number; // words no delegation took this long after the last delta were chat (Live answered them itself)
  outFlushMs?: number; // Tibby's words go to the Mind as `spoke` after this much quiet
  micCloseMs?: number; // push-to-talk: the mic closes this long after the turn is routed
  micMaxMs?: number; // ...or this long after a press if nobody spoke
  commandMaxMs?: number; // ...or this long after the user started talking
  parkMs?: number; // a session kept warm after `sleep` closes after this long (billed as active: $0.05/min)
  backstopMs?: number; // 5 min with nothing heard and nothing from the hub -> sleep
}

export const STOP_AT = 0.9;
/** Transcript deltas cover 200 ms of audio each; one ending this close to the delegation's offset
 *  is the turn's last. */
const CAUGHT_UP_MS = 100;

type Delta = { id: string; text: string; start: number; end: number; at: number };
/** A delegation waiting for its decision and its words. `decidedAt`: wall clock of the decision. */
type Pending = { dg: string; offset: number; answers?: Answers; decidedAt?: number };
type State = "asleep" | "starting" | "live";

/** Tibby's tools as the Mind knows them (PROTOCOL-V2 voice_caps); the Live Mouth fills them from
 *  Decisions routes. `teach` is left out: the Mind catches teaching in a plain request. */
export const LIVE_TOOLS = ["request", "amend", "cancel", "confirm", "status", "answer"];

export class LiveMouth {
  private state: State = "asleep";
  private link: LiveLink | null = null;
  /** The session is up but Tibby is asleep (after `sleep`): kept warm until parkMs. */
  private parked = false;
  private parkTimer: ReturnType<typeof setTimeout> | null = null;
  private held: Frame[] = [];
  private backstop: ReturnType<typeof setTimeout> | null = null;
  // ---- the user's turn: input transcript deltas not yet routed ----
  private deltas: Delta[] = [];
  private pending: Pending[] = [];
  private partialTimer: ReturnType<typeof setTimeout> | null = null;
  private chatTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPartial = "";
  /** The delta a stop_now trigger already cancelled on (scope "current"); its turn's routed cancel
   *  isn't sent twice. */
  private stopSrc: string | null = null;
  /** Audio spans [from, to) of turns already routed: words arriving late inside one are dropped. */
  private routedSpans: Array<[number, number]> = [];
  // ---- Tibby's words ----
  private out = "";
  private outTimer: ReturnType<typeof setTimeout> | null = null;
  // ---- the Mind's state, as far as the Mouth needs it ----
  private activeTasks = new Set<string>();
  private queuedTasks = new Set<string>();
  /** Tasks running / whether any were queued when the user started this turn (for stop_now). */
  private turnTasks = new Set<string>();
  private turnQueued = false;
  /** `at`: audio time Tibby started speaking after the confirmation went to Live; words from before
   *  it can't be its answer. */
  private pendingConfirm: { id: string; task: string; at?: number } | null = null;
  private pendingAsk: { id: string; task: string } | null = null;
  /** task -> the delegation its lines go to. */
  private taskDg = new Map<string, string>();
  /** The newest request's delegation, until the Mind names a task for it. */
  private unclaimed: string | null = null;
  private lastDg: string | null = null;
  /** Delegation ids of the current Live session; an id echoed from an older session is dropped. */
  private sessionDgs = new Set<string>();
  private pumpTimer: ReturnType<typeof setTimeout> | null = null;
  private wakes = 0;
  private statusCalls = new Map<string, { dg: string; timer: ReturnType<typeof setTimeout> }>();
  private statusSeq = 0;
  private typedSeq = 0;
  private lastBargeAt = 0;
  /** Quiet lines (thinking) wait until Live's own "on it" has had its chance; a thinking line
   *  cancels it. Any commentary sent meanwhile releases them. */
  private quietUntil = 0;
  private quietQueue: object[] = [];
  private quietTimer: ReturnType<typeof setTimeout> | null = null;
  private convo: string[] = [];
  // ---- push-to-talk ----
  private listening = false;
  private micTimer: ReturnType<typeof setTimeout> | null = null;
  private micCap: ReturnType<typeof setTimeout> | null = null;
  private commandCap: ReturnType<typeof setTimeout> | null = null;
  // ---- timing, for the on-device comparison with the Realtime Mouth ----
  private turnEndAt = 0;
  private firstSpeechLogged = true;
  private readonly now: () => number;

  constructor(private readonly d: LiveMouthDeps) {
    this.now = d.now ?? Date.now;
  }

  get status(): State {
    return this.state;
  }

  /** The app was opened: start (or take back the warm) session, send voice_caps + wake, open the mic. */
  async wake(): Promise<void> {
    if (this.state === "live") return this.greet();
    if (this.state !== "asleep") return;
    if (this.link && this.parked) {
      this.unpark();
      this.state = "live";
      this.wakes++;
      this.d.log("live: woke the warm session");
      return this.greet();
    }
    this.state = "starting";
    const t0 = this.now();
    try {
      const link = await this.d.connect({ onEvent: (e) => this.onLive(e), onClosed: (r) => this.onGone(r) });
      if (this.state !== "starting") {
        await link.close(); // slept while starting
        return;
      }
      this.link = link;
      this.state = "live";
      this.wakes++;
      this.d.log(`live: session up in ${this.now() - t0} ms`);
      this.greet();
      const held = this.held;
      this.held = [];
      for (const m of held) this.onHub(m);
    } catch (e) {
      this.d.log(`live: could not start a session: ${String(e)}`);
      this.state = "asleep";
      this.flushHeld();
    }
  }

  private greet(): void {
    this.openMic();
    this.d.send({ type: "voice_caps", v: 2, tools: LIVE_TOOLS, decisions: true });
    this.d.send({ type: "wake" });
    this.armBackstop();
  }

  /** A typed turn counts as the user talking over a task (the test bridge calls this first). */
  bargeIn(): void {
    if (this.state !== "live" || !this.activeTasks.size || this.pendingConfirm || this.pendingAsk) return;
    const now = this.now();
    if (now - this.lastBargeAt < 2000) return;
    this.lastBargeAt = now;
    this.d.send({ type: "barge_in" });
  }

  // ---------- hub ----------

  onHub(msg: Frame): void {
    if (this.state === "starting") {
      this.held.push(msg);
      return;
    }
    if (this.state === "asleep") {
      if (msg.type === "say" && typeof msg.id === "string") this.d.send({ type: "say_done", re: msg.id, spoken: false });
      if (msg.type === "ask_request" && typeof msg.id === "string") this.d.send({ type: "ask_reply", re: msg.id, option: 0, text: "", heard: "" });
      return;
    }
    this.armBackstop();
    const task = String(msg.task ?? "");
    switch (msg.type) {
      case "sleep":
        void this.sleep();
        return;
      case "hush":
        this.link?.send(liveEv.instructions("Stop talking now. Say nothing more until the user speaks to you."));
        return;
      case "say": // v1: a v2 Mind sends progress instead
        if (typeof msg.id !== "string") return;
        if (typeof msg.text === "string" && msg.text) this.speak(liveEv.commentary(null, msg.text));
        this.d.send({ type: "say_done", re: msg.id, spoken: !!msg.text });
        return;
      case "test_user_turn":
        if (typeof msg.text === "string" && msg.text.trim()) void this.typedTurn(msg.text.trim());
        return;
      case "progress":
        return this.toLive(msg, this.dgFor(msg));
      case "confirm_request":
        if (typeof msg.id !== "string") return;
        this.pendingConfirm = { id: msg.id, task };
        this.toLive(msg, this.dgFor(msg));
        this.openMic(); // the user has to be able to answer
        return;
      case "ask_request":
        if (typeof msg.id !== "string") return;
        this.pendingAsk = { id: msg.id, task };
        this.toLive(msg, this.dgFor(msg));
        this.openMic();
        return;
      case "ask_closed":
        if (this.pendingAsk?.id === msg.re) this.pendingAsk = null;
        return;
      case "task_update": {
        const st = String(msg.status ?? "");
        const dg = this.dgFor(msg);
        if (["running", "paused", "waiting_confirm", "waiting_answer"].includes(st)) this.activeTasks.add(task);
        else if (st !== "queued") this.activeTasks.delete(task);
        if (st === "queued") this.queuedTasks.add(task);
        else this.queuedTasks.delete(task);
        if (["done", "failed", "cancelled"].includes(st) && this.pendingConfirm && (!this.pendingConfirm.task || this.pendingConfirm.task === task)) this.pendingConfirm = null;
        if (this.pendingAsk?.task && this.pendingAsk.task === task && st !== "waiting_answer") this.pendingAsk = null;
        return this.toLive(msg, dg);
      }
      case "status_result": {
        const w = this.statusCalls.get(String(msg.re ?? ""));
        if (!w) return;
        clearTimeout(w.timer);
        this.statusCalls.delete(String(msg.re));
        return this.toLive(msg, w.dg);
      }
      case "whisper":
      case "correct":
        return this.toLive(msg, null);
      default:
        return;
    }
  }

  /** The delegation a Mind frame's line goes to: its own `dg`, its task's, or the newest request's.
   *  A task we can't place gets none (Live still speaks it) rather than another turn's. */
  private dgFor(msg: Frame): string | null {
    const task = String(msg.task ?? "");
    if (typeof msg.dg === "string" && msg.dg) {
      if (!this.sessionDgs.has(msg.dg)) return null; // from an earlier session (or a typed turn)
      if (task) this.taskDg.set(task, msg.dg);
      return msg.dg;
    }
    if (task && this.taskDg.has(task)) return this.taskDg.get(task)!;
    if (task && this.unclaimed) {
      const dg = this.unclaimed;
      this.unclaimed = null;
      this.taskDg.set(task, dg);
      return dg;
    }
    return task ? null : this.lastDg;
  }

  private toLive(msg: Frame, dg: string | null): void {
    const e = lineEvent(msg, liveDg(dg));
    if (!e) return;
    if ((e as any).type === "session.thinking.append") return this.quiet(e);
    this.speak(e);
  }

  /** A line Live speaks (or an instruction): goes now, and releases the quiet lines held back. */
  private speak(e: object): void {
    this.link?.send(e);
    this.quietUntil = 0;
    this.flushQuiet();
  }

  private quiet(e: object): void {
    const wait = this.quietUntil - this.now();
    if (wait <= 0) return void this.link?.send(e);
    this.quietQueue.push(e);
    if (!this.quietTimer) this.quietTimer = setTimeout(() => this.flushQuiet(), wait);
  }

  private flushQuiet(): void {
    if (this.quietTimer) clearTimeout(this.quietTimer);
    this.quietTimer = null;
    for (const e of this.quietQueue.splice(0)) this.link?.send(e);
  }

  // ---------- Live events (the reducer) ----------

  /** Every server event from the Live session. */
  onLive(e: any): void {
    if (!e || typeof e.type !== "string") return;
    switch (e.type) {
      case "session.input_transcript.delta":
        return this.onInputDelta(e);
      case "session.output_transcript.delta":
        return this.onOutputDelta(e);
      case "session.delegation.created": {
        const dg = String(e.delegation?.id ?? "");
        if (!dg || this.state !== "live") return; // a late one while parked: that turn is over
        this.sessionDgs.add(dg);
        this.pending.push({ dg, offset: Number(e.offset_ms ?? Infinity) });
        this.pending.sort((a, b) => a.offset - b.offset);
        return;
      }
      case "decision.event":
        if (this.state !== "live") return;
        return this.onDecision(e);
      case "session.closed":
        return this.onGone(String(e.reason ?? "closed"));
      case "session.paused":
      case "session.resumed":
      case "session.started":
        this.d.log(`live: ${e.type}`);
        return;
      case "error":
        this.d.log(`live: error ${JSON.stringify(e.error ?? e).slice(0, 300)}`);
        return;
      default:
        return;
    }
  }

  private onInputDelta(e: any): void {
    const text = String(e.delta ?? "");
    if (!text) return;
    if (this.state !== "live") return;
    const start = Number(e.start_ms ?? 0);
    // Words from a turn already routed (they came after its hold ran out) aren't the next turn's.
    if (this.routedSpans.some(([a, b]) => start >= a && start < b)) return void this.d.log(`live: late words for a routed turn dropped: ${text}`);
    this.flushOut();
    const first = !this.deltas.length;
    this.deltas.push({ id: String(e.event_id ?? ""), text, start, end: Number(e.end_ms ?? 0), at: this.now() });
    this.armBackstop();
    if (first) {
      // What a stop said now can mean: the tasks running as the user started talking.
      this.turnTasks = new Set(this.activeTasks);
      this.turnQueued = this.queuedTasks.size > 0;
      this.bargeIn(); // the user is talking over a running task: the Mind pauses it
      if (!this.commandCap && this.listening) this.commandCap = setTimeout(() => this.closeMic(), this.d.commandMaxMs ?? 10_000);
    }
    if (this.micTimer) clearTimeout(this.micTimer); // still talking
    this.micTimer = null;
    this.schedulePartial();
    // Words no delegation takes were chat: Live answers those itself. (Not "when Live starts
    // talking": Live may answer before the last delta, and the user may talk over Tibby's tail.)
    this.armChat();
    // A decision that was waiting for its turn's last words.
    this.pump();
  }

  private armChat(): void {
    if (this.chatTimer) clearTimeout(this.chatTimer);
    this.chatTimer = setTimeout(() => {
      this.chatTimer = null;
      if (!this.pending.length) this.finishChatTurn();
    }, this.d.chatSettleMs ?? 2_500);
  }

  private schedulePartial(): void {
    if (this.partialTimer) clearTimeout(this.partialTimer);
    this.partialTimer = setTimeout(() => {
      this.partialTimer = null;
      const t = joinDeltas(this.deltas);
      // Not while the Mind's question is out: the current Mind takes any heard then as the answer.
      if (!t || t === this.lastPartial || this.pendingAsk) return;
      this.lastPartial = t;
      // Read-only prefetch only (screen, contacts, shortcut matching); the Mind never acts on it.
      this.d.send({ type: "heard", text: t, partial: true });
    }, this.d.partialMs ?? 150);
  }

  private onOutputDelta(e: any): void {
    const text = String(e.delta ?? "");
    if (!text || this.state !== "live") return;
    if (this.pendingConfirm && this.pendingConfirm.at === undefined) this.pendingConfirm.at = Number(e.start_ms ?? 0);
    if (!this.firstSpeechLogged) {
      this.firstSpeechLogged = true;
      this.d.log(`live: first speech ${this.now() - this.turnEndAt} ms after the turn was routed`);
    }
    this.out += text;
    if (this.outTimer) clearTimeout(this.outTimer);
    this.outTimer = setTimeout(() => this.flushOut(), this.d.outFlushMs ?? 800);
  }

  private flushOut(): void {
    if (this.outTimer) clearTimeout(this.outTimer);
    this.outTimer = null;
    const t = this.out.trim();
    this.out = "";
    if (t) {
      this.d.send({ type: "spoke", text: t });
      this.remember(`Tibby: ${t}`);
    }
  }

  private onDecision(e: any): void {
    const ev = e.event;
    if (ev?.type !== "decision.completed") return;
    const a = readAnswers(ev.decision?.answers);
    if (e.delegation_id) {
      const p = this.pending.find((x) => x.dg === e.delegation_id);
      if (!p || p.answers) return; // not ours, or already routed
      p.answers = a;
      p.decidedAt = this.now();
      return this.pump();
    }
    const src = String(e.source_event_id ?? "");
    if (e.source_event_type === "session.input_transcript.delta" && a.stop !== undefined) this.onStopScore(src, a.stop);
  }

  /** stop_now on the user's words: cancel at once, before the delegation's own decision. */
  private onStopScore(src: string, p: number): void {
    if (p < STOP_AT || this.stopSrc || this.state !== "live") return;
    // Only for words still in this turn: a late score for a turn already routed is stale.
    const d = this.deltas.find((x) => x.id === src);
    if (!d) return;
    // An earlier turn not yet sent ("Open Spotify. Stop the Spotify one."): the stop may be about it.
    if (this.pending.some((x) => x.offset <= d.start)) return;
    if (!this.activeTasks.size && !this.pendingConfirm) return; // nothing to stop
    // With tasks queued, cancelling the current one starts the next before a bare "stop" can clear
    // the queue: the barge-in pause holds it until the routed turn says which scope.
    if (this.turnQueued || this.queuedTasks.size) return;
    // A task that started after the user began talking isn't the one they meant.
    if ([...this.activeTasks].some((t) => !this.turnTasks.has(t))) return;
    this.stopSrc = src;
    // Only the task in progress: the rest of the words ("stop the alarm one") aren't in yet. A bare
    // "stop" also drops the queue once the turn is routed.
    this.d.log(`live: stop_now ${p} -> cancel now`);
    this.d.send({ type: "cancel", scope: "current" });
  }

  /** The confirmation that words at audio time `t` can answer: the one out, once Tibby has started
   *  asking it and the words come after that. */
  private confirmAt(t: number): string | undefined {
    const c = this.pendingConfirm;
    return c && c.at !== undefined && t >= c.at ? c.id : undefined;
  }

  /** The transcript has reached the delegation's end of speech: a delta reaches its offset, the
   *  next turn's words have started, or the transcriber has been quiet long enough to be done. */
  private caughtUp(p: Pending): boolean {
    const last = this.deltas.filter((d) => d.start < p.offset).pop();
    if (!last) return false;
    if (last.end >= p.offset - CAUGHT_UP_MS || this.deltas.some((d) => d.start >= p.offset)) return true;
    return this.now() - Math.max(...this.deltas.map((d) => d.at)) >= (this.d.settledMs ?? 400);
  }

  /** Sends decided turns to the Mind in speech order ("Open Spotify. Stop." never cancels first and
   *  launches after). A turn goes once its words have caught up; one whose words still haven't after
   *  holdMs is incomplete. A later turn skips an earlier undecided one only after orderMs. */
  private pump(): void {
    if (this.pumpTimer) clearTimeout(this.pumpTimer);
    this.pumpTimer = null;
    const now = this.now();
    let wait = false;
    for (const p of [...this.pending]) {
      if (!p.answers) {
        const later = this.pending.filter((q) => q.offset > p.offset && q.answers);
        if (!later.length) break;
        if (later.some((q) => now - (q.decidedAt ?? now) >= (this.d.orderMs ?? 1_500))) {
          // Never decided: it's dropped for good (its words with it), so it can't act after the later one.
          const words = this.take(p);
          this.d.log(`live: turn ${p.dg} never decided; dropped: ${joinDeltas(words)}`);
          continue;
        }
        wait = true;
        break;
      }
      if (this.caughtUp(p)) this.route(p, false);
      else if (now - (p.decidedAt ?? now) >= (this.d.holdMs ?? 1_500)) this.route(p, true);
      else {
        wait = true;
        break;
      }
    }
    if (wait) this.pumpTimer = setTimeout(() => this.pump(), 50);
    // Words left over once the queue is empty may be chat whose settle timer ran out meanwhile.
    else if (!this.pending.length && this.deltas.length && !this.chatTimer) this.armChat();
  }

  /** A routed turn: its words (deltas before the delegation's offset) go to the Mind as a frame. */
  private route(p: Pending, incomplete: boolean): void {
    if (!this.pending.includes(p)) return;
    const words = this.take(p);
    const stopHere = !!this.stopSrc && words.some((d) => d.id === this.stopSrc);
    if (stopHere) this.stopSrc = null;
    // The confirmation these words answer, by audio time now that everything is in: their start and
    // the delegation both come after Tibby started asking it. Otherwise none.
    const confirm = words[0] ? this.confirmAt(Math.min(words[0].start, p.offset)) : undefined;
    this.dispatch(p.dg, joinDeltas(words), p.answers ?? {}, false, confirm, incomplete, stopHere);
  }

  /** Takes a delegation off the queue with its words (deltas before its offset); later-arriving
   *  words in that span are dropped. */
  private take(p: Pending): Delta[] {
    this.pending = this.pending.filter((x) => x !== p);
    // An earlier delegation still waiting on its decision keeps the words before its own offset.
    const from = Math.max(-Infinity, ...this.pending.filter((x) => x.offset < p.offset).map((x) => x.offset));
    const mine = (d: Delta) => d.start >= from && d.start < p.offset;
    const words = this.deltas.filter(mine);
    this.deltas = this.deltas.filter((d) => !mine(d));
    this.routedSpans = [...this.routedSpans.slice(-7), [from, p.offset]];
    return words;
  }

  private finishChatTurn(): void {
    const words = this.deltas;
    const t = joinDeltas(words);
    this.deltas = [];
    this.resetTurn();
    if (!t) return;
    this.d.send({ type: "heard", text: t });
    this.remember(`User: ${t}`);
    // If Live didn't delegate a plain yes/no to an open confirmation (for instance because speech
    // overlapped), promote it once the transcript settles — still respecting audio timing so words
    // spoken before Tibby started asking never answer the confirmation.
    const confirmId = words[0] ? this.confirmAt(words[0].start) : undefined;
    if (confirmId && this.pendingConfirm?.id === confirmId) {
      const fb = typedFallback(t, true);
      if (fb === "confirm_yes" || fb === "confirm_no") {
        const ok = fb === "confirm_yes";
        this.d.log(`live: undelegated confirm reply -> ${fb}: ${t}`);
        this.pendingConfirm = null;
        this.d.send({ type: "confirm_reply", re: confirmId, ok, heard: t });
      }
    }
    this.endCommand();
  }

  private resetTurn(): void {
    if (this.partialTimer) clearTimeout(this.partialTimer);
    this.partialTimer = null;
    if (!this.deltas.length && this.chatTimer) clearTimeout(this.chatTimer);
    if (!this.deltas.length) this.chatTimer = null;
    this.lastPartial = "";
    if (!this.deltas.length) this.stopSrc = null;
  }

  /** One user turn with its route: the frame to the Mind, and Live's side of it. */
  /** `confirm`: the confirmation that was out when the turn began; it answers that one only. */
  /** `incomplete`: its words never caught up. `stopHere`: stop_now already cancelled on its words. */
  private dispatch(dg: string, text: string, a: Answers, typed: boolean, confirm: string | undefined, incomplete = false, stopHere = false): void {
    this.resetTurn();
    const route: Route = a.route ?? "new_task";
    this.turnEndAt = this.now();
    this.firstSpeechLogged = false;
    this.lastDg = dg;
    this.d.log(`live: ${typed ? "typed " : ""}turn ${dg} -> ${route}${a.difficulty === undefined ? "" : ` (difficulty ${a.difficulty})`}: ${text}`);
    if (text) this.remember(`User: ${text}`);
    // The Mind hears the words (as final) only for a turn that goes ahead: it may take them as the
    // answer to an open question.
    const hear = () => text && this.d.send({ type: "heard", text });
    const statusId = `st${++this.statusSeq}`;
    // A delegation with no words of the user's (Live acting on a typed turn's note, or noise) is
    // never a command.
    // A late answer never goes to a newer confirmation than the one the user heard.
    const confirmId = confirm && confirm === this.pendingConfirm?.id ? confirm : undefined;
    // Words begun before the confirmation now out can't answer it, whatever the route: a confirm or
    // amend route, or a request that reads like an answer (the Mind takes a short yes/no request as
    // the answer too). Live asks again. A real new request goes ahead.
    if (text && this.pendingConfirm && !confirmId && (route.startsWith("confirm_") || route === "amend" || (route === "new_task" && answerLike(text)))) {
      this.d.log(`live: "${text}" was said before confirmation ${this.pendingConfirm.id}; not sent`);
      this.endCommand();
      this.link?.send(liveEv.thinking(liveDg(dg), "That was said before your latest question. Nothing was done; ask the user that question again."));
      return;
    }
    const f = text ? routeFrame(route, { text, dg, difficulty: a.difficulty, confirmId, askId: this.pendingAsk?.id, statusId }) : null;
    // Words that never caught up ("stop" heard, "the alarm one" not yet): nothing acts on a part of
    // a command. A stop still stops the task in progress, never more.
    if (incomplete && f && f.type !== "status") {
      this.endCommand();
      this.d.log(`live: turn ${dg} incomplete ("${text}"): not acted on`);
      if (f.type === "cancel") {
        if (!stopHere) this.d.send({ type: "cancel", scope: "current", dg });
        return;
      }
      this.link?.send(liveEv.thinking(liveDg(dg), "You didn't catch all of that and nothing was done. Ask the user to say it again."));
      return;
    }
    if (!(incomplete && !f)) hear(); // a part of a chat turn isn't final either
    if (!f) {
      this.endCommand();
      // Nothing for the Mind: Live answers this itself (chat), or there was nothing to answer.
      const live = liveDg(dg);
      if (route === "chat" && text) this.link?.send(liveEv.thinking(live, "Nothing to do on the phone. Answer the user yourself, in a sentence."));
      // No automatic "on it" for nothing, and nothing happened: Live sometimes delegates with no
      // words from the user (it answered its own question once on the emulator).
      else this.link?.send(liveEv.thinking(live, text ? "" : "The user hasn't said anything. Nothing was done. Don't say anything happened; wait for the user."));
      return;
    }
    // Live's automatic "on it" gets its chance before quiet lines (which would cancel it) go out.
    this.quietUntil = this.now() + (this.d.ackDelayMs ?? DEFAULT_ACK_DELAY_MS) + 300;
    switch (f.type) {
      case "request":
        this.unclaimed = dg;
        break;
      case "amend":
        for (const t of this.activeTasks) this.taskDg.set(t, dg);
        break;
      case "confirm_reply":
        // Replies after a confirmation go to the delegation that answered it.
        if (this.pendingConfirm?.task) this.taskDg.set(this.pendingConfirm.task, dg);
        this.pendingConfirm = null;
        break;
      case "ask_reply":
        if (this.pendingAsk?.task) this.taskDg.set(this.pendingAsk.task, dg);
        this.pendingAsk = null;
        break;
      case "cancel":
        if (stopHere && f.scope === "current") {
          this.endCommand();
          return void this.d.log("live: cancel already sent by stop_now");
        }
        break;
      case "status": {
        const timer = setTimeout(() => this.statusCalls.delete(statusId), 2_000);
        this.statusCalls.set(statusId, { dg, timer });
        break;
      }
    }
    this.endCommand();
    this.d.send(f);
  }

  /** test_user_turn: typed text becomes the turn (Live never hears it). Standalone Decisions
   *  routes it; Live still speaks Tibby's lines. */
  private async typedTurn(text: string): Promise<void> {
    const wake = this.wakes;
    this.flushOut();
    this.bargeIn();
    const dg = `typed_${++this.typedSeq}`;
    const confirm = this.pendingConfirm?.id;
    this.link?.send(liveEv.thinking(null, `The user typed this; your backend already has it, so don't delegate it: ${text}`));
    let answers: unknown[] | null = null;
    try {
      answers = this.d.decide ? await this.d.decide(text, this.convo.slice(-6)) : null;
    } catch (e) {
      this.d.log(`live: typed turn decision failed: ${String(e)}`);
    }
    if (this.state !== "live" || wake !== this.wakes) return; // Tibby slept meanwhile
    const a = readAnswers(answers);
    if (!a.route) a.route = typedFallback(text, !!this.pendingConfirm);
    this.dispatch(dg, text, a, true, confirm);
  }

  private remember(line: string): void {
    this.convo = [...this.convo.slice(-11), line];
  }

  // ---------- push-to-talk ----------

  private openMic(): void {
    this.clearMic();
    this.listening = true;
    this.link?.setMic(true);
    this.d.log("listening");
    this.micCap = setTimeout(() => this.closeMic(), this.d.micMaxMs ?? 12_000);
  }

  /** The command is over: the mic closes shortly unless the user keeps talking or an answer is still owed. */
  private endCommand(): void {
    if (!this.listening || this.pendingConfirm || this.pendingAsk) return;
    if (this.micTimer) clearTimeout(this.micTimer);
    this.micTimer = setTimeout(() => this.closeMic(), this.d.micCloseMs ?? 1_500);
  }

  private closeMic(): void {
    this.clearMic();
    if (!this.listening) return;
    this.listening = false;
    this.link?.setMic(false);
    this.d.log("mic closed");
  }

  private clearMic(): void {
    for (const t of [this.micTimer, this.micCap, this.commandCap]) if (t) clearTimeout(t);
    this.micTimer = this.micCap = this.commandCap = null;
  }

  // ---------- sleeping ----------

  /** `sleep` from the Mind: Tibby goes idle, but the session stays warm (parked) for parkMs so the
   *  next press doesn't reconnect. */
  async sleep(): Promise<void> {
    if (this.state === "asleep") return;
    const wasStarting = this.state === "starting";
    this.state = "asleep";
    this.closeMic();
    this.clearTurnState();
    this.flushHeld();
    if (this.link) {
      this.parked = true;
      this.link.park?.(true);
      if (this.parkTimer) clearTimeout(this.parkTimer);
      this.parkTimer = setTimeout(() => void this.closeLink("idle"), this.d.parkMs ?? 30_000);
    }
    if (!wasStarting || this.link) this.d.send({ type: "asleep" });
  }

  /** Ends the session now (the Mouth is stopping). */
  async stop(): Promise<void> {
    await this.sleep();
    await this.closeLink("stopped", false);
    this.d.connect.dispose?.();
  }

  private unpark(): void {
    if (this.parkTimer) clearTimeout(this.parkTimer);
    this.parkTimer = null;
    this.parked = false;
    this.link?.park?.(false);
  }

  private async closeLink(why: string, prepareNext = true): Promise<void> {
    if (this.parkTimer) clearTimeout(this.parkTimer);
    this.parkTimer = null;
    const l = this.link;
    this.link = null;
    this.parked = false;
    this.forgetDelegations();
    if (!l) return;
    this.d.log(`live: closing the session (${why})`);
    try {
      l.send(liveEv.close());
      await l.close();
    } catch (e) {
      this.d.log(`live: close failed: ${String(e)}`);
    }
    if (prepareNext) this.d.connect.prepare?.(); // the next press starts from a pre-built offer
  }

  private onGone(reason: string): void {
    const l = this.link;
    if (!l) return; // our own close
    this.d.log(`live: session ended by the other side: ${reason}`);
    this.link = null;
    this.forgetDelegations();
    l.close().catch((e) => this.d.log(`live: close failed: ${String(e)}`)); // mic, peer, call audio
    this.parked = false;
    if (this.parkTimer) clearTimeout(this.parkTimer);
    this.parkTimer = null;
    if (this.state !== "asleep") void this.sleep();
    this.d.connect.prepare?.();
  }

  /** Delegation ids belong to one Live session; a new session starts with none. */
  private forgetDelegations(): void {
    this.taskDg.clear();
    this.sessionDgs.clear();
    this.unclaimed = null;
    this.lastDg = null;
  }

  private clearTurnState(): void {
    this.clearBackstop();
    this.resetTurn();
    this.deltas = [];
    this.stopSrc = null;
    this.routedSpans = [];
    if (this.pumpTimer) clearTimeout(this.pumpTimer);
    this.pumpTimer = null;
    this.pending = [];
    this.flushOut();
    for (const w of this.statusCalls.values()) clearTimeout(w.timer);
    this.statusCalls.clear();
    this.pendingConfirm = null;
    this.pendingAsk = null;
    this.quietQueue = [];
    if (this.quietTimer) clearTimeout(this.quietTimer);
    this.quietTimer = null;
  }

  private flushHeld(): void {
    const held = this.held;
    this.held = [];
    for (const m of held) if (m.type === "say" && typeof m.id === "string") this.d.send({ type: "say_done", re: m.id, spoken: false });
  }

  private armBackstop(): void {
    this.clearBackstop();
    this.backstop = setTimeout(() => {
      this.d.log("5 minutes with nothing heard and nothing from the hub: going to sleep");
      void this.sleep();
    }, this.d.backstopMs ?? 5 * 60_000);
  }

  private clearBackstop(): void {
    if (this.backstop) clearTimeout(this.backstop);
    this.backstop = null;
  }
}

// ---------- helpers ----------

/** Typed turns have no Live delegation: their lines go to Live with a null delegation id. */
function liveDg(dg: string | null): string | null {
  return dg && !dg.startsWith("typed_") ? dg : null;
}

/** Input transcript deltas -> the turn's text (deltas carry their own leading spaces). */
export function joinDeltas(ds: { text: string }[]): string {
  return ds.map((d) => d.text).join("").replace(/\s+/g, " ").trim();
}

/** A bare "stop" / "cancel" / "never mind" stops everything, the queued rest of a chained request
 *  too (seen on the emulator: "Stop" during "set an alarm, then turn on dark mode" left dark mode
 *  running). Anything more specific ("stop the alarm one") stops only the task in progress. */
export function cancelScope(text: string): "all" | "current" {
  const t = text.toLowerCase().replace(/[^a-z' ]+/g, " ").replace(/\s+/g, " ").trim();
  return /^((ok(ay)? |no )?(stop|cancel|never ?mind|forget it|quit|abort)( it| that| this| everything| all| all of it)?( please)?)$/.test(t) ? "all" : "current";
}

/** A typed turn's route when standalone Decisions isn't available. */
/** A short yes/no, which the Mind would take as a confirmation's answer even sent as a request. */
function answerLike(text: string): boolean {
  const t = text.toLowerCase().trim();
  return t.split(/\s+/).length <= 6 && /^(yes|yeah|yep|yup|sure|ok|okay|go ahead|do it|send it|please do|no|nope|nah|don'?t|not yet)\b/.test(t);
}

function typedFallback(text: string, confirming: boolean): Route {
  const t = text.toLowerCase().trim();
  if (/^(stop|cancel|never ?mind)\b/.test(t)) return "cancel";
  if (confirming) {
    if (/^(yes|yeah|yep|yup|sure|ok|okay|go ahead|send it|do it|please do|go for it)\b/.test(t) && !/\b(but|change|add|wait|hold on|not yet|don'?t|stop|cancel|no|nope|nah)\b/.test(t)) return "confirm_yes";
    if (/^(no|nah|nope|don'?t|not yet)\b/.test(t) && !/\b(change|add|instead|make it|say)\b/.test(t)) return "confirm_no";
    return "confirm_edit";
  }
  return "new_task";
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, Math.round(n)));
}
