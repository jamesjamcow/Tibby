// Real before/after numbers for the model door (costs about a cent):
//   1. executor turns over HTTP vs the Responses WebSocket (warmed, then chained turns);
//   2. the done check with the check model vs a Decisions predicate, on the same step and screen.
// Usage: npm run speed -- [--runs 6] [--env /path/to/.env]
// Prints a summary table and writes everything to logs/speed-<time>.json. The key is never printed.

import fs from "node:fs";
import path from "node:path";
import { loadEnv, MIND_DIR } from "./env";
import { makeModel, modelOptionsFromEnv } from "../src/model";
import { makeDecisions, DONE_QUESTION } from "../src/decisions";
import { CHECK_SCHEMA, EXEC_SCHEMA, checkSystem, execSystem } from "../src/prompts";
import { describeCompact } from "../src/screen";
import type { ModelReply } from "../src/types";

const arg = (name: string, dflt: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
};
const runs = Number(arg("runs", "6"));
const env = loadEnv(process.argv.includes("--env") ? arg("env", "") : undefined);
if (!env.OPENAI_API_KEY) {
  console.error("speed: no OPENAI_API_KEY (pass --env /path/to/.env)");
  process.exit(1);
}
console.log(`speed: key found, ${runs} runs per variant`);
const lines: string[] = [];
const log = (l: string) => lines.push(`${new Date().toISOString()} ${l}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A Gmail compose screen, the kind the executor sees on most turns.
const screen = {
  app: "com.google.android.gm",
  nodes: [
    { n: 0, desc: "Navigate up", cls: "ImageButton", tap: true, bounds: [0, 80, 140, 220] },
    { n: 1, text: "Compose", cls: "TextView", bounds: [160, 100, 500, 200] },
    { n: 2, desc: "Attach file", cls: "ImageButton", tap: true, bounds: [700, 80, 840, 220] },
    { n: 3, desc: "Send", cls: "ImageButton", tap: true, bounds: [840, 80, 980, 220], id: "com.google.android.gm:id/send" },
    { n: 4, text: "From", cls: "TextView", bounds: [40, 260, 200, 340] },
    { n: 5, text: "me@example.com", cls: "TextView", bounds: [220, 260, 900, 340] },
    { n: 6, hint: "To", text: "hamza@example.com", cls: "EditText", edit: true, tap: true, bounds: [40, 380, 1040, 480] },
    { n: 7, hint: "Subject", text: "Running late", cls: "EditText", edit: true, tap: true, bounds: [40, 500, 1040, 600] },
    { n: 8, hint: "Compose email", text: "", cls: "EditText", edit: true, tap: true, focused: true, bounds: [40, 620, 1040, 1400] },
  ],
};
const execUser = (turn: number) =>
  [
    `Task: Email Hamza saying I'm running 10 minutes late`,
    `Sub-goal: Write the body "I'm running 10 minutes late"`,
    `Today: ${new Date().toDateString()}`,
    `Done when: The body is typed ("I'm running 10 minutes late" visible)`,
    turn ? `Tried so far:\n- tap "Compose email" -> ok` : "Tried so far: nothing.",
    "",
    "Current screen (1080x2400):",
    describeCompact(screen),
  ].join("\n");

const p50 = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor((s.length - 1) / 2)] : NaN;
};
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
type Row = { variant: string; ms: number[]; usd: number[]; via: string[]; errors: number };
const row = (variant: string): Row => ({ variant, ms: [], usd: [], via: [], errors: 0 });
const take = (r: Row, rep: ModelReply | { ms: number; usd?: number; error?: string; via?: string }) => {
  if (rep.error) r.errors += 1;
  else {
    r.ms.push(rep.ms);
    r.usd.push(rep.usd ?? 0);
  }
  r.via.push(rep.via ?? "decisions");
};

const opts = modelOptionsFromEnv(env);
const execSys = execSystem([]);
const exec = (user: string, chain?: string) => ({ purpose: "exec", role: "exec" as const, system: execSys, user, schema: EXEC_SCHEMA, maxTokens: 1500, timeoutMs: 20_000, ...(chain ? { chain } : {}) });

async function main() {
  const rows: Row[] = [];

  // 1. HTTP: the door as it was (no socket).
  const http = makeModel({ ...opts, ws: false, log });
  const rHttp = row("exec over HTTP");
  for (let i = 0; i < runs; i++) take(rHttp, await http(exec(execUser(i))));
  rows.push(rHttp);

  // 2. The Responses WebSocket, warmed on "wake" like the Mind does.
  const ws = makeModel({ ...opts, ws: {}, log });
  ws.warm!([{ purpose: "exec", role: "exec", system: execSys, schema: EXEC_SCHEMA, maxTokens: 1500 }]);
  const tWarm = Date.now();
  while (!lines.some((l) => /model warm exec/.test(l)) && Date.now() - tWarm < 8000) await sleep(20);
  const warmLine = lines.find((l) => /model warm exec/.test(l)) ?? "no warm-up";
  const rWs = row("exec over WebSocket");
  for (let i = 0; i < runs; i++) take(rWs, await ws(exec(execUser(i))));
  rows.push(rWs);
  // 3. Chained turns of one sub-goal: only the new message goes.
  const rChain = row("exec over WebSocket, chained");
  for (let i = 0; i < runs; i++) take(rChain, await ws(exec(execUser(i + 1), "speed-chain")));
  rows.push(rChain);
  ws.close?.();

  // 4. The done check: the check model vs Decisions, same step, same screen.
  const doneLines = [`Step: The body "I'm running 10 minutes late" is typed`, `Sub-goal: Write the body`, `Whole task: Email Hamza saying I'm running 10 minutes late`, `Today: ${new Date().toDateString()}`, `What a simple check found on screen: gmail in front. That alone may not prove the step is finished.`];
  const done = { ...screen, nodes: screen.nodes.map((n) => (n.n === 8 ? { ...n, text: "I'm running 10 minutes late", focused: true } : n)) };
  const doneUser = `${doneLines.join("\n")}\n\nCurrent screen:\n${describeCompact(done)}`;
  const rCheck = row("done check: check model (HTTP)");
  for (let i = 0; i < runs; i++) take(rCheck, await http({ purpose: "check", role: "check", system: checkSystem(), user: doneUser, schema: CHECK_SCHEMA, maxTokens: 200, timeoutMs: 10_000 }));
  rows.push(rCheck);
  const decide = makeDecisions({ apiKey: env.OPENAI_API_KEY!, log, baseUrl: opts.baseUrl });
  const rDecide = row("done check: Decisions predicate");
  const answers: number[] = [];
  for (let i = 0; i < runs; i++) {
    const r = await decide({ purpose: "done", questions: [DONE_QUESTION], text: doneUser, json: { step: "The body is typed" } });
    take(rDecide, r);
    if (typeof r.answers.subgoal_done?.probability === "number") answers.push(r.answers.subgoal_done.probability);
  }
  rows.push(rDecide);

  console.log(`\nwarm-up: ${warmLine.replace(/^\S+ /, "")}`);
  console.log(`\n${"variant".padEnd(34)} ${"p50 ms".padStart(7)} ${"mean ms".padStart(8)} ${"$/call".padStart(9)}  via / errors`);
  for (const r of rows) {
    const via = [...new Set(r.via)].join(",");
    console.log(`${r.variant.padEnd(34)} ${String(p50(r.ms)).padStart(7)} ${mean(r.ms).toFixed(0).padStart(8)} ${mean(r.usd).toFixed(6).padStart(9)}  ${via}${r.errors ? ` / ${r.errors} errors` : ""}`);
  }
  console.log(`\nDecisions said subgoal_done = ${answers.map((a) => a.toFixed(2)).join(", ")}`);
  const checkSaid = lines.filter((l) => /model< check/.test(l)).map((l) => (/"done":(true|false)/.exec(l)?.[1] ?? "?"));
  console.log(`check model said done = ${checkSaid.join(", ")}`);

  fs.mkdirSync(path.join(MIND_DIR, "logs"), { recursive: true });
  const out = path.join(MIND_DIR, "logs", `speed-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), runs, rows, warm: warmLine, decisions: answers, checkModel: checkSaid, log: lines }, null, 2));
  console.log(`\nwrote ${path.relative(process.cwd(), out)}`);
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
