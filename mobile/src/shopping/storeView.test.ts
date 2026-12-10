import { indexLocations, itemKeyOf, type MaterialLine, type StoreLocation } from '@qtask/shared';
import type { ShoppingLine } from './shoppingView';
import {
  findStore,
  linesForStore,
  locationText,
  matchStoreAt,
  sectionsForStore,
  shouldAskWhere,
  staplesToAdd,
  storeChoices,
} from './storeView';

const item = (id: string, extra: Partial<MaterialLine> = {}): ShoppingLine => ({
  line: { _id: id, description: id, quantity: 1, unitPrice: 0, ...extra },
  path: [],
  pending: false,
});

const spot = (description: string, fields: Partial<StoreLocation> = {}): StoreLocation => ({
  _id: description,
  storeId: 's1',
  itemKey: itemKeyOf(description),
  description,
  updatedBy: 'u',
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...fields,
});

describe('storeChoices', () => {
  it('merges saved stores and line stores, one per name, saved spelling first', () => {
    expect(storeChoices(['lidl', 'Aldi ', ''], [{ name: 'Lidl' }, { name: 'Costco' }])).toEqual(['Aldi', 'Costco', 'Lidl']);
  });
});

describe('linesForStore', () => {
  const lines = [item('milk', { store: 'LIDL' }), item('nails', { store: 'Home Depot' }), item('salt')];
  it('keeps the chosen store (any case) and lines with no store', () => {
    expect(linesForStore(lines, 'Lidl').map((l) => l.line._id)).toEqual(['milk', 'salt']);
    expect(linesForStore(lines, null)).toHaveLength(3);
  });
  it('finds a saved store by name', () => {
    expect(findStore([{ name: 'Lidl', id: 1 }], 'lidl')).toEqual({ name: 'Lidl', id: 1 });
    expect(findStore([{ name: 'Lidl' }], null)).toBeNull();
  });
});

describe('sectionsForStore', () => {
  const lines = [
    item('Milk', { category: 'Dairy' }),
    item('Apples', { category: 'Produce' }),
    item('Saffron', { category: 'Pantry' }),
    item('Bread', { category: 'Bakery', status: 'purchased' }),
  ];

  it('follows the walking order and puts items with no spot in Find', () => {
    const locations = indexLocations([spot('milk', { aisle: '12' }), spot('apples', { aisle: '1' })]);
    const result = sectionsForStore(lines, 'category', { categoryOrder: ['Produce', 'Dairy'] }, locations);
    expect(result.needed.map((s) => [s.title, s.data.map((l) => l.line._id), !!s.find])).toEqual([
      ['Produce', ['Apples'], false],
      ['Dairy', ['Milk'], false],
      ['Find', ['Saffron'], true],
    ]);
    expect(result.inCart.map((l) => l.line._id)).toEqual(['Bread']);
  });

  it('groups plainly without a store or when grouping by store', () => {
    expect(sectionsForStore(lines, 'category', null, new Map()).needed.map((s) => s.title)).toEqual([
      'Dairy',
      'Pantry',
      'Produce',
    ]);
    const byStore = sectionsForStore(lines, 'store', { categoryOrder: ['Produce'] }, new Map());
    expect(byStore.needed.map((s) => s.title)).toEqual(['Other']);
  });
});

describe('locations', () => {
  const locations = indexLocations([spot('Roof felt', { aisle: '24', section: 'Roofing', bay: 'B4' })]);
  it('describes a remembered spot', () => {
    expect(locationText(locations, ' roof  FELT')).toBe('Aisle 24 · Roofing · bay B4');
    expect(locationText(locations, 'nails')).toBeUndefined();
  });

  it('asks "Where was it?" only when on, at a saved store, allowed, and not known yet', () => {
    const base = { enabled: true, storeId: 's1', canRecord: true, locations, description: 'nails' };
    expect(shouldAskWhere(base)).toBe(true);
    expect(shouldAskWhere({ ...base, description: 'Roof felt' })).toBe(false);
    expect(shouldAskWhere({ ...base, enabled: false })).toBe(false);
    expect(shouldAskWhere({ ...base, storeId: null })).toBe(false);
    expect(shouldAskWhere({ ...base, canRecord: false })).toBe(false);
  });
});

describe('matchStoreAt', () => {
  const stores = [
    { name: 'Lidl', geo: { lat: 52.52, lng: 13.405 } },
    { name: 'Far', geo: { lat: 48.85, lng: 2.35 } },
    { name: 'No geo' },
  ];
  it('matches a saved store near the phone, on the device', () => {
    expect(matchStoreAt(stores, { latitude: 52.5201, longitude: 13.4051, accuracy: 20 })?.name).toBe('Lidl');
    expect(matchStoreAt(stores, { latitude: 50, longitude: 10 })).toBeNull();
    expect(matchStoreAt(stores, null)).toBeNull();
  });
});

describe('staplesToAdd', () => {
  it('skips staples already needed on the list', () => {
    const lines = [item('Milk'), item('Eggs', { status: 'purchased' })];
    expect(staplesToAdd([{ description: 'milk' }, { description: 'Eggs' }, { description: 'Bread' }], lines)).toEqual([
      { description: 'Eggs' },
      { description: 'Bread' },
    ]);
  });
});
