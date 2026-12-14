/**
 * Where the app's tasks and projects live:
 *
 *   'local'  the device's KDB database, synced in the background with the server (when signed
 *            in to a server that runs the sync hub) and with paired devices over Bluetooth.
 *            Works with no network at all.
 *   'remote' the server's REST API directly (the app before offline mode, and the fallback when
 *            the native module is missing — Expo Go — or the server has no sync hub).
 *
 * Kept in SecureStore with the rest of the session state. `accountless` marks a device used
 * offline with no account at all.
 */

import * as SecureStore from 'expo-secure-store';
import { nativeAvailable } from '../../modules/qtask-native';

export type DataMode = 'local' | 'remote';

export interface ModeState {
  mode: DataMode;
  accountless: boolean;
}

const KEY = 'qtask.dataMode';
let current: ModeState = { mode: 'remote', accountless: false };

export const offlineCapable = nativeAvailable;

export function dataMode(): DataMode {
  return current.mode;
}

export function modeState(): ModeState {
  return current;
}

export async function loadMode(): Promise<ModeState> {
  try {
    const raw = await SecureStore.getItemAsync(KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as ModeState;
      if (parsed.mode === 'local' && !nativeAvailable) parsed.mode = 'remote';
      current = { mode: parsed.mode === 'local' ? 'local' : 'remote', accountless: Boolean(parsed.accountless) };
    }
  } catch {
    /* default */
  }
  return current;
}

export async function setMode(next: ModeState): Promise<void> {
  current = next.mode === 'local' && !nativeAvailable ? { mode: 'remote', accountless: false } : next;
  await SecureStore.setItemAsync(KEY, JSON.stringify(current));
}
