// hands/src/timers.ts: the timer pump that fires overdue timers while React Native's timers are
// frozen (app in the back). Run: npx tsx --test tests/timers.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installTimerPump } from '../../hands/src/timers';

/** Stand-in for React Native's timers in the background: nothing fires until `thaw()`. */
function frozen() {
  let t = 0;
  let id = 0;
  const pending = new Map<number, { fn: () => void; due: number }>();
  const g = {
    setTimeout: (fn: () => void, ms: number) => (pending.set(++id, { fn, due: t + ms }), id),
    clearTimeout: (i: number) => void pending.delete(i),
    setInterval: () => 0,
    clearInterval: () => {},
  };
  const thaw = () => {
    for (const [i, p] of [...pending]) if (p.due <= t && pending.delete(i)) p.fn();
  };
  return { g, pending, thaw, advance: (ms: number) => (t += ms), now: () => t };
}

test('the pump fires overdue timeouts once, in due order; React Native firing later does nothing', () => {
  const f = frozen();
  const pump = installTimerPump(f.g, f.now);
  const fired: string[] = [];
  f.g.setTimeout(() => fired.push('b'), 200);
  f.g.setTimeout(() => fired.push('a'), 100);
  f.g.setTimeout(() => fired.push('later'), 5_000);
  f.advance(1_000);
  pump();
  assert.deepEqual(fired, ['a', 'b']);
  f.advance(10_000);
  f.thaw(); // the app comes to the front: React Native fires its overdue timers
  assert.deepEqual(fired, ['a', 'b', 'later']);
  pump();
  assert.deepEqual(fired, ['a', 'b', 'later'], 'nothing fires twice');
});

test('intervals repeat from the pump and stop when cleared; clearTimeout works on either path', () => {
  const f = frozen();
  const pump = installTimerPump(f.g, f.now);
  let n = 0;
  const iv = f.g.setInterval(() => n++, 500);
  for (let i = 0; i < 4; i++) {
    f.advance(250);
    pump();
  }
  assert.equal(n, 2);
  f.g.clearInterval(iv);
  f.advance(5_000);
  pump();
  f.thaw();
  assert.equal(n, 2);
  let hit = false;
  const to = f.g.setTimeout(() => (hit = true), 100);
  f.g.clearTimeout(to);
  f.advance(1_000);
  pump();
  f.thaw();
  assert.equal(hit, false);
  assert.equal(f.pending.size, 0, 'no React Native timer left behind');
});

test('a throwing timer does not stop the others; arguments are passed through', () => {
  const f = frozen();
  const pump = installTimerPump(f.g, f.now);
  const got: unknown[] = [];
  const err = console.error;
  console.error = () => {};
  try {
    f.g.setTimeout(() => {
      throw new Error('boom');
    }, 10);
    f.g.setTimeout((x: unknown) => got.push(x), 20, 'arg');
    f.advance(100);
    pump();
  } finally {
    console.error = err;
  }
  assert.deepEqual(got, ['arg']);
});
