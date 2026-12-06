// The shortcut index: common requests that skip UI driving entirely by firing an Android intent
// through Hands' `open` (or `launch`), then checking the result in code. Built once at start and
// held in memory. Two ways in:
//   1. matchLocal(): a cheap keyword/regex pre-match on what the user said. When it is confident
//      (all required slots filled, the recipient known), the task starts with no model call at all.
//   2. The router: CATALOGUE is embedded in its instructions; it returns {shortcut_id, slots}.
// Lookup by id is a Map get. Recipes (saved grounded runs) join the same index (see recipes.ts).

import type { HandsAct, SubgoalSpec, TaskPlan } from "./types";
import { findContact, leadingContact, type Contact } from "./contacts";
import { APP_LABELS } from "./screen";
import type { AppInventory } from "./apps";

export type SlotDef = { name: string; required: boolean; desc: string };

/** `apps` is what is installed on this phone, when the Mind knows (see apps.ts). */
export type ShortcutCtx = { contacts: Contact[]; now: Date; apps?: AppInventory };

export type LocalMatch = { id: string; slots: Record<string, string>; confidence: "high" | "low" };

export type Shortcut = {
  id: string;
  intent: string;
  slots: SlotDef[];
  /** Words that suggest this shortcut (for the router catalogue and a cheap ranking). */
  keywords: string[];
  /** Local pre-match on one command. */
  match?: (text: string, ctx: ShortcutCtx) => LocalMatch | null;
  /** Builds the task: sub-goals with direct acts and done_when checks. */
  plan: (slots: Record<string, string>, ctx: ShortcutCtx) => TaskPlan | { error: string };
  /**
   * A check in code on the router's choice of this shortcut, given what the user actually said.
   * Returns another shortcut to use instead, or null to go ahead.
   */
  instead?: (said: string, slots: Record<string, string>) => { id: string; slots: Record<string, string> } | null;
};

// ---------- helpers ----------

const enc = encodeURIComponent;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const clean = (s: string) => s.trim().replace(/^["'“”]+|["'“”.]+$/g, "").trim();

/** A short subject from the body: its first sentence, at most 6 words. */
export function subjectFrom(body: string): string {
  const first = body.split(/[.!?\n]/)[0].trim();
  const words = first.split(/\s+/).slice(0, 6).join(" ");
  return cap(words || "Quick note");
}

/** "7", "7:30", "7pm", "7:30 a.m." -> {h (0-23), m}. */
export function parseClock(h: string, m: string | undefined, ampm: string | undefined): { h: number; m: number } | null {
  let hh = Number(h);
  const mm = m ? Number(m) : 0;
  if (!Number.isFinite(hh) || hh > 23 || mm > 59) return null;
  const ap = (ampm ?? "").toLowerCase().replace(/\./g, "");
  if (ap === "pm" && hh < 12) hh += 12;
  if (ap === "am" && hh === 12) hh = 0;
  return { h: hh, m: mm };
}

/** Before this hour "tomorrow" means the coming morning, today's date: the user hasn't slept yet. */
export const NIGHT_ENDS_HOUR = 5;

/** "today", "tomorrow" or "" from what the user said ("tonight" and "this morning" are today). */
export function dayWord(text: string): "today" | "tomorrow" | "" {
  if (/\btomorrow\b/i.test(text)) return "tomorrow";
  if (/\b(?:today|tonight|this (?:morning|afternoon|evening))\b/i.test(text)) return "today";
  return "";
}

/** "a.m."/"p.m." from a part of the day the user named, when they gave no am/pm themselves. */
function dayPart(text: string): string | undefined {
  if (/\b(?:afternoon|evening|tonight|night)\b/i.test(text)) return "pm";
  if (/\bmorning\b/i.test(text)) return "am";
  return undefined;
}

/** A clock time in what the user said, AM/PM settled by "morning"/"tonight" when they gave none. */
function clockIn(text: string, h: string, m: string | undefined, ampm: string | undefined) {
  const t = parseClock(h, m, ampm ?? dayPart(text));
  // "at 12 tonight" is midnight.
  if (t && !ampm && t.h === 12 && /\b(?:tonight|night)\b/i.test(text)) t.h = 0;
  return t;
}

/** A day other than today or tomorrow ("on Friday", "next week", "December 3rd"): an alarm can't hold it. */
const OTHER_DAY = /\b(?:mon|tues|wednes|thurs|fri|satur|sun)day\b|\b(?:next|this) (?:week|month|weekend)\b|\bweekend\b|\bin \d+ (?:days|weeks)\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.? \d{1,2}\b|\b\d{1,2}(?:st|nd|rd|th)\b/i;

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const sameDate = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
const longDate = (d: Date) => `${WEEKDAYS[d.getDay()]}, ${MONTHS[d.getMonth()]} ${d.getDate()}`;

/**
 * When an alarm for h:m rings. Android's SET_ALARM only takes a time, and the Clock rings at its
 * next h:m. `want` is the day the user asked for: "tomorrow" said before NIGHT_ENDS_HOUR is
 * today's date (at 4:53, "7:30 tomorrow morning" is in under three hours); null when no day was said.
 */
export function alarmDays(now: Date, h: number, m: number, day: string): { ring: Date; want: Date | null } {
  const at = (d: Date) => {
    const x = new Date(d);
    x.setHours(h, m, 0, 0);
    return x;
  };
  const ring = at(now);
  if (ring.getTime() <= now.getTime()) ring.setDate(ring.getDate() + 1);
  let want: Date | null = null;
  if (day === "tomorrow") {
    want = at(now);
    if (now.getHours() >= NIGHT_ENDS_HOUR) want.setDate(want.getDate() + 1);
  } else if (day === "today") want = at(now);
  return { ring, want };
}

/** "this morning", "tomorrow", "in the morning" (before dawn)... for what Tibby says. */
export function whenWords(now: Date, d: Date): string {
  const h = d.getHours();
  if (sameDate(now, d)) {
    if (now.getHours() < NIGHT_ENDS_HOUR && h < 12) return "in the morning";
    return h < 12 ? "this morning" : h < 18 ? "this afternoon" : "tonight";
  }
  const next = new Date(now);
  next.setDate(next.getDate() + 1);
  if (sameDate(next, d)) return h < 12 ? "tomorrow morning" : "tomorrow";
  return `on ${longDate(d)}`;
}

const NUMBER_WORDS: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, fifteen: 15, twenty: 20, thirty: 30, forty: 40, "forty-five": 45, sixty: 60 };

export function parseDuration(n: string, unit: string): number | null {
  const v = /^\d+$/.test(n) ? Number(n) : NUMBER_WORDS[n.toLowerCase()];
  if (!v) return null;
  const u = unit.toLowerCase();
  if (u.startsWith("h")) return v * 3600;
  if (u.startsWith("m")) return v * 60;
  if (u.startsWith("s")) return v;
  return null;
}

/** App label -> package, for checks ("Spotify" -> "com.spotify.music"). */
export function packageFor(label: string): string | null {
  const q = label.trim().toLowerCase();
  for (const [pkg, l] of Object.entries(APP_LABELS)) if (l.toLowerCase() === q) return pkg;
  return null;
}

/** Labels the local matcher trusts for "open X" (anything else goes to the router). */
const KNOWN_APPS = new Set(
  [...Object.values(APP_LABELS), "Clock", "Camera", "Photos", "Drive", "Keep", "Keep Notes", "Calculator", "Contacts", "Meet", "Netflix", "Instagram", "Uber", "Slack", "Discord", "Telegram", "Signal", "Outlook", "Teams", "Zoom", "Waze", "Amazon", "TikTok", "Snapchat", "Reddit", "X", "Facebook", "Messenger", "LinkedIn", "Duolingo"]
    .filter((l) => !/home screen|notification shade|^google$/i.test(l))
    .map((l) => l.toLowerCase()),
);

const SETTINGS: Record<string, { action: string; label: string }> = {
  wifi: { action: "android.settings.WIFI_SETTINGS", label: "Wi-Fi" },
  "wi-fi": { action: "android.settings.WIFI_SETTINGS", label: "Wi-Fi" },
  bluetooth: { action: "android.settings.BLUETOOTH_SETTINGS", label: "Bluetooth" },
  display: { action: "android.settings.DISPLAY_SETTINGS", label: "Display" },
  brightness: { action: "android.settings.DISPLAY_SETTINGS", label: "Display" },
  sound: { action: "android.settings.SOUND_SETTINGS", label: "Sound" },
  volume: { action: "android.settings.SOUND_SETTINGS", label: "Sound" },
  battery: { action: "android.intent.action.POWER_USAGE_SUMMARY", label: "Battery" },
  location: { action: "android.settings.LOCATION_SOURCE_SETTINGS", label: "Location" },
  "airplane mode": { action: "android.settings.AIRPLANE_MODE_SETTINGS", label: "Airplane mode" },
  "do not disturb": { action: "android.settings.ZEN_MODE_SETTINGS", label: "Do Not Disturb" },
  notifications: { action: "android.settings.NOTIFICATION_SETTINGS", label: "Notifications" },
  apps: { action: "android.settings.APPLICATION_SETTINGS", label: "Apps" },
  date: { action: "android.settings.DATE_SETTINGS", label: "Date & time" },
};

const SEND_WORDS = /(?:saying|that says|to say|telling (?:him|her|them)|and (?:say|tell (?:him|her|them))|that|:)[,:]?\s+/i;
const SELF_RE = /^(?:myself|me|my\s+(?:own\s+)?e-?mail)$/i;

function recipient(ctx: ShortcutCtx, name: string): { contact: Contact | null; name: string } {
  const contact = findContact(ctx.contacts, name);
  return { contact, name: contact?.name ?? cap(clean(name)) };
}

/**
 * " (+14155550123)" for a sub-goal's words. A sub-goal can be read by the model when its direct
 * act fails, and it is published as the plan: someone's number or address from the phone's
 * address book doesn't belong there. The act itself carries it, and their name finds them in any app.
 */
const reach = (c: Contact | null | undefined, value: string | undefined) => (value && !c?.fromPhone ? ` (${value})` : "");

function err(e: string) {
  return { error: e };
}

// ---------- the shortcuts ----------

const email: Shortcut = {
  id: "email.send",
  intent: "Send an email to someone (prefilled draft, then confirm and tap Send).",
  slots: [
    { name: "to", required: true, desc: "contact name or email address" },
    { name: "subject", required: false, desc: "subject line" },
    { name: "body", required: true, desc: "the message, first person" },
  ],
  keywords: ["email", "e-mail", "mail", "send", "write"],
  match(text, ctx) {
    const m =
      /^(?:please\s+)?(?:send|write|shoot|drop)\s+(?:an?\s+)?(?:quick\s+)?(?:e-?mail|mail)\s+to\s+(.+)$/i.exec(text) ??
      /^(?:please\s+)?e-?mail\s+(.+)$/i.exec(text);
    if (!m) return null;
    const lead = leadingContact(ctx.contacts, m[1]);
    let to: string;
    let rest: string;
    if (lead) {
      to = lead.contact.name;
      rest = lead.rest;
    } else {
      const sp = SEND_WORDS.exec(m[1]);
      if (!sp) return { id: "email.send", slots: {}, confidence: "low" };
      to = m[1].slice(0, sp.index);
      rest = m[1].slice(sp.index);
    }
    let subject = "";
    const subj = /^(?:with (?:the )?subject|about|re)\s+(.+?)\s+(?=saying|that says|telling|:)/i.exec(rest);
    if (subj) {
      subject = clean(subj[1]);
      rest = rest.slice(subj[0].length);
    }
    const b = /^(?:saying|that says|to say|telling (?:him|her|them)|and (?:say|tell (?:him|her|them))(?: that)?|that|:)[,:]?\s*(.+)$/i.exec(rest.trim());
    const body = b ? clean(b[1]) : "";
    const slots = { to: clean(to), subject, body };
    const known = findContact(ctx.contacts, slots.to);
    const isSelf = SELF_RE.test(slots.to);
    const high = !!body && (!!known?.email || /@/.test(slots.to) || isSelf);
    return { id: "email.send", slots, confidence: high ? "high" : "low" };
  },
  plan(s, ctx) {
    const body = (s.body ?? "").trim();
    if (!s.to || !body) return err("missing recipient or message");
    const isSelf = SELF_RE.test(s.to.trim());
    const selfContact = isSelf ? (findContact(ctx.contacts, "me") ?? findContact(ctx.contacts, "myself")) : null;
    const r = isSelf ? { contact: selfContact, name: selfContact?.name ?? "yourself" } : /@/.test(s.to) ? { contact: null, name: s.to } : recipient(ctx, s.to);
    const address = /@/.test(s.to) ? s.to.trim() : r.contact?.email ?? "";
    const subject = (s.subject ?? "").trim() || subjectFrom(body);
    const uri = `mailto:${address}?subject=${enc(subject)}&body=${enc(body)}`;
    // When Gmail is installed, target it directly so Android doesn't pop up an app chooser.
    const gmail = ctx.apps?.find("com.google.android.gm") ?? ctx.apps?.find("Gmail");
    const openAct: HandsAct = gmail ? { do: "open", uri, pkg: gmail.pkg } : { do: "open", uri };
    const subgoals: SubgoalSpec[] = [
      {
        goal: `Open a new email draft to ${r.name}${reach(r.contact, address)} with subject "${subject}" and body "${body}"`,
        done_when: { text_present: [body], describe: `An email draft is open with the body "${body}"` },
        risk: "safe",
        direct: [openAct],
        settleMs: 1500,
        say: isSelf ? "Writing an email to you." : `Writing to ${r.name}.`,
      },
    ];
    if (!address) {
      subgoals.push(
        isSelf
          ? {
              goal: `Read your own email address from the From field on screen; batch typing it into the To EditText and tapping the suggestion row (n -1, target_text "You") — do not press enter and do not target the email text itself (that hits From)`,
              done_when: { text_present: ["Recipients:"], describe: "Your own email address from the From field is entered as the recipient in the To field" },
              risk: "safe",
            }
          : {
              goal: `Put ${r.name} in the To field of the open email draft (type the name and pick the suggestion)`,
              done_when: { text_present: [r.name], describe: `${r.name} is in the To field` },
              risk: "safe",
            },
      );
    }
    subgoals.push({
      goal: "Tap Send on the email draft",
      done_when: { text_absent: [body], describe: "The draft is gone (sent), back in the mail list or thread" },
      risk: "irreversible",
      direct: [{ do: "tap", on: { text: "Send" } }],
      confirm: { impact: "email", to: r.name },
      say: "Sending.",
    });
    return {
      kind: "phone",
      title: isSelf ? "Email yourself" : `Email ${r.name}`,
      goal: `Send ${r.name} an email: "${body}"`,
      subgoals,
      shortcut: "email.send",
      doneSay: isSelf ? "Sent it to you." : `Sent it to ${r.name}.`,
      slots: { to: r.name, subject, body },
      recipient: { name: r.name },
    };
  },
};

const sms: Shortcut = {
  id: "sms.send",
  intent: "Send a text message (SMS) to a contact (prefilled, then confirm and tap Send).",
  slots: [
    { name: "to", required: true, desc: "contact name or phone number" },
    { name: "body", required: true, desc: "the message, first person" },
  ],
  keywords: ["text", "sms", "message"],
  match(text, ctx) {
    const m = /^(?:please\s+)?(?:send\s+(?:a\s+)?)?(?:text|sms|message)(?:\s+message)?\s+(?:to\s+)?(.+)$/i.exec(text);
    if (!m) return null;
    const lead = leadingContact(ctx.contacts, m[1]);
    if (!lead) return { id: "sms.send", slots: {}, confidence: "low" };
    const body = clean(lead.rest.replace(/^(?:saying|that says|to say|that|and say|and tell (?:him|her|them)(?: that)?|:)[,:]?\s*/i, ""));
    const slots = { to: lead.contact.name, body };
    return { id: "sms.send", slots, confidence: body && lead.contact.phone ? "high" : "low" };
  },
  plan(s, ctx) {
    const body = (s.body ?? "").trim();
    if (!s.to || !body) return err("missing recipient or message");
    const isNum = /^\+?\d[\d\s-]{5,}$/.test(s.to);
    const r = isNum ? { contact: null, name: s.to } : recipient(ctx, s.to);
    const number = isNum ? s.to.replace(/[\s-]/g, "") : r.contact?.phone;
    if (!number) return err(`no number for ${r.name}`);
    return {
      kind: "phone",
      title: `Text ${r.name}`,
      goal: `Text ${r.name}: "${body}"`,
      subgoals: [
        {
          goal: `Open a text message to ${r.name}${reach(r.contact, number)} with "${body}" typed in`,
          done_when: { text_present: [body], describe: `A message to ${r.name} with "${body}" is ready to send` },
          risk: "safe",
          direct: [{ do: "open", uri: `smsto:${number}?body=${enc(body)}` }],
          say: `Texting ${r.name}.`,
        },
        {
          goal: "Tap the Send button of the message",
          done_when: { text_absent: [], field: { text: "Text message", value: "" }, describe: "The message was sent (shown in the conversation, the box is empty)" },
          risk: "irreversible",
          direct: [{ do: "tap", on: { text: "Send" } }],
          confirm: { impact: "text", to: r.name },
          say: "Sending.",
        },
      ],
      shortcut: "sms.send",
      doneSay: `Texted ${r.name}.`,
      slots: { to: r.name, body },
      recipient: { name: r.name },
    };
  },
};

const dial: Shortcut = {
  id: "phone.dial",
  intent: "Start a normal phone call from the phone to a contact, for the user to talk (dialer, then tap Call).",
  slots: [{ name: "to", required: true, desc: "contact name or number" }],
  keywords: ["call", "dial", "phone", "ring"],
  match(text, ctx) {
    const m = /^(?:please\s+)?(?:call|phone|ring|dial)\s+(.+?)\s*(?:for me|now|please)?$/i.exec(text);
    if (!m) return null;
    const lead = leadingContact(ctx.contacts, m[1]);
    if (!lead || lead.rest.trim()) return null;
    return { id: "phone.dial", slots: { to: lead.contact.name }, confidence: lead.contact.phone ? "high" : "low" };
  },
  plan(s, ctx) {
    const isNum = /^\+?\d[\d\s-]{5,}$/.test(s.to ?? "");
    const c = isNum ? null : findContact(ctx.contacts, s.to ?? "");
    const name = c?.name ?? cap(clean(s.to ?? ""));
    const number = isNum ? (s.to ?? "").replace(/[\s-]/g, "") : c?.phone;
    if (!number) return err(`no number for ${name || "them"}`);
    return {
      kind: "phone",
      title: `Call ${name}`,
      goal: `Start a phone call to ${name}`,
      subgoals: [
        {
          goal: `Open the dialer with ${name}'s number${reach(c, number)}`,
          done_when: { app: "dialer", describe: "The dialer shows the number" },
          risk: "safe",
          direct: [{ do: "open", uri: `tel:${number}` }],
          say: `Getting ${name}'s number up.`,
        },
        {
          goal: "Tap the Call button",
          done_when: { text_present: ["Calling", "Dialing", "Ringing"], describe: "The call is ringing" },
          risk: "irreversible",
          direct: [{ do: "tap", on: { text: "Call" } }],
          confirm: { impact: "call", to: name },
          say: `Calling ${name}.`,
        },
      ],
      shortcut: "phone.dial",
      doneSay: `It's ringing ${name}.`,
      slots: { to: name },
      recipient: { name },
    };
  },
};

/** "remind me to X at 7", "add a reminder for 7:30 tomorrow morning", "set a reminder at 9pm: call Mom". */
const REMIND = /^(?:please\s+)?(?:(?:can you\s+)?(?:add|set|create|make|put in|schedule)\s+(?:me\s+)?an?\s+reminder|remind me|reminder)\b[\s,:]*(.*)$/i;
const TIME_AT = /\b(?:at|around)\s+(\d{1,2})(?::(\d{2}))?(?!\d)\s*(a\.?m\.?|p\.?m\.?)?/i;
const TIME_FOR = /^(?:for|by)\s+(\d{1,2})(?::(\d{2}))?(?!\d)\s*(a\.?m\.?|p\.?m\.?)?/i;
const TIME_BARE = /\b(\d{1,2}):(\d{2})(?!\d)\s*(a\.?m\.?|p\.?m\.?)?|\b(\d{1,2})\s*(a\.?m\.?|p\.?m\.?)(?![a-z])/i;
/** "pack for tomorrow" is what to remember, not when. */
const LABEL_DAY = /\b(?:for|about|before|after|of)\s+(?:tomorrow|today|tonight)(?:'s)?\b/gi;
const DAY_WORDS = /\b(?:(?:tomorrow|today|tonight|this)\s+)?(?:in the\s+)?(?:morning|afternoon|evening|night)\b|\btomorrow\b|\btoday\b|\btonight\b/gi;

/** A reminder with a clock time is an alarm labelled with what to remember; null when it isn't a reminder. */
function matchReminder(text: string): LocalMatch | null {
  const m = REMIND.exec(text);
  if (!m) return null;
  const rest = m[1];
  const kept: string[] = [];
  // Leading ("for tomorrow at 7:30 to ...") it is the schedule; after other words it is the text.
  const sched = rest.replace(LABEL_DAY, (x, off: number) => (off === 0 && /^for\s/i.test(x) && !/'s$/i.test(x) ? x : `\u0000${kept.push(x) - 1}\u0000`));
  // "at 7" first: "remind me to pay for 2 tickets at 7" is 7, not 2.
  const at = TIME_AT.exec(sched) ?? TIME_BARE.exec(sched) ?? TIME_FOR.exec(sched);
  // No time, or a day an alarm can't hold: the router asks for the time or uses the calendar.
  if (!at || OTHER_DAY.test(sched) || /\bin (?:an?|\d+|half an) (?:hour|minute|min)/i.test(sched)) return { id: "alarm.set", slots: {}, confidence: "low" };
  const t = at[4] ? clockIn(sched, at[4], undefined, at[5]) : clockIn(sched, at[1], at[2], at[3]);
  if (!t) return { id: "alarm.set", slots: {}, confidence: "low" };
  const label = clean(
    (sched.slice(0, at.index) + " " + sched.slice(at.index + at[0].length))
      .replace(DAY_WORDS, " ")
      .replace(/\u0000(\d+)\u0000/g, (_x, i) => kept[Number(i)])
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^(?:(?:to|that|about|saying|for|of|at|by)(?:\s+|$))+/i, "")
      .replace(/(?:^|\s+)(?:to|at|for|on|by)$/i, "")
      .replace(/^[,:\s]+|[,:\s]+$/g, ""),
  );
  return { id: "alarm.set", slots: { time: `${t.h}:${String(t.m).padStart(2, "0")}`, label: label ? cap(label) : "Reminder", day: dayWord(sched.replace(/\u0000\d+\u0000/g, " ")) }, confidence: "high" };
}

const alarm: Shortcut = {
  id: "alarm.set",
  intent: 'Set an alarm at a clock time today or tomorrow. Every reminder with a time ("remind me to call Mom at 7", "add a reminder for 7:30") is this alarm, labelled with what to remember.',
  slots: [
    { name: "time", required: true, desc: "HH:MM, 24-hour" },
    { name: "label", required: false, desc: 'what it\'s for; for a reminder, what to remember ("Call the dentist"), else "Reminder"' },
    { name: "day", required: false, desc: '"today" or "tomorrow", only when the user said one' },
  ],
  keywords: ["alarm", "wake me", "remind", "reminder"],
  match(text) {
    const r = matchReminder(text);
    if (r) return r;
    const m = /\b(?:alarm|wake me(?: up)?)\b.*?\b(?:for|at)\s+(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?/i.exec(text);
    if (!m) return null;
    const t = clockIn(text, m[1], m[2], m[3]);
    if (!t) return null;
    const after = text.slice(m.index + m[0].length);
    const label = /\b(?:called|labell?ed|for (?!\d))\s*(.+)$/i.exec(after)?.[1] ?? "";
    const day = dayWord(text);
    return { id: "alarm.set", slots: { time: `${t.h}:${String(t.m).padStart(2, "0")}`, label: clean(label), ...(day ? { day } : {}) }, confidence: OTHER_DAY.test(text) ? "low" : "high" };
  },
  plan(s, ctx) {
    const m = /^(\d{1,2}):(\d{2})$/.exec((s.time ?? "").trim());
    if (!m) return err("no time");
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (h > 23 || min > 59) return err("no time");
    const h12 = h % 12 === 0 ? 12 : h % 12;
    const shown = [`${h12}:${m[2]}`, `${String(h).padStart(2, "0")}:${m[2]}`];
    const label = (s.label ?? "").trim();
    const day = /^(today|tomorrow)$/i.test((s.day ?? "").trim()) ? s.day.trim().toLowerCase() : "";
    const extras: Record<string, string | number | boolean> = { "android.intent.extra.alarm.HOUR": h, "android.intent.extra.alarm.MINUTES": min };
    if (label) extras["android.intent.extra.alarm.MESSAGE"] = label;
    const { ring, want } = alarmDays(ctx.now, h, min, day);
    // The Clock rings at the next h:m. Only "tomorrow" said after dawn for a time still to come
    // today needs the alarm's own date changed; that is done on the screen.
    const moveTo = want && want.getTime() > ring.getTime() ? want : null;
    const when = whenWords(ctx.now, moveTo ?? ring);
    // Samsung Clock handles SET_ALARM silently in the background when that alarm is already on;
    // a follow-up launch (skipped in 0 ms when SET_ALARM already opened Clock) brings it to front.
    const samsungClock = ctx.apps?.find("com.sec.android.app.clockpackage");
    const alarmDirect: HandsAct[] = [
      { do: "open", action: "android.intent.action.SET_ALARM", extras },
      ...(samsungClock ? [{ do: "launch" as const, app: samsungClock.pkg, fresh: true }] : []),
    ];
    const subgoals: SubgoalSpec[] = [
      {
        goal: `Set an alarm for ${s.time}`,
        // Samsung Clock opens the alarm list scrolled to the top even when the newly created alarm
        // sits further down: "Add alarm" / "Alarm in" confirms SET_ALARM landed on the Alarm tab.
        done_when: { app: "clock", text_present: [...shown, "Add alarm", "Alarm in"], describe: `An alarm for ${shown[0]} is on` },
        risk: "safe",
        direct: alarmDirect,
        say: `Setting an alarm for ${shown[0]}.`,
      },
    ];
    if (moveTo) {
      subgoals.push({
        goal: `Find the ${shown[0]} alarm in Clock (do NOT tap the non-tappable top header "Alarm in ..."; swipe up to scroll down if the tappable ${shown[0]} row with "Double tap to edit" isn't visible), open it, and change its date to ${longDate(moveTo)} (tap "Set date", batch tapping "${longDate(moveTo)}" and "Done"), then tap Save`,
        done_when: { describe: `The ${shown[0]} alarm is saved for ${longDate(moveTo)}, not today` },
        risk: "safe",
        // The intent can only set a time, so the alarm already exists for today by now.
        failSay: `The alarm is set for ${shown[0]} today: I couldn't move it to tomorrow, so change its date in Clock or ask me again.`,
      });
    }
    return {
      kind: "phone",
      title: `Alarm ${shown[0]}`,
      goal: `Set an alarm for ${s.time} ${when}${label ? ` (${label})` : ""}`,
      subgoals,
      shortcut: "alarm.set",
      doneSay: `Alarm set for ${shown[0]} ${when}${label && label !== "Reminder" ? `: ${label}` : ""}.`,
      slots: { time: s.time, label, day },
    };
  },
};

const timer: Shortcut = {
  id: "timer.set",
  intent: "Start a countdown timer.",
  slots: [{ name: "seconds", required: true, desc: "length in seconds" }],
  keywords: ["timer", "countdown"],
  match(text) {
    const m = /\btimer\b.*?\b(?:for\s+)?(\d+|an?|one|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty|thirty|forty|forty-five|sixty)\s*(hours?|hrs?|minutes?|mins?|seconds?|secs?)\b/i.exec(text);
    if (!m) return null;
    const sec = parseDuration(m[1], m[2]);
    return sec ? { id: "timer.set", slots: { seconds: String(sec) }, confidence: "high" } : null;
  },
  plan(s) {
    const sec = Number(s.seconds);
    if (!sec) return err("no length");
    const words = sec % 3600 === 0 ? `${sec / 3600} hour${sec === 3600 ? "" : "s"}` : sec % 60 === 0 ? `${sec / 60} minute${sec === 60 ? "" : "s"}` : `${sec} seconds`;
    return {
      kind: "phone",
      title: `Timer ${words}`,
      goal: `Start a ${words} timer`,
      subgoals: [
        {
          goal: `Start a ${words} timer`,
          done_when: { app: "clock", describe: "A timer is running" },
          risk: "safe",
          direct: [{ do: "open", action: "android.intent.action.SET_TIMER", extras: { "android.intent.extra.alarm.LENGTH": sec, "android.intent.extra.alarm.SKIP_UI": false } }],
          say: `${cap(words)} timer.`,
        },
      ],
      shortcut: "timer.set",
      doneSay: `Timer's running.`,
      slots: { seconds: String(sec) },
    };
  },
};

const calendar: Shortcut = {
  id: "calendar.add",
  intent: "Add an event to the calendar (prefilled new event, then Save). Also a reminder for a day after tomorrow.",
  slots: [
    { name: "title", required: true, desc: "event title" },
    { name: "start", required: true, desc: "local start, YYYY-MM-DDTHH:MM" },
    { name: "minutes", required: false, desc: "length in minutes, default 60" },
  ],
  keywords: ["calendar", "event", "meeting", "schedule"],
  plan(s) {
    const start = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s.start ?? "") ? new Date(s.start) : null;
    if (!s.title || !start || isNaN(start.getTime())) return err("missing title or start");
    const mins = Number(s.minutes) || 60;
    const begin = start.getTime();
    return {
      kind: "phone",
      title: `Add "${s.title}"`,
      goal: `Add "${s.title}" to the calendar at ${s.start}`,
      subgoals: [
        {
          goal: `Open a new calendar event "${s.title}" at ${s.start}`,
          done_when: { text_present: [s.title], describe: `A new event "${s.title}" is open` },
          risk: "safe",
          direct: [{ do: "open", action: "android.intent.action.INSERT", uri: "content://com.android.calendar/events", extras: { title: s.title, beginTime: begin, endTime: begin + mins * 60_000 } }],
          say: "Adding it to your calendar.",
        },
        {
          goal: "Tap Save on the new event",
          done_when: { text_absent: ["Save"], describe: "The event is saved" },
          risk: "safe",
          direct: [{ do: "tap", on: { text: "Save" } }],
        },
      ],
      shortcut: "calendar.add",
      doneSay: "It's in your calendar.",
      slots: { title: s.title, start: s.start, minutes: String(mins) },
    };
  },
};

const MAPS = "com.google.android.apps.maps";
/** How long Maps may take to load after an open before the check falls back to the screen. */
const MAPS_SETTLE_MS = 6000;
/** "UW Place on Google Maps, please" -> "UW Place". */
const placeOf = (s: string) => clean(s.replace(/\s+(?:on|in|using|with)\s+(?:google\s+)?maps\b.*$/i, "").replace(/\s+(?:please|for me|from here|now)$/i, ""));

const directions: Shortcut = {
  id: "maps.directions",
  intent: 'Show the route to a place in Maps (route preview with travel times; does not start navigation). For "directions to X", "how do I get to X", "show me the way to X".',
  slots: [{ name: "place", required: true, desc: "where to" }],
  keywords: ["directions", "route", "way to", "get to", "maps"],
  match(text) {
    const m =
      /^(?:please\s+)?(?:(?:can you\s+)?(?:get|give|show|find|pull up|bring up)(?:\s+me)?\s+)?(?:the\s+)?(?:directions|a route|the route|the way)\s+(?:to|for)\s+(.+)$/i.exec(text) ??
      /^(?:please\s+)?how (?:do|can) (?:i|we) get to\s+(.+)$/i.exec(text);
    if (!m) return null;
    const place = placeOf(m[1]);
    return place ? { id: "maps.directions", slots: { place }, confidence: "high" } : null;
  },
  plan(s) {
    const place = placeOf(s.place ?? "");
    if (!place) return err("no place");
    return {
      kind: "phone",
      title: `Directions to ${place}`,
      goal: `Show the route to ${place} in Maps, without starting navigation`,
      subgoals: [
        {
          goal: `Show the route to ${place} in Maps (don't tap Start)`,
          // The route preview: the travel-mode tabs and the start field. A list of places to pick
          // from instead (an ambiguous name) isn't the route: the screen takes over from there.
          done_when: { app: "maps", text_present: ["Your location", "Driving mode", "Transit mode", "Walking mode"], describe: `Maps shows the route to ${place}, with travel times` },
          risk: "safe",
          direct: [{ do: "open", uri: `https://www.google.com/maps/dir/?api=1&destination=${enc(place)}`, pkg: MAPS }],
          settleMs: MAPS_SETTLE_MS,
          say: `Getting directions to ${place}.`,
        },
      ],
      shortcut: "maps.directions",
      doneSay: `Here's the route to ${place}.`,
      slots: { place },
    };
  },
};

/** The user asked to be taken somewhere: the only words that may start turn-by-turn navigation. */
export const NAVIGATION_WORDS = /\b(?:navigat\w*|take me|drive (?:me )?to|driving to|walk (?:me )?to|get me to|guide me|bring me to|head to)\b/i;
/** The user asked for the way, which is the route preview. */
const ROUTE_WORDS = /\b(?:directions?|route|way to|how (?:do|can) (?:i|we) get to)\b/i;

const navigate: Shortcut = {
  id: "maps.navigate",
  intent: 'Start turn-by-turn navigation to a place right away. Only when the user says "navigate", "start navigation" or "take me to"; for "directions" use maps.directions.',
  slots: [{ name: "place", required: true, desc: "where to" }],
  keywords: ["navigate", "navigation", "take me", "drive me"],
  match(text) {
    const m = /^(?:please\s+)?(?:navigate(?:\s+me)?|start (?:the\s+)?navigation|start navigating|take me|drive me)\s+to\s+(.+)$/i.exec(text);
    if (!m) return null;
    const place = placeOf(m[1]);
    return place ? { id: "maps.navigate", slots: { place }, confidence: "high" } : null;
  },
  // Starting navigation is a bigger step than showing a route or places, so the user has to have
  // asked for it, whatever the router chose.
  instead(said, s): { id: string; slots: Record<string, string> } | null {
    if (NAVIGATION_WORDS.test(said)) return null;
    const place = s.place ?? "";
    if (ROUTE_WORDS.test(said)) return { id: "maps.directions", slots: { place } };
    return { id: "maps.search", slots: { query: place } };
  },
  plan(s) {
    const place = placeOf(s.place ?? "");
    if (!place) return err("no place");
    return {
      kind: "phone",
      title: `Navigate to ${place}`,
      goal: `Start navigation to ${place}`,
      subgoals: [
        {
          goal: `Start navigation to ${place}`,
          done_when: { app: "maps", describe: "Maps is navigating" },
          risk: "safe",
          direct: [{ do: "open", uri: `google.navigation:q=${enc(place)}`, pkg: MAPS }],
          say: `Starting navigation to ${place}.`,
        },
      ],
      shortcut: "maps.navigate",
      doneSay: "You're navigating.",
      slots: { place },
    };
  },
};

/** "Tim Hortons near me" -> "Tim Hortons": the search adds "near me" itself. */
const placeKind = (s: string) => placeOf(s.replace(/\s+(?:near(?:est to)? me|nearby|close by|around here|close to me|near here)$/i, "")).replace(/^(?:a|an|the|some)\s+/i, "");

const nearest: Shortcut = {
  id: "maps.nearest",
  intent: 'Find the nearest place of a kind or chain ("the nearest Tim Hortons", "closest gas station") and open it in Maps.',
  slots: [{ name: "place", required: true, desc: 'what to find, without "near me" ("Tim Hortons", "gas station")' }],
  keywords: ["nearest", "closest"],
  match(text) {
    const m = /^(?:please\s+)?(?:(?:can you\s+)?(?:find|show|get|look for|search for|pull up)(?:\s+me)?\s+|where(?:'s| is)\s+|what(?:'s| is)\s+)?(?:the|a|my)?\s*(?:nearest|closest)\s+(.+)$/i.exec(text);
    if (!m) return null;
    const place = placeKind(m[1]);
    return place ? { id: "maps.nearest", slots: { place }, confidence: "high" } : null;
  },
  plan(s) {
    const place = placeKind(s.place ?? "");
    if (!place) return err("no place");
    return {
      kind: "phone",
      title: `Nearest ${place}`,
      goal: `Find the nearest ${place} in Maps and open it`,
      subgoals: [
        {
          goal: `Search Maps for ${place} near me`,
          // Wait for actual results (or a place page), not just the search bar echoing the query.
          done_when: { app: "maps", text_present: ["More filters", "Relevance", "Distance", "Directions", "Start"], describe: `Maps shows search results for ${place}` },
          risk: "safe",
          direct: [{ do: "open", uri: `geo:0,0?q=${enc(`${place} near me`)}`, pkg: MAPS }],
          settleMs: MAPS_SETTLE_MS,
          say: `Looking for ${place} near you.`,
        },
        {
          goal:
            `In the results, open the nearest ${place}: if Maps shows a "Relevance" or "Sort by" chip, return BOTH actions in one batch: 1) tap "Relevance" (expect text_present "Sort by"), 2) tap n -1 target_text "Distance" (expect text_present "Distance", text_absent "Sort by"); ` +
            `once sorted by Distance (or if no sort chip is offered), compare distances on the rows; skip results marked "Sponsored" or "Ad" and places that aren't ${place}; then tap that place's name`,
          // Only the model can tell a place's own page from the results list (both show its name
          // and a Directions button), so this check has no code part.
          done_when: { describe: `The page of one ${place} place is open (its name, address or distance, and Directions), not the results list, and it is the nearest non-sponsored ${place} in the results` },
          risk: "safe",
          // Which row is nearest depends on where the user is: a replayed tap would reopen last time's.
          noRecipe: true,
        },
      ],
      shortcut: "maps.nearest",
      doneSay: `Here's the nearest ${place}.`,
      slots: { place },
    };
  },
};

const mapsSearch: Shortcut = {
  id: "maps.search",
  intent: 'Search Maps for places and show the results list ("coffee near me", "find pizza places nearby", "search Maps for hardware stores").',
  slots: [{ name: "query", required: true, desc: "what to search for" }],
  keywords: ["near me", "nearby", "maps"],
  match(text) {
    const m =
      /^(?:please\s+)?(?:search|look up|find|look for)\s+(?:google\s+)?maps\s+for\s+(.+)$/i.exec(text) ??
      /^(?:please\s+)?(?:search(?: for)?|look up|find|look for|show me)\s+(.+?)\s+(?:on|in)\s+(?:google\s+)?maps$/i.exec(text) ??
      /^(?:please\s+)?(?:(?:find|show|get)(?:\s+me)?|look for|are there(?: any)?)\s+(.+?\s+(?:near me|nearby|around here|close by))$/i.exec(text);
    if (!m) return null;
    const query = clean(m[1]).replace(/^(?:a|an|the|some)\s+/i, "");
    return query ? { id: "maps.search", slots: { query }, confidence: "high" } : null;
  },
  plan(s) {
    const query = clean(s.query ?? "");
    if (!query) return err("no query");
    const shown = placeKind(query) || query;
    return {
      kind: "phone",
      title: `Maps: ${shown}`,
      goal: `Search Maps for ${query}`,
      subgoals: [
        {
          goal: `Search Maps for ${query}`,
          done_when: { app: "maps", text_present: ["More filters", "Relevance", "Distance", "Directions", "Start"], describe: `Maps shows search results for ${query}` },
          risk: "safe",
          direct: [{ do: "open", uri: `geo:0,0?q=${enc(query)}`, pkg: MAPS }],
          settleMs: MAPS_SETTLE_MS,
          say: `Searching Maps for ${shown}.`,
        },
      ],
      shortcut: "maps.search",
      doneSay: `Here are the results for ${shown}.`,
      slots: { query },
    };
  },
};

const search: Shortcut = {
  id: "web.search",
  intent: "Search the web in the browser. The fallback when no installed app does what the user wants, and what to use when they ask to search, google or look something up online.",
  slots: [{ name: "query", required: true, desc: "search words" }],
  keywords: ["search", "google", "look up"],
  match(text) {
    // Only when the user names the web. "Search for X" and "look up X" may belong in an app: the router's call.
    const m = /^(?:please\s+)?(?:search (?:the web|the internet|online|google)(?: for)?|google|look up online)\s+(.+)$/i.exec(text) ??
      /^(?:please\s+)?(?:search for|look up)\s+(.+?)\s+(?:online|on the web|on the internet|on google)$/i.exec(text);
    return m ? { id: "web.search", slots: { query: clean(m[1]) }, confidence: "high" } : null;
  },
  plan(s) {
    if (!s.query) return err("no query");
    return {
      kind: "phone",
      title: `Search "${s.query}"`,
      goal: `Search the web for ${s.query}`,
      subgoals: [
        {
          goal: `Search the web for "${s.query}"`,
          done_when: { text_present: [s.query], describe: "Search results are showing" },
          risk: "safe",
          // A link, not WEB_SEARCH: every browser and the Google app answer WEB_SEARCH, so phones with
          // more than one show Android's app chooser. A link goes straight to the default browser.
          direct: [{ do: "open", uri: `https://www.google.com/search?q=${enc(s.query)}` }],
          say: `Searching for ${s.query}.`,
        },
      ],
      shortcut: "web.search",
      doneSay: "Results are up.",
      slots: { query: s.query },
    };
  },
};

const openApp: Shortcut = {
  id: "app.open",
  intent: "Open an installed app by name, and nothing more.",
  slots: [{ name: "app", required: true, desc: "the app's name or package, from the installed apps" }],
  keywords: ["open", "launch", "start", "go to"],
  match(text, ctx) {
    const m = /^(?:please\s+)?(?:open|launch|start|go to|bring up)\s+(?:the\s+|my\s+)?(.+?)(?:\s+app)?$/i.exec(text);
    if (!m) return null;
    const app = clean(m[1]);
    // An app this phone has is opened at once. One it lacks goes to the router, which may know an
    // installed app that does the same job. With no list, only well-known names are trusted.
    const hit = ctx.apps?.find(app);
    if (hit) return { id: "app.open", slots: { app: hit.label }, confidence: "high" };
    if (ctx.apps?.complete) return null;
    return KNOWN_APPS.has(app.toLowerCase()) ? { id: "app.open", slots: { app: cap(app) }, confidence: "high" } : null;
  },
  plan(s, ctx) {
    if (!s.app) return err("no app");
    const hit = ctx.apps?.find(s.app);
    const label = hit?.label ?? (KNOWN_APPS.has(s.app.toLowerCase()) ? [...Object.values(APP_LABELS)].find((l) => l.toLowerCase() === s.app.toLowerCase()) ?? cap(s.app) : cap(s.app));
    const pkg = hit?.pkg ?? packageFor(label);
    return {
      kind: "phone",
      title: `Open ${label}`,
      goal: `Open the ${label} app`,
      subgoals: [
        {
          goal: `Open ${label}`,
          done_when: { app: pkg ?? label, describe: `${label} is on screen` },
          risk: "safe",
          direct: [{ do: "launch", app: hit?.pkg ?? label }],
          say: `Opening ${label}.`,
        },
      ],
      shortcut: "app.open",
      doneSay: `${label}'s open.`,
      slots: { app: label },
    };
  },
};

const settings: Shortcut = {
  id: "settings.open",
  intent: `Open a settings page: ${[...new Set(Object.keys(SETTINGS))].join(", ")}.`,
  slots: [{ name: "page", required: true, desc: "which settings page" }],
  keywords: ["settings", "wifi", "bluetooth", "brightness", "battery", "location"],
  match(text) {
    const m = /^(?:please\s+)?(?:open|show|go to)\s+(?:the\s+|my\s+)?(.+?)\s+settings$/i.exec(text);
    if (!m) return null;
    const k = m[1].toLowerCase();
    return SETTINGS[k] ? { id: "settings.open", slots: { page: k }, confidence: "high" } : null;
  },
  plan(s) {
    const p = SETTINGS[(s.page ?? "").toLowerCase()];
    if (!p) return err("unknown settings page");
    return {
      kind: "phone",
      title: `${p.label} settings`,
      goal: `Open ${p.label} settings`,
      subgoals: [
        {
          goal: `Open the ${p.label} settings page`,
          done_when: { app: "settings", describe: `${p.label} settings are on screen` },
          risk: "safe",
          direct: [{ do: "open", action: p.action }],
          say: `Opening ${p.label} settings.`,
        },
      ],
      shortcut: "settings.open",
      doneSay: `${p.label} settings are open.`,
      slots: { page: s.page },
    };
  },
};

export const SHORTCUTS: Shortcut[] = [email, sms, dial, alarm, timer, calendar, directions, navigate, nearest, mapsSearch, search, settings, openApp];

// ---------- the index ----------

export class ShortcutIndex {
  private byId = new Map<string, Shortcut>();
  constructor(list: Shortcut[] = SHORTCUTS) {
    for (const s of list) this.byId.set(s.id, s);
  }
  get(id: string): Shortcut | undefined {
    return this.byId.get(id);
  }
  /** Skills the user taught join the index at run time (teach.ts); the same id replaces. */
  add(s: Shortcut) {
    this.byId.delete(s.id);
    this.byId.set(s.id, s);
  }
  remove(id: string) {
    this.byId.delete(id);
  }
  all(): Shortcut[] {
    return [...this.byId.values()];
  }
  /** The compact list embedded in the router's instructions. Stable across calls (caching). */
  catalogue(): string {
    return this.all()
      .map((s) => `- ${s.id}: ${s.intent} Slots: ${s.slots.map((x) => `${x.name}${x.required ? "" : "?"} (${x.desc})`).join("; ")}.`)
      .join("\n");
  }
  /** Builds a task plan from a shortcut id and slots (from the router or the local matcher). */
  plan(id: string, slots: Record<string, string>, ctx: ShortcutCtx): TaskPlan | { error: string } {
    const s = this.byId.get(id);
    if (!s) return { error: `unknown shortcut ${id}` };
    return s.plan(slots, ctx);
  }
  /** The router chose `id`: the shortcut's own check on what was said may send it elsewhere. */
  checked(id: string, slots: Record<string, string>, said: string): { id: string; slots: Record<string, string> } {
    return this.byId.get(id)?.instead?.(said, slots) ?? { id, slots };
  }
  /**
   * Local pre-match on a whole utterance. Splits chains ("X, then Y"); returns one plan per part
   * only when every part matched with high confidence and built a plan. Otherwise null: the
   * router decides.
   */
  matchUtterance(text: string, ctx: ShortcutCtx): { matches: LocalMatch[]; plans: TaskPlan[] } | null {
    const parts = splitChain(text);
    if (parts.length === 0) return null;
    const matches: LocalMatch[] = [];
    const plans: TaskPlan[] = [];
    for (const p of parts) {
      const m = this.matchOne(p, ctx);
      if (!m || m.confidence !== "high") return null;
      const plan = this.plan(m.id, m.slots, ctx);
      if ("error" in plan) return null;
      matches.push(m);
      plans.push({ ...plan, said: p });
    }
    return { matches, plans };
  }
  matchOne(text: string, ctx: ShortcutCtx): LocalMatch | null {
    const t = text.trim().replace(/[.!]+$/, "");
    // What the user taught comes first: its match is strict, and it is their own way of doing it.
    const all = [...this.byId.values()];
    for (const s of [...all.filter((x) => x.id.startsWith("skill.")), ...all.filter((x) => !x.id.startsWith("skill."))]) {
      const m = s.match?.(t, ctx);
      if (m) return m;
    }
    return null;
  }
}

/** "open Spotify, then text Alex I'm late, and then call Mom" -> three commands. */
export function splitChain(text: string): string[] {
  return text
    .replace(/^\s*(?:hey\s+)?tibby[,\s]+/i, "")
    .split(/\s*(?:,\s*)?\b(?:and then|then|after that|afterwards)\b[,\s]*/i)
    .map((s) => s.trim().replace(/^(?:and|also)\s+/i, "").replace(/[,.;]+$/, "").trim())
    .filter(Boolean);
}
