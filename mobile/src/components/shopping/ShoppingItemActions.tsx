import type { ItemStatus } from '@qtask/shared';
import React from 'react';
import { Modal, Pressable, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { ShoppingLine } from '../../shopping/shoppingView';

interface Props {
  item: ShoppingLine | null;
  onClose: () => void;
  onStatus: (item: ShoppingLine, status: ItemStatus) => void;
  onPrice: (item: ShoppingLine) => void;
  onEdit: (item: ShoppingLine) => void;
  onDelete: (item: ShoppingLine) => void;
  /** Take a photo of the item (camera on check-off); shown when given. */
  onPhoto?: (item: ShoppingLine) => void;
  /** "I'll get it": shown when given (the screen decides who may claim what). */
  onClaim?: (item: ShoppingLine) => void;
  /** "Not getting it": let go of your own claim; shown when given. */
  onRelease?: (item: ShoppingLine) => void;
  /** Open the item's comments (docs/Shopping_Plan.md §9); shown when given. */
  onComments?: (item: ShoppingLine) => void;
  commentCount?: number;
}

const STATUS_ACTIONS: { status: ItemStatus; label: string }[] = [
  { status: 'purchased', label: 'In cart' },
  { status: 'on_hand', label: 'Already have it' },
  { status: 'skipped', label: 'Skip this trip' },
  { status: 'needed', label: 'Still need it' },
];

/** Bottom sheet of item actions (works the same on iOS and Android). */
export function ShoppingItemActions({
  item,
  onClose,
  onStatus,
  onPrice,
  onEdit,
  onDelete,
  onPhoto,
  onClaim,
  onRelease,
  onComments,
  commentCount = 0,
}: Props) {
  const insets = useSafeAreaInsets();
  const current = item?.line.status ?? 'needed';
  const act = (fn: (i: ShoppingLine) => void) => () => {
    if (!item) return;
    onClose();
    fn(item);
  };

  return (
    <Modal visible={item !== null} transparent animationType="slide" onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose} accessibilityLabel="Close actions" />
      <View style={[styles.sheet, { paddingBottom: insets.bottom + 12 }]}>
        <Text style={styles.title} numberOfLines={2}>
          {item?.line.description}
        </Text>
        {STATUS_ACTIONS.filter((a) => a.status !== current).map((a) => (
          <SheetButton key={a.status} label={a.label} onPress={act((i) => onStatus(i, a.status))} />
        ))}
        {onClaim && <SheetButton label="I'll get it" onPress={act(onClaim)} />}
        {onRelease && <SheetButton label="Not getting it" onPress={act(onRelease)} />}
        <SheetButton label="Set price paid" onPress={act(onPrice)} />
        {onPhoto && <SheetButton label="📷 Photo of it" onPress={act(onPhoto)} />}
        {onComments && (
          <SheetButton label={commentCount > 0 ? `💬 Comments (${commentCount})` : '💬 Comment'} onPress={act(onComments)} />
        )}
        <SheetButton label="Edit" onPress={act(onEdit)} />
        <SheetButton label="Remove from list" destructive onPress={act(onDelete)} />
        <SheetButton label="Cancel" onPress={onClose} />
      </View>
    </Modal>
  );
}

function SheetButton({ label, onPress, destructive }: { label: string; onPress: () => void; destructive?: boolean }) {
  return (
    <TouchableOpacity style={styles.button} onPress={onPress} accessibilityRole="button" accessibilityLabel={label}>
      <Text style={[styles.buttonText, destructive && styles.destructive]}>{label}</Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.3)' },
  sheet: { backgroundColor: '#fff', borderTopLeftRadius: 16, borderTopRightRadius: 16, paddingTop: 16, paddingHorizontal: 16 },
  title: { fontSize: 15, color: '#666', textAlign: 'center', marginBottom: 8 },
  button: { paddingVertical: 16, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: '#ddd', alignItems: 'center' },
  buttonText: { fontSize: 18, color: '#2563eb' },
  destructive: { color: '#c0392b' },
});
