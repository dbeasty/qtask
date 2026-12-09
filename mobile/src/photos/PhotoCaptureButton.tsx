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

export interface CaptureTarget {
  taskId: string;
  role: PhotoRole;
  subtaskPath?: string[];
  materialLineId?: string;
  caption?: string;
}

/**
 * Takes or picks one photo and queues it. Resolves true when a photo was queued, false when the
 * user cancelled or said no to access; failures are shown in an alert.
 */
export async function captureAndQueue(target: CaptureTarget, from: 'camera' | 'library'): Promise<boolean> {
  try {
    const asset = await pick(from);
    if (!asset) return false;
    const prepared = await preparePhoto(asset);
    await queuePhoto(prepared, {
      taskId: target.taskId,
      role: target.role,
      subtaskPath: target.subtaskPath ?? [],
      materialLineId: target.materialLineId,
      ...(target.caption ? { caption: target.caption } : {}),
      takenAt: new Date().toISOString(),
    });
    return true;
  } catch (error) {
    Alert.alert('Could not add the photo', error instanceof Error ? error.message : String(error));
    return false;
  }
}

/** Asks camera or library, then captureAndQueue. For callers that are not a button (an action sheet). */
export function askAndCapture(target: CaptureTarget, title = 'Add photo', onQueued?: () => void) {
  const run = (from: 'camera' | 'library') =>
    void captureAndQueue(target, from).then((queued) => {
      if (queued) onQueued?.();
    });
  Alert.alert(title, undefined, [
    { text: 'Take photo', onPress: () => run('camera') },
    { text: 'Choose from library', onPress: () => run('library') },
    { text: 'Cancel', style: 'cancel' },
  ]);
}

export function PhotoCaptureButton({ taskId, role, subtaskPath, materialLineId, label = 'Add photo', source, style, onQueued }: Props) {
  const [busy, setBusy] = useState(false);
  const target: CaptureTarget = { taskId, role, subtaskPath, materialLineId };

  const capture = async (from: 'camera' | 'library') => {
    setBusy(true);
    try {
      if (await captureAndQueue(target, from)) onQueued?.();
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
