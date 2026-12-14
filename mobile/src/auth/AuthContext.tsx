import type { AuthUser } from '@qtask/shared';
import { isTokenExpired } from '@qtask/shared';
import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import * as api from '../api/client';
import { signInWithOAuthProvider } from './oauth';
import {
  clearServerUrl,
  clearStoredToken,
  getStoredToken,
  setServerUrl as persistServerUrl,
} from '../config/storage';
import { loadMode, modeState, offlineCapable } from '../local/mode';
import {
  LOCAL_USER,
  activateAccountless,
  activateForAccount,
  cacheUser,
  cachedUser,
  deactivate,
  startIfLocal,
} from '../local/session';

interface AuthContextValue {
  status: 'loading' | 'needs-server' | 'needs-login' | 'authenticated';
  user: AuthUser | null;
  serverUrl: string | null;
  setServerUrl: (url: string) => Promise<void>;
  login: (email: string, password: string) => Promise<void>;
  loginWithOAuthProvider: (providerId: string) => Promise<void>;
  logout: () => Promise<void>;
  refreshUser: () => Promise<void>;
  /** Uses the app on this device only, with no account (needs the offline-capable build). */
  useWithoutAccount: () => Promise<void>;
  /** From an accountless device: shows the sign-in screen; signing in adopts the device's tasks. */
  startSignIn: () => void;
  /** Whether this build can keep data on the device (false in Expo Go). */
  offlineCapable: boolean;
  /** True when tasks live on the device and sync in the background. */
  offlineMode: boolean;
  accountless: boolean;
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

// QTask's official hosted instance — used to skip the server-setup screen on
// first launch. Self-hosters can still point elsewhere via "Change server".
const DEFAULT_SERVER_URL = 'https://qtask.dev';

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [status, setStatus] = useState<AuthContextValue['status']>('loading');
  const [user, setUser] = useState<AuthUser | null>(null);
  const [serverUrl, setServerUrlState] = useState<string | null>(null);
  const [offlineMode, setOfflineMode] = useState(false);
  const [accountless, setAccountless] = useState(false);

  const bootstrap = useCallback(async () => {
    // Hardcoded for now rather than trusting whatever's left over in
    // SecureStore from earlier testing/dev sessions -- every launch starts
    // pointed at the real server, deterministically. "Change server" below
    // can still override it for the current session.
    const url = DEFAULT_SERVER_URL;
    await persistServerUrl(url);
    api.setCachedBaseUrl(url);
    setServerUrlState(url);

    const mode = await loadMode();
    await startIfLocal().catch(() => undefined);
    setOfflineMode(mode.mode === 'local');
    setAccountless(mode.accountless);
    if (mode.mode === 'local' && mode.accountless) {
      setUser(LOCAL_USER);
      setStatus('authenticated');
      return;
    }

    const token = await getStoredToken();
    if (!token || isTokenExpired(token)) {
      setStatus('needs-login');
      return;
    }
    try {
      const me = await api.fetchMe();
      setUser(me);
      await cacheUser(me);
      setStatus('authenticated');
      // Sync with the server in the background; the screens read the device meanwhile.
      void activateForAccount(url, me)
        .then((m) => setOfflineMode(m === 'local'))
        .catch(() => undefined);
    } catch (error) {
      // An expired or revoked session needs a new sign-in. No network does not: a device
      // in offline mode keeps working with what it holds.
      const cached = await cachedUser();
      if (modeState().mode === 'local' && cached && !(error instanceof api.ApiError && error.status === 401)) {
        setUser(cached);
        setStatus('authenticated');
        return;
      }
      await clearStoredToken();
      setStatus('needs-login');
    }
  }, []);

  useEffect(() => {
    bootstrap();
  }, [bootstrap]);

  const handleSetServerUrl = useCallback(async (url: string) => {
    const normalized = url.trim().replace(/\/+$/, '');
    if (!normalized) {
      await clearServerUrl();
      await clearStoredToken();
      api.setCachedBaseUrl(null);
      setServerUrlState(null);
      setUser(null);
      setStatus('needs-server');
      return;
    }
    await persistServerUrl(normalized);
    api.setCachedBaseUrl(normalized);
    setServerUrlState(normalized);
    setStatus('needs-login');
  }, []);

  const afterSignIn = useCallback(async (signedIn: AuthUser) => {
    await cacheUser(signedIn);
    setUser(signedIn);
    setAccountless(false);
    // An accountless device signing in adopts the account: its tasks move into it.
    try {
      const m = await activateForAccount(await api.resolveBaseUrl(), signedIn);
      setOfflineMode(m === 'local');
    } catch (e) {
      setOfflineMode(modeState().mode === 'local');
      console.warn('offline sync not started', e);
    }
    setStatus('authenticated');
  }, []);

  const useWithoutAccount = useCallback(async () => {
    await activateAccountless();
    setOfflineMode(true);
    setAccountless(true);
    setUser(LOCAL_USER);
    setStatus('authenticated');
  }, []);

  const login = useCallback(async (email: string, password: string) => {
    const result = await api.login(email, password);
    await afterSignIn(result.user);
  }, [afterSignIn]);

  const loginWithOAuthProvider = useCallback(async (providerId: string) => {
    const result = await signInWithOAuthProvider(providerId);
    await afterSignIn(result.user);
  }, [afterSignIn]);

  const logout = useCallback(async () => {
    await api.logout();
    await deactivate();
    await cacheUser(null);
    setOfflineMode(false);
    setAccountless(false);
    setUser(null);
    setStatus('needs-login');
  }, []);

  const refreshUser = useCallback(async () => {
    const me = await api.fetchMe();
    setUser(me);
  }, []);

  const value = useMemo(
    () => ({
      status,
      user,
      serverUrl,
      setServerUrl: handleSetServerUrl,
      login,
      loginWithOAuthProvider,
      logout,
      refreshUser,
      useWithoutAccount,
      startSignIn: () => setStatus('needs-login'),
      offlineCapable,
      offlineMode,
      accountless,
    }),
    [status, user, serverUrl, handleSetServerUrl, login, loginWithOAuthProvider, logout, refreshUser, useWithoutAccount, offlineMode, accountless]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
