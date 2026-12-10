import type { HouseholdMember, ShareContact } from '@qtask/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import React, { useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import {
  addHouseholdMember,
  inviteToHousehold,
  listHousehold,
  listShareContacts,
  removeHouseholdMember,
} from '../api/client';

/**
 * Your household: the people new projects are shared with by default.
 *
 * Someone who has already accepted an invite from you is added at once; anyone else
 * is invited by email and joins when they accept. Roles are changed on the web.
 */
export function HouseholdScreen() {
  const queryClient = useQueryClient();
  const [email, setEmail] = useState('');
  const [notice, setNotice] = useState<string | null>(null);

  const { data: members, isLoading, error, refetch, isRefetching } = useQuery({
    queryKey: ['household'],
    queryFn: listHousehold,
  });

  const { data: contacts } = useQuery({
    queryKey: ['share-contacts'],
    queryFn: listShareContacts,
  });

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ['household'] });
    queryClient.invalidateQueries({ queryKey: ['projects'] });
  };

  const add = useMutation({
    mutationFn: (userId: string) => addHouseholdMember({ userId }),
    onSuccess: () => {
      setNotice(null);
      invalidate();
    },
  });

  const invite = useMutation({
    mutationFn: () => inviteToHousehold({ email: email.trim() }),
    onSuccess: () => {
      setEmail('');
      setNotice('Invite sent. They join your household when they accept.');
    },
  });

  const remove = useMutation({
    mutationFn: (userId: string) => removeHouseholdMember(userId),
    onSuccess: invalidate,
  });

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

  const memberIds = new Set((members ?? []).map((member) => member.userId));
  const addable = (contacts ?? []).filter((contact) => !memberIds.has(contact.userId));
  const mutationError = (add.error ?? invite.error ?? remove.error) as Error | null;

  function confirmRemove(member: HouseholdMember) {
    const label = member.displayName || member.email;
    Alert.alert(
      'Remove from household',
      `${label} will lose access to every project your household shared with them. Projects you shared with them yourself are kept.`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Remove', style: 'destructive', onPress: () => remove.mutate(member.userId) },
      ]
    );
  }

  return (
    <FlatList
      style={styles.container}
      contentContainerStyle={styles.list}
      data={members ?? []}
      keyExtractor={(item: HouseholdMember) => item.userId}
      onRefresh={refetch}
      refreshing={isRefetching}
      ListHeaderComponent={
        <Text style={styles.intro}>
          New projects are shared with these people automatically, unless you choose otherwise.
        </Text>
      }
      ListEmptyComponent={<Text style={styles.empty}>Nobody yet — only you see your new projects.</Text>}
      renderItem={({ item }: { item: HouseholdMember }) => (
        <View style={styles.row}>
          <View style={styles.rowBody}>
            <Text style={styles.rowTitle}>{item.displayName || item.email}</Text>
            <Text style={styles.rowMeta}>{item.role}</Text>
          </View>
          <TouchableOpacity
            onPress={() => confirmRemove(item)}
            disabled={remove.isPending}
            accessibilityRole="button"
          >
            <Text style={styles.removeText}>Remove</Text>
          </TouchableOpacity>
        </View>
      )}
      ListFooterComponent={
        <View style={styles.footer}>
          {addable.length > 0 ? (
            <>
              <Text style={styles.footerHeading}>Add someone you have shared with</Text>
              {addable.map((contact: ShareContact) => (
                <TouchableOpacity
                  key={contact.userId}
                  style={styles.addRow}
                  disabled={add.isPending}
                  onPress={() => add.mutate(contact.userId)}
                  accessibilityRole="button"
                >
                  <Text style={styles.addRowText}>{contact.displayName || contact.email}</Text>
                  <Text style={styles.addRowAction}>Add</Text>
                </TouchableOpacity>
              ))}
            </>
          ) : null}

          <Text style={styles.footerHeading}>Invite by email</Text>
          <View style={styles.inviteRow}>
            <TextInput
              style={styles.inviteInput}
              placeholder="them@example.com"
              value={email}
              onChangeText={setEmail}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="email-address"
              onSubmitEditing={() => email.trim() && invite.mutate()}
            />
            <TouchableOpacity
              style={styles.inviteButton}
              disabled={!email.trim() || invite.isPending}
              onPress={() => invite.mutate()}
              accessibilityRole="button"
            >
              <Text style={styles.inviteButtonText}>Invite</Text>
            </TouchableOpacity>
          </View>
          {notice ? <Text style={styles.notice}>{notice}</Text> : null}
          {mutationError ? <Text style={styles.error}>{mutationError.message}</Text> : null}
        </View>
      }
    />
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#fff' },
  list: { padding: 16, flexGrow: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  error: { color: '#c0392b', marginTop: 8 },
  notice: { color: '#15803d', marginTop: 8 },
  intro: { color: '#666', marginBottom: 16, lineHeight: 20 },
  empty: { color: '#888', lineHeight: 20 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#f5f5f7',
    borderRadius: 10,
    marginBottom: 8,
    paddingVertical: 14,
    paddingHorizontal: 16,
  },
  rowBody: { flex: 1 },
  rowTitle: { fontSize: 16, fontWeight: '500' },
  rowMeta: { fontSize: 13, color: '#888', marginTop: 3 },
  removeText: { color: '#c0392b', fontWeight: '600' },
  footer: { marginTop: 20 },
  footerHeading: { fontSize: 13, color: '#666', marginBottom: 8, marginTop: 12 },
  addRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 14,
    paddingHorizontal: 16,
    borderWidth: 1,
    borderColor: '#e5e7eb',
    borderRadius: 10,
    marginBottom: 8,
  },
  addRowText: { fontSize: 16 },
  addRowAction: { color: '#2563eb', fontWeight: '600' },
  inviteRow: { flexDirection: 'row', gap: 8 },
  inviteInput: {
    flex: 1,
    borderWidth: 1,
    borderColor: '#ccc',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  inviteButton: {
    backgroundColor: '#2563eb',
    borderRadius: 8,
    paddingHorizontal: 16,
    justifyContent: 'center',
  },
  inviteButtonText: { color: '#fff', fontWeight: '600' },
});
