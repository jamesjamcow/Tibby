// bobby-mouth entry points (CONTRACT.md v1 "Packages"; protocol v2 in mind/PROTOCOL-V2.md).
import { connectHub } from "./hub";
import { Mouth } from "./mouth";
import { openAIVoice } from "./openai";
import { LiveMouth, decideTurn } from "./live";
import { liveVoice } from "./live-webrtc";
import { startCallerWith } from "./caller";
import type { Frame } from "./hub";
import type { VoiceFactory } from "./voice";
import { voiceChoice } from "./vendors";

export { voiceChoice } from "./vendors";

export interface Config {
  hubUrl: string;
  token: string;
  env: Record<string, string | undefined>;
  log: (line: string) => void;
}

/** What index.ts needs from either Mouth. */
interface AnyMouth {
  onHub(m: Frame): void;
  wake(): Promise<void>;
  stop(): Promise<void>;
  readonly status: string;
}

const num = (v: string | undefined) => (v && Number.isFinite(Number(v)) ? Number(v) : undefined);

/** Connects to the hub as `mouth`. wake() starts a voice session and sends `wake`.
 *  status() is an extra for test screens: "disconnected" (no hub), "idle", "starting" or "live".
 *  The engine is MOUTH_ENGINE: GPT Live by default, OpenAI Realtime as the fallback (vendors.ts). */
export function startMouth(config: Config): { wake(): void; stop(): void; status(): string } {
  const env = config.env;
  const choice = voiceChoice(env);
  const key = env.OPENAI_API_KEY ?? "";
  let mouth: AnyMouth;
  const hub = connectHub({
    hubUrl: config.hubUrl,
    token: config.token,
    role: "mouth",
    log: config.log,
    onMessage: (m) => mouth.onHub(m),
  });
  const send = (m: Frame) => hub.send(m);
  if (choice.engine === "live") {
    const ackDelayMs = num(env.MOUTH_LIVE_ACK_MS);
    const connect = liveVoice(
      key,
      { model: choice.model, voice: env.MOUTH_VOICE || undefined, ackDelayMs, idleTimeoutS: num(env.MOUTH_LIVE_IDLE_S), standby: env.MOUTH_LIVE_STANDBY === "1" },
      config.log,
    );
    const f = (globalThis as any).fetch;
    const parkS = num(env.MOUTH_LIVE_PARK_S);
    mouth = new LiveMouth({ send, connect, log: config.log, ackDelayMs, parkMs: parkS === undefined ? undefined : parkS * 1000, decide: (text, context) => decideTurn(key, text, context, f) });
    if (key) connect.prepare?.(); // the first press starts from a pre-built offer
  } else {
    const voice: VoiceFactory = openAIVoice(key, { model: choice.model, voice: env.MOUTH_VOICE || undefined, transcribeModel: env.MOUTH_TRANSCRIBE_MODEL || undefined }, config.log);
    mouth = new Mouth({ send, voice, log: config.log });
  }
  config.log(`mouth: voice ${choice.engine === "live" ? "gpt live" : "openai realtime"} ${choice.model}`);
  return {
    wake() {
      if (choice.missing) {
        config.log(`mouth: ${choice.missing} is missing; can't start a voice session`);
        return;
      }
      void mouth.wake();
    },
    stop() {
      void mouth.stop();
      hub.stop();
    },
    status() {
      if (hub.state !== "live") return "disconnected";
      return mouth.status === "asleep" ? "idle" : mouth.status;
    },
  };
}

/** Connects to the hub as `caller`. Every call is a dry run unless env.CALLER_DRY_RUN is exactly "0". */
export function startCaller(config: Config): { stop(): void } {
  const { stop } = startCallerWith({ hubUrl: config.hubUrl, token: config.token, log: config.log, env: config.env });
  return { stop };
}

export { Mouth } from "./mouth";
export { LiveMouth } from "./live";
