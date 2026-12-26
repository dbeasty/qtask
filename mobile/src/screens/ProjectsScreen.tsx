import type { Project, ShareMode } from '@qtask/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import React, { useLayoutEffect, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { createProject, listHousehold, listProjects } from '../api/client';
import { useAuth } from '../auth/AuthContext';

type PhoneShareMode = Exclude<ShareMode, 'custom'>;

const SHARE_OPTIONS: Array<{ mode: PhoneShareMode; label: string }> = [
  { mode: 'household', label: 'Household' },
  { mode: 'private', label: 'Just me' },
];

function shareLabel(project: Project): string | null {
  if (project.role !== 'owner') return `Shared by ${project.ownerDisplayName || project.ownerEmail}`;
  if (project.collaborators.length === 0) return null;
  const count = project.collaborators.length;
  return `Shared with ${count} ${count === 1 ? 'person' : 'people'}`;
}

export function ProjectsScreen({ navigation }: any) {
  const queryClient = useQueryClient();
  // A household belongs to an account; a phone used without one has nobody to share with.
  const { accountless } = useAuth();
  const [newName, setNewName] = useState('');
  // "Choose people" lives on the web, where the member picker is; a phone offers the
  // two choices that need no picking.
  const [shareMode, setShareMode] = useState<PhoneShareMode>('household');

  useLayoutEffect(() => {
    navigation.setOptions({
      headerRight: () => accountless ? null : (
        <TouchableOpacity onPress={() => navigation.navigate('Household')} accessibilityRole="button">
          <Text style={styles.headerButton}>Household</Text>
        </TouchableOpacity>
      ),
    });
  }, [navigation, accountless]);

  const { data, isLoading, error, refetch, isRefetching } = useQuery({
    queryKey: ['projects'],
    queryFn: listProjects,
  });

  const { data: household } = useQuery({
    queryKey: ['household'],
    queryFn: listHousehold,
    enabled: !accountless,
  });

  const createNew = useMutation({
    mutationFn: () => createProject({ name: newName.trim(), shareMode }),
    onSuccess: () => {
      setNewName('');
      setShareMode('household');
      queryClient.invalidateQueries({ queryKey: ['projects'] });
    },
  });

  // Undefined while offline: the household is only on the server.
  const householdSize = household?.length;

  if (isLoading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator />
      </View>
    );
  }

  if (error) {
    return (
      <View style={styles.center}>
        <Text style={styles.error}>{(error as Error).message}</Text>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <FlatList
        data={data ?? []}
        keyExtractor={(item: Project) => item._id}
        onRefresh={refetch}
        refreshing={isRefetching}
        contentContainerStyle={styles.list}
        ListEmptyComponent={
          <View style={styles.center}>
            <Text style={styles.empty}>No projects yet.</Text>
          </View>
        }
        renderItem={({ item }: { item: Project }) => (
          <View style={styles.row}>
            <TouchableOpacity
              style={styles.rowMain}
              onPress={() => navigation.navigate('TaskList', { projectId: item._id, projectName: item.name })}
            >
              <Text style={styles.rowTitle}>{item.name}</Text>
              <Text style={styles.rowMeta}>
                {Math.round(item.percentComplete)}% complete
                {shareLabel(item) ? ` · ${shareLabel(item)}` : ''}
              </Text>
            </TouchableOpacity>
            {item.canEdit ? (
              <TouchableOpacity
                style={styles.editButton}
                onPress={() => navigation.navigate('ProjectDetail', { projectId: item._id })}
              >
                <Text style={styles.editButtonText}>Edit</Text>
              </TouchableOpacity>
            ) : null}
          </View>
        )}
      />
      {accountless ? null : (
      <View style={styles.shareRow}>
        {SHARE_OPTIONS.map((option) => (
          <TouchableOpacity
            key={option.mode}
            style={[styles.chip, shareMode === option.mode && styles.chipActive]}
            onPress={() => setShareMode(option.mode)}
            accessibilityRole="radio"
            accessibilityState={{ selected: shareMode === option.mode }}
          >
            <Text style={[styles.chipText, shareMode === option.mode && styles.chipTextActive]}>
              {option.label}
            </Text>
          </TouchableOpacity>
        ))}
        <Text style={styles.shareHint}>
          {shareMode === 'private'
            ? 'Only you'
            : householdSize === undefined
              ? 'Shared once synced'
              : householdSize === 0
                ? 'Household is empty'
                : `${householdSize} ${householdSize === 1 ? 'person' : 'people'}`}
        </Text>
      </View>
      )}
      <View style={styles.addRow}>
        <TextInput
          style={styles.addInput}
          placeholder="New project name"
          value={newName}
          onChangeText={setNewName}
          onSubmitEditing={() => newName.trim() && createNew.mutate()}
        />
        <TouchableOpacity
          style={styles.addButton}
          disabled={!newName.trim() || createNew.isPending}
          onPress={() => createNew.mutate()}
        >
          <Text style={styles.addButtonText}>Add</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#fff' },
  list: { padding: 16, flexGrow: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  error: { color: '#c0392b' },
  empty: { color: '#888' },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#f5f5f7',
    borderRadius: 10,
    marginBottom: 10,
  },
  rowMain: { flex: 1, paddingVertical: 14, paddingHorizontal: 16 },
  rowTitle: { fontSize: 16, fontWeight: '600' },
  rowMeta: { fontSize: 12, color: '#888', marginTop: 4 },
  editButton: { paddingHorizontal: 16, paddingVertical: 14 },
  editButtonText: { color: '#2563eb', fontSize: 13, fontWeight: '600' },
  headerButton: { color: '#2563eb', fontSize: 15, fontWeight: '600' },
  shareRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingTop: 10,
    borderTopWidth: 1,
    borderTopColor: '#eee',
  },
  chip: {
    borderWidth: 1,
    borderColor: '#ccc',
    borderRadius: 14,
    paddingHorizontal: 12,
    paddingVertical: 5,
  },
  chipActive: { backgroundColor: '#2563eb', borderColor: '#2563eb' },
  chipText: { fontSize: 13, color: '#444' },
  chipTextActive: { color: '#fff', fontWeight: '600' },
  shareHint: { fontSize: 12, color: '#888' },
  addRow: {
    flexDirection: 'row',
    padding: 12,
    gap: 8,
  },
  addInput: {
    flex: 1,
    borderWidth: 1,
    borderColor: '#ccc',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  addButton: {
    backgroundColor: '#2563eb',
    borderRadius: 8,
    paddingHorizontal: 16,
    justifyContent: 'center',
  },
  addButtonText: { color: '#fff', fontWeight: '600' },
});
