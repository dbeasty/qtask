/**
 * Stores, where things are in them, and smarter groceries — the client side of
 * docs/Shopping_Plan.md §3.6, §5.6 and §7 (Phases 4 and 7), shared by web and mobile.
 */

export interface StoreGeo {
  lat: number;
  lng: number;
}

export interface Store {
  _id: string;
  projectId: string | null;
  userId: string;
  name: string;
  address?: string;
  geo?: StoreGeo;
  /** Walking order of categories: learned from trips unless `categoryOrderManual`. */
  categoryOrder: string[];
  categoryOrderManual: boolean;
  tripCount: number;
  notes?: string;
  createdAt: string;
  updatedAt: string;
}

export interface StoreLocation {
  _id: string;
  storeId: string;
  itemKey: string;
  description: string;
  aisle?: string;
  section?: string;
  bay?: string;
  note?: string;
  /** A `location` photo (task attachment). */
  photoId?: string;
  updatedBy: string;
  updatedAt: string;
}

export interface StoreLocationInput {
  item: string;
  aisle?: string | null;
  section?: string | null;
  bay?: string | null;
  note?: string | null;
  photoId?: string | null;
}

export interface CadenceSuggestion {
  itemKey: string;
  description: string;
  unit?: string;
  quantity: number;
  category?: string;
  store?: string;
  intervalDays: number;
  lastBoughtAt: string;
  daysSinceLast: number;
  purchases: number;
  /** "You usually buy milk every ~7 days, last bought 9 days ago" */
  message: string;
}

export interface ShoppingStaple {
  _id: string;
  description: string;
  quantity: number;
  unit?: string;
  category?: string;
  store?: string;
}

/** GET /api/tasks/:id/shopping/context */
export interface ShoppingContext {
  taskId: string;
  role: string;
  stores: Store[];
  storeProjectId: string | null;
  /** May name a store, set "I'm here now" and record where items are. */
  canUseStores: boolean;
  /** May rename stores and sort their walking order. */
  canManageStores: boolean;
  suggestions: CadenceSuggestion[];
  staples: ShoppingStaple[];
  canEditStaples: boolean;
}

/** Where items are remembered: by description alone, lower-cased, single-spaced. */
export function itemKeyOf(description: string): string {
  return description.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function sameStoreName(a: string | null | undefined, b: string | null | undefined): boolean {
  return itemKeyOf(a ?? '') === itemKeyOf(b ?? '') && Boolean(itemKeyOf(a ?? ''));
}

/** "Aisle 24 · Roofing · bay B4" — empty when nothing is recorded. */
export function formatLocation(location: Pick<StoreLocation, 'aisle' | 'section' | 'bay' | 'note'> | null | undefined): string {
  if (!location) return '';
  const parts: string[] = [];
  if (location.aisle?.trim()) parts.push(`Aisle ${location.aisle.trim()}`);
  if (location.section?.trim()) parts.push(location.section.trim());
  if (location.bay?.trim()) parts.push(`bay ${location.bay.trim()}`);
  if (location.note?.trim()) parts.push(location.note.trim());
  return parts.join(' · ');
}

/** Locations of one store keyed by item key. */
export function indexLocations(locations: readonly StoreLocation[]): Map<string, StoreLocation> {
  return new Map(locations.map((location) => [location.itemKey, location]));
}

export const FIND_GROUP_LABEL = 'Find';
export const NO_CATEGORY = 'Other';

export interface StoreGroup<T> {
  key: string;
  label: string;
  /** The "Find" group: items with no remembered spot at this store. */
  find: boolean;
  items: T[];
}

function aisleRank(aisle: string | undefined): { num: number; text: string } {
  const trimmed = aisle?.trim() ?? '';
  const match = /\d+/.exec(trimmed);
  return { num: match ? Number(match[0]) : Number.POSITIVE_INFINITY, text: trimmed.toLowerCase() };
}

/**
 * Groups still-needed items for a walk through one store: categories in the store's walking
 * order (categories it does not know yet after, alphabetically, "Other" last), within a category
 * by aisle and bay, and every item with no remembered spot at this store in a "Find" group at
 * the end so the walk stays clean. A store with no spots recorded yet has no "Find" group: its
 * items are grouped by category in walking order. List order breaks ties.
 */
export function groupForStore<T>(
  items: readonly T[],
  describe: (item: T) => { description: string; category?: string },
  options: { categoryOrder?: readonly string[]; locations?: ReadonlyMap<string, StoreLocation> }
): StoreGroup<T>[] {
  const order = new Map((options.categoryOrder ?? []).map((category, index) => [category.trim().toLowerCase(), index]));
  const locations = options.locations ?? new Map<string, StoreLocation>();
  const groups = new Map<string, StoreGroup<T> & { rank: number }>();
  const find: T[] = [];
  const useFind = locations.size > 0;
  const indexed = items.map((item, index) => ({ item, index }));
  for (const { item } of indexed) {
    const { description, category } = describe(item);
    if (useFind && !locations.has(itemKeyOf(description))) {
      find.push(item);
      continue;
    }
    const label = category?.trim() || NO_CATEGORY;
    const key = label.toLowerCase();
    let group = groups.get(key);
    if (!group) {
      const known = order.get(key);
      group = { key, label, find: false, items: [], rank: known ?? (label === NO_CATEGORY ? Infinity : order.size + 0.5) };
      groups.set(key, group);
    }
    group.items.push(item);
  }
  const position = new Map(indexed.map(({ item, index }) => [item, index]));
  const spot = (item: T) => locations.get(itemKeyOf(describe(item).description));
  const sorted = [...groups.values()].sort(
    (a, b) => a.rank - b.rank || a.label.localeCompare(b.label, undefined, { sensitivity: 'base' })
  );
  for (const group of sorted) {
    group.items.sort((a, b) => {
      const ra = aisleRank(spot(a)?.aisle);
      const rb = aisleRank(spot(b)?.aisle);
      return (
        ra.num - rb.num ||
        ra.text.localeCompare(rb.text) ||
        (spot(a)?.bay ?? '').localeCompare(spot(b)?.bay ?? '', undefined, { numeric: true }) ||
        position.get(a)! - position.get(b)!
      );
    });
  }
  // No destructuring in this file: babel turns it into @babel/runtime helpers, which mobile's jest cannot resolve from shared/.
  const out: StoreGroup<T>[] = sorted.map((group) => ({ key: group.key, label: group.label, find: group.find, items: group.items }));
  if (find.length > 0) out.push({ key: '__find__', label: FIND_GROUP_LABEL, find: true, items: find });
  return out;
}

/**
 * The categories a walking-order editor shows: the store's order first, then categories on the
 * list it does not know yet.
 */
export function categoriesForOrdering(categoryOrder: readonly string[], listCategories: readonly (string | undefined)[]): string[] {
  const seen = new Set(categoryOrder.map((category) => category.toLowerCase()));
  const extra: string[] = [];
  for (const raw of listCategories) {
    const category = raw?.trim();
    if (!category || seen.has(category.toLowerCase())) continue;
    seen.add(category.toLowerCase());
    extra.push(category);
  }
  return [...categoryOrder, ...extra.sort((a, b) => a.localeCompare(b))];
}

/** Moves one entry of an order (drag and drop, or the ↑/↓ buttons). */
export function moveInOrder<T>(order: readonly T[], from: number, to: number): T[] {
  if (from === to || from < 0 || from >= order.length) return [...order];
  const next = [...order];
  const moved = next.splice(from, 1)[0]!;
  next.splice(Math.max(0, Math.min(next.length, to)), 0, moved);
  return next;
}

const EARTH_RADIUS_M = 6_371_000;

/** Great-circle distance in metres. */
export function distanceMeters(a: StoreGeo, b: StoreGeo): number {
  const rad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** How close counts as "in" a store: big-box car parks are wide. */
export const STORE_MATCH_RADIUS_M = 250;

/**
 * The saved store the device is at, worked out on the device (the position never leaves it):
 * the nearest store with a saved position within the radius, widened by the fix's accuracy up
 * to double. Null when none is close enough.
 */
export function nearestStore<S extends Pick<Store, 'geo'>>(
  stores: readonly S[],
  position: StoreGeo & { accuracy?: number | null },
  radiusMeters: number = STORE_MATCH_RADIUS_M
): { store: S; distance: number } | null {
  const slack = Math.min(radiusMeters, Math.max(0, Number(position.accuracy) || 0));
  let best: { store: S; distance: number } | null = null;
  for (const store of stores) {
    if (!store.geo) continue;
    const distance = distanceMeters(position, store.geo);
    if (distance > radiusMeters + slack) continue;
    if (!best || distance < best.distance) best = { store, distance };
  }
  return best;
}
