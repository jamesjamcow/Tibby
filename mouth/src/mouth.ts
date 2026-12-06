// The Mouth's logic (CONTRACT.md v1 "Mouth" and "Sleeping", protocol v2 in mind/PROTOCOL-V2.md),
// independent of the voice vendor. Plain TypeScript, timers only: runs in Node tests and in React Native.
import type { Frame } from "./hub";
import type { VoiceFactory, VoiceMode, VoiceSession } from "./voice";

export interface MouthDeps {
  send(msg: Frame): void; // to the hub (goes to the Mind)
  voice: VoiceFactory;
  log(line: string): void;
  now?: () => number;
  /** Timeouts, in ms. */
  sayStartTimeoutMs?: number; // a say that never starts speaking -> say_done spoken:false
  sayMaxMs?: number; // a say that never finishes -> say_done
  backstopMs?: number; // 5 min with nothing heard and nothing from the hub -> sleep
  listenSettleMs?: number; // "listening" must last this long before a turn counts as over (mode flickers in pauses)
  sayStaleMs?: number; // a say not started this long after it arrived is dropped (say_done spoken:false)
  lineStaleMs?: number; // a v2 progress line not started this long after it arrived is not spoken (kept as context)
  micCloseMs?: number; // push-to-talk: silence after the last final user transcript before the mic closes
  micMaxMs?: number; // push-to-talk: the mic closes this long after a press even if nobody spoke
  commandMaxMs?: number; // push-to-talk: the mic closes this long after the command started, even if the room keeps talking
  responseMaxMs?: number; // a response with no response.done this long after it began counts as over
}

type State = "asleep" | "starting" | "live";
type Item =
  | { kind: "say"; id: string; text: string; queuedAt: number }
  | { kind: "correct"; text: string }
  /** v2 `progress` / `confirm_request` / `ask_request` lines: spoken in order, no say_started/say_done.
   *  `mic` reopens the microphone once the line has been spoken, for the user's answer.
   *  `queuedAt` (progress lines only) makes the line go stale after lineStaleMs. */
  | { kind: "line"; text: string; mic?: boolean; queuedAt?: number; ask?: string };

/** Bobby's tools (protocol v2), announced in `voice_caps`. */
export const V2_TOOLS = ["request", "amend", "cancel", "confirm", "status", "teach", "answer"];

export class Mouth {
  private state: State = "asleep";
  private session: VoiceSession | null = null;
  private held: Frame[] = []; // messages that arrive while the session is starting
  private queue: Item[] = [];
  private current: (Item & { started: boolean; dispatchedAt: number }) | null = null;
  private mode: VoiceMode = "listening";
  private typedTurns: { text: string; at: number }[] = [];
  private sayTimer: ReturnType<typeof setTimeout> | null = null;
  private backstop: ReturnType<typeof setTimeout> | null = null;
  private settle: ReturnType<typeof setTimeout> | null = null;
  private staleTimer: ReturnType<typeof setTimeout> | null = null;
  /** Push-to-talk: true from wake() until the user's command is over; heard is sent only then. */
  private listening = false;
  private micTimer: ReturnType<typeof setTimeout> | null = null;
  private micCap: ReturnType<typeof setTimeout> | null = null;
  private commandCap: ReturnType<typeof setTimeout> | null = null;
  /** Delay from a say arriving to Bobby starting to speak it, in ms (latest first). */
  readonly sayLatencies: number[] = [];
  // ---- protocol v2 (the voice model's tools are the input) ----
  /** The last raw user transcript (speech-to-text), sent with request/confirm_reply. */
  private lastHeard = "";
  /** Tasks the Mind reports as running/paused/waiting: speech then counts as a barge-in. */
  private activeTasks = new Set<string>();
  private pendingConfirm: { id: string; summary: string; task: string } | null = null;
  /** A question from the Mind waiting for the user. `heard` is the raw transcript since it was asked. */
  private pendingAsk: { id: string; task: string; heard: string; options?: string[] } | null = null;
  /** The last question the Mind closed, and whether the user had spoken to it by then. */
  private closedAsk: { id: string; spoken: boolean } | null = null;
  private statusCalls = new Map<string, { callId: string; timer: ReturnType<typeof setTimeout> }>();
  private statusSeq = 0;
  private lastBargeAt = 0;
  /** speech_started while Bobby was audible (maybe his own voice from the speaker): barge_in only if words follow. */
  private bargeHeldAt = 0;
  /** When Bobby last stopped speaking. */
  private quietAt = 0;
  /** What Bobby said lately, to tell his echo from the speaker apart from the user. */
  private recentSpoken: { text: string; at: number }[] = [];
  /** The latest speech started while Bobby was audible: only such speech can be his echo. */
  private speechOverBobby = false;
  private micClosedAt = 0;
  // ---- one response at a time (sessions with respond(), i.e. OpenAI Realtime) ----
  /** A response is active, or we asked for one and it hasn't finished yet. */
  private busy = false;
  private busyTimer: ReturnType<typeof setTimeout> | null = null;
  /** What our last response.create was for, in case the server turns it down. */
  private lastCreate: "line" | "reply" | null = null;
  /** A reply to start once the active response is done. skipIfSpoke: not if that response already spoke. */
  private replyWanted: { skipIfSpoke: boolean } | null = null;
  private readonly now: () => number;

  constructor(private readonly d: MouthDeps) {
    this.now = d.now ?? Date.now;
  }

  get status(): State {
    return this.state;
  }

  /** The app was opened (side button held): start a session, send `wake` once it is live, and
   *  listen for one command. While a session is live it reopens the mic for one more command. */
  async wake(): Promise<void> {
    if (this.state === "live") {
      this.openMic();
      // A new press: the Mind opens a listening window on every wake.
      this.sendCaps();
      this.d.send({ type: "wake" });
      this.armBackstop();
      return;
    }
    if (this.state !== "asleep") return;
    this.state = "starting";
    this.mode = "listening";
    try {
      const s = await this.d.voice({
        onConnect: () => {},
        onDisconnect: (reason) => this.onVoiceGone(reason),
        onUserTranscript: (t) => this.onUserTranscript(t),
        onAgentResponse: (t) => this.onAgentResponse(t),
        onModeChange: (m) => this.onModeChange(m),
        onError: (m) => this.onVoiceError(m),
        onToolCall: (name, args, callId) => this.onToolCall(name, args, callId),
        onSpeechStarted: () => this.onSpeechStarted(),
        onResponse: (e) => this.onResponse(e),
      });
      if (this.state !== "starting") {
        await s.end(); // slept while starting
        return;
      }
      this.session = s;
      this.state = "live";
      this.openMic();
      this.sendCaps();
      this.d.send({ type: "wake" });
      this.armBackstop();
      const held = this.held;
      this.held = [];
      for (const m of held) this.onHub(m);
      this.pump();
    } catch (e) {
      this.d.log(`could not start session: ${String(e)}`);
      this.state = "asleep";
      this.flushHeld();
    }
  }

  /** Every frame from the hub. */
  onHub(msg: Frame): void {
    if (this.state === "starting") {
      this.held.push(msg);
      return;
    }
    if (this.state === "asleep") {
      // Asleep: say nothing. A say is answered straight away; whisper/correct/hush/sleep ignored.
      if (msg.type === "say" && typeof msg.id === "string") this.d.send({ type: "say_done", re: msg.id, spoken: false });
      // Nobody can hear a question: answer it with nothing now, so the Mind goes on with its own
      // guess at once instead of waiting out its 30 s.
      if (msg.type === "ask_request" && typeof msg.id === "string") this.d.send({ type: "ask_reply", re: msg.id, option: 0, text: "", heard: "" });
      return;
    }
    this.armBackstop();
    const text = typeof msg.text === "string" ? msg.text : "";
    switch (msg.type) {
      case "whisper":
        if (text) this.session!.sendContextualUpdate(text);
        return;
      case "say":
        if (typeof msg.id !== "string") return;
        // No stale narration: only the newest line waits. Older queued (not yet sent) lines are dropped.
        this.dropQueuedSays("superseded");
        this.queue.push({ kind: "say", id: msg.id, text, queuedAt: this.now() });
        this.pump();
        this.armStale();
        return;
      case "correct":
        if (text) {
          this.queue.unshift({ kind: "correct", text }); // a correction goes before queued lines
          this.pump();
        }
        return;
      case "hush":
        this.hush();
        return;
      case "sleep":
        void this.sleep();
        return;
      case "test_user_turn": // test only: a typed user turn, since nobody can speak to the emulator
        if (text) {
          this.typedTurns.push({ text, at: this.now() });
          this.lastHeard = text;
          this.d.send({ type: "heard", text });
          this.session!.sendUserMessage(text);
          this.markBusy("reply"); // sendUserMessage asks for a response
        }
        return;
      // ---- protocol v2 (mind/PROTOCOL-V2.md) ----
      case "progress": {
        if (!text) return;
        const p = String(msg.priority ?? "when_idle");
        if (p === "silent") this.session!.sendContextualUpdate(`UPDATE: ${text}`);
        else {
          if (p === "interrupt") this.hush();
          this.queue.push({ kind: "line", text, queuedAt: this.now() });
          this.pump();
        }
        return;
      }
      case "confirm_request": {
        if (typeof msg.id !== "string") return;
        const summary = String(msg.summary ?? "");
        this.pendingConfirm = { id: msg.id, summary, task: String(msg.task ?? "") };
        this.session!.sendContextualUpdate(`CONFIRM id=${msg.id}: ${summary}. Ask the user if you should go ahead, then call confirm with id "${msg.id}" and their answer.`);
        // A Mind with the templated question ("Am I good to send?") sends it whole; an older one sends a summary.
        this.queue.unshift({ kind: "line", text: /\?\s*$/.test(summary) ? summary : `${summary.replace(/[.!?\s]+$/, "")}. Should I go ahead?` });
        this.openMic(); // the user has to be able to answer
        this.pump();
        return;
      }
      case "ask_closed":
        // The Mind stopped waiting (no answer in time, or the task was cancelled).
        if (this.pendingAsk && this.pendingAsk.id === msg.re) this.closeAsk();
        return;
      case "ask_request": {
        if (typeof msg.id !== "string") return;
        const question = String(msg.question ?? "");
        const options = Array.isArray(msg.options) ? msg.options.map(String) : [];
        if (!question) return;
        this.pendingAsk = { id: msg.id, task: String(msg.task ?? ""), heard: "", options: options.map(norm) };
        const numbered = options.map((o, i) => `${i + 1}) ${o}`).join("; ");
        this.session!.sendContextualUpdate(
          `QUESTION id=${msg.id}: ${question}${numbered ? ` Options: ${numbered}.` : ""} When the user replies, call answer with id "${msg.id}", the number of the option they chose (0 if they said something else) and what they said.`,
        );
        // The Mind sends the line to read, options included; the bare question is the fallback.
        this.queue.unshift({ kind: "line", text: typeof msg.say === "string" && msg.say ? msg.say : question, mic: true, ask: msg.id });
        this.openMic(); // the user may answer before the options are all read out
        this.pump();
        return;
      }
      case "task_update": {
        const id = String(msg.task ?? "");
        const st = String(msg.status ?? "");
        if (["running", "paused", "waiting_confirm", "waiting_answer"].includes(st)) this.activeTasks.add(id);
        else this.activeTasks.delete(id);
        // A confirmation ends with its task.
        const ended = ["cancelled", "done", "failed"].includes(st);
        if (ended && this.pendingConfirm && (!this.pendingConfirm.task || this.pendingConfirm.task === id)) this.pendingConfirm = null;
        // A question is over once its task is anything but waiting for the answer: the Mind gave
        // up on it and took its own guess. One asked before any task ends with `ask_closed`.
        if (this.pendingAsk?.task && this.pendingAsk.task === id && st !== "waiting_answer") this.closeAsk();
        return;
      }
      case "status_result": {
        const w = this.statusCalls.get(String(msg.re ?? ""));
        if (!w) return;
        clearTimeout(w.timer);
        this.statusCalls.delete(String(msg.re));
        this.toolReply(w.callId, JSON.stringify({ status: text || "Nothing running." }), true, false);
        return;
      }
      default:
        return; // unknown: ignore
    }
  }

  // ---------- v2: the voice model's tools ----------

  private sendCaps(): void {
    this.d.send({ type: "voice_caps", v: 2, tools: V2_TOOLS });
  }

  private onToolCall(name: string, args: Record<string, unknown>, callId: string): void {
    if (this.state !== "live" || !this.session) return;
    this.armBackstop();
    // A reply asked for here comes after the response that called the tool, and only if that
    // response said nothing yet: the model often acknowledges before it calls the tool.
    const reply = (o: object, respond: boolean, skipIfSpoke = true) => this.toolReply(callId, JSON.stringify(o), respond, skipIfSpoke);
    const text = typeof args.text === "string" ? args.text.trim() : "";
    this.d.log(`tool ${name}(${JSON.stringify(args)})`);
    switch (name) {
      case "request":
        if (!text) return reply({ error: "empty request" }, false);
        this.d.send({ type: "request", text, heard: this.lastHeard });
        return reply({ accepted: true, note: "Acknowledge in two or three words. The outcome comes later as an UPDATE; don't claim it." }, true);
      case "amend":
        if (!text) return reply({ error: "empty amend" }, false);
        this.d.send({ type: "amend", text, heard: this.lastHeard });
        return reply({ accepted: true }, true);
      case "cancel":
        this.d.send({ type: "cancel", scope: args.scope === "current" ? "current" : "all" });
        return reply({ accepted: true, note: "Say it's stopping. Don't say what happened until an UPDATE." }, true);
      case "confirm": {
        const id = typeof args.id === "string" && args.id ? args.id : this.pendingConfirm?.id;
        if (!id) return reply({ error: "nothing to confirm" }, false);
        // The Mind checks the raw transcript too: the voice model's yes alone isn't enough.
        this.d.send({ type: "confirm_reply", re: id, ok: args.answer === "yes", heard: this.lastHeard });
        this.pendingConfirm = null;
        return reply({ recorded: true, note: "Wait for the UPDATE before saying anything happened." }, false);
      }
      case "answer": {
        const ask = this.pendingAsk;
        const id = typeof args.id === "string" && args.id ? args.id : ask?.id;
        // A question the Mind has closed takes no answer: the words are a new request, so the
        // voice model gets a turn to send it even if it already spoke.
        // The Mind closed it after the user spoke: it already took that speech as the answer.
        if (id && id !== ask?.id && this.closedAsk?.id === id && this.closedAsk.spoken) {
          this.closedAsk = null; // once: the next call with this id is a new turn
          return reply({ recorded: true, note: "Bobby already has this answer. Say nothing about what happens next until an UPDATE." }, false);
        }
        if (!id || id !== ask?.id) return reply({ error: "no question is waiting for an answer; send what the user said with request" }, true, false);
        const option = Number.isInteger(args.option) ? Number(args.option) : 0;
        // The Mind reads the raw transcript first; the voice model's pick only stands in for it.
        this.d.send({ type: "ask_reply", re: id, option, text, heard: ask?.heard ?? "" });
        this.closeAsk(false);
        return reply({ recorded: true, note: "Say nothing about what happens next until an UPDATE." }, false);
      }
      case "status": {
        const id = `st${++this.statusSeq}`;
        const timer = setTimeout(() => {
          this.statusCalls.delete(id);
          reply({ status: "unknown right now" }, true, false);
        }, 2000);
        this.statusCalls.set(id, { callId, timer });
        this.d.send({ type: "status", id });
        return;
      }
      case "teach": {
        // Teaching by showing (mind/PROTOCOL-V2.md): the Mind has Hands watch what the user does.
        const action = args.action === "done" || args.action === "cancel" ? args.action : "start";
        this.d.send({ type: "teach", action, ...(text ? { text } : {}), heard: this.lastHeard });
        if (action === "start") return reply({ accepted: true, note: "Say 'Okay, show me. Tell me when you're done.' Then say nothing while they do it." }, true);
        if (action === "done") return reply({ accepted: true, note: "Say 'Got it.' and nothing more. What was learned comes as an UPDATE." }, true);
        return reply({ accepted: true, note: "Say you've dropped it." }, true);
      }
      default:
        return reply({ error: `unknown tool ${name}` }, false);
    }
  }

  /** The user started talking while a task runs: the Mind pauses it at the next step. While Bobby
   *  is audible the "speech" may be his own voice from the speaker, so it counts only once real
   *  words are transcribed. */
  private onSpeechStarted(): void {
    this.speechOverBobby = this.state === "live" && this.bobbyAudible();
    if (!this.canBarge()) return;
    if (this.bobbyAudible()) {
      this.bargeHeldAt = this.now();
      return;
    }
    this.bargeIn();
  }

  private canBarge(): boolean {
    return this.state === "live" && this.activeTasks.size > 0 && !this.pendingConfirm && !this.pendingAsk;
  }

  private bargeIn(): void {
    this.bargeHeldAt = 0;
    if (!this.canBarge()) return;
    const now = this.now();
    if (now - this.lastBargeAt < 2000) return;
    this.lastBargeAt = now;
    this.d.send({ type: "barge_in" });
  }

  /** Bobby is speaking, about to, or stopped under a second ago (echo tail). */
  private bobbyAudible(): boolean {
    return this.mode === "speaking" || this.settle !== null || this.busy || this.now() - this.quietAt < 1_000;
  }

  /** Speech that started while Bobby was audible and is the whole of a recent line, or 4+ of its
   *  words in a row. A short answer that shares words with the question ("go ahead") is not echo,
   *  and neither is one of the offered options. */
  private isEcho(t: string): boolean {
    if (!this.speechOverBobby) return false;
    const n = norm(t);
    if (this.pendingAsk?.options?.includes(n)) return false;
    const now = this.now();
    const long = n.split(" ").length >= 4;
    return n.length > 0 && this.recentSpoken.some((x) => now - x.at < 10_000 && (x.text === n || (long && x.text.includes(n))));
  }

  // ---------- one response at a time ----------

  /** Sessions with respond() never answer on their own; the Mouth starts every response. */
  private get gated(): boolean {
    return typeof this.session?.respond === "function";
  }

  /**
   * Drops the open question, and its line if it is still waiting to be read out. [byMind]: the
   * Mind closed it (remembered, so a late `answer` to it is told apart from new speech).
   */
  private closeAsk(byMind = true): void {
    const ask = this.pendingAsk;
    if (!ask) return;
    this.pendingAsk = null;
    if (byMind) this.closedAsk = { id: ask.id, spoken: !!ask.heard };
    this.queue = this.queue.filter((q) => !(q.kind === "line" && q.ask === ask.id));
  }

  private toolReply(callId: string, output: string, respond: boolean, skipIfSpoke: boolean): void {
    const s = this.session;
    if (!s) return;
    if (!this.gated) return s.toolResult(callId, output, respond);
    s.toolResult(callId, output, false);
    if (respond) this.wantReply(skipIfSpoke);
  }

  /** Let the model answer: now if no response is active, else once it is done. */
  private wantReply(skipIfSpoke: boolean): void {
    if (!this.gated || this.state !== "live") return;
    if (!this.busy) return this.startReply();
    this.replyWanted = { skipIfSpoke: (this.replyWanted?.skipIfSpoke ?? true) && skipIfSpoke };
  }

  private startReply(): void {
    this.replyWanted = null;
    this.session!.respond!();
    this.markBusy("reply");
  }

  private markBusy(kind: "line" | "reply"): void {
    if (!this.gated) return;
    this.busy = true;
    this.lastCreate = kind;
    this.armBusy();
  }

  private armBusy(): void {
    if (this.busyTimer) clearTimeout(this.busyTimer);
    this.busyTimer = setTimeout(() => {
      this.busyTimer = null;
      this.d.log("no response.done in time: treating the response as over");
      this.busy = false;
      this.afterResponse(false);
    }, this.d.responseMaxMs ?? 15_000);
  }

  private onResponse(e: { phase: "created" | "done"; id: string; status?: string; spoke?: boolean }): void {
    if (!this.gated || this.state !== "live") return;
    if (e.phase === "created") {
      this.busy = true;
      this.armBusy();
      return;
    }
    this.busy = false;
    if (this.busyTimer) clearTimeout(this.busyTimer);
    this.busyTimer = null;
    // Our line was cut off before a word played (the user started talking): say it once they're done.
    if (e.status === "cancelled" && this.lastCreate === "line") this.requeueCurrent();
    this.lastCreate = null;
    this.afterResponse(!!e.spoke);
  }

  private afterResponse(spoke: boolean): void {
    const w = this.replyWanted;
    this.replyWanted = null;
    if (w && !(w.skipIfSpoke && spoke)) return this.startReply();
    this.pump();
  }

  private onVoiceError(m: string): void {
    this.d.log(`voice error: ${m}`);
    if (!this.gated || this.state !== "live" || !/already has an active response/i.test(m)) return;
    // Our response.create came while another response was active and was dropped: retry after it.
    this.busy = true;
    this.armBusy();
    if (this.lastCreate === "line") this.requeueCurrent();
    else if (this.lastCreate === "reply") this.replyWanted = { skipIfSpoke: false };
    this.lastCreate = null;
  }

  /** The line sent to the agent hasn't started: put it back at the front of the queue. */
  private requeueCurrent(): void {
    const c = this.current;
    if (!c || c.started) return;
    this.current = null;
    if (this.sayTimer) clearTimeout(this.sayTimer);
    this.sayTimer = null;
    // A question that closed meanwhile isn't asked again.
    if (c.kind === "line" && c.ask && this.pendingAsk?.id !== c.ask) return;
    const { started: _s, dispatchedAt: _d, ...item } = c;
    this.queue.unshift(item as Item);
    this.armStale();
  }

  /** Stop audio now and drop queued lines; every say still gets its say_done. */
  hush(): void {
    if (this.state !== "live") return;
    this.session?.interrupt();
    this.replyWanted = null;
    this.finishCurrent(true);
    this.dropQueue();
  }

  async sleep(): Promise<void> {
    if (this.state === "asleep") return;
    const wasStarting = this.state === "starting";
    this.state = "asleep";
    this.clearBackstop();
    if (this.settle) clearTimeout(this.settle);
    this.settle = null;
    this.clearMicTimer();
    this.listening = false;
    for (const w of this.statusCalls.values()) clearTimeout(w.timer);
    this.statusCalls.clear();
    this.pendingConfirm = null;
    this.pendingAsk = null;
    this.busy = false;
    if (this.busyTimer) clearTimeout(this.busyTimer);
    this.busyTimer = null;
    this.replyWanted = null;
    this.lastCreate = null;
    this.bargeHeldAt = 0;
    this.recentSpoken = [];
    this.speechOverBobby = false;
    this.finishCurrent(true);
    this.dropQueue();
    this.flushHeld();
    const s = this.session;
    this.session = null;
    if (s) {
      try {
        await s.end();
      } catch (e) {
        this.d.log(`end failed: ${String(e)}`);
      }
    }
    if (!wasStarting || s) this.d.send({ type: "asleep" });
  }

  stop(): Promise<void> {
    return this.sleep();
  }

  // ---------- voice events ----------

  private onUserTranscript(text: string): void {
    const t = text.trim();
    if (!/[\p{L}\p{N}]/u.test(t)) return; // "..." and other noise-only transcripts
    // Bobby's own line picked up from the speaker: not the user.
    if (this.isEcho(t)) {
      this.d.log(`echo of Bobby, ignored: ${t}`);
      return;
    }
    this.lastHeard = t;
    if (this.pendingAsk) this.pendingAsk.heard = `${this.pendingAsk.heard} ${t}`.trim();
    // New words after a question closed are a new turn, never its late answer.
    this.closedAsk = null;
    // A typed test turn may be echoed back as a transcript: it was already sent as heard.
    const i = this.typedTurns.findIndex((x) => x.text === t && this.now() - x.at < 10_000);
    if (i >= 0) {
      this.typedTurns.splice(i, 1);
      return;
    }
    // Real words after speech that started while Bobby talked: that was the user, not his echo.
    if (this.bargeHeldAt && this.now() - this.bargeHeldAt < 15_000) this.bargeIn();
    if (!this.listening) {
      this.d.log(`mic closed: not sent as heard: ${t}`);
      // The tail of a command the mic's time cap cut off still gets an answer; later room talk doesn't.
      if (this.now() - this.micClosedAt < 3_000) this.wantReply(false);
      return; // push-to-talk: one command per press
    }
    this.armBackstop();
    this.d.send({ type: "heard", text: t });
    // The command is over after this much silence; another final transcript restarts the wait.
    if (this.micTimer) clearTimeout(this.micTimer);
    this.micTimer = setTimeout(() => this.closeMic(), this.d.micCloseMs ?? 1_800);
    // ...and at most this long after it started, however much the room keeps talking.
    if (!this.commandCap) this.commandCap = setTimeout(() => this.closeMic(), this.d.commandMaxMs ?? 6_000);
    // With respond() the model answers only real words, and after the active response (onResponse
    // puts back a line the user cut off).
    if (this.gated) return this.wantReply(false);
    // The user spoke before our line started: the agent's next turn answers the user, not
    // the line. Put the line back at the front and send it again once that answer is over.
    const c = this.current;
    if (c && !c.started) {
      this.current = null;
      if (this.sayTimer) clearTimeout(this.sayTimer);
      this.sayTimer = null;
      // A question that closed meanwhile isn't asked again.
      if (c.kind === "line" && c.ask && this.pendingAsk?.id !== c.ask) return;
      const { started: _s, dispatchedAt: _d, ...item } = c;
      this.queue.unshift(item as Item);
      // Re-sent when the answer ends (mode -> listening), or after a while if no answer comes.
      this.setSayTimer(this.d.sayStartTimeoutMs ?? 8_000);
      this.armStale(); // still dropped if it hasn't started within sayStaleMs of arriving
    }
  }

  private onAgentResponse(text: string): void {
    const t = text.trim();
    if (!t) return;
    const now = this.now();
    this.recentSpoken = [...this.recentSpoken.filter((x) => now - x.at < 10_000), { text: norm(t), at: now }];
    this.d.send({ type: "spoke", text: t });
  }

  private onModeChange(mode: VoiceMode): void {
    if (this.settle) clearTimeout(this.settle);
    this.settle = null;
    const ms = this.d.listenSettleMs ?? 600;
    if (mode === "listening" && ms > 0 && this.mode === "speaking") {
      // A short pause inside one turn also reports "listening": wait until it lasts.
      this.settle = setTimeout(() => {
        this.settle = null;
        this.applyMode("listening");
      }, ms);
      return;
    }
    this.applyMode(mode);
  }

  private applyMode(mode: VoiceMode): void {
    if (this.state !== "live") return;
    this.mode = mode;
    const c = this.current;
    if (mode === "speaking" && c && !c.started) {
      c.started = true;
      if (c.kind === "say") {
        const ms = this.now() - c.queuedAt;
        this.sayLatencies.unshift(ms);
        this.d.log(`say ${c.id} started after ${ms} ms`);
        this.d.send({ type: "say_started", re: c.id });
      }
      this.setSayTimer(this.d.sayMaxMs ?? 30_000);
    } else if (mode === "listening") {
      this.quietAt = this.now();
      if (c && c.started) {
        this.finishCurrent(true);
        // A question was just read out: (re)open the mic so its time limits start now, not when
        // the question arrived. Reading four options can take longer than the limit itself.
        if (c.kind === "line" && c.mic && this.pendingAsk) this.openMic();
      }
      this.pump();
    }
  }

  private onVoiceGone(reason: string): void {
    if (this.state === "asleep") return; // our own end()
    this.d.log(`session ended by the other side: ${reason}`);
    this.session = null;
    void this.sleep();
  }

  // ---------- the say queue ----------

  /** Send the next queued line to the agent when nothing is being spoken. */
  private pump(): void {
    if (this.state !== "live" || this.current || this.mode === "speaking") return;
    if (this.busy || this.replyWanted) return; // one response at a time; a reply to the user goes first
    this.dropStale();
    const next = this.queue.shift();
    if (!next) return;
    this.current = { ...next, started: false, dispatchedAt: this.now() };
    this.session!.speak(next.kind === "correct" ? `Quick correction: ${next.text}` : next.text);
    this.markBusy("line");
    // A say must start within sayStaleMs of arriving, or it is dropped as stale.
    let ms = this.d.sayStartTimeoutMs ?? 8_000;
    if (next.kind === "say") ms = Math.min(ms, Math.max(0, next.queuedAt + this.staleMs() - this.now()));
    this.setSayTimer(ms);
  }

  private staleMs(): number {
    return this.d.sayStaleMs ?? 4_000;
  }

  /** Queued says (not yet sent to the agent) older than sayStaleMs get say_done spoken:false.
   *  Progress lines older than lineStaleMs aren't spoken; the voice model still gets them as context,
   *  so it can answer if the user asks. */
  private dropStale(): void {
    const now = this.now();
    const lineMs = this.d.lineStaleMs ?? 15_000;
    this.queue = this.queue.filter((it) => {
      if (it.kind === "line" && it.queuedAt !== undefined && now - it.queuedAt >= lineMs) {
        this.d.log(`line dropped: not started ${now - it.queuedAt} ms after it arrived: ${it.text}`);
        this.session?.sendContextualUpdate(`UPDATE: ${it.text}`);
        return false;
      }
      if (it.kind !== "say" || now - it.queuedAt < this.staleMs()) return true;
      this.d.log(`say ${it.id} dropped: not started ${now - it.queuedAt} ms after it arrived`);
      this.d.send({ type: "say_done", re: it.id, spoken: false });
      return false;
    });
  }

  private dropQueuedSays(why: string): void {
    this.queue = this.queue.filter((it) => {
      if (it.kind !== "say") return true;
      this.d.log(`say ${it.id} dropped: ${why}`);
      this.d.send({ type: "say_done", re: it.id, spoken: false });
      return false;
    });
  }

  /** Wake up when the oldest queued say goes stale, even if nothing else happens. */
  private armStale(): void {
    if (this.staleTimer) clearTimeout(this.staleTimer);
    this.staleTimer = null;
    const says = this.queue.filter((it) => it.kind === "say") as { queuedAt: number }[];
    if (!says.length) return;
    const due = Math.min(...says.map((it) => it.queuedAt)) + this.staleMs() - this.now();
    this.staleTimer = setTimeout(() => {
      this.staleTimer = null;
      if (this.state !== "live") return;
      this.dropStale();
      this.pump();
      this.armStale();
    }, Math.max(0, due) + 1);
  }

  // ---------- push-to-talk ----------

  private openMic(): void {
    this.clearMicTimer();
    this.listening = true;
    this.session?.setMicMuted(false);
    this.d.log("listening");
    // Hard caps, so a noisy room can't keep the mic open.
    this.micCap = setTimeout(() => this.closeMic(), this.d.micMaxMs ?? 12_000);
  }

  private closeMic(): void {
    this.clearMicTimer();
    if (!this.listening) return;
    this.listening = false;
    this.micClosedAt = this.now();
    this.session?.setMicMuted(true);
    this.d.log("mic closed");
  }

  private clearMicTimer(): void {
    if (this.micTimer) clearTimeout(this.micTimer);
    this.micTimer = null;
    if (this.micCap) clearTimeout(this.micCap);
    this.micCap = null;
    if (this.commandCap) clearTimeout(this.commandCap);
    this.commandCap = null;
  }

  private finishCurrent(spokenIfStarted: boolean): void {
    const c = this.current;
    this.current = null;
    if (this.sayTimer) clearTimeout(this.sayTimer);
    this.sayTimer = null;
    if (!c || c.kind !== "say") return;
    this.d.send(c.started && spokenIfStarted ? { type: "say_done", re: c.id } : { type: "say_done", re: c.id, spoken: false });
  }

  private dropQueue(): void {
    for (const it of this.queue) if (it.kind === "say") this.d.send({ type: "say_done", re: it.id, spoken: false });
    this.queue = [];
    if (this.staleTimer) clearTimeout(this.staleTimer);
    this.staleTimer = null;
  }

  private flushHeld(): void {
    const held = this.held;
    this.held = [];
    for (const m of held) if (m.type === "say" && typeof m.id === "string") this.d.send({ type: "say_done", re: m.id, spoken: false });
  }

  private setSayTimer(ms: number): void {
    if (this.sayTimer) clearTimeout(this.sayTimer);
    this.sayTimer = setTimeout(() => {
      this.d.log("say timed out");
      this.finishCurrent(true);
      this.pump();
    }, ms);
  }

  // ---------- 5 minute backstop ----------

  private armBackstop(): void {
    this.clearBackstop();
    this.backstop = setTimeout(() => {
      this.d.log("5 minutes with nothing heard and nothing from the hub: ending the session");
      void this.sleep();
    }, this.d.backstopMs ?? 5 * 60_000);
  }

  private clearBackstop(): void {
    if (this.backstop) clearTimeout(this.backstop);
    this.backstop = null;
  }
}

/** Lower case words only, for comparing transcripts. */
function norm(t: string): string {
  return t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}
