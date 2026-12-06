import { test } from "node:test";
import assert from "node:assert/strict";
import { WebSocketServer, WebSocket as NodeWS } from "ws";
import { connectHub, type Frame } from "../src/hub";

const WS = NodeWS as unknown as { new (url: string): never };

function server(port: number, onHello: (ws: NodeWS, role: string, hello: Frame) => void) {
  const wss = new WebSocketServer({ port, host: "127.0.0.1" });
  wss.on("connection", (ws, req) => {
    const role = new URL(req.url!, "ws://x").pathname.slice(1);
    ws.once("message", (d) => onHello(ws, role, JSON.parse(String(d))));
  });
  return wss;
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("hello first, welcome makes it live, unknown frames ignored, reconnects after a drop", async () => {
  const hellos: Frame[] = [];
  let conns = 0;
  const wss = server(8811, (ws, role, hello) => {
    hellos.push(hello);
    conns++;
    ws.send(JSON.stringify({ type: "welcome", v: 1 }));
    ws.send("not json");
    ws.send(JSON.stringify({ type: "brand_new", x: 1 }));
    ws.send(JSON.stringify({ type: "say", to: "mouth", id: "m1", text: "hi" }));
    if (conns === 1) setTimeout(() => ws.close(1011, "drop"), 50);
  });
  const got: Frame[] = [];
  const hub = connectHub({ hubUrl: "ws://127.0.0.1:8811", token: "t", role: "mouth", log: () => {}, onMessage: (m) => got.push(m), WebSocketImpl: WS, delays: [50, 50] });
  await wait(300);
  assert.deepEqual(hellos[0], { type: "hello", role: "mouth", v: 1 });
  assert.equal(conns, 2, "reconnected");
  assert.equal(hub.state, "live");
  assert.deepEqual(got.map((m) => m.type), ["brand_new", "say", "brand_new", "say"]);
  hub.stop();
  wss.close();
});

test("close code 4001 means replaced: never reconnect", async () => {
  let conns = 0;
  const wss = server(8812, (ws) => {
    conns++;
    ws.send(JSON.stringify({ type: "welcome", v: 1 }));
    setTimeout(() => ws.close(4001, "replaced"), 30);
  });
  const hub = connectHub({ hubUrl: "ws://127.0.0.1:8812", token: "t", role: "mouth", log: () => {}, onMessage: () => {}, WebSocketImpl: WS, delays: [20] });
  await wait(250);
  assert.equal(conns, 1);
  assert.equal(hub.state, "replaced");
  wss.close();
});

test("a WebSocket constructor that throws is retried, not thrown", async () => {
  let tries = 0;
  class Boom {
    constructor() {
      tries++;
      throw new Error("bad url");
    }
  }
  const hub = connectHub({ hubUrl: "ws://x", token: "t", role: "mouth", log: () => {}, onMessage: () => {}, WebSocketImpl: Boom as any, delays: [5] });
  await new Promise((r) => setTimeout(r, 40));
  hub.stop();
  assert.ok(tries >= 2, `retried (${tries} tries)`);
});
