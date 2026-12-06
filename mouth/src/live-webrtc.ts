// The only file that talks to GPT Live from the phone. React Native only.
// WebRTC through @livekit/react-native-webrtc, audio routing (earbuds first) through
// @livekit/react-native's AudioSession, the same way openai.ts does for Realtime.
//
// Flow (developers.openai.com/api/docs/guides/voice-webrtc and /realtime-webrtc-warp, 2026-12-05):
// a peer connection with an audio transceiver and a pre-negotiated events data channel
// ({negotiated:true, id:4}; the server is told with transport.dcid). The phone POSTs the offer
// straight to /v1/live/sessions with the Settings key (Live has no client secret) and the session
// config in the same request, applies the answer, and waits for `session.started` on the channel.
//
// Speed: the offer is built ahead (prepare(), at service start and after each session) with no
// microphone; the mic track goes onto the transceiver at wake (replaceTrack). The WARP field trials
// (DTLS 1.3, SCTP SNAP, DTLS in the ICE handshake) are native-only: app/plugins/
// with-webrtc-field-trials.js sets them in MainApplication before the WebRTC module starts.

import { RTCPeerConnection, mediaDevices } from "@livekit/react-native-webrtc";
import { AudioSession, AndroidAudioTypePresets } from "@livekit/react-native";
import { LIVE_DCID, LiveCreateError, createLiveSession, liveCreateBody, liveSession, withoutStandby, type LiveConnector, type LiveLink, type LiveOptions } from "./live";

type Prepared = { pc: any; dc: any; tx: any; at: number; open: Promise<void> };

/** A pre-built offer this old is rebuilt instead of used (network may have changed). */
const PREPARED_MAX_MS = 5 * 60_000;
/** session.started must arrive this long after the answer is applied. */
const START_TIMEOUT_MS = 10_000;

export function liveVoice(apiKey: string, opts: LiveOptions, log: (l: string) => void): LiveConnector {
  let prepared: Prepared | null = null;
  let preparing: Promise<Prepared> | null = null;
  // Standby turned down once (an older server): don't ask again in this app run.
  let standby = opts.standby !== false;

  const build = async (): Promise<Prepared> => {
    const pc: any = new RTCPeerConnection({});
    // Audio both ways, no track yet: the mic is attached at wake, so building ahead holds no mic.
    const tx = pc.addTransceiver("audio", { direction: "sendrecv" });
    const dc: any = pc.createDataChannel("oai-events", { negotiated: true, id: LIVE_DCID });
    const open = new Promise<void>((resolve) => dc.addEventListener("open", () => resolve()));
    const offer = await pc.createOffer({});
    await pc.setLocalDescription(offer);
    return { pc, dc, tx, at: Date.now(), open };
  };

  const drop = (p: Prepared | null) => {
    try {
      p?.dc.close();
      p?.pc.close();
    } catch {}
  };

  const prepare = () => {
    if (preparing || (prepared && Date.now() - prepared.at < PREPARED_MAX_MS)) return;
    drop(prepared);
    prepared = null;
    const t0 = Date.now();
    preparing = build();
    preparing
      .then((p) => {
        prepared = p;
        log(`live: offer pre-built in ${Date.now() - t0} ms`);
      })
      .catch((e) => log(`live: pre-building the offer failed: ${String(e)}`))
      .finally(() => (preparing = null));
  };

  /** A fresh pre-built offer, or one built now. */
  const take = async (): Promise<Prepared> => {
    if (preparing) await preparing.catch(() => null);
    const p = prepared;
    prepared = null;
    if (p && Date.now() - p.at < PREPARED_MAX_MS && p.pc.signalingState === "have-local-offer") return p;
    drop(p);
    return build();
  };

  const connect = async (cb: Parameters<LiveConnector>[0]): Promise<LiveLink> => {
    const f = (globalThis as any).fetch;
    const t0 = Date.now();
    const { pc, dc, tx, open } = await take();
    const tOffer = Date.now();
    await AudioSession.configureAudio({ android: { preferredOutputList: ["bluetooth", "headset", "speaker"], audioTypeOptions: AndroidAudioTypePresets.communication } });
    await AudioSession.startAudioSession();
    const mic: any = await mediaDevices.getUserMedia({ audio: true });
    const track = mic.getAudioTracks()[0];
    await tx.sender.replaceTrack(track);

    let ending = false;
    let isOpen = false;
    const queue: string[] = [];
    const send = (e: object) => {
      const s = JSON.stringify(e);
      if (isOpen) dc.send(s);
      else queue.push(s);
    };
    let isStarted = false;
    let started: (ok: boolean, why?: string) => void = () => {};
    const startedP = new Promise<void>((resolve, reject) => {
      started = (ok, why) => (ok ? resolve() : reject(new Error(why ?? "no session.started")));
    });
    dc.addEventListener("message", (m: any) => {
      let e: any;
      try {
        e = JSON.parse(String(m.data));
      } catch (err) {
        return log(`live: bad event: ${String(err)}`);
      }
      if (e?.type === "session.started") started(true);
      else if (e?.type === "error" && !isStarted) log(`live: error before start: ${JSON.stringify(e.error ?? e).slice(0, 200)}`);
      cb.onEvent(e);
    });
    void startedP.then(() => (isStarted = true), () => {});
    void open.then(() => {
      isOpen = true;
      for (const s of queue.splice(0)) dc.send(s);
      log(`live: data channel open after ${Date.now() - t0} ms`);
    });
    pc.addEventListener("connectionstatechange", () => {
      const st = pc.connectionState;
      if ((st === "failed" || st === "closed" || st === "disconnected") && !ending) {
        started(false, `connection ${st}`);
        cb.onClosed(st);
      }
    });

    const cleanup = async () => {
      ending = true;
      try {
        dc.close();
        track.stop();
        pc.close();
      } finally {
        await AudioSession.stopAudioSession();
      }
    };

    try {
      const sdp = pc.localDescription?.sdp ?? "";
      let answer: { id: string; sdp: string };
      try {
        answer = await createLiveSession(apiKey, liveCreateBody(liveSession({ ...opts, standby }), sdp), f);
      } catch (e) {
        if (!(e instanceof LiveCreateError && e.standbyRejected && standby)) throw e;
        log(`live: standby (wake_policy/idle_timeout_s) turned down: ${e.body.slice(0, 160)}; going without it`);
        standby = false;
        answer = await createLiveSession(apiKey, liveCreateBody(withoutStandby(liveSession({ ...opts, standby: true })), sdp), f);
      }
      const tAnswer = Date.now();
      await pc.setRemoteDescription({ type: "answer", sdp: answer.sdp });
      const timer = setTimeout(() => started(false, "no session.started in time"), START_TIMEOUT_MS);
      await startedP.finally(() => clearTimeout(timer));
      log(`live: ${opts.model ?? "gpt-live"} session ${answer.id} started in ${Date.now() - t0} ms (offer ${tOffer - t0} ms, create ${tAnswer - tOffer} ms, start ${Date.now() - tAnswer} ms${standby ? ", standby on" : ""})`);
    } catch (e) {
      await cleanup().catch(() => {});
      prepare();
      throw e;
    }

    let audio = true;
    return {
      send,
      setMic: (on) => {
        track.enabled = on;
      },
      park: (parked) => {
        // Between presses the session stays up, but the phone's call audio mode (Bluetooth SCO)
        // is released so the user's music sounds normal; it comes back at the next press.
        track.enabled = false;
        if (parked && audio) {
          audio = false;
          void AudioSession.stopAudioSession();
        } else if (!parked && !audio) {
          audio = true;
          void AudioSession.startAudioSession();
        }
      },
      close: cleanup,
    };
  };

  return Object.assign(connect, { prepare });
}
