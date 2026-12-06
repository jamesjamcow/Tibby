// WARP for GPT Live (and Realtime) over WebRTC: libwebrtc field trials that cut connection
// round trips (developers.openai.com/api/docs/guides/realtime-webrtc-warp): DTLS 1.3, SCTP SNAP
// (the data channel's SCTP handshake folded into signalling) and SPED (DTLS inside the ICE
// handshake). They are native-only and must be set before the WebRTC module creates its
// PeerConnectionFactory, so this sets WebRTCModuleOptions.fieldTrials first thing in
// MainApplication.onCreate. The pre-negotiated data channel needs no trial (mouth/src/live-webrtc.ts).
const { withMainApplication } = require('expo/config-plugins');

const MARK = '// tibby: WebRTC field trials (WARP)';
const TRIALS = 'WebRTC-ForceDtls13/Enabled/WebRTC-Sctp-Snap/Enabled/WebRTC-IceHandshakeDtls/Enabled/';

module.exports = function withWebrtcFieldTrials(config) {
  return withMainApplication(config, (cfg) => {
    let src = cfg.modResults.contents;
    if (cfg.modResults.language !== 'kt' || src.includes(MARK)) return cfg;
    const line = `\n    ${MARK}\n    com.oney.WebRTCModule.WebRTCModuleOptions.getInstance().fieldTrials = "${TRIALS}"`;
    const next = src.replace(/(override fun onCreate\(\) \{\s*\n\s*super\.onCreate\(\))/, `$1${line}`);
    if (next === src) throw new Error('with-webrtc-field-trials: MainApplication.onCreate not found');
    cfg.modResults.contents = next;
    return cfg;
  });
};
