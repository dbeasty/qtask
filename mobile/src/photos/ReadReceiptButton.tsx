/**
 * "Read prices from receipt" in shopping mode (docs/Shopping_Plan.md §5.7): reads the task's
 * newest uploaded receipt photo before Finish trip moves the bought lines into the trip history.
 * Hidden until a receipt has uploaded, and when the server's vision model is off.
 */

import { photoReadModesFor } from '@qtask/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, type StyleProp, type ViewStyle } from 'react-native';
import { getPhotoOutbox } from './photoOutbox';
import { modeState } from '../local/mode';
import { listAttachments, photoVisionAvailable } from './photoApi';
import { PhotoReadSheet } from './PhotoReadSheet';

interface Props {
  taskId: string;
  access: { canEdit: boolean; canUpdateStatus: boolean };
  style?: StyleProp<ViewStyle>;
}

export function ReadReceiptButton({ taskId, access, style }: Props) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const { data: visionOn = false } = useQuery({ queryKey: ['photoVision', modeState().accountless], queryFn: photoVisionAvailable, staleTime: Infinity });
  const { data: photos = [] } = useQuery({
    queryKey: ['attachments', taskId],
    queryFn: () => listAttachments(taskId),
    enabled: visionOn,
  });

  // A receipt that uploads from the outbox while the screen is open shows the button.
  useEffect(
    () =>
      getPhotoOutbox().onUploaded((entry) => {
        if (entry.taskId === taskId) void queryClient.invalidateQueries({ queryKey: ['attachments', taskId] });
      }),
    [queryClient, taskId]
  );

  const receipt = [...photos].reverse().find((photo) => photo.role === 'receipt');
  if (!visionOn || !receipt || !photoReadModesFor('receipt', access).includes('receipt')) return null;

  return (
    <>
      <TouchableOpacity style={[styles.button, style]} onPress={() => setOpen(true)} accessibilityRole="button">
        <Text style={styles.text}>Read prices from receipt</Text>
      </TouchableOpacity>
      {open && (
        <PhotoReadSheet
          photo={receipt}
          mode="receipt"
          subtaskPath={[]}
          onApplied={() => void queryClient.invalidateQueries({ queryKey: ['task', taskId] })}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

const styles = StyleSheet.create({
  button: { alignSelf: 'center', paddingVertical: 8, paddingHorizontal: 14, borderRadius: 8, backgroundColor: '#eef2ff', marginTop: 12 },
  text: { color: '#2563eb', fontWeight: '600' },
});
