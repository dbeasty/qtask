import React, { useEffect, useState } from 'react';
import { KeyboardAvoidingView, Modal, Platform, Pressable, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { formatMoney, parsePrice, type ShoppingLine } from '../../shopping/shoppingView';

interface Props {
  item: ShoppingLine | null;
  /** True when opened by tapping a needed item with "Ask price" on. */
  checkOff: boolean;
  onClose: () => void;
  /** price undefined = no price entered (check off without one / clear it). */
  onSubmit: (item: ShoppingLine, price: number | undefined) => void;
}

/** Unit price actually paid, entered at the shelf. */
export function PriceModal({ item, checkOff, onClose, onSubmit }: Props) {
  const [text, setText] = useState('');

  useEffect(() => {
    if (!item) return;
    const { actualUnitPrice, unitPrice } = item.line;
    const start = actualUnitPrice ?? (unitPrice > 0 ? unitPrice : undefined);
    setText(start !== undefined ? formatMoney(start) : '');
  }, [item]);

  if (!item) return null;
  const price = parsePrice(text);
  const invalid = text.trim() !== '' && price === undefined;

  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={styles.wrap}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessibilityLabel="Close" />
        <View style={styles.card}>
          <Text style={styles.title}>{item.line.description}</Text>
          <Text style={styles.label}>Price per {item.line.unit ?? 'item'}</Text>
          <TextInput
            style={[styles.input, invalid && styles.inputInvalid]}
            value={text}
            onChangeText={setText}
            keyboardType="decimal-pad"
            autoFocus
            selectTextOnFocus
            placeholder="0.00"
            accessibilityLabel="Price paid per unit"
          />
          <View style={styles.buttons}>
            {checkOff ? (
              <TouchableOpacity style={styles.secondary} onPress={() => onSubmit(item, undefined)} accessibilityRole="button">
                <Text style={styles.secondaryText}>No price</Text>
              </TouchableOpacity>
            ) : (
              <TouchableOpacity style={styles.secondary} onPress={onClose} accessibilityRole="button">
                <Text style={styles.secondaryText}>Cancel</Text>
              </TouchableOpacity>
            )}
            <TouchableOpacity
              style={[styles.primary, invalid && styles.disabled]}
              disabled={invalid}
              onPress={() => onSubmit(item, price)}
              accessibilityRole="button"
            >
              <Text style={styles.primaryText}>{checkOff ? 'In cart' : 'Save'}</Text>
            </TouchableOpacity>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  wrap: { flex: 1, justifyContent: 'center', padding: 24, backgroundColor: 'rgba(0,0,0,0.3)' },
  card: { backgroundColor: '#fff', borderRadius: 14, padding: 20 },
  title: { fontSize: 18, fontWeight: '600', marginBottom: 12 },
  label: { fontSize: 12, color: '#888', textTransform: 'uppercase', marginBottom: 6 },
  input: { borderWidth: 1, borderColor: '#ccc', borderRadius: 10, padding: 14, fontSize: 24 },
  inputInvalid: { borderColor: '#c0392b' },
  buttons: { flexDirection: 'row', gap: 12, marginTop: 16 },
  secondary: { flex: 1, padding: 14, alignItems: 'center', borderRadius: 10, backgroundColor: '#f1f1f4' },
  secondaryText: { fontSize: 16, color: '#333' },
  primary: { flex: 1, padding: 14, alignItems: 'center', borderRadius: 10, backgroundColor: '#16a34a' },
  primaryText: { fontSize: 16, color: '#fff', fontWeight: '600' },
  disabled: { opacity: 0.5 },
});
