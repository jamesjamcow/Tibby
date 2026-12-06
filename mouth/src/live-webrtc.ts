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
import { LIVE_DCID, createLiveSession, liveCreateBody, liveSession, type LiveConnector, type LiveLink, type LiveOptions } from "./live";

type Prepared = { pc: any; dc: any; tx: any; at: number; open: Promise<void> };

/** A pre-built offer this old is rebuilt instead of used (network may have changed). */
const PREPARED_MAX_MS = 5 * 60_000;
/** Creating the session and its session.started must both come within this long, or the start fails
 *  (a stalled request would otherwise leave the Mouth "starting" with the mic held). */
const START_TIMEOUT_MS = 10_000;

const deadline = <T,>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what}: no answer in ${ms} ms`)), ms);
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });

export function liveVoice(apiKey: string, opts: LiveOptions, log: (l: string) => void): LiveConnector {
  let prepared: Prepared | null = null;
  let preparing: Promise<Prepared> | null = null;
  let disposed = false;
  /** Teardowns of sessions starting or running, so dispose() can end one mid-start. */
  const live = new Set<() => Promise<void>>();

  const build = async (): Promise<Prepared> => {
    const pc: any = new RTCPeerConnection({});
    // Audio both ways, no track yet: the mic is attached at wake, so building ahead holds no mic.
    const tx = pc.addTransceiver("audio", { direction: "sendrecv" });
    const dc: any = pc.createDataChannel("oai-events", { negotiated: true, id: LIVE_DCID });
    const open = new Promise<void>((resolve) => dc.addEventListener("open", () => resolve()));
    try {
      const offer = await pc.createOffer({});
      await pc.setLocalDescription(offer);
    } catch (e) {
      drop({ pc, dc, tx, at: 0, open });
      throw e;
    }
    return { pc, dc, tx, at: Date.now(), open };
  };

  const drop = (p: Prepared | null) => {
    try {
      p?.dc.close();
      p?.pc.close();
    } catch {}
  };

  const prepare = () => {
    if (disposed || preparing || (prepared && Date.now() - prepared.at < PREPARED_MAX_MS)) return;
    drop(prepared);
    prepared = null;
    const t0 = Date.now();
    preparing = build();
    preparing
      .then((p) => {
        if (disposed) return drop(p);
        prepared = p;
        log(`live: offer pre-built in ${Date.now() - t0} ms`);
      })
      .catch((e) => log(`live: pre-building the offer failed: ${String(e)}`))
      .finally(() => (preparing = null));
  };

  /** The Mouth stopped (e.g. a settings change restarts it): no offer is kept or built any more. */
  const dispose = () => {
    disposed = true;
    drop(prepared);
    prepared = null;
    for (const end of live) void end().catch(() => {});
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
    if (disposed) throw new Error("the Mouth stopped");
    const f = (globalThis as any).fetch;
    const t0 = Date.now();
    const { pc, dc, tx, open } = await take();
    const tOffer = Date.now();
    let track: any = null;
    let stream: any = null;
    /** The mic: stopping the track isn't enough, the native stream and track stay registered. */
    const release = () => {
      track?.stop();
      stream?.release?.(); // releases its tracks too
      stream = null;
    };
    const abort = new AbortController();
    let audio = false; // the phone's call audio mode is ours
    let ending = false;

    /** One teardown for a failed start, the other side closing, and our own close. */
    const cleanup = async () => {
      if (ending) return;
      ending = true;
      live.delete(cleanup);
      abort.abort();
      try {
        dc.close();
        release();
        pc.close();
      } finally {
        if (audio) {
          audio = false;
          await AudioSession.stopAudioSession();
        }
      }
    };

    let isOpen = false;
    const queue: string[] = [];
    const send = (e: object) => {
      const s = JSON.stringify(e);
      if (isOpen) dc.send(s);
      else queue.push(s);
    };
    let started: (ok: boolean, why?: string) => void = () => {};
    const startedP = new Promise<void>((resolve, reject) => {
      started = (ok, why) => (ok ? resolve() : reject(new Error(why ?? "no session.started")));
    });
    startedP.catch(() => {}); // a failure before the wait below is still seen there
    dc.addEventListener("message", (m: any) => {
      let e: any;
      try {
        e = JSON.parse(String(m.data));
      } catch (err) {
        return log(`live: bad event: ${String(err)}`);
      }
      if (e?.type === "session.started") started(true);
      cb.onEvent(e);
    });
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

    let id = "";
    let tAnswer = 0;
    live.add(cleanup);
    const check = () => {
      if (ending || disposed) throw new Error(disposed ? "the Mouth stopped" : "the session ended while starting");
    };
    try {
      check();
      await AudioSession.configureAudio({ android: { preferredOutputList: ["bluetooth", "headset", "speaker"], audioTypeOptions: AndroidAudioTypePresets.communication } });
      check();
      await AudioSession.startAudioSession();
      audio = true;
      check();
      const mic: any = await mediaDevices.getUserMedia({ audio: true });
      track = mic.getAudioTracks()[0];
      stream = mic;
      if (ending || disposed) release();
      check();
      await tx.sender.replaceTrack(track);
      const sdp = pc.localDescription?.sdp ?? "";
      // Abortable, so a timeout or a stop doesn't leave the request running.
      const post = (url: string, init: any) => f(url, { ...init, signal: abort.signal });
      const answer = await deadline(createLiveSession(apiKey, liveCreateBody(liveSession(opts), sdp), post), START_TIMEOUT_MS, "live/sessions");
      check();
      id = answer.id;
      tAnswer = Date.now();
      await pc.setRemoteDescription({ type: "answer", sdp: answer.sdp });
      await deadline(startedP, START_TIMEOUT_MS, "session.started");
    } catch (e) {
      await cleanup().catch(() => {});
      if (audio) {
        // A stop that landed while the call audio mode was being turned on.
        audio = false;
        await AudioSession.stopAudioSession().catch(() => {});
      }
      prepare(); // no-op once disposed
      throw e;
    }
    log(`live: ${opts.model ?? "gpt-live"} session ${id} started in ${Date.now() - t0} ms (offer ${tOffer - t0} ms, create ${tAnswer - tOffer} ms, start ${Date.now() - tAnswer} ms)`);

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
        } else if (!parked && !audio && !ending) {
          audio = true;
          void AudioSession.startAudioSession();
        }
      },
      close: cleanup,
    };
  };

  return Object.assign(connect, { prepare, dispose });
}
