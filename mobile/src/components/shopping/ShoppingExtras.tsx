import type { CadenceSuggestion, ShoppingStaple } from '@qtask/shared';
import React, { useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';

interface Props {
  suggestions: CadenceSuggestion[];
  /** Usual items not already needed on the list. */
  staples: ShoppingStaple[];
  totalStaples: number;
  canEditStaples: boolean;
  busy: boolean;
  onAddSuggestion: (s: CadenceSuggestion) => void;
  onDismissSuggestion: (s: CadenceSuggestion) => void;
  onAddStaples: (ids?: string[]) => void;
  onSaveAsStaples: () => void;
}

/** "Due again?" suggestions and the list's usual items, above the shopping list. */
export function ShoppingExtras({
  suggestions,
  staples,
  totalStaples,
  canEditStaples,
  busy,
  onAddSuggestion,
  onDismissSuggestion,
  onAddStaples,
  onSaveAsStaples,
}: Props) {
  const [open, setOpen] = useState(false);
  if (suggestions.length === 0 && totalStaples === 0 && !canEditStaples) return null;

  return (
    <View style={styles.wrap}>
      {suggestions.slice(0, 3).map((s) => (
        <View key={s.itemKey} style={styles.suggestion} accessibilityRole="summary">
          <View style={styles.suggestionText}>
            <Text style={styles.suggestionTitle}>{s.description}</Text>
            <Text style={styles.suggestionMeta}>{s.message}</Text>
          </View>
          <TouchableOpacity
            style={styles.smallPrimary}
            disabled={busy}
            onPress={() => onAddSuggestion(s)}
            accessibilityRole="button"
            accessibilityLabel={`Add ${s.description}`}
          >
            <Text style={styles.smallPrimaryText}>Add</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.smallSecondary}
            disabled={busy}
            onPress={() => onDismissSuggestion(s)}
            accessibilityRole="button"
            accessibilityLabel={`Not now, ${s.description}`}
          >
            <Text style={styles.smallSecondaryText}>Not now</Text>
          </TouchableOpacity>
        </View>
      ))}

      {(totalStaples > 0 || canEditStaples) && (
        <View style={styles.staples}>
          <View style={styles.staplesHeader}>
            <TouchableOpacity
              onPress={() => setOpen((v) => !v)}
              accessibilityRole="button"
              accessibilityState={{ expanded: open }}
              style={styles.staplesToggle}
            >
              <Text style={styles.staplesTitle}>
                {open ? '▾' : '▸'} Usual items ({totalStaples})
              </Text>
            </TouchableOpacity>
            {staples.length > 0 && (
              <TouchableOpacity
                style={styles.smallSecondary}
                disabled={busy}
                onPress={() => onAddStaples(staples.map((s) => s._id))}
                accessibilityRole="button"
                accessibilityLabel={`Add all ${staples.length} usual items`}
              >
                <Text style={styles.smallSecondaryText}>Add all {staples.length}</Text>
              </TouchableOpacity>
            )}
          </View>
          {open && (
            <View>
              {staples.map((s) => (
                <TouchableOpacity
                  key={s._id}
                  style={styles.stapleRow}
                  disabled={busy}
                  onPress={() => onAddStaples([s._id])}
                  accessibilityRole="button"
                  accessibilityLabel={`Add ${s.description}`}
                >
                  <Text style={styles.stapleText}>
                    + {s.quantity !== 1 ? `${s.quantity}${s.unit ? ` ${s.unit}` : ' ×'} ` : ''}
                    {s.description}
                  </Text>
                </TouchableOpacity>
              ))}
              {staples.length === 0 && totalStaples > 0 && <Text style={styles.muted}>All usual items are on the list.</Text>}
              {canEditStaples && (
                <TouchableOpacity onPress={onSaveAsStaples} disabled={busy} accessibilityRole="button" style={styles.saveLink}>
                  <Text style={styles.link}>Save this list as usual items</Text>
                </TouchableOpacity>
              )}
            </View>
          )}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { paddingHorizontal: 12, paddingTop: 10, gap: 8 },
  suggestion: { flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: '#eff6ff', borderRadius: 10, padding: 10 },
  suggestionText: { flex: 1 },
  suggestionTitle: { fontWeight: '600', fontSize: 15 },
  suggestionMeta: { fontSize: 12, color: '#555', marginTop: 2 },
  smallPrimary: { backgroundColor: '#2563eb', borderRadius: 8, paddingVertical: 8, paddingHorizontal: 12 },
  smallPrimaryText: { color: '#fff', fontWeight: '600' },
  smallSecondary: { backgroundColor: '#f1f1f4', borderRadius: 8, paddingVertical: 8, paddingHorizontal: 12 },
  smallSecondaryText: { color: '#333' },
  staples: { backgroundColor: '#f8f8fa', borderRadius: 10, padding: 10 },
  staplesHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  staplesToggle: { paddingVertical: 4, flex: 1 },
  staplesTitle: { fontWeight: '600', fontSize: 15 },
  stapleRow: { paddingVertical: 10 },
  stapleText: { fontSize: 15, color: '#2563eb' },
  muted: { color: '#888', paddingVertical: 8 },
  saveLink: { paddingVertical: 8 },
  link: { color: '#2563eb', fontSize: 14 },
});
