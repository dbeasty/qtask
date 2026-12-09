import React, { useEffect, useState } from 'react';
import { Image, View, type ImageStyle, type StyleProp } from 'react-native';
import { authedImageSource } from './photoApi';

/** An <Image> for an authenticated photo URL (the token goes in the request headers). */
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
  const [source, setSource] = useState<{ uri: string; headers: Record<string, string> } | null>(null);
  useEffect(() => {
    let cancelled = false;
    void authedImageSource(url).then((s) => {
      if (!cancelled) setSource(s);
    });
    return () => {
      cancelled = true;
    };
  }, [url]);
  if (!source) return <View style={[style, { backgroundColor: '#eee' }]} />;
  return <Image source={source} style={style} resizeMode={resizeMode} accessibilityLabel={accessibilityLabel} />;
}
