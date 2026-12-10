/**
 * Pure helpers for stores in shopping mode (docs/Shopping_Plan.md Phases 4 and 7): which
 * stores to offer, which lines belong to the chosen store, walking-order sections with
 * a "Find" group, when to ask "Where was it?", and on-device store matching.
 */

import {
  formatLocation,
  groupForStore,
  itemKeyOf,
  nearestStore,
  sameStoreName,
  STORE_MATCH_RADIUS_M,
  type Store,
  type StoreLocation,
} from '@qtask/shared';
import { groupLines, type GroupBy, type GroupOptions, type ShoppingLine, type ShoppingSection } from './shoppingView';

/** Store names from the list's lines and the saved stores, one per name (case-insensitive), sorted. */
export function storeChoices(lineStores: readonly string[], saved: readonly Pick<Store, 'name'>[]): string[] {
  const out: string[] = [];
  // Saved names first so their spelling wins over a line's.
  for (const name of [...saved.map((s) => s.name), ...lineStores]) {
    const trimmed = name.trim();
    if (trimmed && !out.some((n) => sameStoreName(n, trimmed))) out.push(trimmed);
  }
  return out.sort((a, b) => a.localeCompare(b));
}

/** Lines for one store (matched case-insensitively), plus lines with no store at all. */
export function linesForStore(lines: ShoppingLine[], store: string | null): ShoppingLine[] {
  if (!store) return lines;
  return lines.filter((l) => !l.line.store?.trim() || sameStoreName(l.line.store, store));
}

export function findStore<S extends Pick<Store, 'name'>>(stores: readonly S[], name: string | null): S | null {
  if (!name) return null;
  return stores.find((s) => sameStoreName(s.name, name)) ?? null;
}

export interface StoreSection extends ShoppingSection {
  /** The "Find" group: items with no remembered spot in this store. */
  find?: boolean;
}

export interface StoreSections {
  needed: StoreSection[];
  inCart: ShoppingLine[];
  setAside: ShoppingLine[];
}

/**
 * Sections for the screen. With a saved store chosen and grouping by aisle, items still
 * needed follow the store's walking order (remembered spots by aisle and bay), and items
 * with no spot in a store that has some go to a "Find" group at the end.
 */
export function sectionsForStore(
  lines: ShoppingLine[],
  groupBy: GroupBy,
  store: Pick<Store, 'categoryOrder'> | null,
  locations: ReadonlyMap<string, StoreLocation>,
  options: GroupOptions = {}
): StoreSections {
  const base = groupLines(lines, groupBy, options);
  if (!store || groupBy !== 'category') return base;
  const needed = base.needed.flatMap((s) => s.data);
  const groups = groupForStore(needed, (l) => ({ description: l.line.description, category: l.line.category }), {
    categoryOrder: store.categoryOrder,
    locations,
  });
  return {
    needed: groups.map((g) => ({ title: g.label, data: g.items, ...(g.find ? { find: true } : {}) })),
    inCart: base.inCart,
    setAside: base.setAside,
  };
}

/** "Aisle 24 · Roofing · bay B4" for a line, or undefined when there is no spot. */
export function locationText(locations: ReadonlyMap<string, StoreLocation>, description: string): string | undefined {
  const spot = locations.get(itemKeyOf(description));
  const text = formatLocation(spot);
  return text || undefined;
}

/**
 * Whether to ask "Where was it?" after a check-off: only when the user turned it on, a
 * saved store is chosen, they may record spots, and the item has no spot there yet.
 */
export function shouldAskWhere(opts: {
  enabled: boolean;
  storeId: string | null;
  canRecord: boolean;
  locations: ReadonlyMap<string, StoreLocation>;
  description: string;
}): boolean {
  return (
    opts.enabled && !!opts.storeId && opts.canRecord && !opts.locations.has(itemKeyOf(opts.description))
  );
}

export interface DevicePosition {
  latitude: number;
  longitude: number;
  accuracy?: number | null;
}

/**
 * The saved store the phone is at, if any. Runs only on the device: the position is
 * compared with stores' saved geo here and is never sent anywhere.
 */
export function matchStoreAt<S extends Pick<Store, 'geo'>>(
  stores: readonly S[],
  position: DevicePosition | null,
  radius = STORE_MATCH_RADIUS_M
): S | null {
  if (!position) return null;
  const match = nearestStore(
    stores,
    { lat: position.latitude, lng: position.longitude, accuracy: position.accuracy ?? undefined },
    radius
  );
  return match?.store ?? null;
}

/** Staples not already on the list as a needed item (by item key). */
export function staplesToAdd<T extends { description: string }>(staples: readonly T[], lines: ShoppingLine[]): T[] {
  const needed = new Set(
    lines.filter((l) => (l.line.status ?? 'needed') === 'needed').map((l) => itemKeyOf(l.line.description))
  );
  return staples.filter((s) => !needed.has(itemKeyOf(s.description)));
}
