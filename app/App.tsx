import { StatusBar } from 'expo-status-bar';
import { useEffect, useRef, useState } from 'react';
import {
  AppState,
  Linking,
  PermissionsAndroid,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import type { SettingsPage } from 'tibby-hands';

import {
  getState,
  handleUrl,
  EXPECTED_ENV,
  HUB_URL,
  init,
  missing,
  onState,
  setSetting,
  setSwitch,
  stopTibby,
  wake,
} from './src/tibby';
import { hands, handsMissing } from './src/hands';
import { getLines, log, onLog } from './src/log';
import type { Part } from './src/types';

// A trip to a permission dialog or a settings page pauses the app; coming back from it
// should not wake Tibby.
let suppressWakeUntil = 0;
let lastLinkAt = 0;
const quietFor = (ms: number) => (suppressWakeUntil = Date.now() + ms);

async function onUrl(url: string | null | undefined) {
  if (url && (await handleUrl(url))) {
    lastLinkAt = Date.now();
    log(`opened by link ${url.split('?')[0]}`);
  }
}

/** Called each time the app comes to the front. */
let lastFrontAt = 0;
async function cameToFront(reason: string) {
  // A cold start can report both the first render and an AppState change: wake once.
  if (Date.now() - lastFrontAt < 1500) return;
  lastFrontAt = Date.now();
  await init();
  // Let a deep link or the notification flag arrive first.
  await new Promise((r) => setTimeout(r, 400));
  if (hands.openedFromNotification()) {
    hands.clearOpenedFromNotification();
    log('opened from the notification: showing settings');
    return;
  }
  if (Date.now() - lastLinkAt < 3000) return;
  if (Date.now() < suppressWakeUntil) return;
  wake(reason);
}

function useTick(ms: number) {
  const [, setN] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setN((n) => n + 1), ms);
    return () => clearInterval(t);
  }, [ms]);
}

function useSubscribe(sub: (fn: () => void) => () => void) {
  const [, setN] = useState(0);
  useEffect(() => sub(() => setN((n) => n + 1)), [sub]);
}

export default function App() {
  const started = useRef(false);
  const [keyText, setKeyText] = useState('');
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [note, setNote] = useState('');
  useTick(1000);
  useSubscribe(onState);
  useSubscribe(onLog);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const linkSub = Linking.addEventListener('url', (e) => void onUrl(e.url));
    // Side button held on a PIN-locked phone with the unlock armed: the app can't come to the
    // front, so Hands tells us here. Tibby then listens for the owner's phrase.
    const assistSub = hands.addAssistListener(() => {
      void init().then(() => wake('side button, phone locked'));
    });
    void (async () => {
      await onUrl(await Linking.getInitialURL());
      await cameToFront('opened');
    })();
    let prev = AppState.currentState;
    const appSub = AppState.addEventListener('change', (next) => {
      if (next === 'active' && prev !== 'active') void cameToFront('came to front');
      prev = next;
    });
    return () => {
      linkSub.remove();
      assistSub.remove();
      appSub.remove();
    };
  }, []);

  const st = getState();
  const status = hands.status();
  const miss = st.ready ? missing() : [];
  const handsErr = handsMissing();

  const open = (which: SettingsPage) => {
    quietFor(120000);
    hands.openSettings(which);
  };
  const askMic = async () => {
    quietFor(30000);
    const r = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO);
    log(`microphone: ${r}`);
    if (r === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN) open('microphone');
  };
  const askNotifications = async () => {
    quietFor(30000);
    if (Platform.OS === 'android' && Number(Platform.Version) >= 33) {
      const r = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
      log(`notifications: ${r}`);
      if (r !== PermissionsAndroid.RESULTS.GRANTED) open('notifications');
    } else open('notifications');
  };

  const askContacts = async () => {
    quietFor(30000);
    const r = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.READ_CONTACTS);
    log(`contacts: ${r}`);
    if (r === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN) open('app');
  };

  const checklist: { label: string; ok: boolean; fix: () => void }[] = [
    { label: 'Accessibility service (Tibby Hands)', ok: status.accessibility, fix: () => open('accessibility') },
    { label: 'Notification access', ok: status.notificationAccess, fix: () => open('notificationAccess') },
    { label: 'Post notifications', ok: status.notifications, fix: askNotifications },
    { label: 'Microphone', ok: status.microphone, fix: askMic },
    // Optional: not in missing(). Without it Tibby knows only the people typed into CONTACTS.
    { label: 'Contacts (optional): text, call and email people by name', ok: status.contacts, fix: askContacts },
  ];
  const lights: { label: string; on: boolean }[] = [
    { label: 'hub', on: status.hubRunning },
    { label: 'hands', on: status.peers.hands },
    { label: 'mind', on: status.peers.mind },
    { label: 'mouth', on: status.peers.mouth },
    { label: 'caller', on: status.peers.caller },
    { label: `watch ${status.peers.watch}`, on: status.peers.watch > 0 },
    { label: 'keep-alive', on: !!status.keepAlive },
  ];
  const names = Object.keys(st.env).sort();
  const saveKey = async () => {
    if (!keyText.trim()) return;
    setNote((await setSetting('OPENAI_API_KEY', keyText)) ?? 'Stored the OpenAI API key.');
    setKeyText('');
  };
  const saveOther = async () => {
    if (!name.trim()) return;
    const err = await setSetting(name, value);
    setNote(err ?? `${value.trim() ? 'Stored' : 'Removed'} ${name.trim().toUpperCase()}.`);
    if (err) return;
    setName('');
    setValue('');
  };
  const unlock = hands.unlockStatus();
  const unlockLine = !unlock.secureLockSet
    ? 'The phone has no PIN lock, so there is nothing to unlock.'
    : !unlock.setUp
      ? 'Off. Set it up to let Tibby type your PIN when he hears your phrase.'
      : unlock.armed
        ? `On, with ${unlock.earbuds} (${unlock.earbudsConnected ? 'connected' : 'not connected'}).`
        : `Off after a failed try: ${unlock.disarmedReason}. Set it up again to turn it back on.`;

  return (
    <View style={styles.screen}>
      <StatusBar style="dark" />
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={styles.title}>Tibby</Text>
        <Text style={miss.length ? styles.warn : styles.good}>
          {!st.ready ? 'Starting…' : miss.length ? `Not ready: ${miss.join(', ')}` : 'Ready. Open the app to wake Tibby.'}
        </Text>
        {handsErr ? <Text style={styles.warn}>Hands native module missing: {handsErr}</Text> : null}

        <Text style={styles.h}>Permissions</Text>
        {checklist.map((c) => (
          <View key={c.label} style={styles.row}>
            <View style={[styles.dot, c.ok ? styles.on : styles.bad]} />
            <Text style={styles.label}>{c.label}</Text>
            {!c.ok && (
              <Pressable style={styles.btn} onPress={c.fix}>
                <Text style={styles.btnText}>Grant</Text>
              </Pressable>
            )}
          </View>
        ))}

        <Text style={styles.h}>Parts</Text>
        {(['mind', 'mouth', 'caller'] as Part[]).map((p) => (
          <View key={p} style={styles.row}>
            <Text style={styles.label}>
              {p[0].toUpperCase() + p.slice(1)} {st.running[p] ? '(running)' : ''}
            </Text>
            <Switch value={st.switches[p]} onValueChange={(v) => void setSwitch(p, v)} />
          </View>
        ))}

        <View style={styles.row}>
          <Text style={styles.label}>
            Voice: {st.env.MOUTH_ENGINE?.trim().toLowerCase() === 'realtime' ? 'OpenAI Realtime (fallback)' : 'GPT Live'}
          </Text>
          <Switch
            value={st.env.MOUTH_ENGINE?.trim().toLowerCase() !== 'realtime'}
            onValueChange={async (v) => setNote((await setSetting('MOUTH_ENGINE', v ? '' : 'realtime')) ?? `Voice: ${v ? 'GPT Live' : 'OpenAI Realtime'}.`)}
          />
        </View>

        <Text style={styles.h}>Status</Text>
        <View style={styles.lights}>
          {lights.map((l) => (
            <View key={l.label} style={styles.light}>
              <View style={[styles.dot, l.on ? styles.on : styles.off]} />
              <Text style={styles.small}>{l.label}</Text>
            </View>
          ))}
        </View>
        <View style={styles.row}>
          <Pressable style={styles.btn} onPress={() => wake('button')}>
            <Text style={styles.btnText}>Wake now</Text>
          </Pressable>
          <Pressable style={styles.btn} onPress={stopTibby}>
            <Text style={styles.btnText}>Stop keep-alive</Text>
          </Pressable>
        </View>

        <Text style={styles.h}>Unlock when locked</Text>
        <View style={styles.row}>
          <View style={[styles.dot, unlock.armed ? styles.on : unlock.setUp ? styles.bad : styles.off]} />
          <Text style={styles.label}>{unlockLine}</Text>
        </View>
        {unlock.lastResult ? (
          <Text style={styles.small}>
            Last: {unlock.lastResult}
            {unlock.lastAt ? ` (${new Date(unlock.lastAt).toLocaleString()})` : ''}
          </Text>
        ) : null}
        <View style={styles.row}>
          <Pressable
            style={styles.btn}
            onPress={() => {
              quietFor(120000);
              hands.openUnlockSetup();
            }}
          >
            <Text style={styles.btnText}>{unlock.setUp ? 'Change' : 'Set up'}</Text>
          </Pressable>
          {unlock.setUp ? (
            <Pressable style={styles.btn} onPress={() => hands.turnOffUnlock()}>
              <Text style={styles.btnText}>Turn off</Text>
            </Pressable>
          ) : null}
        </View>

        <Text style={styles.h}>Hub</Text>
        <Text style={styles.small}>{HUB_URL}</Text>
        <Text style={styles.mono} selectable>
          HUB_TOKEN {st.env.HUB_TOKEN || '…'}
        </Text>

        <Text style={styles.h}>Settings</Text>
        <Text style={styles.small}>
          OpenAI API key ({st.env.OPENAI_API_KEY ? 'stored' : 'not stored'}). Tibby thinks and talks with it. It
          stays on this phone and is never shown again.
        </Text>
        <View style={styles.row}>
          <TextInput
            style={styles.input}
            value={keyText}
            onChangeText={setKeyText}
            placeholder="sk-..."
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
          />
          <Pressable style={styles.btn} onPress={() => void saveKey()}>
            <Text style={styles.btnText}>Save</Text>
          </Pressable>
        </View>
        <Text style={styles.small}>Any other setting, by name. An empty value removes it.</Text>
        <View style={styles.row}>
          <TextInput
            style={styles.input}
            value={name}
            onChangeText={setName}
            placeholder="NAME"
            autoCapitalize="characters"
            autoCorrect={false}
          />
          <TextInput
            style={styles.input}
            value={value}
            onChangeText={setValue}
            placeholder="value"
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
          />
          <Pressable style={styles.btn} onPress={() => void saveOther()}>
            <Text style={styles.btnText}>Save</Text>
          </Pressable>
        </View>
        {note ? <Text style={styles.small}>{note}</Text> : null}

        <Text style={styles.h}>Stored settings ({names.length})</Text>
        <Text style={styles.small}>
          {names.length ? names.join('\n') : 'None. Type your OpenAI API key above, or run app/tools/push-config.mjs from a laptop.'}
        </Text>
        {EXPECTED_ENV.some((n) => !st.env[n]) && st.ready ? (
          <Text style={styles.warn}>Not stored yet: {EXPECTED_ENV.filter((n) => !st.env[n]).join(', ')}</Text>
        ) : null}

        <Text style={styles.h}>Log</Text>
        <Text style={styles.mono} selectable>
          {getLines().join('\n') || '(empty)'}
        </Text>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#fff' },
  content: { padding: 20, paddingTop: 56, paddingBottom: 48 },
  title: { fontSize: 30, fontWeight: '700', color: '#1B1640' },
  h: { fontSize: 17, fontWeight: '600', marginTop: 22, marginBottom: 8, color: '#1B1640' },
  row: { flexDirection: 'row', alignItems: 'center', paddingVertical: 6, gap: 10 },
  label: { flex: 1, fontSize: 15 },
  dot: { width: 12, height: 12, borderRadius: 6 },
  on: { backgroundColor: '#22A559' },
  off: { backgroundColor: '#C9C9D1' },
  bad: { backgroundColor: '#E5484D' },
  good: { color: '#22A559', marginTop: 6 },
  warn: { color: '#C2410C', marginTop: 6 },
  btn: { backgroundColor: '#7C5CFF', paddingHorizontal: 14, paddingVertical: 8, borderRadius: 8 },
  btnText: { color: '#fff', fontWeight: '600' },
  input: { flex: 1, borderWidth: 1, borderColor: '#C9C9D1', borderRadius: 8, paddingHorizontal: 10, paddingVertical: 6, fontSize: 15, color: '#1B1640' },
  lights: { flexDirection: 'row', flexWrap: 'wrap', gap: 14 },
  light: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  small: { fontSize: 13, color: '#444' },
  mono: { fontFamily: Platform.OS === 'android' ? 'monospace' : 'Menlo', fontSize: 11, color: '#333' },
});
