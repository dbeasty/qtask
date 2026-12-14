import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useIsOnline } from '../hooks/useIsOnline';
import { useAuth } from '../auth/AuthContext';

export function OfflineBanner() {
  const isOnline = useIsOnline();
  const insets = useSafeAreaInsets();
  const { offlineMode, accountless } = useAuth();

  if (isOnline || accountless) return null;
  const message = offlineMode
    ? "You're offline — changes are saved on this device and sync when you're back"
    : "You're offline — showing the last data loaded";

  return (
    <View
      style={[styles.banner, { paddingTop: insets.top + 8 }]}
      accessibilityRole="alert"
      accessibilityLabel={message}
    >
      <Text style={styles.text}>{message}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    backgroundColor: '#b45309',
    paddingBottom: 8,
    paddingHorizontal: 16,
  },
  text: { color: '#fff', fontSize: 13, textAlign: 'center', fontWeight: '600' },
});
