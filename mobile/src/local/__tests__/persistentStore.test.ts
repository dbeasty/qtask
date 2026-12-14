import '../../shims/install';
jest.mock('../../../modules/qtask-native', () => ({ kdb: {} }));

import { PersistentStore } from '../persistentStore';
import type { StoreOp } from '../../../modules/qtask-native';

/** KDB stand-in: collections of JSON bodies by key, written only through `apply`. */
function fakeKdb() {
  const data = new Map<string, Map<string, string>>();
  const calls: StoreOp[][] = [];
  return {
    data,
    calls,
    async scan<T>(coll: string): Promise<T[]> {
      return [...(data.get(coll)?.values() ?? [])].map((s) => JSON.parse(s) as T);
    },
    async apply(ops: StoreOp[]): Promise<void> {
      calls.push(ops);
      for (const op of ops) {
        const c = data.get(op.c) ?? new Map<string, string>();
        data.set(op.c, c);
        if (op.op === 'put') c.set(op.k, JSON.stringify(op.doc));
        else c.delete(op.k);
      }
    },
  };
}

describe('PersistentStore', () => {
  it('writes creates, updates and deletes through, batched per tick', async () => {
    const backend = fakeKdb();
    const ps = new PersistentStore(backend as never);
    const store = await ps.load();
    const tasks = store.collection('tasks');
    // Written in the same tick: one native call.
    const [a] = await Promise.all([
      tasks.create({ title: 'A', dueDate: new Date('2026-12-24T10:00:00.000Z') }),
      tasks.create({ title: 'B' }),
    ]);
    await ps.flush();
    expect(backend.calls).toHaveLength(1);
    expect(backend.data.get('tasks')?.size).toBe(2);

    await tasks.updateOne({ _id: a._id }, { $set: { title: 'A2' } });
    await tasks.deleteOne({ title: 'B' });
    await ps.flush();
    expect(backend.data.get('tasks')?.size).toBe(1);
    expect(JSON.parse(backend.data.get('tasks')!.get(String(a._id))!).title).toBe('A2');
  });

  it('reloads documents with their dates intact', async () => {
    const backend = fakeKdb();
    const first = new PersistentStore(backend as never);
    const store = await first.load();
    const created = await store.collection('projects').create({ name: 'P', collaborators: [{ userId: 'u2', role: 'editor' }] });
    await first.flush();

    const second = new PersistentStore(backend as never);
    const reloaded = await second.load();
    const p = await reloaded.collection('projects').findById(String(created._id));
    expect(p?.name).toBe('P');
    expect(p?.createdAt).toBeInstanceOf(Date);
    expect(await reloaded.collection('projects').countDocuments({ 'collaborators.userId': 'u2' })).toBe(1);
  });

  it('reports a failed native write at the next flush', async () => {
    const backend = fakeKdb();
    const ps = new PersistentStore(backend as never);
    const store = await ps.load();
    backend.apply = async () => {
      throw new Error('disk full');
    };
    await store.collection('tasks').create({ title: 'x' });
    await expect(ps.flush()).rejects.toThrow('disk full');
    await expect(ps.flush()).resolves.toBeUndefined();
  });
});
