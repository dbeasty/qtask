/**
 * Walking order (docs/Shopping_Plan.md §3.6): each finished trip records the order items were
 * checked off; the categories in that order say how the shopper walked the store. Averaging the
 * relative position of each category over the last few trips gives the order to sort the list
 * in next time.
 */

export interface TripItemForOrder {
  lineId: string;
  category?: string;
}

function clean(category: string | undefined | null): string | undefined {
  const trimmed = typeof category === 'string' ? category.trim().replace(/\s+/g, ' ') : '';
  return trimmed || undefined;
}

/**
 * The categories of one trip in the order they were first reached. Items follow
 * `checkOffOrder` (line ids, by purchase time); items missing from it come last in list order.
 * Items without a category are left out: they say nothing about where an aisle is.
 */
export function tripCategorySequence(items: readonly TripItemForOrder[], checkOffOrder: readonly string[]): string[] {
  const position = new Map(checkOffOrder.map((id, index) => [id, index]));
  const ordered = items
    .map((item, index) => ({ item, rank: position.get(item.lineId) ?? checkOffOrder.length + index }))
    .sort((a, b) => a.rank - b.rank)
    .map(({ item }) => item);
  const seen = new Set<string>();
  const sequence: string[] = [];
  for (const item of ordered) {
    const category = clean(item.category);
    if (!category) continue;
    const key = category.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    sequence.push(category);
  }
  return sequence;
}

/**
 * Learns a category order from trips' category sequences (oldest first). Each category scores
 * its average relative position (0 = first, 1 = last) over the trips that reached it; a trip
 * with a single category says nothing about order and only adds the category. Ties go to the
 * category seen on more trips, then alphabetical. The newest spelling of a category wins.
 */
export function learnCategoryOrder(trips: ReadonlyArray<readonly string[]>): string[] {
  const stats = new Map<string, { label: string; sum: number; count: number; seen: number }>();
  for (const trip of trips) {
    const sequence: string[] = [];
    const keys = new Set<string>();
    for (const raw of trip) {
      const category = clean(raw);
      if (!category || keys.has(category.toLowerCase())) continue;
      keys.add(category.toLowerCase());
      sequence.push(category);
    }
    sequence.forEach((category, index) => {
      const key = category.toLowerCase();
      const entry = stats.get(key) ?? { label: category, sum: 0, count: 0, seen: 0 };
      entry.label = category;
      entry.seen += 1;
      if (sequence.length > 1) {
        entry.sum += index / (sequence.length - 1);
        entry.count += 1;
      }
      stats.set(key, entry);
    });
  }
  return [...stats.values()]
    .map((entry) => ({ ...entry, score: entry.count > 0 ? entry.sum / entry.count : 0.5 }))
    .sort(
      (a, b) =>
        a.score - b.score ||
        b.seen - a.seen ||
        a.label.localeCompare(b.label, undefined, { sensitivity: 'base' })
    )
    .map((entry) => entry.label);
}
