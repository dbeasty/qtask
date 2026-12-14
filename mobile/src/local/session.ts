/**
 * Ties the app's session to offline mode.
 *
 * After a sign-in the app asks the server whether it runs the sync hub (/api/sync). If it
 * does, and this build has the native database, the app switches to offline-first: tasks
 * live on the device and sync in the background; the account's existing data arrives with
 * the first sync. If not, the app stays a plain online client, as before.
 */

import type { AuthUser } from '@qtask/shared';
import * as SecureStore from 'expo-secure-store';
import { getStoredToken } from '../config/storage';
import { dataMode, modeState, offlineCapable, setMode } from './mode';

const USER_KEY = 'qtask.cachedUser';
const runtime = () => (require('./runtime') as typeof import('./runtime')).offline;
const localApi = () => require('./localApi') as typeof import('./localApi');

/** The user shown when the device is used with no account. */
export const LOCAL_USER: AuthUser = {
  id: '717461736b6c6f63616c3031',
  email: 'This device',
  displayName: 'Me (offline)',
};

export async function cacheUser(user: AuthUser | null): Promise<void> {
  if (user) await SecureStore.setItemAsync(USER_KEY, JSON.stringify(user));
  else await SecureStore.deleteItemAsync(USER_KEY);
}

export async function cachedUser(): Promise<AuthUser | null> {
  try {
    const raw = await SecureStore.getItemAsync(USER_KEY);
    return raw ? (JSON.parse(raw) as AuthUser) : null;
  } catch {
    return null;
  }
}

async function hubAvailable(baseUrl: string, token: string): Promise<boolean> {
  try {
    const r = await fetch(`${baseUrl.replace(/\/+$/, '')}/api/sync/status`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    return r.ok;
  } catch {
    return false;
  }
}

/**
 * Called after a sign-in, and at start-up when a session exists. Returns the mode now in
 * force. Network failures leave a device that is already in offline mode in it.
 */
export async function activateForAccount(baseUrl: string, user: AuthUser): Promise<'local' | 'remote'> {
  if (!offlineCapable) return 'remote';
  const token = await getStoredToken();
  if (!token) return dataMode();
  const wasLocal = dataMode() === 'local';
  const hub = await hubAvailable(baseUrl, token);
  if (!hub) {
    if (!wasLocal) await setMode({ mode: 'remote', accountless: false });
    return dataMode();
  }
  await setMode({ mode: 'local', accountless: false });
  await runtime().connectCloud(baseUrl, () => getStoredToken().then((t) => t ?? undefined), user.email);
  // Names of the people on shared projects, for offline display. Best effort.
  try {
    const { listRemoteProjects } = require('../api/client') as typeof import('../api/client');
    await localApi().rememberPeople(await listRemoteProjects());
  } catch {
    /* offline or old server */
  }
  return 'local';
}

/** Starts the device database for a device used without an account. */
export async function activateAccountless(): Promise<void> {
  await setMode({ mode: 'local', accountless: true });
  await runtime().start();
}

/** At start-up: bring the database up if this device is in offline mode. */
export async function startIfLocal(): Promise<void> {
  if (dataMode() === 'local') await runtime().start();
}

/** Signing out stops server sync. The data stays on the device, owned by the account. */
export async function deactivate(): Promise<void> {
  if (modeState().mode === 'local') runtime().disconnectCloud();
  await setMode({ mode: 'remote', accountless: false });
}
