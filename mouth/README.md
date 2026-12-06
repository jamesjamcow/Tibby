# tibby-mouth

Tibby's voice, on OpenAI. It is GPT Live (`gpt-live-1.1`) over WebRTC with built-in Decisions delegation (`src/live.ts`, the default), or, as the fallback (`MOUTH_ENGINE=realtime`), an OpenAI Realtime model over WebRTC with Tibby's tools (`request`, `amend`, `cancel`, `confirm`, `answer`, `status`, `teach`; protocol v2, `mind/PROTOCOL-V2.md`). Tibby never answers or talks on phone calls. Plain TypeScript with no build step; only `src/openai.ts` needs React Native.

| Path | What |
|---|---|
| `src/hub.ts` | Hub client: hello/welcome, reconnect 1/2/5/5 s, never after 4001. |
| `src/live.ts` | The GPT Live Mouth, plain TS: session body (Decisions route + difficulty, the `stop_now` trigger), route → frame and Mind line → Live event mappings, transcript assembly, push-to-talk, a session kept warm 30 s after `sleep`, typed test turns through standalone Decisions. |
| `src/live-webrtc.ts` | The only file that talks to GPT Live from the phone: a pre-built offer, the pre-negotiated data channel (`dcid` 4), `POST /v1/live/sessions` with the Settings key, microphone and earbud routing. |
| `src/mouth.ts` | The Realtime Mouth's logic: wake, whisper, the `say` queue, correct, hush, sleep, asleep rules, 5 min backstop. |
| `src/openai.ts` | The only file that talks to OpenAI Realtime from the phone (WebRTC, microphone, earbud routing). |
| `src/realtime.ts` | OpenAI Realtime, plain TS: session config (instructions, tools, VAD, transcription), client secret, SDP, events. |
| `src/vendors.ts` | `voiceChoice(env)`: the engine (`MOUTH_ENGINE`), its model and any missing setting. |
| `src/index.ts` | `startMouth(config)` → `{wake, stop, status}`. |
| `fakes/hub.mjs` | Pretend hub. |
| `example/` | Expo test app (`dev.tibby.mouth`). |

## Run

```sh
npm install                 # in mouth/ (test tools only)
./check.sh                  # tests, type check, Mind integration, test app build
SKIP_BUILD=1 ./check.sh     # without the Android build
```

There is no setup script: the voice needs only `OPENAI_API_KEY`, and Tibby's instructions and tools are built in `src/realtime.ts` at the start of each session.

## Against the pretend hub

```sh
node fakes/hub.mjs --port 8766        # then type: say hello | whisper ... | correct ... | hush | sleep | user <text>
```

Test app, in an Android emulator (the pretend hub is `10.0.2.2` from there):

```sh
cd example && npm install
# example/.env: EXPO_PUBLIC_HUB_URL=ws://10.0.2.2:8766 and EXPO_PUBLIC_OPENAI_API_KEY=...
npx expo run:android
adb shell pm grant dev.tibby.mouth android.permission.RECORD_AUDIO
```

Opening the app connects as `mouth` and calls `wake()`. Then in the hub type `user hi Tibby` (a typed user turn: arrives as `heard`), `say I'm looking for Reply`, `hush`, `sleep`.

## In the final app

See `MERGE.md`.

## Settings

Through `config.env`: `OPENAI_API_KEY`, `MOUTH_ENGINE` (`live`, the default, or `realtime`; the app's settings screen has a switch), `MOUTH_LIVE_MODEL` (default `gpt-live-1.1`), `MOUTH_LIVE_ACK_MS` (Live's own "on it" delay, default 500), `MOUTH_LIVE_PARK_S` (how long a session stays warm after `sleep`, default 30; billed as active time), `MOUTH_VOICE_MODEL` (Realtime, default `gpt-realtime-2.1-mini`), `MOUTH_VOICE` (default `marin`), `MOUTH_TRANSCRIBE_MODEL` (default `gpt-live-transcribe`).

Laptop-only, non-secret: `MOUTH_HUB_PORT` (pretend hub default port).
