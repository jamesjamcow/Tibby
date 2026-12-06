// STAND-IN for tibby-mouth, until mouth/ exports startMouth. No voice: wake() tells the Mind
// Tibby is awake, and every `say` is answered with say_done spoken:false.
import type { MouthHandle, PartConfig } from '../src/types';
import { connect } from './client';

export function startMouth(config: PartConfig): MouthHandle {
  const { log } = config;
  log('stand-in Mouth starting (no voice)');
  let awake = false;
  const hub = connect(config.hubUrl, 'mouth', config.token, log, (m, send) => {
    if (m.type === 'say') {
      log(`would say: ${String(m.text)}`);
      send({ type: 'say_done', re: m.id, spoken: false });
    } else if (m.type === 'sleep') {
      awake = false;
      send({ type: 'asleep' });
      log('asleep');
    } else if (m.type === 'whisper' || m.type === 'correct' || m.type === 'hush') {
      log(`got ${m.type}`);
    }
  });
  return {
    wake() {
      awake = true;
      log('wake');
      hub.send({ type: 'wake' });
    },
    stop() {
      if (awake) hub.send({ type: 'asleep' });
      hub.stop();
    },
  };
}
