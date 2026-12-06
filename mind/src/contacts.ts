// The people Tibby knows. CONTACTS is `Name=+14155550123,Sam=+14155550124|sam@example.com,Mo=mo@example.com`:
// each value is an E.164 number, an email, or both joined by `|`. More can be learned at run time
// (memory), and the phone's own address book is read through Hands (`contacts`, PROTOCOL-V2.md).

/** `fromPhone`: read from the phone's address book, not typed into CONTACTS by the owner. */
export type Contact = { name: string; phone?: string; email?: string; fromPhone?: boolean };

const E164 = /^\+\d{6,15}$/;
const EMAIL = /^[^\s@,|]+@[^\s@,|]+\.[^\s@,|]+$/;

export function parseContactBook(s: string | undefined): Contact[] {
  const out: Contact[] = [];
  for (const part of (s ?? "").split(",")) {
    const i = part.indexOf("=");
    if (i <= 0) continue;
    const name = part.slice(0, i).trim();
    if (!name) continue;
    const c: Contact = { name };
    for (const v of part.slice(i + 1).split("|").map((x) => x.trim())) {
      if (E164.test(v)) c.phone = v;
      else if (EMAIL.test(v)) c.email = v;
    }
    if (c.phone || c.email) out.push(c);
  }
  return out;
}

/** Hands' `contacts_result.contacts`: people with a name and a number or an email. Anything else is dropped. */
export function contactsFromHands(list: unknown): Contact[] {
  const out: Contact[] = [];
  for (const x of Array.isArray(list) ? list : []) {
    const name = typeof x?.name === "string" ? x.name.replace(/\s+/g, " ").trim() : "";
    if (!name || name.length > 80) continue;
    const c: Contact = { name, fromPhone: true };
    if (typeof x.phone === "string" && /^\+?\d{3,15}$/.test(x.phone)) c.phone = x.phone;
    if (typeof x.email === "string" && EMAIL.test(x.email)) c.email = x.email;
    if (c.phone || c.email) out.push(c);
  }
  return out;
}

/** A letter, a mark on one, or a digit, in any script. (`\b` only knows ASCII, so it can't end a name like 李雷.) */
const WORD_CHAR = "[\\p{L}\\p{M}\\p{N}]";
/** `name` as whole words, with a possessive allowed: group 1 is what comes before it. */
const nameIn = (name: string) => new RegExp(`(^|[^\\p{L}\\p{M}\\p{N}])${escapeRe(name)}(?:['’]s)?(?!${WORD_CHAR})`, "iu");

/**
 * The people in `book` that `text` names: their whole name is in it (any case), or one word of
 * their name is written in it as a name, capitalised, and not only because it starts a sentence
 * ("What may I do?" doesn't name May Kim; "is May coming?" does). Used to tell the model about
 * someone from the address book only when the user has brought them up.
 */
export function mentioned(book: Contact[], text: string, max = 12): Contact[] {
  const names = new Set<string>();
  let sentenceStart = true;
  let last = 0;
  for (const m of text.matchAll(/[\p{L}\p{M}\p{N}]+/gu)) {
    if (/[.!?\n]/.test(text.slice(last, m.index))) sentenceStart = true;
    const w = m[0];
    if (!sentenceStart && w[0] !== w[0].toLowerCase()) names.add(w.toLowerCase());
    sentenceStart = false;
    last = m.index + w.length;
  }
  return book.filter((c) => nameIn(c.name).test(text) || c.name.toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u).some((w) => names.has(w))).slice(0, max);
}

/** Name -> phone, the v1 shape (only contacts with a number). */
export function parseContacts(s: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of parseContactBook(s)) if (c.phone) out[c.name] = c.phone;
  return out;
}

/** Exact name first, then first name, ignoring case and a trailing possessive. */
export function findContact(book: Contact[], name: string): Contact | null {
  const q = name.trim().toLowerCase().replace(/'s$/, "");
  if (!q) return null;
  const exact = book.find((c) => c.name.toLowerCase() === q);
  if (exact) return exact;
  const first = q.split(/\s+/)[0];
  return book.find((c) => c.name.toLowerCase().split(/\s+/)[0] === first) ?? null;
}

/**
 * A first name in `text` that two or more contacts share, when `text` doesn't say which one
 * ("text Alex" with Alex Chen and Alex Kim). Null when it is clear: a full name was said, or one
 * contact is called just that name.
 */
export function sharedFirstName(book: Contact[], text: string): { first: string; names: string[] } | null {
  const byFirst = new Map<string, Contact[]>();
  for (const c of book) {
    const first = c.name.trim().split(/\s+/)[0].toLowerCase();
    if (first) byFirst.set(first, [...(byFirst.get(first) ?? []), c]);
  }
  for (const [first, group] of byFirst) {
    if (group.length < 2) continue;
    if (!nameIn(first).test(text)) continue;
    const settled = group.some((c) => c.name.toLowerCase() === first || nameIn(c.name).test(text));
    if (settled) continue;
    return { first: group[0].name.trim().split(/\s+/)[0], names: group.map((c) => c.name) };
  }
  return null;
}

/**
 * sharedFirstName for who the matched shortcuts are for, and nothing else in the request: a first
 * name inside a message's own words or its subject ("text Alex I'm meeting Priya") is not a
 * recipient. `commands` are, in the order said, each matched command as it stands in `text` and
 * the name its shortcut settled on; the recipient is the first place that command has the name.
 * `at` is where the shared first name sits in `text`. With `only`, other shared first names are
 * passed over: the next recipient of that first name is the one wanted.
 */
export function sharedRecipient(book: Contact[], text: string, commands: { said: string; to: string }[], only?: string): { first: string; names: string[]; at: number } | null {
  let from = 0;
  for (const { said, to } of commands) {
    const start = Math.max(text.indexOf(said, from), from);
    from = start + said.length;
    const first = to.trim().split(/\s+/)[0];
    const m = first ? nameIn(first).exec(text.slice(start, from)) : null;
    if (!m) continue;
    const at = start + m.index + m[1].length;
    // What was said of the name: the first name, or a contact's whole name when that is what follows.
    const whole = book.map((c) => c.name).sort((a, b) => b.length - a.length).find((n) => new RegExp(`^${escapeRe(n)}(?!${WORD_CHAR})`, "iu").test(text.slice(at)));
    const shared = sharedFirstName(book, whole ?? text.slice(at, at + first.length));
    if (shared && (!only || shared.first === only)) return { ...shared, at };
  }
  return null;
}

/** If `text` starts with a known contact's name, returns it and the rest of the text. */
export function leadingContact(book: Contact[], text: string): { contact: Contact; rest: string } | null {
  const t = text.trim();
  const sorted = [...book].sort((a, b) => b.name.length - a.name.length);
  // Every full name before any first name: "Sam Lee ..." must not match Sam Park by his first name.
  for (const nameOf of [(c: Contact) => c.name, (c: Contact) => c.name.split(/\s+/)[0]]) {
    for (const c of sorted) {
      const re = new RegExp(`^${escapeRe(nameOf(c))}(?:'s)?(?!${WORD_CHAR})[\\s,:]*`, "iu");
      const m = re.exec(t);
      if (m) return { contact: c, rest: t.slice(m[0].length) };
    }
  }
  return null;
}

export function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
