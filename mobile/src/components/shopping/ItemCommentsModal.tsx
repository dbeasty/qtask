import type { Comment } from '@qtask/shared';
import React, { useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { ShoppingLine } from '../../shopping/shoppingView';

interface Props {
  item: ShoppingLine | null;
  /** This item's comments, oldest first. */
  comments: Comment[];
  loading: boolean;
  currentUserId?: string;
  /** Executor or better: may post. */
  canComment: boolean;
  /** Editor or better: may delete anyone's comment (authors may always delete their own). */
  canModerate: boolean;
  onClose: () => void;
  onSend: (item: ShoppingLine, body: string, parentId?: string) => Promise<void>;
  onDelete: (comment: Comment) => Promise<void>;
}

function timeLabel(iso: string): string {
  const date = new Date(iso);
  const sameDay = date.toDateString() === new Date().toDateString();
  return sameDay
    ? date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : date.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

/**
 * A short back-and-forth on one shopping item ("did you get the milk?"), docs/Shopping_Plan.md §9.
 * Shown flat and in time order, replies indented under what they answer; it ends with the trip.
 */
export function ItemCommentsModal({
  item,
  comments,
  loading,
  currentUserId,
  canComment,
  canModerate,
  onClose,
  onSend,
  onDelete,
}: Props) {
  const insets = useSafeAreaInsets();
  const [draft, setDraft] = useState('');
  const [replyTo, setReplyTo] = useState<Comment | null>(null);
  const [sending, setSending] = useState(false);

  const close = () => {
    setDraft('');
    setReplyTo(null);
    onClose();
  };

  const send = async () => {
    const body = draft.trim();
    if (!item || !body || sending) return;
    setSending(true);
    try {
      await onSend(item, body, replyTo?._id);
      setDraft('');
      setReplyTo(null);
    } catch (err) {
      Alert.alert('Could not send', (err as Error).message);
    } finally {
      setSending(false);
    }
  };

  const confirmDelete = (comment: Comment) => {
    if (comment.userId !== currentUserId && !canModerate) return;
    Alert.alert('Delete comment', 'Delete this comment and its replies?', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: () => void onDelete(comment).catch((err: Error) => Alert.alert('Could not delete', err.message)),
      },
    ]);
  };

  const byId = new Map(comments.map((c) => [c._id, c]));

  return (
    <Modal visible={item !== null} transparent animationType="slide" onRequestClose={close}>
      <Pressable style={styles.backdrop} onPress={close} accessibilityLabel="Close comments" />
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <View style={[styles.sheet, { paddingBottom: insets.bottom + 12 }]}>
          <Text style={styles.title} numberOfLines={2} accessibilityRole="header">
            💬 {item?.line.description}
          </Text>
          {loading && comments.length === 0 ? (
            <ActivityIndicator style={styles.loading} />
          ) : (
            <FlatList
              data={comments}
              keyExtractor={(c) => c._id}
              style={styles.list}
              ListEmptyComponent={<Text style={styles.empty}>No comments yet. Ask about this item here.</Text>}
              renderItem={({ item: c }) => {
                const parent = c.parentId ? byId.get(c.parentId) : undefined;
                const mine = c.userId === currentUserId;
                return (
                  <TouchableOpacity
                    style={[styles.comment, parent && styles.reply, mine && styles.mine]}
                    onPress={canComment ? () => setReplyTo(c) : undefined}
                    onLongPress={() => confirmDelete(c)}
                    accessibilityLabel={`${c.author.displayName || c.author.email}: ${c.body}`}
                    accessibilityHint={canComment ? 'Tap to reply. Long-press to delete.' : undefined}
                  >
                    <Text style={styles.meta}>
                      {mine ? 'You' : c.author.displayName || c.author.email} · {timeLabel(c.createdAt)}
                      {c.editedAt ? ' · edited' : ''}
                    </Text>
                    <Text style={styles.body}>{c.body}</Text>
                  </TouchableOpacity>
                );
              }}
            />
          )}
          {canComment && (
            <>
              {replyTo && (
                <TouchableOpacity onPress={() => setReplyTo(null)} accessibilityRole="button" accessibilityLabel="Cancel reply">
                  <Text style={styles.replyingTo} numberOfLines={1}>
                    ↳ Replying to {replyTo.author.displayName || replyTo.author.email}: {replyTo.body} ✕
                  </Text>
                </TouchableOpacity>
              )}
              <View style={styles.composer}>
                <TextInput
                  style={styles.input}
                  placeholder="Did you get it? Which one?"
                  value={draft}
                  onChangeText={setDraft}
                  multiline
                  maxLength={10000}
                  accessibilityLabel="Comment on this item"
                />
                <TouchableOpacity
                  style={[styles.send, (!draft.trim() || sending) && styles.disabled]}
                  disabled={!draft.trim() || sending}
                  onPress={() => void send()}
                  accessibilityRole="button"
                  accessibilityLabel="Send comment"
                >
                  <Text style={styles.sendText}>{sending ? '…' : 'Send'}</Text>
                </TouchableOpacity>
              </View>
            </>
          )}
          <TouchableOpacity style={styles.close} onPress={close} accessibilityRole="button" accessibilityLabel="Close">
            <Text style={styles.closeText}>Close</Text>
          </TouchableOpacity>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.3)' },
  sheet: { backgroundColor: '#fff', borderTopLeftRadius: 16, borderTopRightRadius: 16, paddingTop: 16, paddingHorizontal: 16 },
  title: { fontSize: 17, fontWeight: '600', textAlign: 'center', marginBottom: 8 },
  loading: { marginVertical: 24 },
  list: { maxHeight: 340 },
  empty: { color: '#888', textAlign: 'center', marginVertical: 20 },
  comment: { backgroundColor: '#f5f5f7', borderRadius: 10, padding: 10, marginBottom: 6 },
  reply: { marginLeft: 20 },
  mine: { backgroundColor: '#eff6ff' },
  meta: { fontSize: 12, color: '#666', marginBottom: 2 },
  body: { fontSize: 16, color: '#111' },
  replyingTo: { fontSize: 13, color: '#2563eb', marginTop: 6 },
  composer: { flexDirection: 'row', alignItems: 'flex-end', gap: 8, marginTop: 8 },
  input: {
    flex: 1,
    borderWidth: 1,
    borderColor: '#ccc',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 16,
    maxHeight: 120,
  },
  send: { backgroundColor: '#2563eb', borderRadius: 10, paddingHorizontal: 16, paddingVertical: 12 },
  sendText: { color: '#fff', fontWeight: '600', fontSize: 16 },
  disabled: { opacity: 0.5 },
  close: { paddingVertical: 14, alignItems: 'center' },
  closeText: { fontSize: 17, color: '#2563eb' },
});
