// The voice engine and model choice from env, in plain TypeScript (importable from Node tests;
// index.ts pulls in React Native modules).

export const DEFAULT_MOUTH_MODEL = "gpt-realtime-2.1-mini";
export const DEFAULT_LIVE_MOUTH_MODEL = "gpt-live-1.1";

export type VoiceEngine = "live" | "realtime";

/** MOUTH_ENGINE: "live" (default, GPT Live with built-in Decisions) or "realtime" (the OpenAI
 *  Realtime fallback). The model: MOUTH_LIVE_MODEL (default gpt-live-1.1) for Live,
 *  MOUTH_VOICE_MODEL (default gpt-realtime-2.1-mini) for Realtime. Both need OPENAI_API_KEY. */
export function voiceChoice(env: Record<string, string | undefined>): { engine: VoiceEngine; model: string; missing: string | null } {
  const engine: VoiceEngine = (env.MOUTH_ENGINE ?? "").trim().toLowerCase() === "realtime" ? "realtime" : "live";
  const model = engine === "live" ? (env.MOUTH_LIVE_MODEL ?? "").trim() || DEFAULT_LIVE_MOUTH_MODEL : (env.MOUTH_VOICE_MODEL ?? "").trim() || DEFAULT_MOUTH_MODEL;
  return { engine, model, missing: env.OPENAI_API_KEY ? null : "OPENAI_API_KEY" };
}
