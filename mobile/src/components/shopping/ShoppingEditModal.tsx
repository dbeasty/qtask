import React, { useEffect, useState } from 'react';
import { KeyboardAvoidingView, Modal, Platform, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { parsePrice, type EditValues, type ShoppingLine } from '../../shopping/shoppingView';

export type ShoppingEditValues = EditValues;

interface Props {
  item: ShoppingLine | null;
  onClose: () => void;
  onSave: (item: ShoppingLine, values: ShoppingEditValues) => void;
}

type Draft = Record<'description' | 'quantity' | 'unit' | 'unitPrice' | 'actualUnitPrice' | 'category' | 'store' | 'note', string>;

const FIELDS: { key: keyof Draft; label: string; numeric?: boolean }[] = [
  { key: 'description', label: 'Item' },
  { key: 'quantity', label: 'Quantity', numeric: true },
  { key: 'unit', label: 'Unit' },
  { key: 'category', label: 'Aisle / category' },
  { key: 'store', label: 'Store' },
  { key: 'unitPrice', label: 'Estimated price (per unit)', numeric: true },
  { key: 'actualUnitPrice', label: 'Price paid (per unit)', numeric: true },
  { key: 'note', label: 'Note' },
];

export function ShoppingEditModal({ item, onClose, onSave }: Props) {
  const [draft, setDraft] = useState<Draft | null>(null);

  useEffect(() => {
    if (!item) {
      setDraft(null);
      return;
    }
    const l = item.line;
    setDraft({
      description: l.description,
      quantity: String(l.quantity ?? 1),
      unit: l.unit ?? '',
      unitPrice: l.unitPrice ? String(l.unitPrice) : '',
      actualUnitPrice: l.actualUnitPrice !== undefined ? String(l.actualUnitPrice) : '',
      category: l.category ?? '',
      store: l.store ?? '',
      note: l.note ?? '',
    });
  }, [item]);

  if (!item || !draft) return null;
  const quantity = parsePrice(draft.quantity);
  const valid = draft.description.trim() !== '' && quantity !== undefined;

  const save = () => {
    if (!valid) return;
    onSave(item, {
      description: draft.description.trim(),
      quantity: quantity!,
      unit: draft.unit.trim(),
      unitPrice: parsePrice(draft.unitPrice) ?? 0,
      actualUnitPrice: parsePrice(draft.actualUnitPrice),
      category: draft.category.trim(),
      store: draft.store.trim(),
      note: draft.note.trim(),
    });
  };

  return (
    <Modal visible animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={styles.container}>
        <View style={styles.header}>
          <TouchableOpacity onPress={onClose} accessibilityRole="button">
            <Text style={styles.headerButton}>Cancel</Text>
          </TouchableOpacity>
          <Text style={styles.headerTitle}>Edit item</Text>
          <TouchableOpacity onPress={save} disabled={!valid} accessibilityRole="button">
            <Text style={[styles.headerButton, styles.bold, !valid && styles.disabled]}>Save</Text>
          </TouchableOpacity>
        </View>
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          {FIELDS.map((f) => (
            <View key={f.key}>
              <Text style={styles.label}>{f.label}</Text>
              <TextInput
                style={styles.input}
                value={draft[f.key]}
                onChangeText={(v) => setDraft((d) => (d ? { ...d, [f.key]: v } : d))}
                keyboardType={f.numeric ? 'decimal-pad' : 'default'}
                accessibilityLabel={f.label}
              />
            </View>
          ))}
        </ScrollView>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#fff' },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    padding: 16,
    borderBottomWidth: 1,
    borderBottomColor: '#eee',
  },
  headerTitle: { fontSize: 17, fontWeight: '600' },
  headerButton: { fontSize: 17, color: '#2563eb' },
  bold: { fontWeight: '600' },
  disabled: { opacity: 0.4 },
  content: { padding: 16, paddingBottom: 48 },
  label: { fontSize: 12, color: '#888', marginTop: 14, marginBottom: 6, textTransform: 'uppercase' },
  input: { borderWidth: 1, borderColor: '#ccc', borderRadius: 8, padding: 12, fontSize: 16 },
});
