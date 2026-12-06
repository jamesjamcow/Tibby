// Runs one sub-goal: direct shortcut acts first, then grounded multi-action batches from the exec
// model with every action's `expect` checked in code, escalation to the vision model when stuck,
// and a `done_when` check (code first; then a Decisions predicate, or the cheap check model when
// Decisions isn't there or fails) before anything counts as done.

import type { Check, DoneWhen, HandsAct, ModelFn, Msg, Risk, SubgoalSpec, Target } from "./types";
import { CHECK_SCHEMA, ESCALATE_SCHEMA, EXEC_SCHEMA } from "./prompts";
import { checkScreen, describeCompact, doneInCode, findNode, fingerprint, nodeLabel, opensOnly, settling, stableTarget, unreadable, type DoneCtx } from "./screen";
import { cleanQuestion, type Question } from "./ask";
import { DONE_QUESTION, STUCK_AFTER, STUCK_AT, STUCK_EVERY, STUCK_QUESTION, doneVerdict, type DecideFn } from "./decisions";
import type { Profile } from "./difficulty";

export type ActResult = { ok: boolean; error?: string; why?: string; app?: string; screen: Msg | null };

/** One step of a successful grounded run, with a stable target: what a recipe replays. */
export type TraceStep = { act: HandsAct; expect: Check; label: string };

/** How a question to the user ended: something to note and carry on with, or the task changed under us. */
export type AskOutcome = { kind: "note"; note: string } | { kind: "cancelled" } | { kind: "amended" };

export type ExecDeps = {
  model: ModelFn;
  log: (l: string) => void;
  systems: { exec: string; escalate: string; check: string };
  readScreen(opts?: { image?: boolean }): Promise<Msg | null>;
  act(a: HandsAct, opts: { fast: boolean }): Promise<ActResult>;
  narrate(text: string): void;
  /** Waits while paused (barge-in); "cancelled" when the task was stopped. */
  gate(): Promise<"go" | "cancelled">;
  /** Asks the user before an irreversible action the sub-goal didn't announce. */
  confirm(summary: string): Promise<boolean>;
  /** Asks the user a question the screen raised. Always comes back with something to go on. */
  ask(q: Question): Promise<AskOutcome>;
  /** False once this task has used its questions: the model is told to decide by itself. */
  canAsk(): boolean;
  /** Escalations left for this task; take() uses one. */
  escalations: { left(): number; take(): void };
  counters: { exec: number; escalate: number; check: number; decide?: number };
  /** Standalone Decisions: the done check and the stuck check. Absent: the check model, no stuck check. */
  decide?: DecideFn;
  /** True once this task has spent enough that a hard task's executor goes back to the cheap model. */
  pricey?: () => boolean;
  /** Races a wait against the task being cancelled (null when cancelled first). */
  race<T>(p: Promise<T>): Promise<T | null>;
};

export type SubgoalRun = {
  spec: SubgoalSpec;
  taskGoal: string;
  /** Facts carried forward between sub-goals ("Sarah proposed 3pm"). */
  scratch: string[];
  /** The user already confirmed this sub-goal's irreversible step. */
  confirmed: boolean;
  /** Most actions for this sub-goal. */
  budget: number;
  /** A taught sub-goal nothing has been done for yet: the screen can't already show it finished. */
  mustAct?: boolean;
  /** Answers the user gave to earlier questions ("Which Alex? -> Alex Kim"), so they aren't asked again. */
  known?: string[];
  /** Text Bobby itself put on the screen during this task: replacing that loses nothing of the user's. */
  wrote?: string[];
  /** From the request's difficulty score: the executor's effort and model. Absent: the defaults. */
  profile?: Profile | null;
  /** The executor's first turn here also sees a screenshot (a hard task's first grounded step). */
  shotFirst?: boolean;
};

export type SubgoalResult =
  | { ok: true; trace: TraceStep[]; how: "already" | "direct" | "grounded" | "recipe" | "script" }
  | { ok: false; cancelled?: boolean; reason: string; say: string; replan?: SubgoalSpec[]; degrade?: boolean; /** The app this step needs isn't on the phone. */ missingApp?: string };

const MAX_BATCH = 4;
/** A screen that is still loading is read again this many times, this far apart, before a done check. */
const SETTLE_TRIES = 3;
const SETTLE_MS = 700;
/** One pause while a direct sub-goal's screen settles (see SubgoalSpec.settleMs). */
const SETTLE_STEP_MS = 700;
/** Words in a task that ask for existing text to be changed, so replacing it is what the user wants. */
const CHANGE_RE = /\b(change|replace|edit|update|rewrite|overwrite|rename|delete|remove|clear|erase|fix|correct)\b/i;
export const IRREVERSIBLE_LABEL = /^\s*(send|send sms|send message|post|publish|pay|buy|purchase|place order|delete|remove|call|submit|confirm purchase)\b/i;

export class Executor {
  /** Numbers each grounded run, for its chain key on the Responses WebSocket. */
  private runs = 0;
  /** The screen the last done check looked at, after waiting for it to load. */
  private lastSettled: Msg | null = null;
  /** The screen the last settle ended on: already waited for, so not waited for again. */
  private waitedOn: Msg | null = null;
  constructor(private d: ExecDeps) {}

  /**
   * Is the sub-goal finished on this screen? A screen that is still loading is given a moment
   * first. Code decides when its check alone proves it; otherwise (code can't tell, or its check
   * holds but proves too little) the cheap model check needs to see the goal state on screen.
   */
  async isDone(dw: DoneWhen, screen: Msg | null, actApp?: string, ctx: DoneCtx = {}): Promise<string | null> {
    if (!opensOnly(dw, ctx)) screen = await this.settle(screen);
    this.lastSettled = screen;
    const why = doneInCode(dw, screen, actApp, ctx);
    if (why !== "unknown" && why !== "weak") return why;
    if (!screen) return "no screen";
    const lines = [`Step: ${dw.describe}`];
    if (ctx.goal && ctx.goal !== dw.describe) lines.push(`Sub-goal: ${ctx.goal}`);
    if (ctx.task) lines.push(`Whole task: ${ctx.task}`);
    lines.push(`Today: ${new Date().toDateString()}`);
    if (why === "weak") {
      const found = [dw.app && `${dw.app} in front`, dw.text_present?.length && `"${dw.text_present.join('" or "')}" visible`, dw.text_absent?.filter(Boolean).length && `"${dw.text_absent.join('", "')}" gone`, dw.field && `a field holding "${dw.field.value}"`].filter(Boolean);
      lines.push(`What a simple check found on screen: ${found.join(", ")}. That alone may not prove the step is finished.`);
    }
    if (this.d.decide) {
      const v = await this.decideDone(dw, screen, lines);
      if (v === "cancelled") return "cancelled";
      if (v !== "none") return "done" in v ? null : v.why;
      // Decisions failed, or stayed unsure: the check model decides, on the newest screen read. The
      // simple check's finding was about the earlier screen, so it doesn't go with a newer one.
      if (this.lastSettled && this.lastSettled !== screen) {
        screen = this.lastSettled;
        const i = lines.findIndex((l) => l.startsWith("What a simple check found"));
        if (i >= 0) lines.splice(i, 1);
      }
    }
    this.d.counters.check += 1;
    const r = await this.d.race(this.d.model({
      purpose: "check",
      role: "check",
      system: this.d.systems.check,
      user: `${lines.join("\n")}\n\nCurrent screen:\n${describeCompact(screen)}`,
      schema: CHECK_SCHEMA,
      maxTokens: 200,
      timeoutMs: 10_000,
    }));
    if (!r) return "cancelled";
    if (r.json?.done === true) return null;
    return r.json ? `not done: ${r.json.why}` : "check failed";
  }

  /**
   * The done check as a Decisions predicate over the step and the compact screen; a screenshot is
   * added once only when the text leaves it unsure. "done", a reason it isn't, "cancelled", or
   * "none" when Decisions gave no usable answer (the check model decides then).
   */
  private async decideDone(dw: DoneWhen, screen: Msg, lines: string[]): Promise<{ done: true } | { why: string } | "cancelled" | "none"> {
    const decide = this.d.decide!;
    const json = { step: dw.describe, ...(dw.app ? { app: dw.app } : {}), ...(dw.text_present?.length ? { text_present: dw.text_present } : {}), ...(dw.text_absent?.filter(Boolean).length ? { text_absent: dw.text_absent } : {}), ...(dw.field ? { field: dw.field } : {}) };
    const ask = async (s: Msg, image?: string): Promise<number | undefined | "cancelled"> => {
      this.d.counters.decide = (this.d.counters.decide ?? 0) + 1;
      // The simple check's finding was about `screen`; a newer read goes without it.
      const said = s === screen ? lines : lines.filter((l) => !l.startsWith("What a simple check found"));
      const r = await this.d.race(decide({ purpose: "done", questions: [DONE_QUESTION], text: `${said.join("\n")}\n\nCurrent screen:\n${describeCompact(s)}`, json, ...(image ? { image } : {}) }));
      if (!r) return "cancelled";
      return r.answers.subgoal_done?.probability;
    };
    const p = await ask(screen);
    if (p === "cancelled") return "cancelled";
    const v = doneVerdict(p);
    if (v === null) return "none";
    if (v === "yes") return { done: true };
    if (v === "no") return { why: `not done (Decisions ${p!.toFixed(2)})` };
    // Unsure from the text alone: one look at the screen itself.
    const shot = await this.d.readScreen({ image: true });
    const image = typeof shot?.image === "string" ? shot.image : "";
    // Whatever came back is the newest screen, for the check model too, image or not.
    if (shot) this.lastSettled = shot;
    if (!shot || !image) return "none";
    const p2 = await ask(shot, image);
    if (p2 === "cancelled") return "cancelled";
    // The same bar with the screenshot; still unsure: the check model decides.
    const v2 = doneVerdict(p2);
    if (v2 === "yes") return { done: true };
    if (v2 === "no") return { why: `not done (Decisions ${p2!.toFixed(2)} with a screenshot)` };
    return "none";
  }

  /** Waits (on the phone) while the screen looks like it is still loading; returns the screen after. */
  private async settle(screen: Msg | null): Promise<Msg | null> {
    if (screen && screen === this.waitedOn) return screen;
    for (let i = 0; i < SETTLE_TRIES && screen && settling(screen); i++) {
      if ((await this.d.gate()) === "cancelled") break;
      const r = await this.d.act({ do: "wait", ms: SETTLE_MS }, { fast: true });
      screen = r.screen ?? (await this.d.readScreen()) ?? screen;
    }
    this.waitedOn = screen;
    return screen;
  }

  /** Runs a shortcut's deterministic acts, then checks done_when. */
  async runDirect(run: SubgoalRun): Promise<SubgoalResult> {
    const spec = run.spec;
    let screen: Msg | null = null;
    let app: string | undefined;
    for (const [i, a] of (spec.direct ?? []).entries()) {
      if ((await this.d.gate()) === "cancelled") return { ok: false, cancelled: true, reason: "cancelled", say: "" };
      if (i === 0 && spec.say) this.d.narrate(spec.say);
      const res = await this.d.act(a, { fast: i > 0 });
      if (!res.ok) {
        // An app that isn't on the phone can't be found by looking harder at the screen.
        if (a.do === "launch" && res.error === "not_found" && a.app) {
          this.d.log(`exec: ${a.app} is not on this phone`);
          return { ok: false, reason: `${a.app} is not installed`, say: "", missingApp: a.app };
        }
        const degrade = res.error === "bad_request" || (a.do === "open" && res.error === "not_found");
        this.d.log(`exec: direct ${a.do} failed (${res.error}${res.why ? `/${res.why}` : ""})${degrade ? ", falling back to the screen" : ""}`);
        return { ok: false, reason: `direct ${a.do} failed: ${res.error}`, say: "", degrade: true };
      }
      screen = res.screen;
      app = res.app;
      // Hands opened the app it knows by that name and says which one is in front. Its package is
      // the check from here on: the Mind's own idea of the name ("Weather") may not match the id.
      if (a.do === "launch" && spec.done_when.app && app && !/launcher|systemui|^android$/i.test(app)) spec.done_when = { ...spec.done_when, app };
    }
    const ctx: DoneCtx = { goal: spec.goal, task: run.taskGoal };
    let why = await this.isDone(spec.done_when, screen, app, ctx);
    // An app that is still loading (Maps right after an open shows 2 nodes) gets a moment. The
    // pause is Hands' own `wait`, which also returns the settled screen.
    const settleUntil = Date.now() + (spec.settleMs ?? 0);
    while (why !== null && why !== "cancelled" && Date.now() < settleUntil) {
      if ((await this.d.gate()) === "cancelled") return { ok: false, cancelled: true, reason: "cancelled", say: "" };
      const res = await this.d.act({ do: "wait", ms: SETTLE_STEP_MS }, { fast: true });
      if (!res.ok) break;
      if (res.screen) {
        screen = res.screen;
        app = res.app ?? res.screen.app;
      }
      why = await this.isDone(spec.done_when, screen, app, ctx);
    }
    if (why === "cancelled") return { ok: false, cancelled: true, reason: "cancelled", say: "" };
    if (why === null) return { ok: true, trace: [], how: "direct" };
    this.d.log(`exec: direct acts ran but "${spec.done_when.describe}" isn't true yet (${why})`);
    return { ok: false, reason: why, say: "", degrade: true };
  }

  /** Grounded loop: exec-model batches with per-action checks, escalation when stuck. */
  async runGrounded(run: SubgoalRun, history: string[]): Promise<SubgoalResult> {
    const spec = run.spec;
    const trace: TraceStep[] = [];
    let steps = 0;
    let mismatches = 0;
    let modelFails = 0;
    let blind = 0;
    let escalatedHere = 0;
    let launchMisses = 0;
    // A run the user steered isn't a recipe: next time the screen may offer different choices.
    let asked = false;
    const done = (): SubgoalResult => ({ ok: true, trace: asked ? [] : trace, how: "grounded" });
    // Improvising around a taught skill: its check came from one demo, so only the model check can pass it.
    const ctx: DoneCtx = { goal: spec.goal, task: run.taskGoal, strict: !!spec.guide };
    // The screen the model check last said isn't finished: not asked again until the screen changes.
    let refuted = "";
    // This run's executor turns continue one response on the Responses WebSocket.
    const chain = `exec-${++this.runs}`;
    let shotFirst = !!run.shotFirst;
    let stuckAt = STUCK_AFTER;
    /** Done in code, or (when code's check holds but proves too little) by the model check. */
    const finished = async (s: Msg): Promise<{ done: boolean; screen: Msg }> => {
      const code = doneInCode(spec.done_when, s, undefined, ctx);
      if (code === null) return { done: true, screen: s };
      if (code !== "weak" || fingerprint(s) === refuted) return { done: false, screen: s };
      this.lastSettled = null;
      const why = await this.isDone(spec.done_when, s, undefined, ctx);
      const seen = this.lastSettled ?? s;
      if (why === null) return { done: true, screen: seen };
      if (why !== "cancelled") {
        refuted = fingerprint(seen);
        history.push(`not finished yet: ${why}`);
      }
      return { done: false, screen: seen };
    };
    while (steps < run.budget) {
      if ((await this.d.gate()) === "cancelled") return { ok: false, cancelled: true, reason: "cancelled", say: "" };
      const unreadableNow = (s: Msg | null) => !!s && unreadable(s);
      let screen = await this.d.race(this.d.readScreen());
      if ((await this.d.gate()) === "cancelled") return { ok: false, cancelled: true, reason: "cancelled", say: "" };
      if (!screen) {
        if (++blind >= 3) return { ok: false, reason: "no screen", say: "I can't see the phone's screen right now, so I've stopped." };
        continue;
      }
      if (screen.locked) return { ok: false, reason: "locked", say: "Your phone is locked, so I can't do that. Unlock it and ask me again." };
      if (settling(screen)) screen = (await this.settle(screen)) ?? screen;
      if (!(run.mustAct && steps === 0)) {
        const f = await finished(screen);
        if (f.done) return done();
        screen = f.screen;
      }
      if ((await this.d.gate()) === "cancelled") return { ok: false, cancelled: true, reason: "cancelled", say: "" };

      // Many actions in and still not done: a cheap check whether this is going anywhere, so a
      // sub-goal going in circles escalates now rather than after its whole budget.
      if (this.d.decide && steps >= stuckAt && mismatches < 2 && this.d.escalations.left() > 0 && !this.d.pricey?.() && !unreadableNow(screen)) {
        stuckAt = steps + STUCK_EVERY;
        if ((await this.isStuck(run, history, screen)) === "cancelled") return { ok: false, cancelled: true, reason: "cancelled", say: "" };
        if (history[history.length - 1]?.startsWith("a progress check")) mismatches = 2;
      }

      const stuck = mismatches >= 2 || unreadableNow(screen);
      let reply: any = null;
      let escalated = false;
      if (stuck) {
        if (this.d.escalations.left() <= 0) {
          return { ok: false, reason: "stuck", say: unreadableNow(screen) ? "I can't read this screen well enough to do that, so I've stopped." : "I keep getting stuck on this screen, so I've stopped." };
        }
        this.d.escalations.take();
        escalatedHere += 1;
        escalated = true;
        const shot = (await this.d.readScreen({ image: true })) ?? screen;
        screen = shot;
        this.d.counters.escalate += 1;
        const r = await this.d.race(this.d.model({
          purpose: "escalate",
          role: "escalate",
          system: this.d.systems.escalate,
          user: this.input(run, history, screen, mismatches >= 2 ? "The executor's last actions didn't do what it expected." : "The element list has nothing readable."),
          schema: ESCALATE_SCHEMA,
          images: typeof screen.image === "string" && screen.image ? [screen.image] : undefined,
          maxTokens: 3000,
          timeoutMs: 30_000,
        }));
        if (!r) return { ok: false, cancelled: true, reason: "cancelled", say: "" };
        reply = r.json;
        mismatches = 0;
        if (reply?.status === "replan" && Array.isArray(reply.replan) && reply.replan.length) {
          const replan = reply.replan.map(toSpec);
          history.push(`escalation re-planned this step into: ${replan.map((s: SubgoalSpec) => s.goal).join("; ")}`);
          return { ok: false, reason: "replan", say: "", replan };
        }
        if (reply?.status === "failed") return { ok: false, reason: "escalation gave up", say: String(reply.say || "I couldn't find a way to do that, so I've stopped.") };
      } else {
        // A hard task's first turn also sees the screen itself, instead of failing to read it first.
        let image: string | undefined;
        if (shotFirst) {
          shotFirst = false;
          const shot = await this.d.readScreen({ image: true });
          if (shot && typeof shot.image === "string" && shot.image) {
            image = shot.image;
            screen = shot;
          }
        }
        this.d.counters.exec += 1;
        const p = run.profile;
        // A hard task runs on the escalation model only while it stays inside the cost ceiling.
        const tier = p?.execTier && !this.d.pricey?.() ? p.execTier : undefined;
        const r = await this.d.race(this.d.model({
          purpose: "exec",
          role: "exec",
          system: this.d.systems.exec,
          user: this.input(run, history, screen, ""),
          schema: EXEC_SCHEMA,
          maxTokens: 1500,
          timeoutMs: tier ? 25_000 : 15_000,
          chain,
          ...(p ? { effort: p.execEffort } : {}),
          ...(tier ? { tier } : {}),
          ...(image ? { images: [image] } : {}),
        }));
        if (!r) return { ok: false, cancelled: true, reason: "cancelled", say: "" };
        reply = r.json;
      }
      if (!reply) {
        if (++modelFails >= 3) return { ok: false, reason: "model", say: "I'm having trouble thinking this through, so I've stopped." };
        continue;
      }
      modelFails = 0;
      if (reply.note) run.scratch.push(String(reply.note));

      if (reply.status === "ask") {
        steps += 1;
        const q = cleanQuestion(reply);
        if (!q) {
          history.push("asked the user an empty question");
          mismatches += 1;
          continue;
        }
        const a = await this.d.ask(q);
        if (a.kind === "cancelled") return { ok: false, cancelled: true, reason: "cancelled", say: "" };
        if (a.kind === "amended") return { ok: false, reason: "amended", say: "" };
        asked = true;
        run.scratch.push(a.note);
        continue;
      }

      if (reply.status === "done" || (!escalated && reply.status === "act" && (!reply.actions || reply.actions.length === 0))) {
        const why = fingerprint(screen) === refuted ? "the screen hasn't changed since the check said it isn't finished" : await this.isDone(spec.done_when, screen, undefined, ctx);
        if (why === null) return done();
        if (why !== "cancelled") refuted = fingerprint(screen);
        history.push(`claimed done, but the check says: ${why}`);
        mismatches += 1;
        steps += 1;
        continue;
      }
      if (reply.status === "failed") {
        history.push(`executor gave up: ${reply.say || "no reason"}`);
        mismatches = 2; // next round escalates, if any are left
        steps += 1;
        continue;
      }

      // Run the batch one action at a time, checking each expect.
      const actions: any[] = (reply.actions ?? []).slice(0, MAX_BATCH);
      let current: Msg = screen;
      let batchOk = true;
      for (let i = 0; i < actions.length; i++) {
        if ((await this.d.gate()) === "cancelled") return { ok: false, cancelled: true, reason: "cancelled", say: "" };
        const a = actions[i];
        const built = buildAct(a, screen, i, escalated);
        if ("error" in built) {
          history.push(`${describe(a, screen)} -> not done: ${built.error}`);
          batchOk = false;
          mismatches += 1;
          break;
        }
        const label = built.label;
        if (built.act.do === "type") {
          const held = holdsOthersText(built.act, i === 0 ? screen : current, run.wrote ?? []);
          const asked = built.act.mode === "replace" && asksToChange(run.taskGoal);
          if (held !== null && built.act.mode !== "append" && !asked) {
            history.push(`${describe(a, screen)} -> refused: the field already holds "${clipText(held)}". Typing replaces it. To add, set mode "append"; to write something new, create a new note or page instead. Replace only when the user asked to change that text.`);
            batchOk = false;
            mismatches += 1;
            break;
          }
        }
        const irreversible = !!a.irreversible || ((a.do === "tap" || a.do === "long_press") && IRREVERSIBLE_LABEL.test(label));
        if (irreversible && !(spec.risk === "irreversible" && run.confirmed)) {
          const ok = await this.d.confirm(`${label || "This step"} (${run.taskGoal})`);
          if (!ok) return { ok: false, cancelled: true, reason: "declined", say: "" };
          run.confirmed = true;
        }
        if (i === 0 && reply.say) this.d.narrate(String(reply.say));
        const res = await this.d.act(built.act, { fast: i > 0 || !reply.say });
        steps += 1;
        const expect = toCheck(a.expect);
        let why: string | null;
        if (!res.ok && a.do === "launch" && res.error === "not_found") {
          // One more look for another way; after that it is a missing app, not a hard screen.
          if (++launchMisses >= 2) return { ok: false, reason: `${a.app} is not installed`, say: "", missingApp: String(a.app) };
          why = `failed: there is no app called "${a.app}" on this phone. Use an app that is installed, or give up`;
        } else if (!res.ok) why = `failed: ${res.error ?? "unknown"}${res.why ? ` (${res.why})` : ""}`;
        else {
          why = checkScreen(expect, res.screen, res.app);
          if (why === "unknown") why = null;
        }
        history.push(`${describe(a, current)} -> ${why ? `MISMATCH: ${why}` : "ok"}`);
        if (res.screen) current = res.screen;
        if (why) {
          batchOk = false;
          mismatches += 1;
          break;
        }
        trace.push({ act: built.stable, expect, label });
      }
      if (batchOk) mismatches = 0;
      if (batchOk && current !== screen && (await finished(current)).done) return done();
      void escalatedHere;
    }
    return { ok: false, reason: "budget", say: "This is taking too many steps, so I've stopped. Sorry about that." };
  }

  /** Decisions: is this sub-goal going in circles? Adds a line to the history when it is. */
  private async isStuck(run: SubgoalRun, history: string[], screen: Msg): Promise<"cancelled" | void> {
    this.d.counters.decide = (this.d.counters.decide ?? 0) + 1;
    const dw = run.spec.done_when;
    const text = [`Task: ${run.taskGoal}`, `Step: ${run.spec.goal}`, `Done when: ${dw.describe}`, `Tried so far:`, ...history.slice(-8).map((h) => `- ${h}`), "", "Current screen:", describeCompact(screen)].join("\n");
    const r = await this.d.race(this.d.decide!({ purpose: "stuck", questions: [STUCK_QUESTION], text }));
    if (!r) return "cancelled";
    const p = r.answers.stuck?.probability;
    if (typeof p === "number" && p >= STUCK_AT) {
      this.d.log(`exec: "${run.spec.goal}" looks stuck (${p.toFixed(2)}); escalating early`);
      history.push("a progress check says this is going in circles: try a different way");
    }
  }

  private input(run: SubgoalRun, history: string[], screen: Msg, note: string): string {
    const dw = run.spec.done_when;
    const lines: string[] = [];
    lines.push(`Task: ${run.taskGoal}`);
    lines.push(`Sub-goal: ${run.spec.goal}`);
    lines.push(`Today: ${new Date().toDateString()}`);
    const checks = [dw.app && `app ${dw.app} in front`, dw.text_present?.length && `"${dw.text_present.join('" or "')}" visible`, dw.text_absent?.length && `"${dw.text_absent.join('", "')}" gone`].filter(Boolean);
    lines.push(`Done when: ${dw.describe}${checks.length ? ` (${checks.join(", ")})` : ""}`);
    if (run.spec.risk === "irreversible") lines.push(run.confirmed ? "This sub-goal is the irreversible step; the user has confirmed it." : "This sub-goal is irreversible.");
    if (run.spec.guide) lines.push(`How the user showed this, step by step (do the same where the screen allows; adapt when it differs):\n${run.spec.guide}`);
    if (run.scratch.length) lines.push(`Notes from earlier steps:\n${run.scratch.slice(-6).map((s) => `- ${s}`).join("\n")}`);
    if (run.known?.length) lines.push(`The user's answers to earlier questions:\n${run.known.map((s) => `- ${s}`).join("\n")}`);
    if (!this.d.canAsk()) lines.push("You can't ask the user anything now: decide yourself.");
    if (history.length) {
      const start = Math.max(0, history.length - 8);
      lines.push(`Tried so far${start ? ` (last ${history.length - start})` : ""}:`);
      history.slice(start).forEach((h) => lines.push(`- ${h}`));
    } else lines.push("Tried so far: nothing.");
    if (note) lines.push(`Note: ${note}`);
    lines.push("");
    lines.push(`Current screen${Array.isArray(screen.size) ? ` (${screen.size[0]}x${screen.size[1]})` : ""}:`);
    lines.push(describeCompact(screen));
    return lines.join("\n");
  }
}

// ---------- helpers ----------

function toSpec(s: any): SubgoalSpec {
  const dw = s?.done_when ?? {};
  return {
    goal: String(s?.goal ?? ""),
    risk: (s?.risk === "irreversible" ? "irreversible" : "safe") as Risk,
    done_when: {
      describe: String(dw.describe ?? s?.goal ?? ""),
      planned: true,
      ...(dw.app ? { app: String(dw.app) } : {}),
      ...(dw.text_present ? { text_present: [String(dw.text_present)] } : {}),
      ...(dw.text_absent ? { text_absent: [String(dw.text_absent)] } : {}),
    },
  };
}
export { toSpec as subgoalFromModel };

export function toCheck(e: any): Check {
  if (!e || typeof e !== "object") return {};
  const c: Check = {};
  if (e.app) c.app = String(e.app);
  if (e.text_present) c.text_present = [String(e.text_present)];
  if (e.text_absent) c.text_absent = [String(e.text_absent)];
  if (e.field_label && typeof e.field_value === "string") c.field = { text: String(e.field_label), value: String(e.field_value) };
  return c;
}

type Built = { act: HandsAct; stable: HandsAct; label: string } | { error: string };

/**
 * Model action -> Hands act. Node numbers are valid only for the screen the model saw, i.e. only
 * for the first action of a batch; later ones use a stable selector of that node or the label the
 * model gave. Recipes always get the stable form (never `n`).
 */
export function buildAct(a: any, screen: Msg, index: number, allowXY: boolean): Built {
  const n = Number.isInteger(a.n) ? a.n : -1;
  const nodes: any[] = Array.isArray(screen.nodes) ? screen.nodes : [];
  const node = n >= 0 ? nodes.find((x) => x.n === n) : undefined;
  if (n >= 0 && !node) return { error: `there is no node ${n} on this screen` };
  const stableOf = (): Target | null => {
    if (node) return stableTarget(screen, n);
    if (a.target_text) return { text: String(a.target_text) };
    if (allowXY && Number(a.x) >= 0 && Number(a.y) >= 0) return { x: Number(a.x), y: Number(a.y) };
    return null;
  };
  const stable = stableOf();
  const on: Target | null = node ? (index === 0 ? { n } : stable) : stable;
  const label = node ? nodeLabel(screen, n) : String(a.target_text ?? "");
  const both = (base: HandsAct, withOn: boolean): Built => {
    if (!withOn) return { act: base, stable: base, label };
    if (!on) return { error: node ? `node ${n} has no stable label for a later action; act on it first` : `${a.do} needs a node` };
    return { act: { ...base, on }, stable: { ...base, on: stable ?? on }, label };
  };
  switch (a.do) {
    case "tap":
    case "long_press":
      return both({ do: a.do }, true);
    case "type": {
      if (typeof a.text !== "string" || !a.text) return { error: "type needs text" };
      const mode = a.mode === "append" || a.mode === "replace" ? { mode: a.mode as "append" | "replace" } : {};
      return both({ do: "type", text: a.text, ...mode }, !!(node || a.target_text));
    }
    case "swipe":
      if (!["left", "right", "up", "down"].includes(a.dir)) return { error: "swipe needs a direction" };
      return both({ do: "swipe", dir: a.dir }, !!(node || a.target_text));
    case "key":
      if (!["home", "back", "recents", "notifications", "enter"].includes(a.key)) return { error: "key needs a name" };
      return both({ do: "key", name: a.key }, false);
    case "launch":
      if (!a.app) return { error: "launch needs an app" };
      return both({ do: "launch", app: String(a.app) }, false);
    case "wait":
      return both({ do: "wait", ms: Math.max(100, Math.min(5000, Number(a.ms) || 1000)) }, false);
    default:
      return { error: `unknown action "${a.do}"` };
  }
}

const clipText = (t: string, max = 60) => (t.length > max ? t.slice(0, max - 1) + "…" : t);

/**
 * What the field a `type` would replace already holds, when that is someone's own text: not
 * empty, not its placeholder, not a search box, and not something Bobby typed in this task.
 * Null when replacing it loses nothing.
 */
export function holdsOthersText(act: HandsAct, screen: Msg | null, wrote: string[]): string | null {
  if (!screen) return null;
  const nodes: any[] = Array.isArray(screen.nodes) ? screen.nodes : [];
  const on = act.on;
  // The smallest editor under the point, as Hands picks it.
  const area = (b: number[]) => (b[2] - b[0]) * (b[3] - b[1]);
  const at = (x: number, y: number) =>
    nodes
      .filter((nd) => nd.edit && Array.isArray(nd.bounds) && x >= nd.bounds[0] && x < nd.bounds[2] && y >= nd.bounds[1] && y < nd.bounds[3])
      .sort((a, b) => area(a.bounds) - area(b.bounds))[0];
  const nd = on
    ? Number.isInteger(on.n) ? nodes.find((x) => x.n === on.n) : on.key || on.id || on.text ? findNode(screen, { key: on.key, id: on.id, text: on.text }) : at(Number(on.x), Number(on.y))
    : nodes.find((x) => x.edit && x.focused);
  if (!nd || !nd.edit || nd.password) return null;
  const held = String(nd.text ?? "").trim();
  if (!held || held === String(nd.hint ?? "").trim()) return null;
  if (/search/i.test(`${nd.hint ?? ""} ${nd.desc ?? ""} ${nd.id ?? ""}`)) return null;
  // Exactly what Bobby wrote (an app's completion after it is a search box's, handled above).
  if (held.length >= 2 && wrote.some((w) => w.trim() === held)) return null;
  return held;
}

/** The task asks to change existing text (the words of a message or note it quotes don't count). */
export function asksToChange(taskGoal: string): boolean {
  const ask = taskGoal.replace(/[‘’]/g, "'").replace(/["“][^"”]*["”]/g, " ").split(/\bsaying\b|\bthat says\b|\bwith the text\b|:/i)[0];
  if (/\b(don'?t|do not|never|without|not)\s+(\w+\s+){0,2}?(change|replace|edit|update|rewrite|overwrite|rename|delete|remove|clear|erase|fix|correct)/i.test(ask)) return false;
  return CHANGE_RE.test(ask);
}

function describe(a: any, screen: Msg): string {
  const n = Number.isInteger(a.n) ? a.n : -1;
  const label = n >= 0 ? nodeLabel(screen, n) : a.target_text || (a.x >= 0 ? `pixel ${a.x},${a.y}` : "");
  switch (a.do) {
    case "tap":
    case "long_press":
      return `${a.do} "${label}"`;
    case "type":
      return `type "${a.text}"${a.mode === "append" ? " (append)" : ""}${label ? ` into "${label}"` : ""}`;
    case "swipe":
      return `swipe ${a.dir}`;
    case "key":
      return `press ${a.key}`;
    case "launch":
      return `launch ${a.app}`;
    case "wait":
      return `wait ${a.ms} ms`;
    default:
      return String(a.do);
  }
}

export { findNode };
