// The confirmation policy: only critical steps ask (contacting someone, known contacts too;
// posting; sharing; paying/buying/ordering/booking; deleting for good), with one templated
// question that never reads the draft. With GPT Live's Decisions (voice_caps.decisions) a yes is
// trusted as sorted; "no, change X" edits the draft and asks again; no or silence deletes it.
// The Realtime Mouth keeps its transcript check.

import { test } from "node:test";
import assert from "node:assert/strict";
import { IRREVERSIBLE_LABEL, confirmLine, impactOfLabel } from "../src/confirm";
import { Executor, subgoalFromModel, type ExecDeps } from "../src/exec";
import type { Confirm, HandsAct, Msg } from "../src/types";
import { CONTACTS, setup, sleep, until, type T } from "./helpers";

const EMAIL = "send an email to Hamza saying I'm late";
const ASK_HAMZA = "Here's the email to Hamza. Am I good to send?";
const ended = (t: T) => t.fromMind("task_update").filter((m) => ["done", "failed", "cancelled"].includes(m.status));

test("templates: one short question per kind of step, never the draft", () => {
  assert.equal(confirmLine({ impact: "email", to: "Hamza" }), "Here's the email to Hamza. Am I good to send?");
  assert.equal(confirmLine({ impact: "text", to: "Sarah" }), "Here's the text to Sarah. Am I good to send?");
  assert.equal(confirmLine({ impact: "message" }), "Here's the message. Am I good to send?");
  assert.equal(confirmLine({ impact: "call", to: "Mom" }), "Am I good to call Mom?");
  assert.equal(confirmLine({ impact: "post" }), "Am I good to post it?");
  assert.equal(confirmLine({ impact: "share" }), "Am I good to share it?");
  assert.equal(confirmLine({ impact: "delete" }), "Am I good to delete it?");
  assert.equal(confirmLine({ impact: "order" }), "Am I good to place the order?");
  assert.equal(confirmLine({}), "Am I good to go ahead?");
});

test("risk classes: a model's impact decides; saving, drafting, archiving and undoing are safe", () => {
  const dw = { app: "", text_present: "", text_absent: "", describe: "x" };
  const note = subgoalFromModel({ goal: "Create the note", done_when: dw, impact: "none" });
  assert.equal(note.risk, "safe");
  assert.equal(note.confirm, undefined);
  const send = subgoalFromModel({ goal: "Send it", done_when: dw, impact: "email" });
  assert.equal(send.risk, "irreversible");
  assert.deepEqual(send.confirm, { impact: "email" });
  for (const l of ["Send", "Send SMS", "Send details", "Call Mom", "Call Waiting Room", "Purchase history pass", "Post", "Publish", "Pay now", "Buy now", "Place order", "Book now", "Delete forever", "Empty trash", "Call"]) assert.ok(IRREVERSIBLE_LABEL.test(l), l);
  for (const l of ["Save", "Done", "Create", "New note", "Archive", "Delete", "Remove", "Undo", "Submit", "Share", "Order history", "Purchase history", "Call settings", "Call log", "Bookmarks", "Settings"]) assert.ok(!IRREVERSIBLE_LABEL.test(l), l);
  assert.equal(impactOfLabel("Send SMS"), "message");
  assert.equal(impactOfLabel("Delete forever"), "delete");
});

test("a note never asks: typing it and tapping Save goes through with no confirmation", async () => {
  let text = "";
  let saved = false;
  const editor = (): Msg => ({
    type: "screen_result",
    app: "com.google.android.keep",
    nodes: [
      { n: 0, text: "Save", cls: "Button", bounds: [800, 100, 1040, 200], tap: true },
      { n: 1, text, hint: text ? "" : "Note", cls: "EditText", bounds: [40, 300, 1040, 900], edit: true, tap: true },
      { n: 2, desc: "Archive", cls: "ImageButton", bounds: [600, 100, 700, 200], tap: true },
      { n: 3, desc: "Delete", cls: "ImageButton", bounds: [700, 100, 800, 200], tap: true },
      { n: 4, desc: "Pin", cls: "ImageButton", bounds: [500, 100, 600, 200], tap: true },
      { n: 5, text: "Edited just now", cls: "TextView", bounds: [40, 2000, 600, 2080] },
    ],
  });
  const list = (): Msg => ({ type: "screen_result", app: "com.google.android.keep", nodes: [{ n: 0, text: "Buy milk", tap: true, bounds: [40, 300, 1040, 400] }, { n: 1, desc: "New note", tap: true, bounds: [900, 2000, 1040, 2140] }, { n: 2, text: "Notes", bounds: [40, 100, 400, 200] }, { n: 3, desc: "Search your notes", tap: true, bounds: [400, 100, 1040, 200] }] });
  let screen = editor();
  const asked: Confirm[] = [];
  const act = (o: Record<string, unknown>) => ({ do: "tap", n: -1, target_text: "", text: "", mode: "", dir: "", key: "", app: "", ms: -1, irreversible: false, expect: { app: "", text_present: "", text_absent: "", field_label: "", field_value: "" }, ...o });
  const deps: ExecDeps = {
    model: async (req) => ({ json: req.purpose === "check" ? { done: saved, why: saved ? "saved" : "still editing" } : saved ? { status: "done", say: "", note: "", question: "", options: [], actions: [] } : { status: "act", say: "Writing it.", note: "", question: "", options: [], actions: [act({ do: "type", n: 1, text: "Buy milk" }), act({ n: 0, expect: { text_present: "Buy milk" } })] }, stopReason: null, ms: 1 }),
    log: () => {},
    systems: { exec: "exec", escalate: "escalate", check: "check" },
    readScreen: async () => screen,
    act: async (a: HandsAct) => {
      if (a.do === "type") text = String(a.text ?? "");
      if (a.do === "tap" && ((a.on as any)?.n === 0 || (a.on as any)?.text === "Save")) saved = true;
      screen = saved ? list() : editor();
      return { ok: true, screen, app: screen.app };
    },
    narrate: () => {},
    gate: async () => "go",
    confirm: async (c) => (asked.push(c), true),
    ask: async () => ({ kind: "note", note: "" }),
    canAsk: () => false,
    escalations: { left: () => 0, take: () => {} },
    counters: { exec: 0, escalate: 0, check: 0 },
    race: (p) => p,
  };
  const spec = subgoalFromModel({ goal: "Write the note 'Buy milk' and save it", done_when: { app: "", text_present: "Buy milk", text_absent: "", describe: "The note is saved" }, impact: "none" });
  const r = await new Executor(deps).runGrounded({ spec, taskGoal: "Make a note: buy milk", scratch: [], confirmed: false, budget: 6, wrote: [] }, []);
  assert.ok(r.ok, JSON.stringify(r));
  assert.ok(saved);
  assert.deepEqual(asked, [], "nothing asked");
});

test("a reminder never asks, even one that names a contact", async () => {
  const t = await setup({ v2: true, decisions: true, autoConfirm: null });
  try {
    t.mouth!.request("remind me to call Mom at 7pm");
    assert.ok(await until(() => ended(t).length > 0, 6000));
    assert.equal(ended(t)[0].status, "done");
    assert.equal(t.fromMind("confirm_request").length, 0);
  } finally {
    await t.close();
  }
});

test("an email to a known contact asks with the template, on the task's delegation; yes sends", async () => {
  const t = await setup({ v2: true, decisions: true, autoConfirm: null });
  try {
    t.mouth!.request(EMAIL, EMAIL, { dg: "dg1", difficulty: 1.6 });
    assert.ok(await until(() => !!t.mouth!.pendingConfirm, 4000), "asked, though Hamza is a known contact");
    const ask = t.fromMind("confirm_request")[0];
    assert.equal(ask.summary, ASK_HAMZA);
    assert.ok(!/late/.test(ask.summary), "the draft is not read out");
    assert.equal(ask.dg, "dg1");
    assert.ok(t.fromMind("task_update").some((m) => m.status === "waiting_confirm" && m.text === ASK_HAMZA && m.dg === "dg1"));
    assert.ok(t.fromMind("progress").some((m) => m.dg === "dg1"), "lines about the task carry its delegation");
    await sleep(200);
    assert.equal(t.hub.phone.mails.length, 0, "nothing sent while waiting");
    // Live's Decisions sorted this as a yes. The words alone would fail the transcript check.
    t.mouth!.confirm(true, "yeah no worries, go", { dg: "dg2" });
    assert.ok(await until(() => t.hub.phone.mails.length === 1, 4000), "sent on the yes");
    assert.ok(await until(() => ended(t).length > 0, 4000));
    const done = t.fromMind("progress").find((m) => m.text === "Sent it to Hamza.");
    assert.equal(done?.dg, "dg2", "the outcome goes out on the delegation that answered");
  } finally {
    await t.close();
  }
});

test("'No, say ... and ask again' edits the draft and asks again with a fresh question", async () => {
  const t = await setup({ v2: true, decisions: true, autoConfirm: null });
  try {
    t.mouth!.request(EMAIL, EMAIL, { dg: "dg1" });
    assert.ok(await until(() => !!t.mouth!.pendingConfirm, 4000));
    const first = t.mouth!.pendingConfirm.id;
    t.mouth!.confirm(false, "no, say I'm 10 minutes late and ask again", { edit: "say I'm 10 minutes late instead", dg: "dg3" });
    assert.ok(await until(() => t.fromMind("confirm_request").length === 2, 6000), "asked again");
    const again = t.fromMind("confirm_request")[1];
    assert.notEqual(again.id, first);
    assert.equal(again.summary, ASK_HAMZA);
    assert.equal(again.dg, "dg3");
    assert.equal(t.hub.phone.compose.body, "I'm 10 minutes late", "the new draft is on screen");
    assert.equal(t.hub.phone.mails.length, 0);
    assert.equal(t.ai.count("route"), 1, "one router call for the change");
    t.mouth!.confirm(true, "yes");
    assert.ok(await until(() => t.hub.phone.mails.length === 1, 4000));
    await sleep(100);
    assert.deepEqual(t.hub.phone.mails.map((m) => m.body), ["I'm 10 minutes late"], "only the edited email went");
    assert.equal(ended(t)[0]?.status, "done");
  } finally {
    await t.close();
  }
});

test("a plain no deletes the draft and backs out of the compose screen", async () => {
  const t = await setup({ v2: true, decisions: true, autoConfirm: null });
  try {
    t.mouth!.request(EMAIL);
    assert.ok(await until(() => !!t.mouth!.pendingConfirm, 4000));
    assert.equal(t.hub.phone.screen.kind, "gmail_compose");
    t.mouth!.confirm(false, "nah");
    assert.ok(await until(() => t.fromMind("progress").some((m) => /I've cleared what I wrote/.test(m.text)), 4000));
    assert.equal(t.hub.phone.mails.length, 0, "nothing sent");
    assert.deepEqual([t.hub.phone.compose.subject, t.hub.phone.compose.body], ["", ""], "subject and body taken back");
    assert.notEqual(t.hub.phone.screen.kind, "gmail_compose", "backed out of the draft");
    assert.equal(ended(t)[0].status, "cancelled");
  } finally {
    await t.close();
  }
});

test("silence (no answer in time) deletes the draft", async () => {
  const t = await setup({ v2: true, decisions: true, autoConfirm: null, timing: { confirmMs: 400 } });
  try {
    t.mouth!.request("text Alex I'm late");
    assert.ok(await until(() => !!t.mouth!.pendingConfirm, 4000));
    assert.equal(t.mouth!.pendingConfirm.summary, "Here's the text to Alex. Am I good to send?");
    assert.ok(await until(() => ended(t).length > 0, 4000));
    assert.equal(ended(t)[0].status, "cancelled");
    assert.ok(await until(() => t.hub.phone.sms.body === "", 2000), "the message box is empty");
    assert.equal(t.hub.phone.texts.length, 0);
    assert.ok(t.lines.some((l) => /timed out/.test(l)));
  } finally {
    await t.close();
  }
});

test("Realtime Mouth unchanged: its yes still needs an affirmative transcript, and a short request still answers", async () => {
  // The same words that go through with Decisions are not enough from the Realtime voice model.
  let t = await setup({ v2: true, autoConfirm: { ok: true, heard: "yeah no worries, go" } });
  try {
    t.mouth!.request(EMAIL);
    assert.ok(await until(() => ended(t).length > 0, 6000));
    assert.equal(ended(t)[0].status, "cancelled");
    assert.equal(t.hub.phone.mails.length, 0);
    assert.equal(t.fromMind("confirm_request")[0].summary, ASK_HAMZA);
  } finally {
    await t.close();
  }
  // The loose path: the Realtime voice model answers with request("yes").
  t = await setup({ v2: true, autoConfirm: null });
  try {
    t.mouth!.request(EMAIL);
    assert.ok(await until(() => !!t.mouth!.pendingConfirm, 4000));
    t.mouth!.request("yes");
    assert.ok(await until(() => t.hub.phone.mails.length === 1, 4000), "a short yes request answered it");
  } finally {
    await t.close();
  }
  // With Decisions a request is only ever a new request: it doesn't answer the confirmation.
  t = await setup({ v2: true, decisions: true, autoConfirm: null });
  try {
    t.mouth!.request(EMAIL);
    assert.ok(await until(() => !!t.mouth!.pendingConfirm, 4000));
    t.mouth!.request("yes");
    await sleep(400);
    assert.equal(t.hub.phone.mails.length, 0, "still waiting for confirm_reply");
    assert.ok(t.fromMind("task_update").some((m) => m.status === "waiting_confirm"));
  } finally {
    await t.close();
  }
});

test("a recipe recorded where Tibby had to ask never replays unasked in a sub-goal marked safe", async () => {
  // Each run, the router (wrongly) marks the Send sub-goal safe or not; the executor's own flag catches the tap.
  for (const first of [true, false]) {
    let safe = first;
    const t = await setup({
      v2: true,
      model: (_hub, inner) => async (req) => {
        const r = await inner(req);
        if (req.purpose === "route" && safe) for (const task of r.json?.tasks ?? []) for (const s of task.subgoals ?? []) s.impact = "none";
        return r;
      },
    });
    try {
      t.mouth!.request("reply to Sarah and tell her 3 works");
      assert.ok(await until(() => ended(t).length === 1, 8000));
      assert.equal(t.fromMind("confirm_request").length, 1, "asked before Send");
      t.hub.phone.reset();
      safe = true;
      t.mouth!.request("reply to Sarah and tell her 3 works");
      assert.ok(await until(() => ended(t).length === 2, 8000));
      assert.equal(t.hub.phone.sent?.text, "3 works for me.");
      assert.equal(t.fromMind("confirm_request").length, 2, `asked again the second time (first run ${first ? "safe" : "critical"})`);
    } finally {
      await t.close();
    }
  }
});

test("a grounded message names the person the router says it goes to, not one mentioned in it", async () => {
  const t = await setup({
    v2: true,
    autoConfirm: null,
    contacts: `${CONTACTS},Jordan Smith=+14155550177`,
    model: (_hub, inner) => async (req) => {
      if (req.purpose !== "route") return inner(req);
      const send = { goal: "Send the message", done_when: { app: "", text_present: "", text_absent: "", describe: "Sent" }, impact: "message" };
      const task = { title: "Message Jordan", goal: "Message Jordan on WhatsApp: Hamza is late", intent: "", where: "", cannot: "", done_say: "", shortcut_id: "", slots: [], app: "WhatsApp", subgoals: [send] };
      const none = { route: "tasks", question: "", options: [], whisper: "", teach: "", say: "", cancel_scope: "" };
      const r = await inner(req);
      return { ...r, json: { ...none, tasks: [{ ...task, to: "Jordan Lee" }] } };
    },
  });
  try {
    t.mouth!.request("on WhatsApp, tell Jordan Lee that Hamza is late");
    assert.ok(await until(() => !!t.mouth!.pendingConfirm, 6000));
    assert.equal(t.mouth!.pendingConfirm.summary, "Here's the message. Am I good to send?", "Jordan Lee isn't a contact (Jordan Smith is); Hamza is only in the message");
  } finally {
    await t.close();
  }
});

test("paraphrasing the confirmation prompt as 'All set — send it?' does not trigger a 'still working' correction", async () => {
  const t = await setup({ v2: true, decisions: true, autoConfirm: null });
  try {
    t.mouth!.request(EMAIL, EMAIL, { dg: "dg1" });
    assert.ok(await until(() => !!t.mouth!.pendingConfirm, 4000));
    t.mouth!.spoke("All set — send it?");
    t.mouth!.spoke("All set, ready to send.");
    await sleep(150);
    assert.deepEqual(t.fromMind("correct"), [], "no premature-done correction while waiting for confirmation");
    t.mouth!.confirm(true, "Yeah", { dg: "dg2" });
    assert.ok(await until(() => t.hub.phone.mails.length === 1, 4000), "email sends on yes");
  } finally {
    await t.close();
  }
});
