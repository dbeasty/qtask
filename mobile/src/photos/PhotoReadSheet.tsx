/**
 * Review sheet for "Read this photo" (docs/Shopping_Plan.md §5.7). The vision model's reading is
 * a proposal: the user edits or un-ticks lines, and only what is still ticked is applied.
 */

import {
  itemDrafts,
  itemsToApply,
  PHOTO_READ_LABELS,
  priceDrafts,
  pricesToApply,
  type Attachment,
  type ItemDraft,
  type PhotoProposal,
  type PhotoReadMode,
  type PriceDraft,
} from '@qtask/shared';
import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Modal, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { applyPhotoItems, applyPhotoPrices, readPhoto } from './photoApi';

interface Props {
  photo: Attachment;
  mode: PhotoReadMode;
  /** Where new items go. */
  subtaskPath: string[];
  onApplied: () => void;
  onClose: () => void;
}

function Check({ checked, label, onToggle }: { checked: boolean; label: string; onToggle: () => void }) {
  return (
    <TouchableOpacity
      onPress={onToggle}
      accessibilityRole="checkbox"
      accessibilityState={{ checked }}
      accessibilityLabel={label}
      hitSlop={8}
      style={[styles.check, checked && styles.checkOn]}
    >
      {checked && <Text style={styles.checkMark}>✓</Text>}
    </TouchableOpacity>
  );
}

export function PhotoReadSheet({ photo, mode, subtaskPath, onApplied, onClose }: Props) {
  const [proposal, setProposal] = useState<PhotoProposal | null>(null);
  const [items, setItems] = useState<ItemDraft[]>([]);
  const [prices, setPrices] = useState<PriceDraft[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    readPhoto(photo._id, mode)
      .then((result) => {
        if (cancelled) return;
        setProposal(result);
        if (result.mode === 'items') setItems(itemDrafts(result));
        else setPrices(priceDrafts(result));
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Could not read the photo');
      });
    return () => {
      cancelled = true;
    };
  }, [photo._id, mode]);

  const keptItems = itemsToApply(items);
  const keptPrices = pricesToApply(prices);
  const count = mode === 'items' ? keptItems.length : keptPrices.length;

  const apply = async () => {
    setBusy(true);
    setError(null);
    try {
      if (mode === 'items') await applyPhotoItems(photo._id, { subtaskPath, items: keptItems });
      else await applyPhotoPrices(photo._id, { prices: keptPrices });
      onApplied();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not apply');
    } finally {
      setBusy(false);
    }
  };

  const setItem = (index: number, patch: Partial<ItemDraft>) =>
    setItems((rows) => rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  const setPrice = (index: number, patch: Partial<PriceDraft>) =>
    setPrices((rows) => rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));

  return (
    <Modal visible animationType="slide" presentationStyle="pageSheet" onRequestClose={() => !busy && onClose()}>
      <View style={styles.sheet}>
        <Text style={styles.title}>{PHOTO_READ_LABELS[mode]}</Text>
        <Text style={styles.hint}>Suggestions from the photo — check them. Nothing changes until you apply.</Text>

        {!proposal && !error && (
          <View style={styles.loading}>
            <ActivityIndicator />
            <Text style={styles.hint}>Reading the photo…</Text>
          </View>
        )}

        <ScrollView style={styles.list} keyboardShouldPersistTaps="handled">
          {proposal?.mode === 'items' && items.length === 0 && (
            <Text style={styles.hint}>No items could be read from this photo.</Text>
          )}
          {items.map((row, index) => (
            <View key={index} style={[styles.row, !row.keep && styles.dropped]}>
              <Check checked={row.keep} label={`Keep ${row.description}`} onToggle={() => setItem(index, { keep: !row.keep })} />
              <TextInput
                style={[styles.input, styles.qty]}
                value={row.quantity}
                placeholder="1"
                keyboardType="decimal-pad"
                accessibilityLabel="Quantity"
                onChangeText={(quantity) => setItem(index, { quantity })}
              />
              <TextInput
                style={[styles.input, styles.unit]}
                value={row.unit}
                placeholder="unit"
                autoCapitalize="none"
                accessibilityLabel="Unit"
                onChangeText={(unit) => setItem(index, { unit })}
              />
              <TextInput
                style={[styles.input, styles.description]}
                value={row.description}
                accessibilityLabel="Item"
                onChangeText={(description) => setItem(index, { description })}
              />
            </View>
          ))}

          {proposal?.mode === 'shelf_tag' && (
            <View style={styles.tag}>
              {proposal.product ? <Text style={styles.tagText}>{proposal.product}</Text> : null}
              {proposal.price !== undefined ? (
                <Text style={styles.tagText}>
                  {proposal.price.toFixed(2)}
                  {proposal.priceUnit ? ` / ${proposal.priceUnit}` : ''}
                </Text>
              ) : null}
              {proposal.location ? <Text style={styles.hint}>{proposal.location}</Text> : null}
            </View>
          )}
          {proposal?.mode === 'receipt' && (proposal.store || proposal.total !== undefined) && (
            <Text style={styles.hint}>
              {[proposal.store, proposal.total !== undefined ? `Total ${proposal.total.toFixed(2)}` : null].filter(Boolean).join(' · ')}
            </Text>
          )}
          {proposal && proposal.mode !== 'items' && prices.length === 0 && (
            <Text style={styles.hint}>
              {proposal.mode === 'receipt' ? 'No receipt line matched a bought item on this list.' : 'No item on this list matches this tag.'}
            </Text>
          )}
          {prices.map((row, index) => (
            <View key={row.lineId} style={[styles.row, !row.keep && styles.dropped]}>
              <Check checked={row.keep} label={`Use price for ${row.description}`} onToggle={() => setPrice(index, { keep: !row.keep })} />
              <View style={styles.description}>
                <Text style={styles.lineName}>{row.description}</Text>
                {row.sourceText ? <Text style={styles.source}>“{row.sourceText}”</Text> : null}
                {row.current !== undefined ? <Text style={styles.source}>now {row.current.toFixed(2)}</Text> : null}
              </View>
              <TextInput
                style={[styles.input, styles.price]}
                value={row.price}
                keyboardType="decimal-pad"
                accessibilityLabel={`Price per unit for ${row.description}`}
                onChangeText={(price) => setPrice(index, { price })}
              />
            </View>
          ))}
          {proposal?.mode === 'receipt' && proposal.unmatched.length > 0 && (
            <View style={styles.unmatched}>
              <Text style={styles.label}>Not on the list</Text>
              {proposal.unmatched.map((line, index) => (
                <Text key={index} style={styles.source}>
                  {line.text}
                  {line.price !== undefined ? ` — ${line.price.toFixed(2)}` : ''}
                </Text>
              ))}
            </View>
          )}
        </ScrollView>

        {error && <Text style={styles.error}>{error}</Text>}

        <View style={styles.actions}>
          <TouchableOpacity style={styles.secondary} disabled={busy} onPress={onClose}>
            <Text style={styles.secondaryText}>Cancel</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.primary, (busy || !proposal || count === 0) && styles.disabled]}
            disabled={busy || !proposal || count === 0}
            onPress={() => void apply()}
          >
            <Text style={styles.primaryText}>
              {mode === 'items' ? `Add ${count} item${count === 1 ? '' : 's'}` : `Apply ${count} price${count === 1 ? '' : 's'}`}
            </Text>
          </TouchableOpacity>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  sheet: { flex: 1, padding: 20, paddingBottom: 36, backgroundColor: '#fff' },
  title: { fontSize: 20, fontWeight: '600', marginBottom: 6 },
  hint: { color: '#666', fontSize: 13, marginBottom: 8 },
  loading: { flexDirection: 'row', alignItems: 'center', gap: 8, marginVertical: 12 },
  list: { flex: 1 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 6 },
  dropped: { opacity: 0.45 },
  check: {
    width: 24,
    height: 24,
    borderRadius: 6,
    borderWidth: 2,
    borderColor: '#2563eb',
    alignItems: 'center',
    justifyContent: 'center',
  },
  checkOn: { backgroundColor: '#2563eb' },
  checkMark: { color: '#fff', fontWeight: '700' },
  input: { borderWidth: 1, borderColor: '#ddd', borderRadius: 6, paddingHorizontal: 8, paddingVertical: 6, fontSize: 15 },
  qty: { width: 52 },
  unit: { width: 60 },
  description: { flex: 1 },
  price: { width: 80, textAlign: 'right' },
  lineName: { fontSize: 15, fontWeight: '600' },
  source: { fontSize: 12, color: '#666' },
  tag: { marginBottom: 8, gap: 2 },
  tagText: { fontSize: 16 },
  unmatched: { marginTop: 12 },
  label: { fontSize: 12, color: '#888', textTransform: 'uppercase', marginBottom: 4 },
  error: { color: '#c0392b', marginTop: 8 },
  actions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 12, marginTop: 12 },
  secondary: { paddingVertical: 10, paddingHorizontal: 16, borderRadius: 8, backgroundColor: '#f2f2f5' },
  secondaryText: { color: '#333', fontWeight: '600' },
  primary: { paddingVertical: 10, paddingHorizontal: 16, borderRadius: 8, backgroundColor: '#2563eb' },
  primaryText: { color: '#fff', fontWeight: '600' },
  disabled: { opacity: 0.4 },
});
