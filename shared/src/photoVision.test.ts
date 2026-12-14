import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  itemDrafts,
  itemsToApply,
  parseDraftNumber,
  photoReadModesFor,
  priceDrafts,
  pricesToApply,
  type ItemsProposal,
  type ReceiptProposal,
} from './photoVision';

const editor = { canEdit: true, canUpdateStatus: true };
const executor = { canEdit: false, canUpdateStatus: true };
const viewer = { canEdit: false, canUpdateStatus: false };

test('read actions follow the photo role and what the user may write', () => {
  assert.deepEqual(photoReadModesFor('receipt', editor), ['receipt']);
  assert.deepEqual(photoReadModesFor('reference', editor), ['items', 'shelf_tag']);
  assert.deepEqual(photoReadModesFor('location', executor), ['shelf_tag']);
  assert.deepEqual(photoReadModesFor('reference', executor), ['shelf_tag'], 'executors cannot add items');
  assert.deepEqual(photoReadModesFor('progress', editor), []);
  assert.deepEqual(photoReadModesFor('receipt', viewer), []);
});

test('typed numbers', () => {
  assert.equal(parseDraftNumber('2'), 2);
  assert.equal(parseDraftNumber(' 2,5 '), 2.5);
  assert.equal(parseDraftNumber('$3.49'), 3.49);
  assert.equal(parseDraftNumber(''), undefined);
  assert.equal(parseDraftNumber('abc'), undefined);
  assert.equal(parseDraftNumber('-1'), undefined);
});

test('item drafts: only ticked, non-empty lines are applied, as edited', () => {
  const proposal: ItemsProposal = {
    mode: 'items',
    attachmentId: 'a',
    taskId: 't',
    model: 'm',
    items: [
      { description: 'Eggs', quantity: 12, category: 'Dairy & eggs' },
      { description: 'Butter' },
      { description: 'Coffee', unit: 'kg', quantity: 1 },
    ],
  };
  const drafts = itemDrafts(proposal);
  assert.deepEqual(drafts[0], { keep: true, description: 'Eggs', quantity: '12', unit: '', category: 'Dairy & eggs' });
  drafts[0]!.quantity = '6';
  drafts[1]!.description = '  ';
  drafts[2]!.keep = false;
  assert.deepEqual(itemsToApply(drafts), [{ description: 'Eggs', quantity: 6, category: 'Dairy & eggs' }]);
});

test('price drafts: unticked and invalid prices are left out', () => {
  const proposal: ReceiptProposal = {
    mode: 'receipt',
    attachmentId: 'a',
    taskId: 't',
    model: 'm',
    prices: [
      { lineId: 'l1', subtaskPath: [], description: 'Yogurt', sourceText: 'GRK YOG', actualUnitPrice: 2.99, score: 0.9 },
      { lineId: 'l2', subtaskPath: ['s'], description: 'Nails', sourceText: 'NLS', actualUnitPrice: 6.5, currentActualUnitPrice: 6, score: 0.8 },
      { lineId: 'l3', subtaskPath: [], description: 'Milk', sourceText: 'MLK', actualUnitPrice: 0.2458, score: 0.7 },
    ],
    unmatched: [],
  };
  const drafts = priceDrafts(proposal);
  assert.equal(drafts[1]!.price, '6.50');
  assert.equal(drafts[1]!.current, 6);
  drafts[0]!.price = '3.10';
  drafts[1]!.keep = false;
  drafts[2]!.price = 'n/a';
  assert.deepEqual(pricesToApply(drafts), [{ lineId: 'l1', subtaskPath: [], actualUnitPrice: 3.1 }]);
});
