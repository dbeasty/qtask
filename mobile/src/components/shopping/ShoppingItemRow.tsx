import React, { useMemo, useRef } from 'react';
import { Animated, PanResponder, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { formatMoney, formatQuantity, type ShoppingLine } from '../../shopping/shoppingView';

const SWIPE_THRESHOLD = 70;

const STATUS_MARK: Record<string, string> = { purchased: '✓', on_hand: '⌂', skipped: '–' };

interface Props {
  item: ShoppingLine;
  showStore: boolean;
  /** Remembered spot at the chosen store: "Aisle 24 · Roofing · bay B4". */
  location?: string;
  /** Who is getting it ("you" for the viewer); omitted when unclaimed or already shown by grouping. */
  assigneeName?: string | null;
  /** Tap: check off (or back to needed). */
  onPress: () => void;
  /** Long-press or swipe: on hand / skipped / price / edit / delete. */
  onMenu: () => void;
  /** Comments on this item (docs/Shopping_Plan.md §9): a badge that opens them. */
  commentCount?: number;
  onComments?: () => void;
}

export function ShoppingItemRow({
  item,
  showStore,
  location,
  assigneeName,
  onPress,
  onMenu,
  commentCount = 0,
  onComments,
}: Props) {
  const { line } = item;
  const status = line.status ?? 'needed';
  const done = status !== 'needed';
  const translateX = useRef(new Animated.Value(0)).current;
  const onMenuRef = useRef(onMenu);
  onMenuRef.current = onMenu;

  // Built-in PanResponder rather than react-native-gesture-handler (not installed): a
  // horizontal swipe past the threshold opens the item's actions.
  const pan = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_e, g) => Math.abs(g.dx) > 12 && Math.abs(g.dx) > Math.abs(g.dy) * 2,
        onPanResponderMove: (_e, g) => translateX.setValue(Math.max(-120, Math.min(120, g.dx))),
        onPanResponderRelease: (_e, g) => {
          Animated.spring(translateX, { toValue: 0, useNativeDriver: true }).start();
          if (Math.abs(g.dx) > SWIPE_THRESHOLD) onMenuRef.current();
        },
        onPanResponderTerminate: () => {
          Animated.spring(translateX, { toValue: 0, useNativeDriver: true }).start();
        },
      }),
    [translateX]
  );

  const qty = formatQuantity(line);
  const price = line.actualUnitPrice ?? (line.unitPrice > 0 ? line.unitPrice : undefined);
  const meta = [
    assigneeName && !done ? (assigneeName === 'you' ? "you're getting it" : `${assigneeName} is getting it`) : undefined,
    location ? `📍 ${location}` : undefined,
    showStore ? line.store : undefined,
    item.owner,
    line.note,
  ].filter(Boolean);

  return (
    <Animated.View style={{ transform: [{ translateX }] }} {...pan.panHandlers}>
      <TouchableOpacity
        style={[styles.row, done && styles.rowDone]}
        onPress={onPress}
        onLongPress={onMenu}
        delayLongPress={350}
        accessibilityRole="checkbox"
        accessibilityState={{ checked: status === 'purchased' }}
        accessibilityLabel={`${line.description}${qty ? `, ${qty}` : ''}${item.pending ? ', not synced yet' : ''}`}
        accessibilityHint={done ? 'Tap to put back on the list. Long-press for more.' : 'Tap to put in cart. Long-press for more.'}
        accessibilityActions={[{ name: 'longpress', label: 'More actions' }]}
        onAccessibilityAction={(e) => e.nativeEvent.actionName === 'longpress' && onMenu()}
      >
        <View style={[styles.check, done && styles.checkDone, status === 'skipped' && styles.checkSkipped]}>
          {done ? <Text style={styles.checkMark}>{STATUS_MARK[status]}</Text> : null}
        </View>
        <View style={styles.body}>
          <Text style={[styles.title, done && styles.titleDone]} numberOfLines={2}>
            {qty ? <Text style={styles.qty}>{qty} </Text> : null}
            {line.description}
          </Text>
          {meta.length > 0 ? (
            <Text style={styles.meta} numberOfLines={1}>
              {meta.join(' · ')}
            </Text>
          ) : null}
        </View>
        <View style={styles.right}>
          {price !== undefined ? (
            <Text style={[styles.price, line.actualUnitPrice !== undefined && styles.priceActual]}>
              {formatMoney(price * (Number(line.quantity) || 0) || price)}
            </Text>
          ) : null}
          {commentCount > 0 ? (
            <TouchableOpacity
              onPress={onComments}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={`${commentCount} comment${commentCount === 1 ? '' : 's'} on ${line.description}`}
            >
              <Text style={styles.comments}>💬 {commentCount}</Text>
            </TouchableOpacity>
          ) : null}
          {item.pending ? (
            <Text style={styles.pending} accessibilityElementsHidden>
              ⏳
            </Text>
          ) : null}
        </View>
      </TouchableOpacity>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 60,
    paddingVertical: 12,
    paddingHorizontal: 14,
    backgroundColor: '#f5f5f7',
    borderRadius: 12,
    marginBottom: 8,
  },
  rowDone: { backgroundColor: '#f0fdf4' },
  check: {
    width: 30,
    height: 30,
    borderRadius: 15,
    borderWidth: 2,
    borderColor: '#2563eb',
    marginRight: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  checkDone: { backgroundColor: '#16a34a', borderColor: '#16a34a' },
  checkSkipped: { backgroundColor: '#9ca3af', borderColor: '#9ca3af' },
  checkMark: { color: '#fff', fontWeight: '700', fontSize: 16 },
  body: { flex: 1 },
  title: { fontSize: 17, color: '#111' },
  titleDone: { color: '#6b7280', textDecorationLine: 'line-through' },
  qty: { fontWeight: '700' },
  meta: { fontSize: 12, color: '#777', marginTop: 3 },
  right: { alignItems: 'flex-end', marginLeft: 8 },
  price: { fontSize: 14, color: '#555' },
  priceActual: { color: '#111', fontWeight: '600' },
  pending: { fontSize: 12, marginTop: 2 },
  comments: { fontSize: 13, color: '#2563eb', marginTop: 2 },
});
