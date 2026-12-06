import { NativeModule, requireNativeModule } from 'expo';

import { TibbyHandsEvents, HandsStatus, SettingsPage, UnlockStatus } from './TibbyHands.types';

declare class TibbyHandsNative extends NativeModule<TibbyHandsEvents> {
  configure(options: { token: string }): void;
  status(): HandsStatus;
  openSettings(which: SettingsPage): void;
  moveToBack(): boolean;
  startKeepAlive(text?: string): void;
  stopKeepAlive(): void;
  openedFromNotification(): boolean;
  clearOpenedFromNotification(): void;
  unlockStatus(): UnlockStatus;
  openUnlockSetup(): void;
  turnOffUnlock(): void;
}

export default requireNativeModule<TibbyHandsNative>('TibbyHands');
