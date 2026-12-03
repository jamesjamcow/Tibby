// setSetting in src/bobby.ts, with the native modules and the parts stubbed out.
// Run: npx tsx --test tests/set-setting.test.ts
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';

const load = (Module as unknown as { _load: (r: string, ...a: unknown[]) => unknown })._load;

test('setSetting: two saves at once both land, and no key means not ready', async () => {
  // SecureStore with slow writes, so the two saves overlap.
  const store = new Map<string, string>();
  const slow = <T,>(v: T) => new Promise<T>((r) => setTimeout(() => r(v), 5));
  const secure = {
    getItemAsync: (k: string) => slow(store.get(k) ?? null),
    setItemAsync: (k: string, v: string) => slow(void store.set(k, v)),
    deleteItemAsync: (k: string) => slow(void store.delete(k)),
  };
  const crypto = { getRandomBytesAsync: async (n: number) => new Uint8Array(n).fill(7) };
  const stubs: Record<string, unknown> = {
    'expo-secure-store': secure,
    'expo-crypto': crypto,
    './hands': { hands: { configure() {}, status: () => ({ accessibility: true, microphone: true }) } },
    './packages': { startMind: () => ({ stop() {} }), startMouth: () => ({ stop() {}, wake() {} }), startCaller: () => ({ stop() {} }) },
    '../generated/hints': { hints: [] },
  };
  mock.method(Module as never, '_load', (req: string, ...a: unknown[]) => (req in stubs ? stubs[req] : load(req, ...a)));
  const { setSetting, getState, missing } = await import('../src/bobby');
  assert.deepEqual(await Promise.all([setSetting('MIND_CONFIRM', 'always'), setSetting('MOUTH_VOICE', 'marin')]), [null, null]);
  assert.deepEqual(Object.keys(getState().env).sort(), ['HUB_TOKEN', 'MIND_CONFIRM', 'MOUTH_VOICE']);
  assert.deepEqual(JSON.parse(store.get('env_names')!), ['HUB_TOKEN', 'MIND_CONFIRM', 'MOUTH_VOICE']);
  assert.deepEqual(missing(), ['OpenAI API key (type it under Settings)'], 'other settings alone do not make Bobby ready');
  assert.equal(await setSetting('OPENAI_API_KEY', 'sk-test'), null);
  assert.deepEqual(missing(), []);
});
