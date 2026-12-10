import type { StoreLocationInput } from '@qtask/shared';
import React, { useEffect, useState } from 'react';
import { KeyboardAvoidingView, Modal, Platform, Pressable, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import type { ShoppingLine } from '../../shopping/shoppingView';

interface Props {
  item: ShoppingLine | null;
  storeName: string;
  busy?: boolean;
  onSkip: () => void;
  onSave: (input: StoreLocationInput) => void;
}

/** "Where was it?" after a check-off: one optional tap so the next trip knows the aisle. */
export function WhereWasItModal({ item, storeName, busy, onSkip, onSave }: Props) {
  const [aisle, setAisle] = useState('');
  const [section, setSection] = useState('');
  const [bay, setBay] = useState('');

  useEffect(() => {
    if (!item) return;
    setAisle('');
    setSection(item.line.category ?? '');
    setBay('');
  }, [item]);

  if (!item) return null;
  const empty = !aisle.trim() && !section.trim() && !bay.trim();
  const save = () =>
    onSave({
      item: item.line.description,
      aisle: aisle.trim() || null,
      section: section.trim() || null,
      bay: bay.trim() || null,
    });

  return (
    <Modal visible transparent animationType="fade" onRequestClose={onSkip}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={styles.wrap}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onSkip} accessibilityLabel="Skip" />
        <View style={styles.card}>
          <Text style={styles.title}>
            Where was <Text style={styles.strong}>{item.line.description}</Text> at {storeName}?
          </Text>
          <View style={styles.fields}>
            <View style={styles.field}>
              <Text style={styles.label}>Aisle</Text>
              <TextInput
                style={styles.input}
                value={aisle}
                onChangeText={setAisle}
                autoFocus
                placeholder="24"
                accessibilityLabel="Aisle"
                returnKeyType="done"
                onSubmitEditing={() => !empty && save()}
              />
            </View>
            <View style={[styles.field, styles.fieldWide]}>
              <Text style={styles.label}>Section</Text>
              <TextInput
                style={styles.input}
                value={section}
                onChangeText={setSection}
                placeholder="Roofing"
                accessibilityLabel="Section"
              />
            </View>
            <View style={styles.field}>
              <Text style={styles.label}>Bay / shelf</Text>
              <TextInput style={styles.input} value={bay} onChangeText={setBay} placeholder="B4" accessibilityLabel="Bay or shelf" />
            </View>
          </View>
          <View style={styles.buttons}>
            <TouchableOpacity style={styles.secondary} onPress={onSkip} accessibilityRole="button">
              <Text style={styles.secondaryText}>Skip</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.primary, (empty || busy) && styles.disabled]}
              disabled={empty || busy}
              onPress={save}
              accessibilityRole="button"
            >
              <Text style={styles.primaryText}>{busy ? 'Saving…' : 'Save'}</Text>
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
  title: { fontSize: 17, marginBottom: 12, color: '#111' },
  strong: { fontWeight: '700' },
  fields: { flexDirection: 'row', gap: 8 },
  field: { flex: 1 },
  fieldWide: { flex: 1.6 },
  label: { fontSize: 12, color: '#888', textTransform: 'uppercase', marginBottom: 6 },
  input: { borderWidth: 1, borderColor: '#ccc', borderRadius: 10, padding: 12, fontSize: 16 },
  buttons: { flexDirection: 'row', gap: 12, marginTop: 16 },
  secondary: { flex: 1, padding: 14, alignItems: 'center', borderRadius: 10, backgroundColor: '#f1f1f4' },
  secondaryText: { fontSize: 16, color: '#333' },
  primary: { flex: 1, padding: 14, alignItems: 'center', borderRadius: 10, backgroundColor: '#2563eb' },
  primaryText: { fontSize: 16, color: '#fff', fontWeight: '600' },
  disabled: { opacity: 0.5 },
});
