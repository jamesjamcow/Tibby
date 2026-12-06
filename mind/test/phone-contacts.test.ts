// The phone's address book, read through Hands: all of it for local matching, and only the
// people the user names for the model.

import test from "node:test";
import assert from "node:assert/strict";
import { contactsFromHands, leadingContact, mentioned, sharedRecipient } from "../src/contacts";
import { ShortcutIndex } from "../src/shortcuts";
import { confirmLine } from "../src/confirm";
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

test("mentioned: someone from the address book counts only when the user names them", () => {
  const book = contactsFromHands([...BOOK, { name: "May Kim", phone: "+14165550107" }, { name: "李雷", phone: "+14165550108" }]);
  const names = (said: string) => mentioned(book, said).map((c) => c.name);
  assert.deepEqual(names("text Priya I'm late"), ["Priya Shah"]);
  assert.deepEqual(names("is Tom's number in there? and email LENA"), ["Tom Okafor", "Dr. Lena Weiss"]);
  assert.deepEqual(names("what's the weather tomorrow"), [], "'tomorrow' is not Tom");
  // A word that is also a name: only when it is written as one.
  assert.deepEqual(names("What may I do?"), []);
  assert.deepEqual(names("May I ask something? Maybe later."), [], "capitalised only because it starts the sentence");
  assert.deepEqual(names("is May coming?"), ["May Kim"]);
  // The whole name, however it is written, and in any script.
  assert.deepEqual(names("may kim said hi"), ["May Kim"]);
  assert.deepEqual(names("call 李雷 now"), ["李雷"]);
  assert.deepEqual(names(""), []);
});

test("names in any script are matched as whole words", () => {
  const book = contactsFromHands([{ name: "李雷", phone: "+14165550108" }, { name: "Ana", phone: "+14165550109" }]);
  assert.equal(leadingContact(book, "李雷 and say hi")?.contact.name, "李雷");
  assert.equal(leadingContact(book, "Anastasia I'm late"), null, "Ana is not the start of Anastasia");
});

test("which Priya? is asked about who a request is for, never about a name inside the message", () => {
  const book = contactsFromHands([{ name: "Alex", phone: "+14155550123" }, { name: "Priya Shah", phone: "+14165550101" }, { name: "Priya Nair", phone: "+14165550110" }]);
  const who = (text: string, commands: [string, string][]) => sharedRecipient(book, text, commands.map(([said, to]) => ({ said, to })));
  assert.equal(who("text Alex I am meeting Priya tonight", [["text Alex I am meeting Priya tonight", "Alex"]]), null);
  assert.deepEqual(who("text Priya I am meeting Priya tonight", [["text Priya I am meeting Priya tonight", "Priya Shah"]]), { first: "Priya", names: ["Priya Shah", "Priya Nair"], at: 5 });
  assert.equal(who("text Priya Nair I am meeting Priya tonight", [["text Priya Nair I am meeting Priya tonight", "Priya Nair"]]), null, "the whole name was said");
  // A chain: each command's own recipient, wherever else the name is said before it.
  assert.equal(who("text Alex hi Priya, then call Priya", [["text Alex hi Priya", "Alex"], ["call Priya", "Priya Shah"]])?.at, 30);
  const mail = "email Alex with subject Lunch with Priya saying Lunch, then call Priya";
  assert.equal(who(mail, [["email Alex with subject Lunch with Priya saying Lunch", "Alex"], ["call Priya", "Priya Shah"]])?.at, mail.lastIndexOf("Priya"));
});

test("a name is a whole word in scripts that write vowels as marks", () => {
  const book = contactsFromHands([{ name: "राम", phone: "+14165550111" }]);
  assert.equal(leadingContact(book, "रामू hello"), null, "राम is not the start of रामू");
  assert.equal(leadingContact(book, "राम hello")?.contact.name, "राम");
  assert.deepEqual(mentioned(book, "call रामू now"), []);
});

test("every send and call is confirmed, naming the contact the Mind resolved, never the draft", () => {
  const idx = new ShortcutIndex();
  const ctx = { contacts: [{ name: "Alex", phone: "+14155550123" }, ...contactsFromHands(BOOK)], now: new Date("2026-11-28T10:00:00") };
  const asks = (id: string, slots: Record<string, string>) => {
    const p = idx.plan(id, slots, ctx) as any;
    const last = p.subgoals[p.subgoals.length - 1];
    return last.risk === "irreversible" ? confirmLine(last.confirm) : "no question";
  };
  assert.equal(asks("sms.send", { to: "Alex", body: "hi" }), "Here's the text to Alex. Am I good to send?", "typed into CONTACTS by the owner");
  assert.equal(asks("sms.send", { to: "Priya", body: "hi" }), "Here's the text to Priya Shah. Am I good to send?");
  assert.equal(asks("email.send", { to: "Priya", body: "hi" }), "Here's the email to Priya Shah. Am I good to send?");
  assert.equal(asks("phone.dial", { to: "Tom" }), "Am I good to call Tom Okafor?");
  assert.equal(asks("call.ai", { to: "Grandma", goal: "Say hi." }), "Am I good to call Grandma?");
});

const USED = /4165550101|priya@example\.com/;

test("on the phone: texting someone from the address book needs no model call, and the model hears only of people named", async () => {
  const t = await setup({ v2: true, phoneContacts: BOOK });
  try {
    assert.ok(await until(() => t.lines.some((l) => /contacts: 4 from the phone's address book/.test(l))));
    t.mouth!.request("text Priya I'm running late");
    assert.ok(await until(() => t.hub.phone.texts.length === 1, 8000));
    assert.deepEqual([t.hub.phone.texts[0].to, t.hub.phone.texts[0].body], ["+14165550101", "I'm running late"]);
    assert.equal(t.ai.count("route"), 0, "matched locally");
    // Her number went to the phone in the act, and nowhere else: not the log, not the published plan.
    assert.equal(t.lines.find((l) => !/^(phone|hub):/.test(l) && USED.test(l)), undefined, "the Mind logs no number");
    assert.doesNotMatch(JSON.stringify(t.hub.watched), USED);
    // A request the router has to read: it is told about Tom, who was named, and not the others.
    t.mouth!.request("what did Tom say about dinner");
    assert.ok(await until(() => t.ai.count("route") === 1));
    const line = t.ai.calls.find((c) => c.role === "route")!.user.split("\n").find((l) => l.startsWith("Contacts:"))!;
    assert.match(line, /Alex \(phone\)/, "the owner's own list, as before");
    assert.match(line, /Tom Okafor \(phone\)/);
    assert.match(line, /Priya Shah/, "named earlier in the conversation");
    assert.doesNotMatch(line, /Lena|Grandma/);
    assert.doesNotMatch(t.ai.calls.map((c) => c.user + c.system).join("\n"), /4165550101|4165550102|@example\.com/, "numbers and addresses never go to the model");
  } finally {
    await t.close();
  }
});

test("on the phone: when the text can't be opened directly, the steps that take over are given her name, not her number", async () => {
  const t = await setup({ v2: true, phoneContacts: BOOK });
  try {
    await until(() => t.lines.some((l) => /contacts: 4 from/.test(l)));
    // This phone has nothing that takes an smsto: link.
    const phone = t.hub.phone as any;
    const act = phone.actInner.bind(phone);
    phone.actInner = (m: any, d: number) => (m.do === "open" && /^smsto:/.test(m.uri ?? "") ? { ok: false, error: "not_found", why: "no app handles it" } : act(m, d));
    t.mouth!.request("text Priya I'm running late");
    assert.ok(await until(() => t.ai.count("exec") >= 1, 8000), "the executor took over");
    const exec = t.ai.calls.filter((c) => c.role !== "route").map((c) => c.user).join("\n");
    assert.match(exec, /Open a text message to Priya Shah with "I'm running late" typed in/);
    assert.doesNotMatch(exec, USED);
    assert.equal(t.lines.find((l) => !/^(phone|hub):/.test(l) && USED.test(l)), undefined, "the Mind logs no number");
    assert.doesNotMatch(JSON.stringify(t.hub.watched), USED);
  } finally {
    await t.close();
  }
});

test("on the phone: a shared first name inside the message asks nothing and stays as said", async () => {
  const t = await setup({ v2: true, phoneContacts: [...BOOK, { name: "Priya Nair", phone: "+14165550110" }] });
  try {
    await until(() => t.lines.some((l) => /contacts: 5 from/.test(l)));
    t.mouth!.request("text Alex I am meeting Priya tonight");
    assert.ok(await until(() => t.hub.phone.texts.length === 1, 8000));
    assert.deepEqual([t.hub.phone.texts[0].to, t.hub.phone.texts[0].body], ["+14155550123", "I am meeting Priya tonight"]);
    assert.equal(t.fromMind("ask_request").length, 0);
  } finally {
    await t.close();
  }
});

test("on the phone: one answer to 'Which Priya?' goes to every command that is for her", async () => {
  const t = await setup({ v2: true, phoneContacts: [...BOOK, { name: "Priya Nair", phone: "+14165550110" }], autoAnswer: { heard: "the second one" } });
  try {
    await until(() => t.lines.some((l) => /contacts: 5 from/.test(l)));
    t.mouth!.request("text Priya I am outside, then call Priya");
    assert.ok(await until(() => t.hub.phone.texts.length === 1 && t.acts().some((a) => /^tel:/.test(a.uri ?? "")), 10000));
    assert.equal(t.fromMind("ask_request").length, 1, "asked once");
    assert.equal(t.hub.phone.texts[0].to, "+14165550110");
    assert.deepEqual(t.acts().filter((a) => /^tel:/.test(a.uri ?? "")).map((a) => a.uri), ["tel:+14165550110"], "and the call is to the same Priya");
    // Another shared first name in between (two Toms) doesn't stop the answer reaching the last command.
    const all = sharedRecipient(contactsFromHands([...BOOK, { name: "Priya Nair", phone: "+14165550110" }, { name: "Tom Lee", phone: "+14165550112" }]), "text Priya Nair hi, then call Tom, then call Priya", [{ said: "text Priya Nair hi", to: "Priya Nair" }, { said: "call Tom", to: "Tom Okafor" }, { said: "call Priya", to: "Priya Shah" }], "Priya");
    assert.deepEqual([all?.first, all?.at], ["Priya", "text Priya Nair hi, then call Tom, then call Priya".lastIndexOf("Priya")]);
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
