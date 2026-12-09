import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isItemSatisfied,
  normalizeItemKey,
  parseShoppingItem,
  parseShoppingList,
  shoppingTotals,
} from './shopping';

test('plain text is one of it', () => {
  assert.deepEqual(parseShoppingItem('eggs'), { description: 'eggs', quantity: 1 });
  assert.equal(parseShoppingItem('   '), null);
});

test('leading amount with and without unit', () => {
  assert.deepEqual(parseShoppingItem('2 kg apples'), { description: 'apples', quantity: 2, unit: 'kg' });
  assert.deepEqual(parseShoppingItem('2kg apples'), { description: 'apples', quantity: 2, unit: 'kg' });
  assert.deepEqual(parseShoppingItem('1.5 l milk'), { description: 'milk', quantity: 1.5, unit: 'l' });
  assert.deepEqual(parseShoppingItem('1,5 l milk'), { description: 'milk', quantity: 1.5, unit: 'l' });
  assert.deepEqual(parseShoppingItem('1/2 lb ham'), { description: 'ham', quantity: 0.5, unit: 'lb' });
  assert.deepEqual(parseShoppingItem('3 bananas'), { description: 'bananas', quantity: 3 });
  assert.deepEqual(parseShoppingItem('3 x eggs'), { description: 'eggs', quantity: 3 });
  assert.deepEqual(parseShoppingItem('4 bundles shingles'), { description: 'shingles', quantity: 4, unit: 'bundle' });
  assert.deepEqual(parseShoppingItem('2 boxes of roofing nails'), {
    description: 'roofing nails',
    quantity: 2,
    unit: 'box',
  });
});

test('trailing multiplier', () => {
  assert.deepEqual(parseShoppingItem('milk x2'), { description: 'milk', quantity: 2 });
  assert.deepEqual(parseShoppingItem('milk ×2'), { description: 'milk', quantity: 2 });
  assert.deepEqual(parseShoppingItem('milk * 3'), { description: 'milk', quantity: 3 });
});

test('bullets are stripped', () => {
  assert.deepEqual(parseShoppingItem('- bread'), { description: 'bread', quantity: 1 });
  assert.deepEqual(parseShoppingItem('• 2 bread'), { description: 'bread', quantity: 2 });
});

test('a list splits on lines, commas and semicolons but keeps decimal commas', () => {
  const items = parseShoppingList('milk x2, eggs\n1,5 kg potatoes; bread\n\n');
  assert.deepEqual(items, [
    { description: 'milk', quantity: 2 },
    { description: 'eggs', quantity: 1 },
    { description: 'potatoes', quantity: 1.5, unit: 'kg' },
    { description: 'bread', quantity: 1 },
  ]);
});

test('satisfied and keys', () => {
  assert.equal(isItemSatisfied({}), false);
  assert.equal(isItemSatisfied({ status: 'needed' }), false);
  assert.equal(isItemSatisfied({ status: 'on_hand' }), true);
  assert.equal(normalizeItemKey('  Roofing   Nails ', 'Box'), 'roofing nails|box');
});

test('totals split spent and remaining', () => {
  const totals = shoppingTotals([
    { description: 'a', quantity: 2, unitPrice: 10, status: 'purchased', actualUnitPrice: 12 },
    { description: 'b', quantity: 1, unitPrice: 5, status: 'purchased' },
    { description: 'c', quantity: 3, unitPrice: 4 },
    { description: 'd', quantity: 1, unitPrice: 100, status: 'on_hand' },
    { description: 'e', quantity: 1, unitPrice: 7, status: 'skipped' },
  ]);
  assert.deepEqual(totals, { spent: 29, remaining: 12, spentEstimate: 25, satisfied: 4, total: 5 });
});
