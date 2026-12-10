import type { MaterialLine, Task } from '@qtask/shared';
import type { OutboxOp } from './outbox';
import {
  applyPendingOps,
  editPatch,
  filterByAssignee,
  filterByStore,
  flattenTaskLines,
  formatQuantity,
  groupLines,
  NO_GROUP,
  parsePrice,
  storesOf,
  taskHasMaterials,
} from './shoppingView';

const line = (id: string, extra: Partial<MaterialLine> = {}): MaterialLine => ({
  _id: id,
  description: id,
  quantity: 1,
  unitPrice: 0,
  ...extra,
});

const op = (o: Partial<OutboxOp> & Pick<OutboxOp, 'type' | 'lineId'>): OutboxOp =>
  ({ id: Math.random().toString(), taskId: 't1', createdAt: '', attempts: 0, ...o }) as OutboxOp;

const task = {
  _id: 't1',
  materials: [line('milk', { category: 'Dairy', store: 'Aldi' })],
  subtasks: [
    {
      _id: 's1',
      title: 'Replace shingles',
      materials: [line('shingles', { category: 'Roofing', store: 'Home Depot' })],
      subtasks: [{ _id: 's2', title: 'Flashing', materials: [line('nails')], subtasks: [] }],
    },
  ],
} as unknown as Task;

describe('flattenTaskLines', () => {
  it('collects own and nested subtask lines with their paths', () => {
    const flat = flattenTaskLines(task);
    expect(flat.map((l) => [l.line._id, l.path, l.owner])).toEqual([
      ['milk', [], undefined],
      ['shingles', ['s1'], 'Replace shingles'],
      ['nails', ['s1', 's2'], 'Flashing'],
    ]);
    expect(taskHasMaterials(task)).toBe(true);
    expect(taskHasMaterials({ materials: [], subtasks: [] })).toBe(false);
  });
});

describe('applyPendingOps', () => {
  const base = flattenTaskLines(task);

  it('shows a queued add as a pending line', () => {
    const out = applyPendingOps(base, [op({ type: 'add', lineId: 'tmp_1', body: { description: 'Eggs', quantity: 12 } })], 't1');
    const added = out.find((l) => l.line._id === 'tmp_1')!;
    expect(added).toMatchObject({ pending: true, path: [], line: { description: 'Eggs', quantity: 12, unitPrice: 0 } });
  });

  it('applies a queued check-off and marks the line pending', () => {
    const out = applyPendingOps(base, [op({ type: 'patch', lineId: 'milk', body: { status: 'purchased', purchasedAt: 'now' } })], 't1');
    expect(out[0]).toMatchObject({ pending: true, line: { status: 'purchased', purchasedAt: 'now' } });
    expect(out[1]!.pending).toBe(false);
  });

  it('clears fields set to null and drops purchase info when un-checked', () => {
    const bought = [{ ...base[0]!, line: { ...base[0]!.line, status: 'purchased' as const, purchasedAt: 'x', store: 'Aldi' } }];
    const out = applyPendingOps(bought, [op({ type: 'patch', lineId: 'milk', body: { status: 'needed', store: null } })], 't1');
    expect(out[0]!.line.status).toBeUndefined();
    expect(out[0]!.line.purchasedAt).toBeUndefined();
    expect(out[0]!.line.store).toBeUndefined();
  });

  it('hides a queued delete and ignores other tasks', () => {
    const out = applyPendingOps(
      base,
      [op({ type: 'delete', lineId: 'milk' }), op({ type: 'delete', lineId: 'nails', taskId: 'other' })],
      't1'
    );
    expect(out.map((l) => l.line._id)).toEqual(['shingles', 'nails']);
  });

  it('does not duplicate an add the server copy already has', () => {
    const out = applyPendingOps(base, [op({ type: 'add', lineId: 'milk', body: { description: 'Milk' } })], 't1');
    expect(out).toHaveLength(3);
  });
});

describe('grouping and filtering', () => {
  const lines = applyPendingOps(
    flattenTaskLines(task),
    [op({ type: 'patch', lineId: 'shingles', body: { status: 'purchased' } }), op({ type: 'patch', lineId: 'nails', body: { status: 'on_hand' } })],
    't1'
  );

  it('splits needed (grouped) / in cart / set aside', () => {
    const g = groupLines([...lines, ...flattenTaskLines({ materials: [line('bread')], subtasks: [] })], 'category');
    expect(g.needed.map((s) => s.title)).toEqual(['Dairy', NO_GROUP]);
    expect(g.inCart.map((l) => l.line._id)).toEqual(['shingles']);
    expect(g.setAside.map((l) => l.line._id)).toEqual(['nails']);
  });

  it('groups by store and filters to one store', () => {
    expect(storesOf(lines)).toEqual(['Aldi', 'Home Depot']);
    expect(groupLines(lines, 'store').needed.map((s) => s.title)).toEqual(['Aldi']);
    expect(filterByStore(lines, 'Home Depot').map((l) => l.line._id)).toEqual(['shingles']);
    expect(filterByStore(lines, null)).toHaveLength(3);
  });
});

describe('formatting and input', () => {
  it('formats quantities', () => {
    expect(formatQuantity({ quantity: 1 })).toBe('');
    expect(formatQuantity({ quantity: 3 })).toBe('3');
    expect(formatQuantity({ quantity: 1.5, unit: 'kg' })).toBe('1.5 kg');
  });

  it('parses prices', () => {
    expect(parsePrice('3,49')).toBe(3.49);
    expect(parsePrice('$12.00')).toBe(12);
    expect(parsePrice('')).toBeUndefined();
    expect(parsePrice('1.2.3')).toBeUndefined();
  });

  it('builds an edit patch of only the changed fields', () => {
    const l = line('milk', { unit: 'l', store: 'Aldi', unitPrice: 1.2 });
    const values = { description: 'milk', quantity: 1, unit: 'l', unitPrice: 1.2, category: '', store: 'Aldi', note: '' };
    expect(editPatch(l, values)).toEqual({});
    expect(editPatch(l, { ...values, actualUnitPrice: 1.1 })).toEqual({ actualUnitPrice: 1.1 });
    expect(editPatch(l, { ...values, store: '', quantity: 2 })).toEqual({ store: null, quantity: 2 });
  });
});

describe('who is getting it', () => {
  const items = flattenTaskLines({
    subtasks: [],
    materials: [
      line('milk', { assigneeId: 'me' }),
      line('eggs', { assigneeId: 'ada' }),
      line('bread'),
    ],
  });

  it('filters to just mine', () => {
    expect(filterByAssignee(items, 'mine', 'me').map((l) => l.line._id)).toEqual(['milk']);
    expect(filterByAssignee(items, 'mine_unclaimed', 'me').map((l) => l.line._id)).toEqual(['milk', 'bread']);
    expect(filterByAssignee(items, 'all', 'me')).toHaveLength(3);
  });

  it('groups by who: you first, anyone last', () => {
    const grouped = groupLines(items, 'assignee', { currentUserId: 'me', nameOf: (id) => (id === 'ada' ? 'Ada' : null) });
    expect(grouped.needed.map((s) => [s.title, s.data.map((l) => l.line._id)])).toEqual([
      ['You', ['milk']],
      ['Ada', ['eggs']],
      ['Anyone', ['bread']],
    ]);
  });

  it('puts the assignee in the edit patch only when it changed', () => {
    const l = line('milk', { assigneeId: 'ada' });
    const values = { description: 'milk', quantity: 1, unit: '', unitPrice: 0, category: '', store: '', note: '' };
    expect(editPatch(l, values)).toEqual({});
    expect(editPatch(l, { ...values, assigneeId: 'ada' })).toEqual({});
    expect(editPatch(l, { ...values, assigneeId: 'me' })).toEqual({ assigneeId: 'me' });
    expect(editPatch(l, { ...values, assigneeId: '' })).toEqual({ assigneeId: null });
  });

  it('applies a queued assignment offline, and a queued clear', () => {
    const ops = [
      { id: '1', type: 'patch', taskId: 't', lineId: 'bread', body: { assigneeId: 'me' } },
      { id: '2', type: 'patch', taskId: 't', lineId: 'milk', body: { assigneeId: null } },
    ] as unknown as OutboxOp[];
    const next = applyPendingOps(items, ops, 't');
    expect(next.find((l) => l.line._id === 'bread')!.line.assigneeId).toBe('me');
    expect(next.find((l) => l.line._id === 'milk')!.line.assigneeId).toBeUndefined();
  });
});
