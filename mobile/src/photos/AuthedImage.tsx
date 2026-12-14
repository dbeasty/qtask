import React, { useEffect, useState } from 'react';
import { Image, StyleSheet, Text, View, type ImageStyle, type StyleProp } from 'react-native';
import { dataMode } from '../local/mode';
import { authedImageSource, type PhotoSource } from './photoApi';

/**
 * A task photo: from this device when its file is here, else from the server (the token goes in
 * the request headers). In offline mode a photo whose bytes have not arrived says so, and shows
 * itself when they do.
 */
export function AuthedImage({
  url,
  style,
  resizeMode = 'cover',
  accessibilityLabel,
}: {
  url: string;
  style?: StyleProp<ImageStyle>;
  resizeMode?: 'cover' | 'contain';
  accessibilityLabel?: string;
}) {
  const [source, setSource] = useState<PhotoSource | null | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    let current: PhotoSource | null | undefined;
    const load = () =>
      authedImageSource(url)
        .catch(() => null)
        .then((next) => {
          if (cancelled || (current && next && next.uri === current.uri)) return;
          current = next;
          setFailed(false);
          setSource(next);
        });
    void load();
    if (dataMode() !== 'local') {
      return () => {
        cancelled = true;
      };
    }
    const { offline } = require('../local/runtime') as typeof import('../local/runtime');
    let seen = offline.revision;
    const unsubscribe = offline.subscribe(() => {
      if (offline.revision === seen || current?.onDevice) return;
      seen = offline.revision;
      void load();
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [url]);
  if (source && !failed) {
    return (
      <Image
        source={source.headers ? { uri: source.uri, headers: source.headers } : { uri: source.uri }}
        style={style}
        resizeMode={resizeMode}
        accessibilityLabel={accessibilityLabel}
        onError={() => setFailed(true)}
      />
    );
  }
  return (
    <View style={[style, styles.placeholder]}>
      {source !== undefined && <Text style={styles.text}>Photo not synced yet</Text>}
    </View>
  );
}

const styles = StyleSheet.create({
  placeholder: { backgroundColor: '#eee', alignItems: 'center', justifyContent: 'center', padding: 4 },
  text: { fontSize: 11, color: '#777', textAlign: 'center' },
});
