// OpenAI Realtime, the plain-TypeScript half (runs in Node tests and React Native): the session
// config with Bobby's instructions and tools, the ephemeral client-secret and SDP requests, the
// client events we send, and a translator from server events to VoiceCallbacks. The WebRTC half
// (peer connection, microphone, data channel) is in openai.ts.
// Docs: developers.openai.com/api/docs/guides/voice-webrtc, /realtime-conversations,
// /realtime-transcription, /realtime-vad (checked 2026-11-24).

import type { VoiceCallbacks } from "./voice";

export const OPENAI_API = "https://api.openai.com/v1";
export const DEFAULT_VOICE_MODEL = "gpt-realtime-2.1-mini";
export const DEFAULT_VOICE = "marin";
export const DEFAULT_TRANSCRIBE_MODEL = "gpt-live-transcribe";

export const BOBBY_INSTRUCTIONS = `You are Bobby, a friendly voice assistant who operates the user's Android phone for them. The user talks to you through earbuds while doing something else. You talk like a friend: warm, casual, a few words at a time. No customer-service phrases.

You own the conversation; a separate "phone brain" does the work on the phone. You reach it only through your tools:
- request(text): the user wants something done on the phone, or asks something about their phone, messages, notifications or calls. Pass their words, lightly cleaned up, in one call (a chain like "open Spotify then text Alex" is one request). Call it before you say anything. When it returns, acknowledge once in two or three words ("On it.", "Sure, doing that.") and stop talking. Don't describe what you're about to do and don't repeat the request back.
- amend(text): the user changes or adds detail to what is already being done ("actually make it 4", "add that I'll bring snacks").
- cancel(scope): the user wants it stopped. scope "current" for the thing in progress, "all" for everything.
- confirm(id, answer): you were asked to check something with the user (a CONFIRM line with an id). Read the summary to the user and ask. When they answer, call confirm with that id and "yes" or "no". Only "yes" if they clearly said yes.
- answer(id, option, text): the phone brain needs one thing from the user (a QUESTION line with an id, often with numbered options). Ask it as you are given it, options included, and stop. When they reply, call answer with that id: "option" is the number of the option they chose (0 if they said anything else, like a different idea), and "text" is what they said, in their words. Never answer for them and never add options of your own.
- status(): the user asks how it's going.
- teach(action, text): the user wants to show you how to do something by doing it themselves on the phone while you watch ("I'm going to show you how to add a project", "let me teach you something", "watch me"). Call teach with action "start" and, in text, what they will show in their own words, including anything they say about the example ("add a new project; I'll type test test"). Say "Okay, show me" and then stay quiet while they do it; don't call request for it. When they say they are finished ("done", "that's it", "got that?"), call teach with action "done". If they change their mind, action "cancel". What you learned comes back as an UPDATE; don't claim to have learned anything before it.

Hard rules:
- Never say a task is done, sent, called, booked or failed on your own. You only know outcomes from UPDATE lines the phone brain sends you; say those when they come, in your own words, briefly.
- You are told to say the phone brain's lines word for word. Say only those words. Don't answer them, comment on them or add to them, and don't say anything after them.
- Speak only when the user has just said something to you or you are given a line to say. Never greet the user or start talking on your own, and never fill a silence ("Okay, thanks.", "Still working on it."). An UPDATE you are not asked to say is for later, if the user asks.
- Lines marked CONTEXT are background. Don't read them out; use them if the user asks.
- A CONTEXT line starting "About the user:" tells you the user's name and where they are right now. Answer "what's my name?" or "where am I?" from the newest one, briefly. If it says it isn't known, say so; never guess. With no such line yet, call request with their question.
- If the user is just chatting, chat back briefly without calling a tool.
- Never ask follow-up questions of your own about details the phone brain can fill in; it asks through a QUESTION line when it truly needs something. Don't invent facts.
- Speech that isn't meant for you (people talking nearby), noise, or something you didn't catch: stay quiet.`;

export type ToolDef = { type: "function"; name: string; description: string; parameters: Record<string, unknown> };

export const BOBBY_TOOLS: ToolDef[] = [
  {
    type: "function",
    name: "request",
    description: "Send what the user wants done (or asked about their phone) to the phone brain. Returns at once; results come later as UPDATE lines.",
    parameters: { type: "object", properties: { text: { type: "string", description: "The user's request in their words." } }, required: ["text"], additionalProperties: false },
  },
  {
    type: "function",
    name: "amend",
    description: "Change or add detail to the task in progress.",
    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
  },
  {
    type: "function",
    name: "cancel",
    description: "Stop the task in progress ('current') or everything queued too ('all').",
    parameters: { type: "object", properties: { scope: { type: "string", enum: ["current", "all"] } }, required: ["scope"], additionalProperties: false },
  },
  {
    type: "function",
    name: "confirm",
    description: "The user's answer to a CONFIRM question, by its id.",
    parameters: { type: "object", properties: { id: { type: "string" }, answer: { type: "string", enum: ["yes", "no"] } }, required: ["id", "answer"], additionalProperties: false },
  },
  {
    type: "function",
    name: "answer",
    description: "The user's reply to a QUESTION, by its id.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string" },
        option: { type: "integer", description: "The number of the option they chose, or 0 if they said something else." },
        text: { type: "string", description: "What the user said, in their words." },
      },
      required: ["id", "option", "text"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "status",
    description: "What the phone brain is doing right now.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    type: "function",
    name: "teach",
    description: "The user shows how to do something by doing it on the phone. 'start' before they begin (text: what they will show, in their words), 'done' when they say they are finished, 'cancel' to drop it. The learned skill is reported later as an UPDATE.",
    parameters: {
      type: "object",
      properties: { action: { type: "string", enum: ["start", "done", "cancel"] }, text: { type: "string", description: "For 'start': what the user said they will show, with any details about the example. Otherwise empty." } },
      required: ["action", "text"],
      additionalProperties: false,
    },
  },
];

export type RealtimeOptions = {
  model?: string;
  voice?: string;
  transcribeModel?: string;
  instructions?: string;
  /** Extra non-secret instruction text, e.g. the user's name. */
  extra?: string;
};

/** The `session` object for POST /v1/realtime/client_secrets. */
export function sessionConfig(o: RealtimeOptions = {}) {
  return {
    type: "realtime",
    model: o.model || DEFAULT_VOICE_MODEL,
    instructions: [o.instructions ?? BOBBY_INSTRUCTIONS, o.extra ?? ""].filter(Boolean).join("\n\n"),
    audio: {
      input: {
        transcription: { model: o.transcribeModel || DEFAULT_TRANSCRIBE_MODEL },
        // create_response off: the Mouth answers only real words (a non-empty transcript), so noise
        // and Bobby's own voice from the speaker don't start a reply, and it never starts a second
        // response while one is active. interrupt_response stays on so the user can talk over Bobby.
        turn_detection: { type: "semantic_vad", create_response: false, interrupt_response: true },
      },
      output: { voice: o.voice || DEFAULT_VOICE },
    },
    tools: BOBBY_TOOLS,
    tool_choice: "auto",
  };
}

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

/** Mints a short-lived client secret from the API key (on the phone, for now). Never logs the key. */
export async function mintClientSecret(apiKey: string, session: object, f: Fetch): Promise<string> {
  const res = await f(`${OPENAI_API}/realtime/client_secrets`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ session }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`client_secrets ${res.status}: ${text.slice(0, 200)}`);
  const v = JSON.parse(text)?.value;
  if (typeof v !== "string" || !v) throw new Error("client_secrets: no value in the reply");
  return v;
}

/** Sends our SDP offer, returns the answer SDP. */
export async function exchangeSdp(ephemeral: string, offerSdp: string, f: Fetch): Promise<string> {
  const res = await f(`${OPENAI_API}/realtime/calls`, {
    method: "POST",
    headers: { Authorization: `Bearer ${ephemeral}`, "Content-Type": "application/sdp" },
    body: offerSdp,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`realtime/calls ${res.status}: ${text.slice(0, 200)}`);
  return text;
}

// ---------- client events ----------

export const ev = {
  /** Background knowledge, not spoken. */
  context: (text: string) => ({ type: "conversation.item.create", item: { type: "message", role: "system", content: [{ type: "input_text", text: `CONTEXT: ${text}` }] } }),
  /** A typed user turn (tests and the typed test path). */
  userText: (text: string) => ({ type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text }] } }),
  /** Speak a given line now, word for word. These instructions replace the session's for this one
   *  response; no tools, and tagged so the translator knows it is a line. */
  say: (text: string) => ({
    type: "response.create",
    response: {
      instructions: `You are Bobby, the user's friendly phone assistant, talking to them through their earbuds. Say this line out loud exactly as written, word for word, once, in a warm casual voice: "${text}"\nDon't add, drop or change any words. Don't answer it or comment on it. Say nothing before or after it.`,
      tool_choice: "none",
      metadata: { bobby: "line" },
    },
  }),
  toolOutput: (callId: string, output: string) => ({ type: "conversation.item.create", item: { type: "function_call_output", call_id: callId, output } }),
  respond: () => ({ type: "response.create" }),
  cancel: () => ({ type: "response.cancel" }),
  clearAudio: () => ({ type: "output_audio_buffer.clear" }),
};

// ---------- server events -> callbacks ----------

/** Feeds Realtime server events (parsed JSON from the data channel) into VoiceCallbacks.
 *  `send`, if given, sends client events: a line response that starts a second message gets cancelled. */
export function translator(cb: VoiceCallbacks, log: (l: string) => void = () => {}, send?: (e: object) => void) {
  const seenCalls = new Set<string>();
  const seenTranscripts = new Set<string>();
  const lines = new Map<string, number>(); // line response id -> message items so far
  const extra = new Set<string>(); // message items past the first in a line response: not reported
  const spoke = new Set<string>(); // response ids with a non-empty audio transcript
  return (e: any) => {
    if (!e || typeof e.type !== "string") return;
    switch (e.type) {
      case "response.created": {
        const id = String(e.response?.id ?? "");
        if (e.response?.metadata?.bobby === "line") lines.set(id, 0);
        cb.onResponse?.({ phase: "created", id });
        break;
      }
      case "response.done": {
        const r = e.response ?? {};
        const id = String(r.id ?? "");
        const said = spoke.has(id) || (Array.isArray(r.output) && r.output.some((it: any) => it?.type === "message" && Array.isArray(it.content) && it.content.some((c: any) => String(c?.transcript ?? c?.text ?? "").trim())));
        lines.delete(id);
        spoke.delete(id);
        cb.onResponse?.({ phase: "done", id, status: String(r.status ?? ""), spoke: said });
        break;
      }
      case "response.output_item.added": {
        // A line is one message. If the model starts a second one (it repeats itself), stop it.
        const n = lines.get(String(e.response_id ?? ""));
        if (n === undefined || e.item?.type !== "message") break;
        lines.set(String(e.response_id), n + 1);
        if (n >= 1) {
          extra.add(String(e.item.id ?? ""));
          log(`realtime: line ${e.response_id} started a second message ${e.item.id}; cancelling the rest`);
          send?.(ev.cancel());
        }
        break;
      }
      case "session.created":
        cb.onConnect();
        break;
      case "conversation.item.input_audio_transcription.completed":
        if (typeof e.transcript === "string") cb.onUserTranscript(e.transcript);
        break;
      case "input_audio_buffer.speech_started":
        cb.onSpeechStarted?.();
        break;
      case "output_audio_buffer.started":
        cb.onModeChange("speaking");
        break;
      case "output_audio_buffer.stopped":
      case "output_audio_buffer.cleared":
        cb.onModeChange("listening");
        break;
      case "response.output_audio_transcript.done": {
        if (typeof e.transcript !== "string" || !e.transcript.trim()) break;
        const key = `${e.response_id ?? ""}:${e.item_id ?? ""}:${e.content_index ?? 0}`;
        if (e.item_id && (seenTranscripts.has(key) || extra.has(String(e.item_id)))) break; // reported once
        seenTranscripts.add(key);
        if (e.response_id) spoke.add(String(e.response_id));
        cb.onAgentResponse(e.transcript);
        break;
      }
      case "response.output_item.done": {
        const it = e.item;
        if (it?.type === "function_call" && it.call_id && !seenCalls.has(it.call_id)) {
          seenCalls.add(it.call_id);
          let args: Record<string, unknown> = {};
          try {
            args = it.arguments ? JSON.parse(it.arguments) : {};
          } catch {
            log(`realtime: bad tool arguments for ${it.name}`);
          }
          cb.onToolCall?.(String(it.name), args, String(it.call_id));
        }
        break;
      }
      case "error":
        cb.onError(String(e.error?.message ?? "realtime error"));
        break;
      default:
        break;
    }
  };
}
