import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { learnCategoryOrder, tripCategorySequence } from '../src/utils/walkingOrder.ts';
import { cadenceSuggestions, purchaseHistory, type TripForCadence } from '../src/utils/shoppingCadence.ts';
import { applyMemory } from '../src/services/itemMemoryService.ts';
import { normalizeStaples, serializeStaples } from '../src/utils/staples.ts';
import { itemKeyOf, storeNameKey } from '../src/types/store.ts';

describe('walking order: trip category sequence', () => {
  it('follows check-off order, dedupes categories and skips uncategorised items', () => {
    const items = [
      { lineId: 'a', category: 'Dairy' },
      { lineId: 'b', category: 'Produce' },
      { lineId: 'c' },
      { lineId: 'd', category: ' dairy ' },
      { lineId: 'e', category: 'Bakery' },
    ];
    assert.deepEqual(tripCategorySequence(items, ['b', 'c', 'a', 'd', 'e']), ['Produce', 'Dairy', 'Bakery']);
  });

  it('puts items missing from the check-off order last, in list order', () => {
    const items = [
      { lineId: 'a', category: 'Frozen' },
      { lineId: 'b', category: 'Produce' },
    ];
    assert.deepEqual(tripCategorySequence(items, ['b']), ['Produce', 'Frozen']);
  });
});

describe('walking order: learning', () => {
  it('averages relative positions over trips', () => {
    const order = learnCategoryOrder([
      ['Produce', 'Bakery', 'Dairy'],
      ['Produce', 'Dairy', 'Bakery'],
      ['Produce', 'Dairy', 'Bakery', 'Frozen'],
    ]);
    assert.deepEqual(order, ['Produce', 'Dairy', 'Bakery', 'Frozen']);
  });

  it('merges spellings case-insensitively, newest wins', () => {
    assert.deepEqual(learnCategoryOrder([['produce', 'Dairy'], ['Produce', 'dairy']]), ['Produce', 'dairy']);
  });

  it('places a category seen only on single-category trips in the middle', () => {
    const order = learnCategoryOrder([['Produce', 'Frozen'], ['Household']]);
    assert.deepEqual(order, ['Produce', 'Household', 'Frozen']);
  });

  it('is empty without trips and ignores blank categories', () => {
    assert.deepEqual(learnCategoryOrder([]), []);
    assert.deepEqual(learnCategoryOrder([['', '  ', 'Dairy']]), ['Dairy']);
  });
});

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-09T12:00:00.000Z');

function tripsOf(description: string, daysAgo: number[], extra: Record<string, unknown> = {}): TripForCadence[] {
  return daysAgo.map((d) => ({
    finishedAt: new Date(NOW.getTime() - d * DAY).toISOString(),
    items: [{ description, quantity: 1, ...extra }],
  }));
}

describe('cadence suggestions', () => {
  it('suggests an item bought every ~7 days that is now overdue', () => {
    const history = purchaseHistory(tripsOf('Milk', [30, 23, 16, 9], { unit: 'l', quantity: 2 }));
    const [suggestion, ...rest] = cadenceSuggestions(history, NOW);
    assert.equal(rest.length, 0);
    assert.equal(suggestion!.description, 'Milk');
    assert.equal(suggestion!.intervalDays, 7);
    assert.equal(suggestion!.daysSinceLast, 9);
    assert.equal(suggestion!.purchases, 4);
    assert.equal(suggestion!.quantity, 2);
    assert.equal(suggestion!.unit, 'l');
    assert.equal(suggestion!.message, 'You usually buy milk every ~7 days, last bought 9 days ago');
  });

  it('needs at least three purchases and a due date', () => {
    assert.equal(cadenceSuggestions(purchaseHistory(tripsOf('Milk', [16, 9])), NOW).length, 0);
    assert.equal(cadenceSuggestions(purchaseHistory(tripsOf('Bread', [16, 9, 2])), NOW).length, 0);
    // 6 of 7 days ≈ due (0.9 × 7 = 6.3 → not yet); 7 days → due.
    assert.equal(cadenceSuggestions(purchaseHistory(tripsOf('Eggs', [20, 13, 6])), NOW).length, 0);
    assert.equal(cadenceSuggestions(purchaseHistory(tripsOf('Eggs', [21, 14, 7])), NOW).length, 1);
  });

  it('stops suggesting what they stopped buying', () => {
    assert.equal(cadenceSuggestions(purchaseHistory(tripsOf('Tofu', [60, 53, 46, 39])), NOW).length, 0);
  });

  it('uses the median interval, so one odd gap does not skew it', () => {
    const history = purchaseHistory(tripsOf('Coffee', [70, 56, 42, 35, 21, 14]));
    const [suggestion] = cadenceSuggestions(history, NOW);
    assert.equal(suggestion!.intervalDays, 14);
    assert.equal(suggestion!.daysSinceLast, 14);
  });

  it('counts two purchases on the same day once and keys by normalised description', () => {
    const trips = [
      ...tripsOf('Milk', [21, 14]),
      ...tripsOf(' MILK ', [14]),
      ...tripsOf('milk', [7]),
    ];
    const history = purchaseHistory(trips);
    assert.equal(history.size, 1);
    assert.equal(history.get('milk')!.dates.length, 3);
    assert.equal(history.get('milk')!.description, 'milk');
  });

  it('prefers the item\'s own purchase time over the trip\'s', () => {
    const history = purchaseHistory([
      { finishedAt: NOW.toISOString(), items: [{ description: 'Milk', purchasedAt: new Date(NOW.getTime() - 3 * DAY).toISOString() }] },
    ]);
    assert.equal(Math.round((NOW.getTime() - history.get('milk')!.dates[0]!.getTime()) / DAY), 3);
  });

  it('leaves out items on the list and dismissed ones until the next interval', () => {
    const history = purchaseHistory([...tripsOf('Milk', [30, 23, 16, 9]), ...tripsOf('Eggs', [30, 23, 16, 9])]);
    assert.deepEqual(
      cadenceSuggestions(history, NOW, { exclude: new Set(['milk']) }).map((s) => s.description),
      ['Eggs']
    );
    const dismissedYesterday = new Map([['eggs', new Date(NOW.getTime() - DAY)]]);
    assert.deepEqual(cadenceSuggestions(history, NOW, { dismissed: dismissedYesterday }).map((s) => s.description), ['Milk']);
    // Dismissed before the last purchase: no longer holds.
    const dismissedLongAgo = new Map([['eggs', new Date(NOW.getTime() - 12 * DAY)]]);
    assert.equal(cadenceSuggestions(history, NOW, { dismissed: dismissedLongAgo }).length, 2);
  });

  it('puts the most overdue first', () => {
    const history = purchaseHistory([...tripsOf('Milk', [24, 17, 10]), ...tripsOf('Rice', [60, 40, 20])]);
    assert.deepEqual(cadenceSuggestions(history, NOW).map((s) => s.description), ['Milk', 'Rice']);
  });
});

describe('item memory prefill', () => {
  const memory = {
    _id: 'm',
    userId: 'u',
    itemKey: 'milk',
    description: 'Milk',
    unit: 'l',
    unitPrice: 1.2,
    store: 'Lidl',
    category: 'Dairy',
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  it('fills what the add left out (a zero price counts as left out)', () => {
    const { input, filled } = applyMemory({ description: 'milk', quantity: 1, unitPrice: 0 }, memory);
    assert.deepEqual(filled, ['unit', 'unitPrice', 'store', 'category']);
    assert.equal(input.unit, 'l');
    assert.equal(input.unitPrice, 1.2);
  });

  it('never overrides a field the caller sent, even null', () => {
    const { input, filled } = applyMemory(
      { description: 'milk', quantity: 1, unitPrice: 2, unit: 'gal', store: null, category: 'Drinks' },
      memory
    );
    assert.deepEqual(filled, []);
    assert.equal(input.store, null);
    assert.equal(input.unit, 'gal');
  });

  it('does nothing without a memory', () => {
    const add = { description: 'milk', quantity: 1, unitPrice: 0 };
    assert.deepEqual(applyMemory(add, null), { input: add, filled: [] });
  });
});

describe('staples and keys', () => {
  it('normalises staples: blanks dropped, duplicates merged, quantity defaults to 1', () => {
    const stored = normalizeStaples([
      { description: ' Milk ', quantity: 2, unit: 'l' },
      { description: '' },
      { description: 'milk' },
      { description: 'Bread', quantity: 0 },
    ]);
    const staples = serializeStaples(stored);
    assert.deepEqual(
      staples.map(({ _id, ...rest }) => rest),
      [
        { description: 'Milk', quantity: 2, unit: 'l' },
        { description: 'Bread', quantity: 1 },
      ]
    );
    assert.ok(staples.every((s) => /^[0-9a-f]{24}$/.test(s._id)));
  });

  it('keys items and stores case- and space-insensitively', () => {
    assert.equal(itemKeyOf('  Roofing   NAILS '), 'roofing nails');
    assert.equal(storeNameKey('Home  Depot '), 'home depot');
  });
});
