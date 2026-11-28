// Background timers. React Native fires setTimeout/setInterval on display frames, and with the app
// in the back there are none: Samsung stops frame callbacks for background apps outright ("stop
// animation in background states"), and stock Android pauses RN's timers unless a headless task
// runs. Bobby works with the app in the back, so the Mind's idle sleep, the Mouth's time limits and
// the barge-in resume all froze until the app came to the front.
//
// installTimerPump wraps the global timers: each timer still uses React Native's own timer, and is
// also recorded with its due time. pump() fires every timer that is overdue; Hands calls it on a
// native tick while the keep-alive service runs. Whichever comes first fires the timer, once.
// Plain TypeScript with no React Native imports, so it runs under Node tests.

type Fn = (...args: unknown[]) => void;
type Rec = { fn: Fn; args: unknown[]; due: number; every: number; native: unknown };
type TimerGlobals = {
  setTimeout: (...a: any[]) => any;
  clearTimeout: (id: any) => void;
  setInterval: (...a: any[]) => any;
  clearInterval: (id: any) => void;
};

/** Wraps `g`'s timers and returns the function that fires the overdue ones. */
export function installTimerPump(g: TimerGlobals, now: () => number = Date.now): () => void {
  const nativeSet = g.setTimeout;
  const nativeClear = g.clearTimeout;
  const recs = new Map<number, Rec>();
  // Far above React Native's own ids, so a timer made before install can still be cleared.
  let nextId = 1_000_000_000;

  const arm = (id: number, r: Rec) => {
    r.native = nativeSet(() => fire(id), Math.max(0, r.due - now()));
  };
  const fire = (id: number) => {
    const r = recs.get(id);
    if (!r) return; // already fired by the other path, or cleared
    nativeClear(r.native);
    if (r.every) {
      r.due = now() + r.every;
      arm(id, r);
    } else recs.delete(id);
    r.fn(...r.args);
  };
  const add =
    (repeat: boolean) =>
    (fn: unknown, ms?: unknown, ...args: unknown[]): unknown => {
      if (typeof fn !== 'function') return nativeSet(fn, ms, ...args);
      const id = nextId++;
      const delay = Math.max(0, Number(ms) || 0);
      const r: Rec = { fn: fn as Fn, args, due: now() + delay, every: repeat ? Math.max(1, delay) : 0, native: undefined };
      recs.set(id, r);
      arm(id, r);
      return id;
    };
  const clear = (id: unknown) => {
    const r = recs.get(id as number);
    if (!r) return nativeClear(id);
    recs.delete(id as number);
    nativeClear(r.native);
  };

  g.setTimeout = add(false);
  g.setInterval = add(true);
  g.clearTimeout = clear;
  g.clearInterval = clear;

  return function pump() {
    const t = now();
    const due = [...recs].filter(([, r]) => r.due <= t).sort((a, b) => a[1].due - b[1].due);
    for (const [id] of due) {
      try {
        fire(id);
      } catch (e) {
        console.error(e); // one failing timer must not stop the others
      }
    }
  };
}
