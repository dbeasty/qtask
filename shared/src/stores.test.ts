import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  categoriesForOrdering,
  distanceMeters,
  formatLocation,
  groupForStore,
  indexLocations,
  itemKeyOf,
  moveInOrder,
  nearestStore,
  sameStoreName,
  type StoreLocation,
} from './stores';

function spot(description: string, fields: Partial<StoreLocation>): StoreLocation {
  return {
    _id: description,
    storeId: 's',
    itemKey: itemKeyOf(description),
    description,
    updatedBy: 'u',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...fields,
  };
}

describe('formatLocation', () => {
  it('reads like a shelf label', () => {
    assert.equal(formatLocation({ aisle: '24', section: 'Roofing', bay: 'B4' }), 'Aisle 24 · Roofing · bay B4');
    assert.equal(formatLocation({ section: 'Dairy', note: 'back wall' }), 'Dairy · back wall');
    assert.equal(formatLocation({}), '');
    assert.equal(formatLocation(null), '');
  });
});

describe('groupForStore', () => {
  type Item = { description: string; category?: string };
  const describe_ = (item: Item) => item;

  it('walks categories in the store order, sorts by aisle, and puts unknown spots in Find', () => {
    const items: Item[] = [
      { description: 'Milk', category: 'Dairy' },
      { description: 'Apples', category: 'Produce' },
      { description: 'Cheese', category: 'Dairy' },
      { description: 'Tarp', category: 'Hardware' },
      { description: 'Mystery' },
      { description: 'Bananas', category: 'Produce' },
    ];
    const locations = indexLocations([
      spot('milk', { aisle: '12' }),
      spot('Cheese', { aisle: '3' }),
      spot('apples', { aisle: '1', bay: 'B2' }),
      spot('bananas', { aisle: '1', bay: 'B1' }),
      spot('tarp', { aisle: '30' }),
    ]);
    const groups = groupForStore(items, describe_, { categoryOrder: ['Produce', 'Dairy'], locations });
    assert.deepEqual(
      groups.map((group) => [group.label, group.items.map((item) => item.description)]),
      [
        ['Produce', ['Bananas', 'Apples']],
        ['Dairy', ['Cheese', 'Milk']],
        ['Hardware', ['Tarp']],
        ['Find', ['Mystery']],
      ]
    );
    assert.equal(groups.at(-1)!.find, true);
  });

  it('has no Find group for a store with nothing remembered yet, only the walking order', () => {
    const groups = groupForStore(
      [{ description: 'Milk', category: 'Dairy' }, { description: 'Apples', category: 'Produce' }, { description: 'Salt' }],
      describe_,
      { categoryOrder: ['Produce', 'Dairy'] }
    );
    assert.deepEqual(groups.map((group) => group.label), ['Produce', 'Dairy', 'Other']);
    assert.ok(groups.every((group) => !group.find));
  });

  it('keeps "Other" after named categories', () => {
    const locations = indexLocations([spot('a', { aisle: '1' }), spot('b', { aisle: '2' }), spot('c', { aisle: '3' })]);
    const groups = groupForStore(
      [{ description: 'a' }, { description: 'b', category: 'Zebra' }, { description: 'c', category: 'Apples' }],
      describe_,
      { locations }
    );
    assert.deepEqual(groups.map((group) => group.label), ['Apples', 'Zebra', 'Other']);
  });
});

describe('walking-order editing', () => {
  it('lists known categories first, then the list\'s new ones', () => {
    assert.deepEqual(categoriesForOrdering(['Produce', 'Dairy'], ['dairy', 'Bakery', undefined, ' Frozen ', 'Bakery']), [
      'Produce',
      'Dairy',
      'Bakery',
      'Frozen',
    ]);
  });

  it('moves an entry', () => {
    assert.deepEqual(moveInOrder(['a', 'b', 'c'], 0, 2), ['b', 'c', 'a']);
    assert.deepEqual(moveInOrder(['a', 'b', 'c'], 2, 0), ['c', 'a', 'b']);
    assert.deepEqual(moveInOrder(['a', 'b', 'c'], 5, 0), ['a', 'b', 'c']);
  });
});

describe('store matching on the device', () => {
  const home = { _id: 'hd', geo: { lat: 59.3293, lng: 18.0686 } };
  const lidl = { _id: 'lidl', geo: { lat: 59.3326, lng: 18.0649 } };
  const noGeo: { _id: string; geo?: { lat: number; lng: number } } = { _id: 'x' };

  it('measures distance', () => {
    const d = distanceMeters({ lat: 0, lng: 0 }, { lat: 0, lng: 1 });
    assert.ok(Math.abs(d - 111_195) < 50, String(d));
  });

  it('picks the nearest saved store in range, and nothing when far away', () => {
    const near = nearestStore([home, lidl, noGeo], { lat: 59.3295, lng: 18.0688 });
    assert.equal(near?.store._id, 'hd');
    assert.ok(near!.distance < 50);
    assert.equal(nearestStore([home, lidl], { lat: 59.4, lng: 18.2 }), null);
    assert.equal(nearestStore([noGeo], { lat: 59.3293, lng: 18.0686 }), null);
  });

  it('widens the radius by a poor fix, at most double', () => {
    const at300m = { lat: 59.3293 + 300 / 111_195, lng: 18.0686 };
    assert.equal(nearestStore([home], at300m), null);
    assert.equal(nearestStore([home], { ...at300m, accuracy: 80 })?.store._id, 'hd');
    const at600m = { lat: 59.3293 + 600 / 111_195, lng: 18.0686 };
    assert.equal(nearestStore([home], { ...at600m, accuracy: 5000 }), null);
  });

  it('compares store names loosely', () => {
    assert.equal(sameStoreName('Home  Depot', 'home depot'), true);
    assert.equal(sameStoreName('', ''), false);
  });
});
