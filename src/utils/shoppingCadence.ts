/**
 * "You usually buy milk every ~7 days, last bought 9 days ago" (docs/Shopping_Plan.md §7,
 * Phase 7): purchase cadence per item from a list's `shopping_trip` history.
 */

import { itemKeyOf } from '../types/store.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** The parts of a `shopping_trip` activity's details this reads. */
export interface TripForCadence {
  finishedAt?: string | Date;
  items?: Array<{
    description?: string;
    quantity?: number;
    unit?: string;
    category?: string;
    store?: string;
    purchasedAt?: string | Date;
  }>;
}

export interface ItemPurchaseHistory {
  itemKey: string;
  description: string;
  unit?: string;
  quantity: number;
  category?: string;
  store?: string;
  /** One date per trip the item was bought on, oldest first. */
  dates: Date[];
}

export interface CadenceSuggestion {
  itemKey: string;
  description: string;
  unit?: string;
  quantity: number;
  category?: string;
  store?: string;
  /** Typical days between purchases (median, rounded). */
  intervalDays: number;
  lastBoughtAt: string;
  daysSinceLast: number;
  /** How many trips it was bought on. */
  purchases: number;
  message: string;
}

export interface CadenceOptions {
  /** Item keys already on the list (still needed): nothing to suggest. */
  exclude?: ReadonlySet<string>;
  /** When the user last dismissed the suggestion for an item. */
  dismissed?: ReadonlyMap<string, Date>;
  /** Trips an item must have been bought on (two intervals at least). Default 3. */
  minPurchases?: number;
  /** Due once this share of the usual interval has passed. Default 0.9. */
  dueFactor?: number;
  /** Not suggested any more once this many intervals have passed (they stopped buying it). Default 3. */
  staleFactor?: number;
}

function toDate(value: string | Date | undefined): Date | undefined {
  if (!value) return undefined;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** Purchases per item from trips (any order). Same-day purchases on two trips count once. */
export function purchaseHistory(trips: readonly TripForCadence[]): Map<string, ItemPurchaseHistory> {
  const sorted = trips
    .map((trip) => ({ trip, at: toDate(trip.finishedAt) }))
    .filter((entry): entry is { trip: TripForCadence; at: Date } => Boolean(entry.at))
    .sort((a, b) => a.at.getTime() - b.at.getTime());
  const history = new Map<string, ItemPurchaseHistory>();
  for (const { trip, at } of sorted) {
    for (const item of trip.items ?? []) {
      const description = typeof item.description === 'string' ? item.description.trim() : '';
      if (!description) continue;
      const key = itemKeyOf(description);
      const date = toDate(item.purchasedAt) ?? at;
      let entry = history.get(key);
      if (!entry) {
        entry = { itemKey: key, description, quantity: 1, dates: [] };
        history.set(key, entry);
      }
      // The newest trip's details win.
      entry.description = description;
      entry.quantity = Number(item.quantity) > 0 ? Number(item.quantity) : 1;
      if (item.unit) entry.unit = item.unit;
      if (item.category) entry.category = item.category;
      if (item.store) entry.store = item.store;
      const day = Math.floor(date.getTime() / DAY_MS);
      if (!entry.dates.some((existing) => Math.floor(existing.getTime() / DAY_MS) === day)) {
        entry.dates.push(date);
      }
    }
  }
  for (const entry of history.values()) entry.dates.sort((a, b) => a.getTime() - b.getTime());
  return history;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** Items bought at a regular cadence that are due again, most overdue first. */
export function cadenceSuggestions(
  history: ReadonlyMap<string, ItemPurchaseHistory>,
  now: Date,
  options: CadenceOptions = {}
): CadenceSuggestion[] {
  const minPurchases = Math.max(3, options.minPurchases ?? 3);
  const dueFactor = options.dueFactor ?? 0.9;
  const staleFactor = options.staleFactor ?? 3;
  const out: Array<CadenceSuggestion & { ratio: number }> = [];
  for (const entry of history.values()) {
    if (options.exclude?.has(entry.itemKey)) continue;
    if (entry.dates.length < minPurchases) continue;
    const intervals: number[] = [];
    for (let i = 1; i < entry.dates.length; i++) {
      intervals.push((entry.dates[i]!.getTime() - entry.dates[i - 1]!.getTime()) / DAY_MS);
    }
    const interval = median(intervals);
    if (interval < 1) continue;
    const last = entry.dates[entry.dates.length - 1]!;
    const since = (now.getTime() - last.getTime()) / DAY_MS;
    const ratio = since / interval;
    if (ratio < dueFactor || ratio > staleFactor) continue;
    const dismissedAt = options.dismissed?.get(entry.itemKey);
    // A dismissal holds until the item is bought again or another whole interval passes.
    if (dismissedAt && dismissedAt > last && (now.getTime() - dismissedAt.getTime()) / DAY_MS < interval) continue;
    const intervalDays = Math.max(1, Math.round(interval));
    const daysSinceLast = Math.floor(since);
    out.push({
      itemKey: entry.itemKey,
      description: entry.description,
      ...(entry.unit ? { unit: entry.unit } : {}),
      quantity: entry.quantity,
      ...(entry.category ? { category: entry.category } : {}),
      ...(entry.store ? { store: entry.store } : {}),
      intervalDays,
      lastBoughtAt: last.toISOString(),
      daysSinceLast,
      purchases: entry.dates.length,
      message: `You usually buy ${entry.description.toLowerCase()} every ~${plural(intervalDays, 'day')}, last bought ${plural(daysSinceLast, 'day')} ago`,
      ratio,
    });
  }
  return out
    .sort((a, b) => b.ratio - a.ratio || a.description.localeCompare(b.description))
    .map(({ ratio: _ratio, ...suggestion }) => suggestion);
}
