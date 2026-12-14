import NetInfo from '@react-native-community/netinfo';
import { NavigationContainer } from '@react-navigation/native';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import * as WebBrowser from 'expo-web-browser';
import React, { useEffect } from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { AuthProvider, useAuth } from './src/auth/AuthContext';
import { OfflineBanner } from './src/components/OfflineBanner';
import { linking } from './src/navigation/linking';
import { RootNavigator } from './src/navigation/RootNavigator';
import { getPhotoOutbox } from './src/photos';
import { startShoppingOutbox } from './src/shopping/shoppingSync';

WebBrowser.maybeCompleteAuthSession();

// Ties React Query's online/offline state to the device's actual network
// status, so queries automatically refetch on reconnect instead of only on
// their next interval/focus.
onlineManager.setEventListener((setOnline) => {
  return NetInfo.addEventListener((state) => {
    setOnline(state.isInternetReachable !== false);
  });
});

// 'offlineFirst': in offline mode every query and mutation is answered by the device's own
// database, so it must run with no network rather than pause until one appears.
const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: 1, staleTime: 30_000, networkMode: 'offlineFirst' },
    mutations: { networkMode: 'offlineFirst' },
  },
});

/**
 * Sends what a previous run left waiting: shopping check-offs and photos. Only once the session
 * is known, because until then the app cannot tell whether they belong in the device's own
 * database or on the server.
 */
function StartOutboxes() {
  const { status } = useAuth();
  useEffect(() => {
    if (status !== 'authenticated') return;
    startShoppingOutbox(queryClient);
    getPhotoOutbox();
  }, [status]);
  return null;
}

/** When a sync brings in changes from the server or a nearby device, the screens reload. */
function RefreshOnSync() {
  const { offlineMode } = useAuth();
  useEffect(() => {
    if (!offlineMode) return;
    const { offline } = require('./src/local/runtime') as typeof import('./src/local/runtime');
    let seen = offline.revision;
    return offline.subscribe(() => {
      if (offline.revision === seen) return;
      seen = offline.revision;
      void queryClient.invalidateQueries();
    });
  }, [offlineMode]);
  return null;
}

export default function App() {
  return (
    <SafeAreaProvider>
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <RefreshOnSync />
          <StartOutboxes />
          <OfflineBanner />
          <NavigationContainer linking={linking}>
            <RootNavigator />
          </NavigationContainer>
        </AuthProvider>
      </QueryClientProvider>
    </SafeAreaProvider>
  );
}
