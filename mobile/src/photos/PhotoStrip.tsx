/**
 * A task's photos on its detail screen: uploaded ones (filterable by role, tap for full screen)
 * and the ones still waiting in the outbox for a signal, plus a capture button.
 */

import {
  addablePhotoRoles,
  canChangePhoto,
  PHOTO_READ_LABELS,
  PHOTO_ROLE_LABELS,
  PHOTO_ROLES,
  photoReadModesFor,
  photosOnNode,
  type Attachment,
  type PhotoReadMode,
  type PhotoRole,
} from '@qtask/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import React, { useEffect, useMemo, useState } from 'react';
import { Alert, Image, Modal, Pressable, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useAuth } from '../auth/AuthContext';
import { AuthedImage } from './AuthedImage';
import { PhotoCaptureButton } from './PhotoCaptureButton';
import { modeState } from '../local/mode';
import { deleteAttachment, listAttachments, photoVisionAvailable } from './photoApi';
import { PhotoReadSheet } from './PhotoReadSheet';
import { getPhotoOutbox, useOutboxEntries } from './photoOutbox';
import { usePhotoAccess } from './usePhotoAccess';

interface Props {
  task: { _id: string; projectId?: string | null; projectIds?: string[] };
  subtaskPath?: string[];
}

export function PhotoStrip({ task, subtaskPath = [] }: Props) {
  const taskId = task._id;
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const access = usePhotoAccess(task);
  const addable = addablePhotoRoles(access);
  const [filter, setFilter] = useState<PhotoRole | 'all'>('all');
  const [uploadRole, setUploadRole] = useState<PhotoRole | null>(null);
  const [viewer, setViewer] = useState<{ photos: Attachment[]; index: number } | null>(null);
  const pending = useOutboxEntries(taskId);
  const [reading, setReading] = useState<{ photo: Attachment; mode: PhotoReadMode } | null>(null);
  const { data: visionOn = false } = useQuery({ queryKey: ['photoVision', modeState().accountless], queryFn: photoVisionAvailable, staleTime: Infinity });

  const { data: photos = [] } = useQuery({
    queryKey: ['attachments', taskId],
    queryFn: () => listAttachments(taskId),
  });

  // An upload that lands (now or after a restart) refreshes the strip.
  useEffect(
    () =>
      getPhotoOutbox().onUploaded((entry) => {
        if (entry.taskId === taskId) void queryClient.invalidateQueries({ queryKey: ['attachments', taskId] });
      }),
    [queryClient, taskId]
  );

  const remove = useMutation({
    mutationFn: (photo: Attachment) => deleteAttachment(photo._id),
    onSuccess: (_, photo) => {
      queryClient.setQueryData<Attachment[]>(['attachments', taskId], (list) => list?.filter((p) => p._id !== photo._id));
      setViewer(null);
    },
    onError: (error) => Alert.alert('Could not delete the photo', error instanceof Error ? error.message : String(error)),
  });

  const nodePhotos = useMemo(() => photosOnNode(photos, subtaskPath), [photos, subtaskPath]);
  const shown = filter === 'all' ? nodePhotos : nodePhotos.filter((p) => p.role === filter);
  const roles = PHOTO_ROLES.filter((r) => nodePhotos.some((p) => p.role === r));
  const role: PhotoRole | null =
    uploadRole && addable.includes(uploadRole) ? uploadRole : addable.includes('general') ? 'general' : (addable[0] ?? null);

  if (nodePhotos.length === 0 && pending.length === 0 && !role) return null;

  const current = viewer ? viewer.photos[viewer.index] : undefined;
  const readModes = current && visionOn ? photoReadModesFor(current.role, access) : [];

  return (
    <View style={styles.container}>
      <Text style={styles.label}>Photos</Text>
      {nodePhotos.length > 0 && (
        <View style={styles.chipRow}>
          {(['all', ...roles] as const).map((r) => (
            <TouchableOpacity
              key={r}
              style={[styles.chip, filter === r && styles.chipActive]}
              onPress={() => setFilter(r)}
              accessibilityRole="radio"
              accessibilityState={{ selected: filter === r }}
            >
              <Text style={[styles.chipText, filter === r && styles.chipTextActive]}>
                {r === 'all' ? `All ${nodePhotos.length}` : PHOTO_ROLE_LABELS[r]}
              </Text>
            </TouchableOpacity>
          ))}
        </View>
      )}

      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.row}>
        {shown.map((photo, index) => (
          <TouchableOpacity
            key={photo._id}
            onPress={() => setViewer({ photos: shown, index })}
            accessibilityRole="imagebutton"
            accessibilityLabel={`${PHOTO_ROLE_LABELS[photo.role]} photo${photo.caption ? `: ${photo.caption}` : ''}`}
          >
            <AuthedImage url={photo.thumbUrl} style={styles.thumb} />
            <Text style={styles.thumbRole}>{PHOTO_ROLE_LABELS[photo.role]}</Text>
          </TouchableOpacity>
        ))}
        {pending
          .filter((entry) => entry.subtaskPath.join(',') === subtaskPath.join(','))
          .map((entry) => (
            <TouchableOpacity
              key={entry.id}
              onPress={() =>
                Alert.alert(
                  entry.failed ? 'Photo was not accepted' : 'Waiting to upload',
                  entry.lastError ?? 'It uploads as soon as there is a connection.',
                  [
                    { text: 'Discard', style: 'destructive', onPress: () => void getPhotoOutbox().discard(entry.id) },
                    {
                      text: 'Retry now',
                      onPress: () => void getPhotoOutbox().retry(entry.id).then(() => getPhotoOutbox().flush({ force: true })),
                    },
                    { text: 'OK', style: 'cancel' },
                  ]
                )
              }
              accessibilityLabel={entry.failed ? 'Photo upload failed' : 'Photo waiting to upload'}
            >
              <Image source={{ uri: entry.thumbUri }} style={[styles.thumb, styles.pendingThumb]} />
              <Text style={[styles.thumbRole, entry.failed && styles.failed]}>{entry.failed ? 'Failed' : 'Waiting…'}</Text>
            </TouchableOpacity>
          ))}
      </ScrollView>

      {role && (
        <View style={styles.addRow}>
          {addable.length > 1 && (
            <View style={styles.chipRow}>
              {addable.map((r) => (
                <TouchableOpacity
                  key={r}
                  style={[styles.smallChip, role === r && styles.chipActive]}
                  onPress={() => setUploadRole(r)}
                  accessibilityRole="radio"
                  accessibilityState={{ selected: role === r }}
                  accessibilityLabel={`Add as ${PHOTO_ROLE_LABELS[r]}`}
                >
                  <Text style={[styles.chipText, role === r && styles.chipTextActive]}>{PHOTO_ROLE_LABELS[r]}</Text>
                </TouchableOpacity>
              ))}
            </View>
          )}
          <PhotoCaptureButton taskId={taskId} role={role} subtaskPath={subtaskPath} style={styles.capture} />
        </View>
      )}

      <Modal visible={Boolean(current)} transparent={false} animationType="fade" onRequestClose={() => setViewer(null)}>
        {current && viewer && (
          <View style={styles.viewer}>
            <Pressable style={styles.viewerStage} onPress={() => setViewer(null)} accessibilityLabel="Close photo">
              <AuthedImage url={current.url} style={styles.viewerImage} resizeMode="contain" />
            </Pressable>
            <View style={styles.viewerBar}>
              <TouchableOpacity
                disabled={viewer.index === 0}
                onPress={() => setViewer({ ...viewer, index: viewer.index - 1 })}
                accessibilityLabel="Previous photo"
              >
                <Text style={[styles.viewerButton, viewer.index === 0 && styles.dim]}>‹</Text>
              </TouchableOpacity>
              <Text style={styles.viewerText} numberOfLines={2}>
                {PHOTO_ROLE_LABELS[current.role]}
                {current.caption ? ` — ${current.caption}` : ''}
              </Text>
              {user && canChangePhoto(access, current, user.id) && (
                <TouchableOpacity
                  onPress={() =>
                    Alert.alert('Delete photo', 'This cannot be undone.', [
                      { text: 'Cancel', style: 'cancel' },
                      { text: 'Delete', style: 'destructive', onPress: () => remove.mutate(current) },
                    ])
                  }
                  accessibilityLabel="Delete photo"
                >
                  <Text style={styles.viewerDelete}>Delete</Text>
                </TouchableOpacity>
              )}
              {readModes.map((mode) => (
                <TouchableOpacity
                  key={mode}
                  onPress={() => setReading({ photo: current, mode })}
                  accessibilityRole="button"
                  accessibilityHint="Suggests changes from this photo; you review them before anything is saved"
                >
                  <Text style={styles.viewerRead}>{PHOTO_READ_LABELS[mode]}</Text>
                </TouchableOpacity>
              ))}
              <TouchableOpacity
                disabled={viewer.index >= viewer.photos.length - 1}
                onPress={() => setViewer({ ...viewer, index: viewer.index + 1 })}
                accessibilityLabel="Next photo"
              >
                <Text style={[styles.viewerButton, viewer.index >= viewer.photos.length - 1 && styles.dim]}>›</Text>
              </TouchableOpacity>
            </View>
            {reading && (
              <PhotoReadSheet
                photo={reading.photo}
                mode={reading.mode}
                subtaskPath={subtaskPath}
                onApplied={() => void queryClient.invalidateQueries({ queryKey: ['task', taskId] })}
                onClose={() => setReading(null)}
              />
            )}
          </View>
        )}
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { marginTop: 8 },
  label: { fontSize: 12, color: '#888', marginTop: 16, marginBottom: 6, textTransform: 'uppercase' },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginBottom: 8 },
  chip: { paddingVertical: 6, paddingHorizontal: 12, borderRadius: 14, backgroundColor: '#f5f5f7' },
  smallChip: { paddingVertical: 4, paddingHorizontal: 10, borderRadius: 12, backgroundColor: '#f5f5f7' },
  chipActive: { backgroundColor: '#2563eb' },
  chipText: { color: '#333', fontSize: 12 },
  chipTextActive: { color: '#fff' },
  row: { gap: 8, paddingVertical: 4 },
  thumb: { width: 88, height: 88, borderRadius: 8, backgroundColor: '#eee' },
  pendingThumb: { opacity: 0.55 },
  thumbRole: { fontSize: 11, color: '#666', marginTop: 2 },
  failed: { color: '#c0392b' },
  addRow: { marginTop: 8 },
  capture: { alignSelf: 'flex-start' },
  viewer: { flex: 1, backgroundColor: '#000' },
  viewerStage: { flex: 1 },
  viewerImage: { flex: 1, width: '100%' },
  viewerBar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 36,
    backgroundColor: '#111',
  },
  viewerButton: { color: '#fff', fontSize: 34, paddingHorizontal: 8 },
  viewerText: { color: '#fff', flex: 1, fontSize: 14 },
  viewerDelete: { color: '#ff8a80', fontWeight: '600' },
  viewerRead: { color: '#93c5fd', fontWeight: '600', fontSize: 13 },
  dim: { opacity: 0.25 },
});
