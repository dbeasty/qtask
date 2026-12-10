import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  formatQuantity,
  groupRowsByStoreAndCategory,
  groupShoppingLines,
  lineMatchesStore,
  listStores,
  materialsPending,
  memberName,
  nextRowStatus,
  projectMembers,
  rowAssigneeText,
  sourcesToPatch,
  stepsToShoppingItems,
} from '../client/src/utils/shopping.ts';
import type { MaterialLine, Project, ShoppingRow, ShoppingSource } from '../client/src/types.ts';

function line(description: string, extra: Partial<MaterialLine> = {}): MaterialLine {
  return { _id: description, description, quantity: 1, unitPrice: 0, ...extra };
}

function source(extra: Partial<ShoppingSource>): ShoppingSource {
  return {
    taskId: 't',
    taskTitle: 'T',
    path: [],
    nodeTitle: 'T',
    lineId: 'l',
    description: 'x',
    projectId: null,
    quantity: 1,
    unitPrice: 0,
    status: 'needed',
    canCheck: true,
    canEdit: true,
    ...extra,
  };
}

function row(description: string, extra: Partial<ShoppingRow> = {}): ShoppingRow {
  return {
    key: description.toLowerCase(),
    description,
    quantity: 1,
    neededQuantity: 1,
    status: 'needed',
    neededBy: null,
    estimate: 0,
    spent: 0,
    sources: [],
    ...extra,
  };
}

describe('groupShoppingLines', () => {
  const lines = [
    line('Milk', { category: 'Dairy', store: 'Costco' }),
    line('Apples', { category: 'Produce' }),
    line('Cheese', { category: 'dairy', store: 'Aldi' }),
    line('Foil'),
    line('Eggs', { category: 'Dairy', status: 'skipped' }),
    line('Bread', { status: 'purchased' }),
    line('Tea', { status: 'on_hand' }),
  ];

  it('groups needed lines by category (case-insensitive, none last) and moves the rest to the cart', () => {
    const { groups, inCart } = groupShoppingLines(lines, 'category');
    assert.deepEqual(
      groups.map((group) => [group.label, group.lines.map((l) => l.description)]),
      [
        ['Dairy', ['Milk', 'Cheese']],
        ['Produce', ['Apples']],
        ['Other', ['Foil']],
      ]
    );
    assert.deepEqual(inCart.map((l) => l.description), ['Bread', 'Tea', 'Eggs'], 'bought, then on hand, then skipped');
  });

  it('groups by store and filters to one store plus store-less lines', () => {
    const byStore = groupShoppingLines(lines, 'store');
    assert.deepEqual(byStore.groups.map((group) => group.label), ['Aldi', 'Costco', 'Any store']);
    const costco = groupShoppingLines(lines, 'store', 'costco');
    assert.deepEqual(
      costco.groups.flatMap((group) => group.lines.map((l) => l.description)),
      ['Milk', 'Apples', 'Foil']
    );
    assert.equal(groupShoppingLines(lines, 'none').groups.length, 1);
    assert.deepEqual(groupShoppingLines([], 'none').groups, []);
  });

  it('lists stores and matches lines to a store', () => {
    assert.deepEqual(listStores([...lines, line('x', { store: 'COSTCO' })]), ['Aldi', 'Costco']);
    assert.equal(lineMatchesStore({ store: 'Aldi' }, 'aldi'), true);
    assert.equal(lineMatchesStore({ store: 'Aldi' }, 'Costco'), false);
    assert.equal(lineMatchesStore({}, 'Costco'), true);
    assert.equal(lineMatchesStore({ store: 'Aldi' }, null), true);
  });
});

describe('stepsToShoppingItems', () => {
  it('parses each step with the quick-add parser and skips steps without ids', () => {
    assert.deepEqual(
      stepsToShoppingItems([
        { _id: 'a', text: '2 kg apples' },
        { _id: 'b', text: 'milk x2' },
        { _id: 'c', text: '  ' },
        { text: 'unsaved' },
      ]),
      [
        { stepId: 'a', description: 'apples', quantity: 2, unit: 'kg' },
        { stepId: 'b', description: 'milk', quantity: 2 },
      ]
    );
  });
});

describe('materialsPending', () => {
  it('counts needed lines across the subtree', () => {
    const node = {
      materials: [line('a'), line('b', { status: 'purchased' }), line('', {})],
      subtasks: [{ materials: [line('c', { status: 'on_hand' }), line('d')], subtasks: [] }],
    };
    assert.deepEqual(materialsPending(node), { needed: 2, total: 4 });
    assert.deepEqual(materialsPending({ materials: [] }), { needed: 0, total: 0 });
  });
});

describe('formatting', () => {
  it('formats quantities', () => {
    assert.equal(formatQuantity(2, 'kg'), '2 kg');
    assert.equal(formatQuantity(1), '');
    assert.equal(formatQuantity(3), '3 ×');
    assert.equal(formatQuantity(1.5, 'l'), '1.5 l');
  });

  it('names members of a shared list', () => {
    const project = {
      userId: 'owner',
      ownerEmail: 'alex@example.com',
      ownerDisplayName: undefined,
      collaborators: [{ userId: 'sam', email: 'sam@example.com', displayName: 'Sam', role: 'editor' }],
    } as unknown as Project;
    assert.equal(memberName('owner', project, 'me'), 'alex');
    assert.equal(memberName('sam', project, 'me'), 'Sam');
    assert.equal(memberName('me', project, 'me'), 'you');
    assert.equal(memberName('ghost', project, 'me'), null);
    assert.equal(memberName(undefined, project, 'me'), null);
  });
});

describe('global list grouping and merged-row ticks', () => {
  it('groups rows by store then category, unassigned last', () => {
    const groups = groupRowsByStoreAndCategory([
      row('Bread'),
      row('Tarp', { store: 'Home Depot' }),
      row('Milk', { store: 'Costco', category: 'Dairy' }),
      row('Bananas', { store: 'costco', category: 'Produce' }),
      row('Foil', { store: 'Costco' }),
    ]);
    assert.deepEqual(
      groups.map((group) => [group.label, group.categories.map((c) => [c.label, c.rows.map((r) => r.description)])]),
      [
        ['Costco', [['Dairy', ['Milk']], ['Produce', ['Bananas']], ['Other', ['Foil']]]],
        ['Home Depot', [['Other', ['Tarp']]]],
        ['Any store', [['Other', ['Bread']]]],
      ]
    );
  });

  it('ticks only the checkable sources that need changing', () => {
    const merged = row('Nails', {
      sources: [
        source({ lineId: 'a', status: 'needed' }),
        source({ lineId: 'b', status: 'purchased' }),
        source({ lineId: 'c', status: 'needed', canCheck: false }),
        source({ lineId: 'd', status: 'on_hand' }),
      ],
    });
    assert.equal(nextRowStatus(merged), 'purchased');
    assert.deepEqual(sourcesToPatch(merged, 'purchased').map((s) => s.lineId), ['a']);
    assert.equal(nextRowStatus({ status: 'purchased' }), 'needed');
    assert.deepEqual(sourcesToPatch(merged, 'needed').map((s) => s.lineId), ['b']);
  });
});

describe('shopping activity entries', async () => {
  const { formatActivityAction, formatActivityDetails } = await import('../client/src/utils/formatActivity.ts');
  const entry = (action: string, details: Record<string, unknown>) =>
    ({ _id: '1', taskId: 't', userId: 'u', action, details, source: 'user', createdAt: '' }) as never;

  it('summarises a finished trip', () => {
    assert.equal(formatActivityAction('shopping_trip'), 'Shopping trip finished');
    assert.equal(
      formatActivityDetails(entry('shopping_trip', { items: [{}, {}], skipped: [{}], total: 6.5, store: 'Costco' })),
      '2 items bought · 1 skipped · 6.50 · Costco'
    );
  });

  it('describes item changes', () => {
    assert.equal(formatActivityAction('material.added'), 'Item added');
    assert.equal(formatActivityDetails(entry('material.updated', { lineId: 'x', description: 'Milk', status: 'purchased' })), '"Milk" · bought');
  });
});

describe('client cost rollup follows shopping status', async () => {
  const { materialSplit, materialsBreakdown } = await import('../client/src/utils/costRollup.ts');

  it('splits materials like the server: actual price when bought, nothing for on hand / skipped', () => {
    const split = materialSplit([
      line('Shingles', { quantity: 2, unitPrice: 10, status: 'purchased', actualUnitPrice: 12 }),
      line('Nails', { quantity: 1, unitPrice: 5 }),
      line('Ladder', { quantity: 1, unitPrice: 100, status: 'on_hand' }),
      line('Tarp', { quantity: 1, unitPrice: 20, status: 'skipped' }),
    ]);
    assert.deepEqual(split, { materialsTotal: 29, materialsSpent: 24, materialsRemaining: 5, materialsEstimate: 25 });
  });

  it('only breaks materials down once something is bought or set aside', () => {
    assert.equal(materialsBreakdown({ materialsTotal: 10, materialsSpent: 0, materialsRemaining: 10, materialsEstimate: 10 }), null);
    assert.equal(materialsBreakdown({ materialsTotal: 0 }), null);
    assert.deepEqual(materialsBreakdown({ materialsTotal: 29, materialsSpent: 24, materialsRemaining: 5, materialsEstimate: 25 }), {
      estimate: 25,
      spent: 24,
      remaining: 5,
    });
  });
});

describe('who is getting it (web)', () => {
  const lines = [
    line('Milk', { assigneeId: 'me' }),
    line('Eggs', { assigneeId: 'ada' }),
    line('Bread'),
    line('Tea', { assigneeId: 'me', status: 'purchased' }),
  ];
  const nameOf = (id: string) => (id === 'ada' ? 'Ada' : null);

  it('filters to mine, or mine plus unclaimed', () => {
    const mine = groupShoppingLines(lines, 'none', null, { who: 'mine', currentUserId: 'me' });
    assert.deepEqual(mine.groups.flatMap((g) => g.lines.map((l) => l.description)), ['Milk']);
    assert.deepEqual(mine.inCart.map((l) => l.description), ['Tea']);
    const open = groupShoppingLines(lines, 'none', null, { who: 'mine_unclaimed', currentUserId: 'me' });
    assert.deepEqual(open.groups.flatMap((g) => g.lines.map((l) => l.description)), ['Milk', 'Bread']);
    const all = groupShoppingLines(lines, 'none', null, { currentUserId: 'me' });
    assert.equal(all.groups[0]!.lines.length, 3);
  });

  it('groups by assignee: you first, unclaimed last', () => {
    const { groups } = groupShoppingLines(lines, 'assignee', null, { currentUserId: 'me', nameOf });
    assert.deepEqual(
      groups.map((g) => [g.label, g.lines.map((l) => l.description)]),
      [['You', ['Milk']], ['Ada', ['Eggs']], ['Anyone', ['Bread']]]
    );
  });

  it('lists project members as candidates, owner first, without duplicates', () => {
    const project = {
      userId: 'o',
      ownerEmail: 'owner@example.com',
      collaborators: [
        { userId: 'a', email: 'ada@example.com', displayName: 'Ada', role: 'editor' as const },
        { userId: 'o', email: 'owner@example.com', role: 'viewer' as const },
      ],
    };
    assert.deepEqual(projectMembers(project), [
      { userId: 'o', name: 'owner' },
      { userId: 'a', name: 'Ada' },
    ]);
    assert.deepEqual(projectMembers(null), []);
  });

  it('describes a merged row: nobody, one person, or split', () => {
    const people = { ada: 'Ada', bo: 'Bo' };
    assert.equal(rowAssigneeText({ assigneeIds: [], partlyUnassigned: false }, people, 'me'), null);
    assert.equal(rowAssigneeText({ assigneeIds: ['ada'], partlyUnassigned: false }, people, 'me'), 'Ada is getting it');
    assert.equal(rowAssigneeText({ assigneeIds: ['me'], partlyUnassigned: false }, people, 'me'), "you're getting it");
    assert.equal(rowAssigneeText({ assigneeIds: ['ada', 'me'], partlyUnassigned: false }, people, 'me'), 'getting it: Ada & you');
    assert.equal(
      rowAssigneeText({ assigneeIds: ['ada'], partlyUnassigned: true }, people, 'me'),
      'getting it: Ada + unclaimed'
    );
    assert.equal(
      rowAssigneeText({ assigneeIds: ['ada', 'bo', 'zed'], partlyUnassigned: false }, people, 'me'),
      'getting it: 3 people'
    );
  });
});
