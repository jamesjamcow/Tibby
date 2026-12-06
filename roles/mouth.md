# Mouth (`mouth/`)

You're building Tibby's voice, as one TypeScript package that ends up inside an Expo app on the phone. That is two small pieces: a pretend hub for testing, and the Mouth, which runs an OpenAI Realtime speech model with Tibby's tools. Tibby never answers or talks on phone calls.

Much of this part is vendor setup. Do as much of it as possible with the vendors' APIs, so the human only does what truly needs a person. Your code is thin glue. **Keep it small:** build the pieces in the order below, simplest and most certain first, and don't add anything that isn't listed.

- **Stack:** TypeScript, package name `tibby-mouth`, in `mouth/`, with OpenAI Realtime over WebRTC (`@livekit/react-native-webrtc`, and `@livekit/react-native` for audio routing). Node 22 or newer on the laptop, with npm.
- **Accounts needed:** OpenAI (an API key with billing).
- **No wake word.** Tibby starts when the app is opened, which the phone's side button does. Don't add a wake-word library or service.
- **Device: an Android emulator, never a real phone.** The team has one Android phone, and the Hands part has it for the whole build, so never ask for it. Set up the emulator yourself: a current Google APIs image that matches this Mac's processor, with the host microphone turned on so it hears the laptop's mic, and sound out through the laptop. From the emulator, the pretend hub is at `ws://10.0.2.2:8765`.

## The package

The contract's "Packages" section fixes the entry points:

- **`startMouth(config)`** returns `{wake(), stop()}`. It connects to the hub as `mouth`. `wake()` starts a voice session and sends `voice_caps`, then `wake`. It does nothing if a session is already live.
- Everything arrives through `config`: the hub URL, the token, `env` and `log`. The package never reads files or environment variables itself.
- **No build step.** `package.json` points straight at the TypeScript source, with no path aliases.
- **Keep the logic testable.** Put message handling and the `say` queue in plain TypeScript that runs in Node as well as React Native: `fetch`, `WebSocket` and timers only, with no Node-only libraries. Only the thin layer that runs WebRTC (`src/openai.ts`) needs React Native.
- **The final app is built by the Hands part, not you.** It opens, calls your `wake()`, and then moves itself to the back. Write everything it needs in `mouth/MERGE.md`: permissions, config plugins, native settings, and what kind of foreground service keeps the microphone and the session working while another app is on screen.

## Configuration

These are the only variables this part uses, and they arrive in `config.env`. Don't ask for any others.

**Secret keys.** The human puts these in the root `.env`.

| Variable | Used by | Meaning |
|---|---|---|
| `OPENAI_API_KEY` | Mouth | The Mouth mints a short-lived Realtime client secret from it on the phone. |

Optional, non-secret overrides: `MOUTH_VOICE_MODEL`, `MOUTH_VOICE`, `MOUTH_TRANSCRIBE_MODEL`.

Your test app gets what it needs from a `.env` in its own folder. Git ignores it. That is for the test app only: the final app receives them through its settings.

## First steps

1. **Tools.** Check for Node, `adb`, a JDK and the Android SDK, and install whatever is missing. Prefer command-line installs, because they need no clicks: Homebrew's `node`, Homebrew's `openjdk` at the version the Expo SDK in `VERSIONS.md` needs, Homebrew's `android-commandlinetools`, then `sdkmanager` for platform-tools, the platform and build-tools that Expo version needs, the emulator and a system image. Create the emulator with `avdmanager` and start it from the command line. Turn on its host microphone from the command line if you can. If you can't, leave it off and note the clicks under "Try it yourself": your own tests don't need a microphone.
2. **What the human did before starting you.** Check each one, and follow "Never wait for the human" for anything missing:
   1. **OpenAI:** an API key with billing, in the root `.env` as `OPENAI_API_KEY`.
3. **STATUS.md.**

## What to build

1. **`mouth/fakes/hub.mjs`**, a Node script that pretends to be the hub on port 8765 and accepts any token. It follows the contract's "Connecting" section, prints every frame it receives, and lets you type `say hello there`, `whisper ...`, `correct ...`, `hush` and `sleep`, sending each to the Mouth. `--script <file>` runs the same commands from a file, where `wait 2` pauses for two seconds. You'll test the Mouth against it.
2. **The Mouth**, started by `startMouth`:
   - `wake()` starts an OpenAI Realtime session over WebRTC with Tibby's instructions and tools (protocol v2, `mind/PROTOCOL-V2.md`), and sends `voice_caps` before `wake`.
   - It forwards each final user transcript as `heard`, each thing Tibby says as `spoke`, and each tool call as its v2 message.
   - It implements `whisper`, `say`, `correct`, `hush` and `sleep` exactly as the contract describes, including `say_started` and `say_done`, plus the v2 `progress`, `confirm_request`, `ask_request` and `task_update`. Silent context goes in as a system item; a line to speak goes out as a response the model speaks. Getting `say` to start within one second is the hard part, so spend your effort there. Measure the delay and record it in STATUS.md.
   - It follows the contract's "Sleeping" rules. On `sleep` it ends the session, sends `asleep` and goes idle, with the microphone off, until `wake()` is called again. It doesn't time out on silence by itself, apart from the 5 minute backstop, because a long task can leave Tibby silent for minutes.
   - It follows the contract's reconnect rules, including not reconnecting after close code 4001.
   - Audio goes through connected Bluetooth earbuds when there are any. The emulator can't test this, so write the code from the docs, and add "check that Tibby plays through the earbuds" to `mouth/MERGE.md`.
3. **`mouth/example/`**, a small Expo test app, id `dev.tibby.mouth`, for the version in `VERSIONS.md`, installing the package from `..`:
   - It needs a development build, because WebRTC has native code. Build and run it in the emulator with `npx expo run:android`.
   - Opening it calls `startMouth`, then `wake()`. One screen shows a status line (idle, live or disconnected) and a button for the microphone permission. Grant the permission yourself with `adb shell pm grant` while testing.
   - **Test it in the back.** After `wake()`, send the app to the back with `adb shell input keyevent HOME`, and confirm from the pretend hub that Tibby still hears and still speaks. Whatever that takes goes in `mouth/MERGE.md`.
4. **Tests**, run with `npm test` in Node: message handling, the `say` queue, and parsing every contract example the Mouth sends or receives.
5. **`mouth/check.sh`**: `npm test`, a type check and a build of the test app.
6. **`mouth/MERGE.md`**, as the contract describes.

## Tibby's instructions

- **Tibby** (`src/realtime.ts`). Tibby is warm and brief. He chats naturally. He never claims to have started, finished or cancelled anything on his own: when the user asks for something he calls `request`, gives a short acknowledgement like "On it" and waits for the outcome. He speaks the lines he's given in his own voice, and treats background context as things he knows without reading it out.

## Order

Commit after each step.

1. The pretend hub.
2. The test app running in the emulator and connecting to the pretend hub, with a typed `say` being spoken out loud.
3. Opening the app starting a session, with `heard` and `spoke` arriving at the pretend hub.
4. `hush`, `correct`, going back to sleep, working from the back, and earbud routing.

You can't speak to the emulator or hear it, and nobody is there to do it for you. Play the user's side by sending their turns as text, which the Realtime API supports, and check Tibby's side from events, logs and transcripts. Then write one short "listen test" under "Try it yourself": what to say out loud, and what they should hear.

## Done when

All of this is confirmed from events and logs, with nobody at the keyboard. In the emulator, opening the test app starts a session. A user turn sent as text shows up at the pretend hub as `heard`. A typed `say` starts within about a second, and `hush` cuts it off. It all still works with the app in the back. The listen test is written under "Try it yourself".

## Core and extras

Wajeeh, who owns this part, has a 1x budget, so the work is split in two. Read "Budgets" in `CLAUDE.md` first.

- **Wajeeh's AI builds the Core**, in the order below, and stops when it is done.
- **The Extras are open to the backup, Hamza's AI, from the start.** Wajeeh's AI lists them under "Open" in `mouth/STATUS.md` in its first commit.

**Core**, in this order. Item numbers refer to "What to build".

1. The pretend hub (item 1).
2. The Mouth and the test app (items 2 and 3), in the emulator: opening the app starts a session, `heard` and `spoke` are forwarded, and `whisper`, `say` (with `say_started` and `say_done`), `correct`, `hush` and `sleep` work as the contract describes, along with its reconnect rules.
3. `npm test` for message handling and the `say` queue, a `check.sh` with the tests, a type check and a build of the test app, and `MERGE.md`.

Core is done when, in the emulator, opening the test app starts a session, a user turn sent as text arrives at the pretend hub as `heard`, a typed `say` is spoken, and `hush` cuts it off.

**Extras**, most important first:

1. Working from the back: the test in item 3, with whatever it takes written in `MERGE.md`. The final app depends on this.
2. Measuring the `say` delay and getting it to start within about a second.
3. The 5 minute backstop and earbud routing.
4. The remaining tests in item 4.

The Extras need the OpenAI key, which sits in Wajeeh's `.env`. The backup builds against stubs until Wajeeh sends those lines to Hamza directly.
