/**
 * A camera button that takes (or picks) a photo, resizes it on the device and queues it in the
 * upload outbox, so it works with no signal. Reusable: the shopping mode screen can drop one next
 * to a checked-off item (`role="purchased"`, `materialLineId`).
 */

import type { PhotoRole } from '@qtask/shared';
import * as ImagePicker from 'expo-image-picker';
import React, { useState } from 'react';
import { ActivityIndicator, Alert, StyleSheet, Text, TouchableOpacity, type StyleProp, type ViewStyle } from 'react-native';
import { queuePhoto } from './photoOutbox';
import { preparePhoto } from './preparePhoto';

interface Props {
  taskId: string;
  role: PhotoRole;
  subtaskPath?: string[];
  materialLineId?: string;
  label?: string;
  /** Skip the camera/library choice. */
  source?: 'camera' | 'library';
  style?: StyleProp<ViewStyle>;
  onQueued?: () => void;
}

async function pick(source: 'camera' | 'library'): Promise<ImagePicker.ImagePickerAsset | null> {
  const permission =
    source === 'camera'
      ? await ImagePicker.requestCameraPermissionsAsync()
      : await ImagePicker.requestMediaLibraryPermissionsAsync();
  if (!permission.granted) {
    Alert.alert(
      source === 'camera' ? 'Camera access is off' : 'Photo access is off',
      'You can turn it on for QTask in Settings.'
    );
    return null;
  }
  const options: ImagePicker.ImagePickerOptions = { mediaTypes: ['images'], quality: 1, exif: false };
  const result =
    source === 'camera' ? await ImagePicker.launchCameraAsync(options) : await ImagePicker.launchImageLibraryAsync(options);
  if (result.canceled || !result.assets?.[0]) return null;
  return result.assets[0];
}

export function PhotoCaptureButton({ taskId, role, subtaskPath, materialLineId, label = 'Add photo', source, style, onQueued }: Props) {
  const [busy, setBusy] = useState(false);

  const capture = async (from: 'camera' | 'library') => {
    setBusy(true);
    try {
      const asset = await pick(from);
      if (!asset) return;
      const prepared = await preparePhoto(asset);
      await queuePhoto(prepared, {
        taskId,
        role,
        subtaskPath: subtaskPath ?? [],
        materialLineId,
        takenAt: new Date().toISOString(),
      });
      onQueued?.();
    } catch (error) {
      Alert.alert('Could not add the photo', error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const onPress = () => {
    if (source) {
      void capture(source);
      return;
    }
    Alert.alert(label, undefined, [
      { text: 'Take photo', onPress: () => void capture('camera') },
      { text: 'Choose from library', onPress: () => void capture('library') },
      { text: 'Cancel', style: 'cancel' },
    ]);
  };

  return (
    <TouchableOpacity
      style={[styles.button, style]}
      onPress={onPress}
      disabled={busy}
      accessibilityRole="button"
      accessibilityLabel={`${label} (${role})`}
    >
      {busy ? <ActivityIndicator /> : <Text style={styles.text}>📷 {label}</Text>}
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  button: {
    paddingVertical: 8,
    paddingHorizontal: 14,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#2563eb',
    alignItems: 'center',
    justifyContent: 'center',
  },
  text: { color: '#2563eb', fontSize: 13, fontWeight: '600' },
});
