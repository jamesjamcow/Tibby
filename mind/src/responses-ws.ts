// One persistent Responses API WebSocket (wss://api.openai.com/v1/responses), the fast path for
// model calls. Measured 2026-12-05: gpt-6-luna p50 0.59 s here against 0.84 s over HTTP, and a
// `generate:false` warm-up of a prompt prefix in about 0.1 s.
//
// - One response at a time per connection (the API runs them in order). A call that finds the
//   socket busy, closed or broken returns an error at once, and the model door goes over HTTP:
//   nothing ever waits for the socket.
// - `previous_response_id` works with `store:false` only on the connection that made the
//   response, so each response carries the connection's generation number for chaining.
// - Connections end at 60 minutes: this one is closed and reopened before 55, while idle.
// Plain TypeScript (WebSocket and timers only): runs on the phone and in Node.

export const RESPONSES_WS_URL = "wss://api.openai.com/v1/responses";

export interface SocketLike {
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code?: number }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}

/** Opens a socket with an Authorization header. */
export type Connect = (url: string, headers: Record<string, string>) => SocketLike;

/**
 * React Native takes headers as WebSocket's third argument; Node's (undici) takes them in the
 * init object that is its second.
 */
export const defaultConnect: Connect = (url, headers) => {
  const WS = (globalThis as any).WebSocket;
  if (!WS) throw new Error("no WebSocket here");
  const rn = typeof navigator !== "undefined" && (navigator as any).product === "ReactNative";
  return rn ? new WS(url, undefined, { headers }) : new WS(url, { headers });
};

export type SocketReply = { ok: true; response: any; conn: number } | { ok: false; error: string };

export type ResponsesSocketOptions = {
  apiKey: string;
  log: (line: string) => void;
  url?: string;
  connect?: Connect;
  now?: () => number;
  /** Rotate the connection this long after it opened (the API's limit is 60 minutes). */
  maxAgeMs?: number;
  /** After the socket fails, calls go over HTTP for this long before it is tried again. */
  coolMs?: number;
  /** How long opening may take before it counts as a failure. */
  openMs?: number;
};

type Pending = { resolve: (r: SocketReply) => void; timer: ReturnType<typeof setTimeout> };

const DONE = new Set(["response.completed", "response.incomplete", "response.failed", "error"]);

export class ResponsesSocket {
  private sock: SocketLike | null = null;
  private open = false;
  private opening = false;
  private openedAt = 0;
  private pending: Pending | null = null;
  private coolUntil = 0;
  private rotateTimer: ReturnType<typeof setTimeout> | null = null;
  private rotateWhenIdle = false;
  private lastUsed = 0;
  private closed = false;
  /** Generation of the current connection; a chained response id is valid only on its own. */
  conn = 0;
  private readonly now: () => number;
  private readonly maxAgeMs: number;
  private readonly coolMs: number;

  constructor(private o: ResponsesSocketOptions) {
    this.now = o.now ?? Date.now;
    this.maxAgeMs = o.maxAgeMs ?? 55 * 60_000;
    this.coolMs = o.coolMs ?? 30_000;
  }

  /** Open and not busy: a call now goes straight out. */
  get ready(): boolean {
    return this.open && !this.pending && !this.closed;
  }

  /** Opens the connection in the background if it isn't open. Never waits. */
  ensure(): void {
    if (this.closed || this.open || this.opening || this.now() < this.coolUntil) return;
    this.opening = true;
    const gen = this.conn + 1;
    let sock: SocketLike;
    try {
      sock = (this.o.connect ?? defaultConnect)(this.o.url ?? RESPONSES_WS_URL, { Authorization: `Bearer ${this.o.apiKey}` });
    } catch (e: any) {
      this.opening = false;
      this.fail(`can't open: ${String(e?.message ?? e)}`);
      return;
    }
    this.sock = sock;
    const t0 = this.now();
    const openTimer = setTimeout(() => {
      if (this.sock === sock && !this.open) {
        this.o.log(`responses-ws: no connection after ${this.o.openMs ?? 5000} ms`);
        this.drop(sock);
        this.fail("open timeout");
      }
    }, this.o.openMs ?? 5000);
    sock.onopen = () => {
      clearTimeout(openTimer);
      if (this.sock !== sock) return;
      this.open = true;
      this.opening = false;
      this.conn = gen;
      this.openedAt = this.now();
      this.o.log(`responses-ws: connected in ${this.openedAt - t0} ms (connection ${gen})`);
      this.scheduleRotate();
    };
    sock.onmessage = (ev) => {
      if (this.sock === sock) this.onMessage(ev.data);
    };
    sock.onerror = () => {
      clearTimeout(openTimer);
      if (this.sock !== sock) return;
      this.drop(sock);
      this.fail("socket error");
    };
    sock.onclose = (ev) => {
      clearTimeout(openTimer);
      if (this.sock !== sock) return;
      this.o.log(`responses-ws: closed${ev?.code ? ` (${ev.code})` : ""}`);
      this.drop(sock);
    };
  }

  /**
   * Sends one `response.create`. Comes back with an error at once when the socket isn't open or is
   * busy (the caller goes over HTTP), else with the response or the API's error.
   */
  create(body: Record<string, unknown>, timeoutMs: number): Promise<SocketReply> {
    if (this.closed) return Promise.resolve({ ok: false, error: "closed" });
    if (!this.open) {
      this.ensure();
      return Promise.resolve({ ok: false, error: this.opening ? "opening" : "not open" });
    }
    if (this.pending) return Promise.resolve({ ok: false, error: "busy" });
    const sock = this.sock!;
    this.lastUsed = this.now();
    return new Promise<SocketReply>((resolve) => {
      const timer = setTimeout(() => {
        // A reply can't be taken back from the socket: drop it so the next call starts clean.
        this.o.log(`responses-ws: no reply in ${timeoutMs} ms; reconnecting`);
        this.settle({ ok: false, error: "timeout" });
        this.drop(sock);
        this.ensure();
      }, timeoutMs);
      this.pending = { resolve, timer };
      try {
        sock.send(JSON.stringify({ type: "response.create", ...body }));
      } catch (e: any) {
        this.settle({ ok: false, error: `send failed: ${String(e?.message ?? e)}` });
        this.drop(sock);
        this.fail("send failed");
      }
    });
  }

  close(): void {
    this.closed = true;
    if (this.rotateTimer) clearTimeout(this.rotateTimer);
    this.rotateTimer = null;
    if (this.sock) this.drop(this.sock);
  }

  private onMessage(data: unknown) {
    let e: any;
    try {
      e = JSON.parse(String(data));
    } catch {
      return;
    }
    if (!e || !DONE.has(e.type) || !this.pending) return;
    if (e.type === "error") {
      const err = e.error ?? e;
      this.settle({ ok: false, error: `${err.code ?? err.type ?? "error"}: ${String(err.message ?? "").slice(0, 200)}` });
    } else if (e.type === "response.failed") {
      const err = e.response?.error ?? {};
      this.settle({ ok: false, error: `failed: ${err.code ?? ""} ${String(err.message ?? "").slice(0, 200)}`.trim() });
    } else this.settle({ ok: true, response: e.response ?? {}, conn: this.conn });
    if (this.rotateWhenIdle) this.rotate();
  }

  private settle(r: SocketReply) {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    clearTimeout(p.timer);
    p.resolve(r);
  }

  /** Forgets a socket (closing it) and fails whatever was waiting on it. */
  private drop(sock: SocketLike) {
    if (this.sock !== sock) return;
    this.sock = null;
    this.open = false;
    this.opening = false;
    this.settle({ ok: false, error: "connection lost" });
    sock.onopen = sock.onmessage = sock.onerror = sock.onclose = null;
    try {
      sock.close();
    } catch {
      // already closed
    }
  }

  private fail(why: string) {
    this.coolUntil = this.now() + this.coolMs;
    this.o.log(`responses-ws: ${why}; using HTTP for ${Math.round(this.coolMs / 1000)} s`);
  }

  private scheduleRotate() {
    if (this.rotateTimer) clearTimeout(this.rotateTimer);
    const t = setTimeout(() => {
      this.rotateTimer = null;
      if (this.pending) this.rotateWhenIdle = true;
      else this.rotate();
    }, Math.max(0, this.maxAgeMs - (this.now() - this.openedAt)));
    (t as any)?.unref?.();
    this.rotateTimer = t;
  }

  /** Closes an ageing connection while idle; reopens it only when Bobby was used in the last 10 minutes. */
  private rotate() {
    this.rotateWhenIdle = false;
    if (!this.sock || this.closed) return;
    const busyLately = this.now() - this.lastUsed < 10 * 60_000;
    this.o.log(`responses-ws: rotating the connection after ${Math.round((this.now() - this.openedAt) / 60_000)} min${busyLately ? "" : " (idle: reopened on the next call)"}`);
    this.drop(this.sock);
    if (busyLately) this.ensure();
  }
}
