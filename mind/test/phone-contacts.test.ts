// The phone's address book, read through Hands: all of it for local matching, and only the
// people the user names for the model.

import test from "node:test";
import assert from "node:assert/strict";
import { contactsFromHands, mentioned } from "../src/contacts";
import { ShortcutIndex } from "../src/shortcuts";
import { setup, until } from "./helpers";

const BOOK = [
  { name: "Priya Shah", phone: "+14165550101", email: "priya@example.com" },
  { name: "Tom Okafor", phone: "+14165550102" },
  { name: "Dr. Lena Weiss", email: "lena@example.com" },
  { name: "Grandma", phone: "+14165550104" },
];

test("contactsFromHands keeps people with a name and a number or an email, and marks them", () => {
  const got = contactsFromHands([...BOOK, { name: "  ", phone: "+14165550105" }, { name: "No Way", phone: "call me" }, { name: "Bare" }, { phone: "+14165550106" }, "junk", null]);
  assert.deepEqual(got.map((c) => c.name), ["Priya Shah", "Tom Okafor", "Dr. Lena Weiss", "Grandma"]);
  assert.ok(got.every((c) => c.fromPhone));
  assert.deepEqual(contactsFromHands(undefined), []);
});

test("mentioned: someone from the address book counts only when a word of their name was said", () => {
  const book = contactsFromHands(BOOK);
  const names = (said: string) => mentioned(book, said).map((c) => c.name);
  assert.deepEqual(names("text Priya I'm late"), ["Priya Shah"]);
  assert.deepEqual(names("is Tom's number in there? and email LENA"), ["Tom Okafor", "Dr. Lena Weiss"]);
  assert.deepEqual(names("what's the weather tomorrow"), [], "'tomorrow' is not Tom");
  assert.deepEqual(names(""), []);
});

test("a send to someone only in the address book is still confirmed under unknown_contacts", () => {
  const idx = new ShortcutIndex();
  const ctx = { contacts: [{ name: "Alex", phone: "+14155550123" }, ...contactsFromHands(BOOK)], now: new Date("2026-11-28T10:00:00") };
  const known = (id: string, slots: Record<string, string>) => (idx.plan(id, slots, ctx) as any).recipient.known;
  assert.equal(known("sms.send", { to: "Alex", body: "hi" }), true, "typed into CONTACTS by the owner");
  assert.equal(known("sms.send", { to: "Priya", body: "hi" }), false);
  assert.equal(known("email.send", { to: "Priya", body: "hi" }), false);
  assert.equal(known("phone.dial", { to: "Tom" }), false);
  assert.equal(known("call.ai", { to: "Grandma", goal: "Say hi." }), false);
});

test("on the phone: texting someone from the address book needs no model call, and the model hears only of people named", async () => {
  const t = await setup({ v2: true, phoneContacts: BOOK });
  try {
    assert.ok(await until(() => t.lines.some((l) => /contacts: 4 from the phone's address book/.test(l))));
    assert.ok(!t.lines.some((l) => /Priya|4165550101|priya@/.test(l)), "no name, number or address in the log");
    t.mouth!.request("text Priya I'm running late");
    assert.ok(await until(() => t.hub.phone.texts.length === 1, 8000));
    assert.deepEqual([t.hub.phone.texts[0].to, t.hub.phone.texts[0].body], ["+14165550101", "I'm running late"]);
    assert.equal(t.ai.count("route"), 0, "matched locally");
    // A request the router has to read: it is told about Tom, who was named, and not the others.
    t.mouth!.request("what did Tom say about dinner");
    assert.ok(await until(() => t.ai.count("route") === 1));
    const line = t.ai.calls.find((c) => c.role === "route")!.user.split("\n").find((l) => l.startsWith("Contacts:"))!;
    assert.match(line, /Alex \(phone\)/, "the owner's own list, as before");
    assert.match(line, /Tom Okafor \(phone\)/);
    assert.match(line, /Priya Shah/, "named earlier in the conversation");
    assert.doesNotMatch(line, /Lena|Grandma/);
    assert.doesNotMatch(t.ai.calls.map((c) => c.user + c.system).join("\n"), /4165550102|lena@example\.com/, "numbers and addresses never go to the model");
  } finally {
    await t.close();
  }
});

test("not allowed yet: nothing is read, and the next wake asks again", async () => {
  const t = await setup({ v2: true, phoneContacts: BOOK, phoneContactsError: "no_permission" });
  try {
    assert.ok(await until(() => t.lines.some((l) => /address book can't be read \(no_permission\)/.test(l))));
    t.mouth!.request("text Priya hello");
    assert.ok(await until(() => t.ai.count("route") === 1), "Priya isn't known, so the router reads it");
    assert.equal(t.hub.phone.texts.length, 0);
    // The owner allows it on the settings screen; the next wake picks it up.
    t.hub.phone.contactsError = "";
    const asked = t.fromMind("contacts").length;
    t.brain.handle({ type: "wake" });
    assert.ok(await until(() => t.fromMind("contacts").length === asked + 1));
    assert.ok(await until(() => t.lines.filter((l) => /contacts: 4 from the phone's address book/.test(l)).length >= 1));
  } finally {
    await t.close();
  }
});

test("an older Hands that doesn't list the feature is not asked, and nothing changes", async () => {
  const t = await setup({ v2: true });
  try {
    await until(() => t.lines.some((l) => /apps: \d+ from hands/.test(l)));
    assert.equal(t.fromMind("contacts").length, 0);
  } finally {
    await t.close();
  }
});
