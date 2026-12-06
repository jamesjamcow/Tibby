// Every contract example the Mouth sends or receives parses, and the Mouth
// handles each one it receives without crashing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Mouth } from "../src/mouth";
import { connectHub } from "../src/hub";
import type { Frame } from "../src/hub";

const md = readFileSync(new URL("../../CONTRACT.md", import.meta.url), "utf8");
const section = (name: string) => md.split(/^## /m).find((s) => s.startsWith(name))!;
const inline = (s: string): Frame[] => [...s.matchAll(/`(\{"type".*?\})`/g)].map((m) => JSON.parse(m[1]));

test("Mouth examples: everything the Mind sends is handled; everything we send has the contract's shape", async () => {
  const ex = inline(section("Mouth"));
  const toMouth = ex.filter((f) => f.to === "mouth");
  const fromMouth = ex.filter((f) => f.to === undefined);
  assert.deepEqual(toMouth.map((f) => f.type).sort(), ["correct", "hush", "say", "sleep", "whisper"]);
  assert.deepEqual(fromMouth.map((f) => f.type).sort(), ["asleep", "heard", "say_done", "say_started", "spoke", "wake"]);

  const sent: Frame[] = [];
  const m = new Mouth({ send: (f) => sent.push(f), log: () => {}, voice: async () => ({ sendUserMessage() {}, sendContextualUpdate() {}, speak() {}, toolResult() {}, interrupt() {}, setMicMuted() {}, async end() {} }) });
  for (const f of toMouth) m.onHub(f); // asleep
  await m.wake();
  for (const f of toMouth) m.onHub(f); // live
  await new Promise((r) => setImmediate(r));
  const shapes = new Map(fromMouth.map((f) => [f.type, Object.keys(f).sort().join(",")]));
  for (const f of sent) {
    if (f.type === "voice_caps") continue; // protocol v2 (mind/PROTOCOL-V2.md), not in CONTRACT.md v1
    const keys = Object.keys(f).sort().join(",");
    const want = shapes.get(f.type)!;
    assert.ok(keys === want || (f.type === "say_done" && keys === "re,spoken,type"), `${f.type}: ${keys} vs ${want}`);
  }
});

test("Connecting/Routing examples: our hello matches, welcome makes us live, peers and unknown frames are ignored", () => {
  const ex = [...inline(section("Connecting")), ...inline(section("Routing"))];
  const hello = ex.find((f) => f.type === "hello")!;
  const welcome = ex.find((f) => f.type === "welcome")!;
  const peers = ex.find((f) => f.type === "peers")!;
  assert.ok(hello && welcome && peers);
  for (const role of ["mouth"] as const) {
    const sent: string[] = [];
    const got: Frame[] = [];
    let sock: any;
    class FakeWS {
      readyState = 1; onopen: any = null; onmessage: any = null; onclose: any = null; onerror: any = null;
      constructor(public url: string) { sock = this; }
      send(d: string) { sent.push(d); }
      close() {}
    }
    const hub = connectHub({ hubUrl: "ws://127.0.0.1:8765", token: "t", role, log: () => {}, onMessage: (m) => got.push(m), WebSocketImpl: FakeWS as any });
    assert.match(sock.url, new RegExp(`/${role}\\?token=t$`));
    sock.onopen({});
    const ours = JSON.parse(sent[0]);
    assert.deepEqual(Object.keys(ours).sort(), Object.keys(hello).sort());
    assert.deepEqual(ours, { ...hello, role });
    assert.equal(hub.state, "connecting");
    sock.onmessage({ data: JSON.stringify(welcome) });
    assert.equal(hub.state, "live");
    sock.onmessage({ data: JSON.stringify(peers) });
    assert.deepEqual(got.map((f) => f.type), ["peers"]); // delivered to the handler, which ignores it
    hub.stop();
  }
  // The Mouth ignores peers (and anything else it doesn't know) without sending anything.
  const out: Frame[] = [];
  const m = new Mouth({ send: (f) => out.push(f), log: () => {}, voice: async () => ({ sendUserMessage() {}, sendContextualUpdate() {}, speak() {}, toolResult() {}, interrupt() {}, setMicMuted() {}, async end() {} }) });
  m.onHub(peers);
  m.onHub({ type: "brand_new", to: "mouth" });
  assert.deepEqual(out, []);
});
