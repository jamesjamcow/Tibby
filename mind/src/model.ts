// The one door to the model. Every model call in the Mind goes through makeModel().
// OpenAI Responses API (no SDK: nothing to shim in React Native), structured outputs (strict JSON
// schema), stable instruction prefixes for prompt caching, non-streaming. Calls go over one
// persistent Responses WebSocket when it is open and free (src/responses-ws.ts), else over HTTP;
// any socket error falls back to HTTP for that call. Normal service tier only.
//
// Three roles, each with its own model id and reasoning effort from env (never hard-coded in logic):
//   router   - turns what the user said into routes, tasks and sub-goals   (MIND_ROUTER_MODEL)
//   exec     - grounded executor: screen + sub-goal -> a few actions        (MIND_EXEC_MODEL)
//   escalate - screenshot + tree + history -> re-plan or actions            (MIND_ESCALATE_MODEL)
//   check    - cheap yes/no "is this sub-goal done?" when code can't tell   (uses the exec model)
//   teach    - once per demo: names a taught skill and finds its slots     (MIND_TEACH_MODEL, else escalate)

import type { ModelFn, ModelReply, ModelRequest, ModelRole, Spend } from "./types";
import { ResponsesSocket, type Connect } from "./responses-ws";

/** Defaults, overridable per role by env. Chosen 2026-11-24 from developers.openai.com/api/docs/models. */
export const DEFAULT_MODELS: Record<"router" | "exec" | "escalate", string> = {
  router: "gpt-6-luna",
  exec: "gpt-6-luna",
  escalate: "gpt-6.1-terra",
};
export const DEFAULT_EFFORTS: Record<ModelRole, string> = {
  router: "none",
  exec: "low",
  escalate: "medium",
  check: "none",
  teach: "low",
};
export const OPENAI_BASE = "https://api.openai.com/v1";

/**
 * Standard-tier prices in US dollars per million tokens: input, cached input, output (from
 * developers.openai.com/api/docs/pricing, 2026-12-05). Only for the cost estimate in the logs.
 */
export const PRICES: Record<string, [number, number, number]> = {
  "gpt-6-luna": [0.1, 0.01, 0.5],
  "gpt-6.1-terra": [1.0, 0.05, 5.0],
};

/** Estimated cost of one call, or undefined when the model's price isn't known. */
export function costOf(model: string, usage: { input: number; cached: number; output: number } | undefined): number | undefined {
  if (!usage) return undefined;
  const id = Object.keys(PRICES).sort((a, b) => b.length - a.length).find((k) => model === k || model.startsWith(`${k}-`));
  if (!id) return undefined;
  const [inp, cached, out] = PRICES[id];
  const fresh = Math.max(0, usage.input - usage.cached);
  return (fresh * inp + usage.cached * cached + usage.output * out) / 1e6;
}

/** Most turns one chain continues before it starts again from the full request (bounds the context). */
export const MAX_CHAIN = 6;
/** A prefix warmed this recently is still in the prompt cache. */
const WARM_FRESH_MS = 4 * 60_000;

export type ModelOptions = {
  apiKey: string;
  /** Model id per role. Missing roles use DEFAULT_MODELS. */
  models?: Partial<Record<"router" | "exec" | "escalate" | "teach", string>>;
  /** Reasoning effort per role ("none", "low", "medium", ...). Missing roles use DEFAULT_EFFORTS. */
  efforts?: Partial<Record<ModelRole, string>>;
  log: (line: string) => void;
  /** Optional fetch override (tests, expo/fetch). Defaults to the global fetch. */
  fetch?: typeof fetch;
  baseUrl?: string;
  /** Retries after a timeout, 429 or 5xx. */
  retries?: number;
  /**
   * The Responses WebSocket. Off when absent or false, so a model door built in a test or a laptop
   * script never opens a real connection; startMind turns it on (MIND_RESPONSES_WS, on unless "off").
   * Its URL follows baseUrl (https -> wss), so the key only goes where HTTP calls go.
   */
  ws?: false | { connect?: Connect; url?: string; maxAgeMs?: number; coolMs?: number; openMs?: number };
};

/** Reads the per-role settings from a Mind env object. */
export function modelOptionsFromEnv(env: Record<string, string | undefined>): Omit<ModelOptions, "log"> {
  const pick = (k: string) => (env[k] ?? "").trim() || undefined;
  return {
    apiKey: env.OPENAI_API_KEY ?? "",
    models: {
      router: pick("MIND_ROUTER_MODEL"),
      exec: pick("MIND_EXEC_MODEL"),
      escalate: pick("MIND_ESCALATE_MODEL"),
      teach: pick("MIND_TEACH_MODEL"),
    },
    efforts: {
      router: pick("MIND_ROUTER_EFFORT"),
      exec: pick("MIND_EXEC_EFFORT"),
      escalate: pick("MIND_ESCALATE_EFFORT"),
      check: pick("MIND_CHECK_EFFORT"),
      teach: pick("MIND_TEACH_EFFORT"),
    },
    baseUrl: pick("MIND_OPENAI_BASE_URL"),
  };
}

/** A switch that is on unless set to off/0/false/no. */
export function isOff(v: string | undefined): boolean {
  return /^(off|0|false|no)$/i.test((v ?? "").trim());
}

export function roleOf(req: Pick<ModelRequest, "role" | "purpose">): ModelRole {
  if (req.role) return req.role;
  return req.purpose === "decide" || req.purpose === "route" ? "router" : req.purpose === "escalate" ? "escalate" : "exec";
}

export function makeModel(opts: ModelOptions): ModelFn {
  const doFetch = opts.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const base = (opts.baseUrl || OPENAI_BASE).replace(/\/+$/, "");
  const models: Record<"router" | "exec" | "escalate", string> & { teach?: string } = { ...DEFAULT_MODELS, ...stripUndef(opts.models ?? {}) };
  const efforts = { ...DEFAULT_EFFORTS, ...stripUndef(opts.efforts ?? {}) };
  const retries = opts.retries ?? 1;
  const sock = opts.ws ? new ResponsesSocket({ apiKey: opts.apiKey, log: opts.log, url: `${base.replace(/^http/, "ws")}/responses`, ...opts.ws }) : null;
  /** chain key -> the response to continue, and the connection it lives on. */
  const chains = new Map<string, { id: string; conn: number; links: number }>();
  const warmedAt = new Map<string, number>();
  const spent: Spend = { calls: 0, usd: 0, ms: 0 };

  const pickModel = (req: Pick<ModelRequest, "role" | "purpose" | "tier">) => {
    const role = roleOf(req);
    if (req.tier === "escalate") return models.escalate;
    return role === "check" ? models.exec : role === "teach" ? models.teach || models.escalate : models[role];
  };

  /** The request body. Fixed instructions first, so the implicit cache breakpoint lands after them. */
  const bodyOf = (req: Omit<ModelRequest, "user"> & { user?: string }): any => {
    const role = roleOf(req);
    const input: any[] = [{ role: "developer", content: [{ type: "input_text", text: req.system }] }];
    if (req.user !== undefined) {
      const userContent: any[] = [{ type: "input_text", text: req.user }];
      for (const img of req.images ?? []) {
        userContent.push({ type: "input_image", image_url: img.startsWith("data:") ? img : `data:image/jpeg;base64,${img}`, detail: "auto" });
      }
      input.push({ role: "user", content: userContent });
    }
    return {
      model: pickModel(req),
      input,
      text: { format: { type: "json_schema", name: req.purpose.replace(/[^a-zA-Z0-9_-]/g, "_") || "reply", strict: true, schema: req.schema } },
      reasoning: { effort: req.effort ?? efforts[role] },
      max_output_tokens: req.maxTokens ?? 2000,
      // One cache key per role keeps routing stable; the prefix is the same for every call of a role.
      prompt_cache_key: `bobby-mind-${role}`,
      // The normal tier, always: never priority or fast.
      service_tier: "default",
      store: false,
    };
  };

  const count = (reply: ModelReply) => {
    spent.calls += 1;
    spent.ms += reply.ms;
    if (reply.usd) spent.usd += reply.usd;
    return reply;
  };

  const keepChain = (key: string, id: string, conn: number, links: number) => {
    chains.delete(key);
    chains.set(key, { id, conn, links });
    while (chains.size > 8) chains.delete(chains.keys().next().value as string);
  };

  const call = async (req: ModelRequest): Promise<ModelReply> => {
    const role = roleOf(req);
    const body = bodyOf(req);
    const model: string = body.model;
    const effort: string = body.reasoning.effort;
    const t0 = Date.now();
    opts.log(`model> ${req.purpose} [${role} ${model} ${effort}] (${req.user.length} chars${req.images?.length ? `, ${req.images.length} image` : ""}): ${oneLine(req.user, 1500)}`);

    // The fast path: the open socket, when it is free. Anything wrong there goes over HTTP.
    if (sock?.ready) {
      const link = req.chain ? chains.get(req.chain) : undefined;
      const chained = !!link && link.conn === sock.conn && link.links < MAX_CHAIN;
      const wsBody = chained ? { ...body, previous_response_id: link!.id, input: body.input.slice(1) } : body;
      const r = await sock.create(wsBody, req.timeoutMs ?? 20_000);
      const via = chained ? "ws+chain" : "ws";
      if (r.ok) {
        const reply = readResponse(r.response, req, Date.now() - t0, model, opts.log, via);
        if (reply.error !== "bad_json") {
          if (req.chain && typeof r.response?.id === "string" && !reply.error) keepChain(req.chain, r.response.id, r.conn, chained ? link!.links + 1 : 1);
          return count(reply);
        }
      } else opts.log(`model< ${req.purpose} websocket ${r.error} after ${Date.now() - t0} ms; going over HTTP`);
      if (req.chain) chains.delete(req.chain);
      // A lost connection is reopened in the background for the next call (after any cool-down).
      sock.ensure();
    } else {
      sock?.ensure();
      if (req.chain) chains.delete(req.chain);
    }

    let lastErr = "";
    for (let attempt = 0; attempt <= retries; attempt++) {
      const ctl = typeof AbortController !== "undefined" ? new AbortController() : null;
      const timer = setTimeout(() => ctl?.abort(), req.timeoutMs ?? 20_000);
      try {
        const res = await doFetch(`${base}/responses`, {
          method: "POST",
          headers: { Authorization: `Bearer ${opts.apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
          ...(ctl ? { signal: ctl.signal } : {}),
        });
        const text = await res.text();
        clearTimeout(timer);
        const ms = Date.now() - t0;
        if (!res.ok) {
          lastErr = `HTTP ${res.status}: ${oneLine(text, 300)}`;
          opts.log(`model< ${req.purpose} ERROR after ${ms} ms: ${lastErr}`);
          if (res.status === 429 || res.status >= 500) continue;
          return count({ json: null, stopReason: null, ms, error: lastErr, model, via: "http" });
        }
        const reply = parseResponse(text, req, ms, model, opts.log);
        // A reply that isn't the JSON asked for is rare and random (seen once in 46 router calls):
        // asking again is nearly always enough.
        if (reply.error === "bad_json" && attempt < retries) {
          lastErr = "bad_json";
          continue;
        }
        return count(reply);
      } catch (e: any) {
        clearTimeout(timer);
        lastErr = e?.name === "AbortError" ? "timeout" : String(e?.message ?? e);
        opts.log(`model< ${req.purpose} ERROR after ${Date.now() - t0} ms: ${lastErr}`);
      }
    }
    return count({ json: null, stopReason: null, ms: Date.now() - t0, error: lastErr || "failed", model, via: "http" });
  };

  const fn = call as ModelFn;
  fn.spent = spent;
  fn.ensure = () => sock?.ensure();
  fn.close = () => sock?.close();
  fn.warm = (reqs) => {
    if (!sock) return;
    sock.ensure();
    void (async () => {
      for (const req of reqs) {
        const key = `${roleOf(req)}|${pickModel(req)}|${req.system.length}`;
        if (Date.now() - (warmedAt.get(key) ?? 0) < WARM_FRESH_MS) continue;
        // Claimed now, so a wake and the partial transcripts after it warm each prefix once.
        warmedAt.set(key, Date.now());
        // Wait briefly for the socket to open or come free; a busy socket means a real call is on.
        for (let i = 0; i < 60 && !sock.ready; i++) await new Promise((r) => setTimeout(r, 50));
        if (!sock.ready) return void warmedAt.delete(key);
        const t0 = Date.now();
        const r = await sock.create({ ...bodyOf(req), generate: false }, 5000);
        const ms = Date.now() - t0;
        if (!r.ok) {
          warmedAt.delete(key);
          opts.log(`model warm ${req.purpose}: ${r.error} after ${ms} ms`);
          return;
        }
        warmedAt.set(key, Date.now());
        const u = r.response?.usage ?? {};
        const usage = { input: u.input_tokens ?? 0, cached: u.input_tokens_details?.cached_tokens ?? 0, output: u.output_tokens ?? 0 };
        const usd = costOf(String(r.response?.model ?? pickModel(req)), usage);
        opts.log(`model warm ${req.purpose} [${roleOf(req)} ${pickModel(req)}] ${ms} ms in=${usage.input} cached=${usage.cached}${usd !== undefined ? ` ${usdStr(usd)}` : ""}`);
      }
    })();
  };
  return fn;
}

export const usdStr = (usd: number) => `$${usd < 0.01 ? usd.toFixed(5) : usd.toFixed(4)}`;

/** Reads a Responses API body: refusal, incomplete, or the JSON text of the first message. */
export function parseResponse(raw: string, req: Pick<ModelRequest, "purpose">, ms: number, model: string, log: (l: string) => void): ModelReply {
  let res: any;
  try {
    res = JSON.parse(raw);
  } catch {
    log(`model< ${req.purpose} not JSON after ${ms} ms`);
    return { json: null, stopReason: null, ms, error: "bad_body", model, via: "http" };
  }
  return readResponse(res, req, ms, model, log, "http");
}

/** The same, for a response object already parsed (HTTP body or a WebSocket `response.completed`). */
export function readResponse(res: any, req: Pick<ModelRequest, "purpose">, ms: number, model: string, log: (l: string) => void, via: string): ModelReply {
  res = res && typeof res === "object" ? res : {};
  const u = res.usage ?? {};
  const cached = u.input_tokens_details?.cached_tokens ?? 0;
  const usage = { input: u.input_tokens ?? 0, cached, output: u.output_tokens ?? 0 };
  const usd = costOf(String(res.model ?? model), usage);
  const usageStr = `in=${usage.input} cached=${cached} out=${usage.output}${usd !== undefined ? ` ${usdStr(usd)}` : ""} via=${via}`;
  const base = { ms, usage, model, via, ...(usd !== undefined ? { usd } : {}) };
  const parts: any[] = (res.output ?? []).filter((o: any) => o?.type === "message").flatMap((o: any) => o.content ?? []);
  const refusal = parts.find((p) => p?.type === "refusal");
  if (refusal) {
    log(`model< ${req.purpose} REFUSED after ${ms} ms: ${oneLine(String(refusal.refusal ?? ""), 200)} ${usageStr}`);
    return { json: null, stopReason: "refusal", error: "refusal", ...base };
  }
  const text = parts.filter((p) => p?.type === "output_text").map((p) => p.text).join("");
  if (res.status === "incomplete" && !text) {
    const why = res.incomplete_details?.reason ?? "incomplete";
    log(`model< ${req.purpose} INCOMPLETE after ${ms} ms (${why}) ${usageStr}`);
    return { json: null, stopReason: why, error: why, ...base };
  }
  try {
    const json = JSON.parse(text);
    log(`model< ${req.purpose} ${ms} ms model=${res.model ?? model} ${usageStr}: ${oneLine(text, 1500)}`);
    return { json, stopReason: res.status ?? "completed", ...base };
  } catch {
    // Seen with the real router: a complete, valid reply, then stray tokens or a second object.
    // The first object is the answer.
    const first = firstObject(text);
    if (first) {
      try {
        const json = JSON.parse(first);
        log(`model< ${req.purpose} ${ms} ms model=${res.model ?? model} ${usageStr} (ignored ${text.length - first.length} stray characters after the reply): ${oneLine(first, 1500)}`);
        return { json, stopReason: res.status ?? "completed", ...base };
      } catch {
        // falls through
      }
    }
    log(`model< ${req.purpose} bad JSON after ${ms} ms: ${oneLine(text, 500)}`);
    return { json: null, stopReason: res.status ?? null, error: "bad_json", ...base };
  }
}

/** The first complete {...} at the start of `text`, or null. Braces inside strings don't count. */
export function firstObject(text: string): string | null {
  const t = text.trimStart();
  if (!t.startsWith("{")) return null;
  let depth = 0;
  let inString = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (inString) {
      if (c === "\\") i += 1;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{") depth += 1;
    else if (c === "}" && --depth === 0) return i + 1 < t.length ? t.slice(0, i + 1) : null;
  }
  return null;
}

function stripUndef<T extends Record<string, any>>(o: T): Partial<T> {
  const out: any = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== "") out[k] = v;
  return out;
}

export function oneLine(s: string, max: number) {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max) + "…" : t;
}
